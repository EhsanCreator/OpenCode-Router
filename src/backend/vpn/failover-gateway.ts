import { EventEmitter } from 'events';
import { Request, Response, Router } from 'express';
import http from 'http';
import https from 'https';
import net from 'net';
import tls from 'tls';
import { getSetting } from '../db/database';
import { ErrorClassifier } from '../opencode/error-classifier';
import { SlotManager } from './slot-manager';
import { StandbyPool } from './standby-pool';
import { ConnectionOrchestrator } from '../orchestrator/connection-orchestrator';

export interface GatewayFailoverEvent {
  slotId: number;
  attempt: number;
  maxRetries: number;
  oldEgressIp: string | null;
  newEgressIp: string | null;
  statusCode?: number;
  retryAfterSeconds?: number;
  reason: string;
  durationMs: number;
  timestamp: string;
}

export interface HotSwapOutcome {
  swapped: boolean;
  immediateHttpPort?: number;
  immediateSocksPort?: number;
  newEgressIp?: string | null;
  newConfigId?: number;
  finalize?: () => Promise<void>;
}

export type HotSwapHandler = (
  slotId: number,
  opts: {
    failedEgressIp?: string | null;
    failedConfigId?: number | null;
    retryAfterSeconds?: number;
    failureReason?: string;
  }
) => Promise<HotSwapOutcome>;

interface UpstreamAttemptResult {
  kind: 'response';
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
  cleanup?: () => void;
}

interface UpstreamAttemptError {
  kind: 'error';
  error: Error;
}

const DEFAULT_UPSTREAM_BASE = 'https://opencode.ai';
const MAX_REQUEST_BODY_BYTES = 20 * 1024 * 1024; // 20MB
const MAX_ERROR_BODY_BYTES = 64 * 1024; // 64KB
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length'
]);

export class FailoverGateway extends EventEmitter {
  private static instance: FailoverGateway | null = null;
  private upstreamBaseOverride: string | null = null;
  private hotSwapHandlerOverride: HotSwapHandler | null = null;

  private constructor() {
    super();
  }

  public static getInstance(): FailoverGateway {
    if (!this.instance) {
      this.instance = new FailoverGateway();
    }
    return this.instance;
  }

  public setUpstreamBaseUrlForTest(url: string | null): void {
    this.upstreamBaseOverride = url;
  }

  public setHotSwapHandlerForTest(handler: HotSwapHandler | null): void {
    this.hotSwapHandlerOverride = handler;
  }

  public getMaxRetries(): number {
    const val = parseInt(getSetting('gateway_max_retries', '3'), 10);
    if (!Number.isFinite(val)) return 3;
    return Math.max(0, Math.min(10, val));
  }

  public async handleRequest(req: Request, res: Response, slotId: number, upstreamPath: string): Promise<void> {
    const startedAt = Date.now();
    const slotManager = SlotManager.getInstance();
    const slot = slotManager.getSlot(slotId);
    const maxRetries = this.getMaxRetries();

    let body: Buffer;
    try {
      body = await this.readRequestBody(req, MAX_REQUEST_BODY_BYTES);
    } catch (err: any) {
      res.status(413).json({ error: err.message || 'Request body too large' });
      return;
    }

    const upstreamBase = this.upstreamBaseOverride || DEFAULT_UPSTREAM_BASE;
    const targetUrl = new URL(upstreamPath.startsWith('/') ? upstreamPath : `/${upstreamPath}`, upstreamBase);
    const queryIndex = req.originalUrl.indexOf('?');
    if (queryIndex !== -1) {
      targetUrl.search = req.originalUrl.slice(queryIndex);
    }

    const outHeaders: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!v) continue;
      if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
      outHeaders[k] = v;
    }
    outHeaders['host'] = targetUrl.host;
    if (body.length > 0) {
      outHeaders['content-length'] = String(body.length);
    }

    let currentProxyPort: number | undefined = slot?.httpPort;
    let currentEgressIp: string | null = slot?.egressIp ?? null;
    let currentConfigId: number | null = slot?.config?.id ?? null;
    const pendingFinalizers: Array<() => Promise<void>> = [];

    const runFinalizers = () => {
      while (pendingFinalizers.length > 0) {
        const fn = pendingFinalizers.shift()!;
        fn().catch(() => {});
      }
    };

    try {
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const result = await this.sendUpstreamRequest(
          targetUrl,
          req.method || 'POST',
          outHeaders,
          body,
          currentProxyPort,
          attempt
        );

        if (result.kind === 'error') {
          if (attempt >= maxRetries) {
            res.status(502).json({
              error: {
                message: `OpenCode Router failover gateway exhausted (${attempt + 1} attempt(s)): ${result.error.message}`,
                type: 'gateway_network_error'
              }
            });
            return;
          }

          const swap = await this.performHotSwap(slotId, {
            failedEgressIp: currentEgressIp,
            failedConfigId: currentConfigId,
            failureReason: `Upstream network error: ${result.error.message}`
          });

          if (!swap.swapped) {
            res.status(502).json({
              error: {
                message: `Upstream failed and no replacement node available: ${result.error.message}`,
                type: 'gateway_no_standby'
              }
            });
            return;
          }

          const oldIp = currentEgressIp;
          if (swap.immediateHttpPort) currentProxyPort = swap.immediateHttpPort;
          currentEgressIp = swap.newEgressIp ?? null;
          if (swap.newConfigId) currentConfigId = swap.newConfigId;
          if (swap.finalize) pendingFinalizers.push(swap.finalize);

          this.emitFailover({
            slotId,
            attempt: attempt + 1,
            maxRetries,
            oldEgressIp: oldIp,
            newEgressIp: currentEgressIp,
            reason: result.error.message,
            durationMs: Date.now() - startedAt,
            timestamp: new Date().toISOString()
          });
          continue;
        }

        const { statusCode, headers: respHeaders, stream: respStream } = result;

        // Happy path or non-retryable status: stream directly with zero buffering
        if (!RETRYABLE_STATUS_CODES.has(statusCode)) {
          this.pipeResponse(res, statusCode, respHeaders, respStream, runFinalizers);
          return;
        }

        // Retryable status (429 / 502 / 503 / 504): buffer small error body to inspect recoverability
        const errBody = await this.readStreamCapped(respStream, MAX_ERROR_BODY_BYTES);
        const errText = errBody.toString('utf-8');
        const retryAfterSeconds = this.parseRetryAfter(respHeaders['retry-after']);

        let isRecoverable = true;
        if (statusCode === 429) {
          const classified = ErrorClassifier.classify(
            1,
            '',
            `${errText}\nHTTP 429`,
            undefined,
            this.flattenHeaders(respHeaders)
          );
          isRecoverable = classified.isRecoverableBySwitchingVpn;
        }

        // Always record cooldown for IP-level quota exhaustion on 429
        if (statusCode === 429 && isRecoverable && currentEgressIp) {
          StandbyPool.getInstance().recordCooldown(
            currentEgressIp,
            currentConfigId,
            retryAfterSeconds,
            `HTTP 429 on Slot #${slotId}`
          );
        }

        if (!isRecoverable || attempt >= maxRetries) {
          this.sendBufferedResponse(res, statusCode, respHeaders, errBody);
          runFinalizers();
          return;
        }

        const swap = await this.performHotSwap(slotId, {
          failedEgressIp: currentEgressIp,
          failedConfigId: currentConfigId,
          retryAfterSeconds,
          failureReason: `HTTP ${statusCode} on Slot #${slotId}`
        });

        if (!swap.swapped) {
          this.sendBufferedResponse(res, statusCode, respHeaders, errBody);
          runFinalizers();
          return;
        }

        const oldIp = currentEgressIp;
        if (swap.immediateHttpPort) currentProxyPort = swap.immediateHttpPort;
        currentEgressIp = swap.newEgressIp ?? null;
        if (swap.newConfigId) currentConfigId = swap.newConfigId;
        if (swap.finalize) pendingFinalizers.push(swap.finalize);

        this.emitFailover({
          slotId,
          attempt: attempt + 1,
          maxRetries,
          oldEgressIp: oldIp,
          newEgressIp: currentEgressIp,
          statusCode,
          retryAfterSeconds,
          reason: `HTTP ${statusCode} auto-failover`,
          durationMs: Date.now() - startedAt,
          timestamp: new Date().toISOString()
        });
      }
    } finally {
      // Ensure finalizers run if response wasn't piped asynchronously
      if (res.writableEnded || res.destroyed) {
        runFinalizers();
      }
    }
  }

  private async performHotSwap(
    slotId: number,
    opts: {
      failedEgressIp?: string | null;
      failedConfigId?: number | null;
      retryAfterSeconds?: number;
      failureReason?: string;
    }
  ): Promise<HotSwapOutcome> {
    if (this.hotSwapHandlerOverride) {
      return this.hotSwapHandlerOverride(slotId, opts);
    }

    const slotManager = SlotManager.getInstance();
    const fast = await slotManager.hotSwapFromStandby(slotId, opts);
    if (fast.swapped) {
      return fast;
    }

    // Fallback when Hot Standby Pool is empty: rotate slot synchronously
    const rotated = await ConnectionOrchestrator.getInstance().rotateSlot(slotId);
    if (rotated.success && rotated.slot) {
      return {
        swapped: true,
        immediateHttpPort: rotated.slot.httpPort,
        immediateSocksPort: rotated.slot.socksPort,
        newEgressIp: rotated.slot.egressIp,
        newConfigId: rotated.slot.config?.id
      };
    }

    return { swapped: false };
  }

  private sendUpstreamRequest(
    targetUrl: URL,
    method: string,
    headers: Record<string, string | string[]>,
    body: Buffer,
    proxyHttpPort: number | undefined,
    attempt: number
  ): Promise<UpstreamAttemptResult | UpstreamAttemptError> {
    // Pass attempt header only when using a local HTTP test upstream (no TLS)
    const isHttps = targetUrl.protocol === 'https:';
    if (!isHttps) {
      return new Promise((resolve) => {
        const reqHeaders: Record<string, string | string[]> = {
          ...headers,
          'x-ocr-attempt': String(attempt)
        };
        const req = http.request(
          {
            hostname: targetUrl.hostname,
            port: targetUrl.port || 80,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method,
            headers: reqHeaders,
            timeout: 30000
          },
          (resp) => {
            resolve({ kind: 'response', statusCode: resp.statusCode || 502, headers: resp.headers, stream: resp });
          }
        );
        req.on('timeout', () => {
          req.destroy(new Error('Upstream HTTP request timed out'));
        });
        req.on('error', (error) => {
          resolve({ kind: 'error', error });
        });
        if (body.length > 0) req.write(body);
        req.end();
      });
    }

    // HTTPS upstream via local Xray HTTP CONNECT tunnel
    if (!proxyHttpPort) {
      return Promise.resolve({
        kind: 'error',
        error: new Error('No active local proxy port available for HTTPS tunnel')
      });
    }

    return new Promise((resolve) => {
      const targetPort = parseInt(targetUrl.port || '443', 10);
      let settled = false;
      const done = (out: UpstreamAttemptResult | UpstreamAttemptError) => {
        if (!settled) {
          settled = true;
          resolve(out);
        }
      };

      const connectReq = http.request({
        hostname: '127.0.0.1',
        port: proxyHttpPort,
        method: 'CONNECT',
        path: `${targetUrl.hostname}:${targetPort}`,
        timeout: 15000
      });

      connectReq.on('connect', (connectRes, socket) => {
        if (connectRes.statusCode !== 200) {
          socket.destroy();
          done({ kind: 'error', error: new Error(`Proxy CONNECT rejected with status ${connectRes.statusCode}`) });
          return;
        }

        const tlsSocket = tls.connect({
          socket,
          servername: targetUrl.hostname
        });

        const agent = new https.Agent({ keepAlive: false });
        (agent as any).createConnection = () => tlsSocket;

        const upstreamReq = https.request(
          {
            hostname: targetUrl.hostname,
            port: targetPort,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method,
            headers,
            agent,
            timeout: 120000
          },
          (resp) => {
            done({
              kind: 'response',
              statusCode: resp.statusCode || 502,
              headers: resp.headers,
              stream: resp,
              cleanup: () => {
                try {
                  agent.destroy();
                } catch {}
              }
            });
          }
        );

        upstreamReq.on('timeout', () => {
          upstreamReq.destroy(new Error('Upstream HTTPS request timed out'));
        });
        upstreamReq.on('error', (error) => {
          try {
            tlsSocket.destroy();
          } catch {}
          done({ kind: 'error', error });
        });

        if (body.length > 0) upstreamReq.write(body);
        upstreamReq.end();
      });

      connectReq.on('timeout', () => {
        connectReq.destroy(new Error('Proxy CONNECT timed out'));
      });
      connectReq.on('error', (error) => {
        done({ kind: 'error', error });
      });
      connectReq.end();
    });
  }

  private pipeResponse(
    res: Response,
    statusCode: number,
    headers: http.IncomingHttpHeaders,
    stream: http.IncomingMessage,
    onDone: () => void
  ): void {
    res.status(statusCode);
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) continue;
      if (k.toLowerCase() === 'transfer-encoding') continue;
      if (k.toLowerCase() === 'connection') continue;
      res.setHeader(k, v);
    }
    res.flushHeaders?.();
    stream.on('end', onDone);
    stream.on('error', () => {
      try {
        res.end();
      } catch {}
      onDone();
    });
    stream.pipe(res);
  }

  private sendBufferedResponse(
    res: Response,
    statusCode: number,
    headers: http.IncomingHttpHeaders,
    body: Buffer
  ): void {
    res.status(statusCode);
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'content-length') continue;
      res.setHeader(k, v);
    }
    res.setHeader('content-length', String(body.length));
    res.end(body);
  }

  private readRequestBody(req: Request, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          reject(new Error(`Request body exceeded ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  private readStreamCapped(stream: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let total = 0;
      stream.on('data', (chunk: Buffer) => {
        if (total < maxBytes) {
          const remaining = maxBytes - total;
          chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
          total += Math.min(chunk.length, remaining);
        }
      });
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', () => resolve(Buffer.concat(chunks)));
    });
  }

  private parseRetryAfter(header: string | string[] | undefined): number | undefined {
    if (!header) return undefined;
    const raw = Array.isArray(header) ? header[0] : header;
    const asInt = parseInt(raw, 10);
    if (Number.isFinite(asInt) && asInt > 0) return asInt;
    const asDate = Date.parse(raw);
    if (Number.isFinite(asDate)) {
      const diff = Math.round((asDate - Date.now()) / 1000);
      return diff > 0 ? diff : undefined;
    }
    return undefined;
  }

  private flattenHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (!v) continue;
      out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
    }
    return out;
  }

  private emitFailover(evt: GatewayFailoverEvent): void {
    try {
      this.emit('failover', evt);
    } catch {}
  }
}

export function createFailoverGatewayRouter(): Router {
  const router = Router();
  const gateway = FailoverGateway.getInstance();

  router.all(/^\/slot\/(\d+)(\/.*)$/, (req: Request, res: Response) => {
    const match = /^\/slot\/(\d+)(\/.*)$/.exec(req.path);
    if (!match) {
      res.status(400).json({ error: 'Invalid gateway path. Expected /gateway/slot/:slotId/*' });
      return;
    }
    const slotId = parseInt(match[1], 10);
    const upstreamPath = match[2];
    if (!Number.isInteger(slotId) || slotId < 1) {
      res.status(400).json({ error: 'Invalid slotId' });
      return;
    }
    gateway.handleRequest(req, res, slotId, upstreamPath).catch((err) => {
      if (!res.headersSent) {
        res.status(502).json({ error: { message: err?.message || 'Gateway error' } });
      }
    });
  });

  return router;
}
