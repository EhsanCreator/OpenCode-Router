import { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { db, getSetting } from '../db/database';
import { XrayConfigBuilder } from './xray-config-builder';
import { EphemeralTunnelProber } from './ephemeral-prober';
import { CandidateRanker, RankedConfigRow } from '../tester/candidate-ranker';
import { LatencyTester, ProxyTestResult } from '../tester/latency-tester';
import { safeWriteSensitiveFile, ensureSecureDirectory } from '../security/file-guard';
import { Platform, ProcessOwnershipRecord } from '../platform/platform';
import type { SlotConfigRow } from './slot-manager';

export const STANDBY_PORT_MIN = 11700;
export const STANDBY_PORT_MAX = 11749;

export interface IpCooldownInfo {
  egressIp: string;
  configId: number | null;
  reason: string | null;
  retryAfterSeconds: number | null;
  resetAtUtc: string;
  resetStatus: 'confirmed' | 'estimated';
  remainingSeconds: number;
  createdAt: string;
}

export interface StandbyNodeInfo {
  id: string;
  configId: number;
  protocol: string;
  address: string;
  port: number;
  remark: string;
  socksPort: number;
  httpPort: number;
  egressIp: string | null;
  latencyMs: number | null;
  pid: number | null;
  readyAt: string;
}

export interface ClaimedStandby {
  id: string;
  socksPort: number;
  httpPort: number;
  egressIp: string | null;
  latencyMs: number | null;
  configRow: SlotConfigRow;
  terminate: () => Promise<void>;
}

interface InternalStandbyEntry {
  id: string;
  childProcess: ChildProcess;
  ownershipRecord: ProcessOwnershipRecord | null;
  configPath: string;
  logPath: string;
  socksPort: number;
  httpPort: number;
  egressIp: string | null;
  latencyMs: number | null;
  configRow: SlotConfigRow;
  readyAt: string;
}

export class StandbyPool extends EventEmitter {
  private static instance: StandbyPool | null = null;
  private entries: Map<string, InternalStandbyEntry> = new Map();
  private binPath: string;
  private configsDir: string;
  private logsDir: string;
  private replenishing: boolean = false;
  private getActiveEgressIpsFn?: () => Set<string>;
  private getActiveConfigIdsFn?: () => Set<number>;

  private constructor() {
    super();
    const paths = Platform.getPaths();
    this.binPath = Platform.resolveXrayBinary();
    this.configsDir = paths.configsDir;
    this.logsDir = paths.logsDir;
    ensureSecureDirectory(paths.dataDir);
    ensureSecureDirectory(paths.configsDir);
    ensureSecureDirectory(paths.logsDir);
  }

  public static getInstance(): StandbyPool {
    if (!this.instance) {
      this.instance = new StandbyPool();
    }
    return this.instance;
  }

  /**
   * Register callbacks so StandbyPool can avoid duplicating active slot IPs/configs without circular imports.
   */
  public bindSlotInspector(
    getActiveEgressIps: () => Set<string>,
    getActiveConfigIds: () => Set<number>
  ): void {
    this.getActiveEgressIpsFn = getActiveEgressIps;
    this.getActiveConfigIdsFn = getActiveConfigIds;
  }

  // =========================================================================
  // IP Cooldown & Estimated Reset Timer Management
  // =========================================================================

  public recordCooldown(
    egressIp: string,
    configId?: number | null,
    retryAfterSeconds?: number,
    reason?: string
  ): IpCooldownInfo {
    const cleanIp = egressIp.trim();
    const defaultMinutes = Math.max(1, parseInt(getSetting('default_cooldown_minutes', '1440'), 10) || 1440);
    const hasConfirmedRetry = typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0;
    const ttlSeconds = hasConfirmedRetry ? Math.round(retryAfterSeconds!) : defaultMinutes * 60;
    const resetStatus: 'confirmed' | 'estimated' = hasConfirmedRetry ? 'confirmed' : 'estimated';
    const resetAtUtc = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    const cleanReason = (reason || (hasConfirmedRetry ? 'Quota exhausted (Retry-After)' : 'Quota exhausted (24h cooldown)')).slice(0, 240);

    db.prepare(`
      INSERT INTO ip_cooldowns (egress_ip, config_id, reason, retry_after_seconds, reset_at_utc, reset_status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(egress_ip) DO UPDATE SET
        config_id = excluded.config_id,
        reason = excluded.reason,
        retry_after_seconds = excluded.retry_after_seconds,
        reset_at_utc = excluded.reset_at_utc,
        reset_status = excluded.reset_status,
        created_at = datetime('now')
    `).run(cleanIp, configId ?? null, cleanReason, hasConfirmedRetry ? ttlSeconds : null, resetAtUtc, resetStatus);

    if (configId !== undefined && configId !== null) {
      db.prepare(`
        UPDATE configs
        SET quota_cooldown_until = ?, last_status = 'rate_limited'
        WHERE id = ?
      `).run(resetAtUtc, configId);
    }

    this.emitCooldownsChanged();

    return {
      egressIp: cleanIp,
      configId: configId ?? null,
      reason: cleanReason,
      retryAfterSeconds: hasConfirmedRetry ? ttlSeconds : null,
      resetAtUtc,
      resetStatus,
      remainingSeconds: ttlSeconds,
      createdAt: new Date().toISOString()
    };
  }

  /**
   * Persist a 24h (or Retry-After) quota cooldown directly on a config row and,
   * when egressIp is known, also record the corresponding IP cooldown entry.
   */
  public recordConfigCooldown(
    configId: number,
    egressIp?: string | null,
    retryAfterSeconds?: number,
    reason?: string
  ): { resetAtUtc: string; resetStatus: 'confirmed' | 'estimated'; ttlSeconds: number } {
    if (egressIp && egressIp.trim().length > 0) {
      const info = this.recordCooldown(egressIp, configId, retryAfterSeconds, reason);
      return { resetAtUtc: info.resetAtUtc, resetStatus: info.resetStatus, ttlSeconds: info.remainingSeconds };
    }

    const defaultMinutes = Math.max(1, parseInt(getSetting('default_cooldown_minutes', '1440'), 10) || 1440);
    const hasConfirmedRetry = typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0;
    const ttlSeconds = hasConfirmedRetry ? Math.round(retryAfterSeconds!) : defaultMinutes * 60;
    const resetStatus: 'confirmed' | 'estimated' = hasConfirmedRetry ? 'confirmed' : 'estimated';
    const resetAtUtc = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    db.prepare(`
      UPDATE configs
      SET quota_cooldown_until = ?, last_status = 'rate_limited'
      WHERE id = ?
    `).run(resetAtUtc, configId);

    this.emitCooldownsChanged();
    return { resetAtUtc, resetStatus, ttlSeconds };
  }

  public pruneExpiredCooldowns(): number {
    const nowIso = new Date().toISOString();
    const ipInfo = db.prepare('DELETE FROM ip_cooldowns WHERE reset_at_utc <= ?').run(nowIso);
    const cfgInfo = db.prepare('UPDATE configs SET quota_cooldown_until = NULL WHERE quota_cooldown_until IS NOT NULL AND quota_cooldown_until <= ?').run(nowIso);
    return ipInfo.changes + cfgInfo.changes;
  }

  public listActiveCooldowns(): IpCooldownInfo[] {
    this.pruneExpiredCooldowns();
    const rows = db.prepare(`
      SELECT egress_ip, config_id, reason, retry_after_seconds, reset_at_utc, reset_status, created_at
      FROM ip_cooldowns
      ORDER BY reset_at_utc ASC
    `).all() as any[];

    const nowMs = Date.now();
    return rows.map((r) => {
      const resetMs = Date.parse(r.reset_at_utc);
      const remainingSeconds = Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - nowMs) / 1000)) : 0;
      return {
        egressIp: r.egress_ip,
        configId: r.config_id ?? null,
        reason: r.reason ?? null,
        retryAfterSeconds: r.retry_after_seconds ?? null,
        resetAtUtc: r.reset_at_utc,
        resetStatus: r.reset_status === 'confirmed' ? 'confirmed' : 'estimated',
        remainingSeconds,
        createdAt: r.created_at
      };
    });
  }

  public getCooledDownIps(): Set<string> {
    const set = new Set<string>();
    for (const c of this.listActiveCooldowns()) {
      set.add(c.egressIp);
    }
    return set;
  }

  public isIpCooledDown(egressIp: string): boolean {
    if (!egressIp) return false;
    this.pruneExpiredCooldowns();
    const row = db.prepare('SELECT 1 FROM ip_cooldowns WHERE egress_ip = ?').get(egressIp.trim());
    return Boolean(row);
  }

  public clearCooldown(egressIp: string): boolean {
    const cleanIp = egressIp.trim();
    db.prepare(`
      UPDATE configs SET quota_cooldown_until = NULL
      WHERE id IN (SELECT config_id FROM ip_cooldowns WHERE egress_ip = ? AND config_id IS NOT NULL)
    `).run(cleanIp);
    const info = db.prepare('DELETE FROM ip_cooldowns WHERE egress_ip = ?').run(cleanIp);
    if (info.changes > 0) {
      this.emitCooldownsChanged();
      return true;
    }
    return false;
  }

  // =========================================================================
  // Hot Standby Pool Lifecycle
  // =========================================================================

  public getTargetPoolSize(): number {
    const val = parseInt(getSetting('standby_pool_size', '2'), 10);
    if (!Number.isFinite(val)) return 2;
    return Math.max(0, Math.min(5, val));
  }

  public isReplenishing(): boolean {
    return this.replenishing;
  }

  public listStandby(): StandbyNodeInfo[] {
    this.pruneDeadEntries();
    return Array.from(this.entries.values())
      .sort((a, b) => (a.latencyMs || 99999) - (b.latencyMs || 99999))
      .map((e) => ({
        id: e.id,
        configId: e.configRow.id,
        protocol: e.configRow.protocol,
        address: e.configRow.address,
        port: e.configRow.port,
        remark: e.configRow.remark,
        socksPort: e.socksPort,
        httpPort: e.httpPort,
        egressIp: e.egressIp,
        latencyMs: e.latencyMs,
        pid: e.childProcess.pid ?? null,
        readyAt: e.readyAt
      }));
  }

  private pruneDeadEntries(): void {
    let changed = false;
    for (const [id, entry] of this.entries) {
      const alive = entry.childProcess.pid ? Platform.isProcessAlive(entry.childProcess.pid) : false;
      const cooled = entry.egressIp ? this.isIpCooledDown(entry.egressIp) : false;
      if (!alive || cooled) {
        this.entries.delete(id);
        this.terminateEntry(entry).catch(() => {});
        changed = true;
      }
    }
    if (changed) {
      this.emitStandbyChanged();
    }
  }

  private allocatePortPair(): { socksPort: number; httpPort: number } | null {
    const used = new Set<number>();
    for (const e of this.entries.values()) {
      used.add(e.socksPort);
      used.add(e.httpPort);
    }
    for (let p = STANDBY_PORT_MIN; p + 1 <= STANDBY_PORT_MAX; p += 2) {
      if (!used.has(p) && !used.has(p + 1)) {
        return { socksPort: p, httpPort: p + 1 };
      }
    }
    return null;
  }

  /**
   * Replenish the shared Hot Standby Pool up to `standby_pool_size` with verified distinct-IP Xray instances.
   */
  public async replenish(): Promise<number> {
    if (this.replenishing) return 0;
    this.pruneDeadEntries();

    const targetSize = this.getTargetPoolSize();
    const needed = targetSize - this.entries.size;
    if (needed <= 0) return 0;

    this.replenishing = true;
    let added = 0;

    try {
      const excludedIps = new Set<string>([
        ...this.getCooledDownIps(),
        ...(this.getActiveEgressIpsFn ? this.getActiveEgressIpsFn() : [])
      ]);
      const excludedConfigIds = new Set<number>(
        this.getActiveConfigIdsFn ? this.getActiveConfigIdsFn() : []
      );
      for (const e of this.entries.values()) {
        excludedConfigIds.add(e.configRow.id);
        if (e.egressIp) excludedIps.add(e.egressIp);
      }

      const candidates = CandidateRanker.getRankedCandidates(80).filter((c) => !excludedConfigIds.has(c.id));
      if (candidates.length === 0) return 0;

      const tcpPassed: Array<RankedConfigRow & { tcpLatencyMs: number }> = [];
      await LatencyTester.testRemoteTcpPool(
        candidates.slice(0, 40),
        15,
        1500,
        (candidate, tcpResult) => {
          if (tcpResult.reachable) {
            tcpPassed.push({ ...candidate, tcpLatencyMs: tcpResult.latencyMs });
          }
        }
      );

      tcpPassed.sort((a, b) => a.tcpLatencyMs - b.tcpLatencyMs);
      if (tcpPassed.length === 0) return 0;

      const healthy: Array<RankedConfigRow & { proxyResult: ProxyTestResult }> = [];
      await EphemeralTunnelProber.testTunnelPool(
        tcpPassed.slice(0, 15),
        4,
        3000,
        (candidate, proxyResult) => {
          if (proxyResult.success) {
            const ip = proxyResult.egressIp?.trim();
            if (!ip || !excludedIps.has(ip)) {
              healthy.push({ ...candidate, proxyResult });
            }
          }
        }
      );

      healthy.sort((a, b) => (a.proxyResult.latencyMs || 99999) - (b.proxyResult.latencyMs || 99999));

      for (const candidate of healthy) {
        if (this.entries.size >= targetSize) break;
        const ip = candidate.proxyResult.egressIp?.trim() || null;
        if (ip && excludedIps.has(ip)) continue;

        const ports = this.allocatePortPair();
        if (!ports) break;

        const entry = await this.startStandbyProcess(candidate, ports.socksPort, ports.httpPort, ip, candidate.proxyResult.latencyMs);
        if (entry) {
          this.entries.set(entry.id, entry);
          if (ip) excludedIps.add(ip);
          excludedConfigIds.add(candidate.id);
          added++;
          this.emitStandbyChanged();
        }
      }
      return added;
    } finally {
      this.replenishing = false;
    }
  }

  private async startStandbyProcess(
    configRow: SlotConfigRow,
    socksPort: number,
    httpPort: number,
    egressIp: string | null,
    latencyMs: number | null
  ): Promise<InternalStandbyEntry | null> {
    const id = crypto.randomUUID().slice(0, 8);
    const configPath = path.join(this.configsDir, `standby-xray-${id}.json`);
    const logPath = path.join(this.logsDir, `xray-standby-${id}.log`);

    let details: Record<string, any> = {};
    try {
      details = JSON.parse(configRow.details_json);
    } catch {}

    const xrayConfig = XrayConfigBuilder.buildClientConfig(
      {
        protocol: configRow.protocol,
        address: configRow.address,
        port: configRow.port,
        security: configRow.security,
        network: configRow.network,
        details
      },
      socksPort,
      httpPort
    );

    safeWriteSensitiveFile(configPath, JSON.stringify(xrayConfig, null, 2));

    const logFd = fs.openSync(logPath, 'a', 0o600);
    try {
      fs.fchmodSync(logFd, 0o600);
    } catch {}

    return new Promise<InternalStandbyEntry | null>((resolve) => {
      const child = Platform.safeSpawn(this.binPath, ['run', '-c', configPath], {
        stdio: ['ignore', logFd, logFd],
        detached: true,
        windowsHide: true
      });
      child.unref();

      const ownershipRecord: ProcessOwnershipRecord | null = child.pid
        ? {
            pid: child.pid,
            ownerId: crypto.randomUUID(),
            executablePath: path.resolve(this.binPath),
            configPath: path.resolve(configPath),
            commandLinePattern: path.basename(configPath),
            startedAt: Date.now()
          }
        : null;

      let exited = false;
      let done = false;

      child.on('error', () => {
        exited = true;
        try { fs.closeSync(logFd); } catch {}
        try { if (fs.existsSync(configPath)) fs.unlinkSync(configPath); } catch {}
        if (!done) {
          done = true;
          resolve(null);
        }
      });

      child.on('exit', () => {
        exited = true;
        try { fs.closeSync(logFd); } catch {}
        this.entries.delete(id);
      });

      const startedAt = Date.now();
      const checkReady = async () => {
        if (exited) {
          if (!done) {
            done = true;
            resolve(null);
          }
          return;
        }
        const httpOk = await this.probePort('127.0.0.1', httpPort, 150);
        const socksOk = await this.probePort('127.0.0.1', socksPort, 150);
        if (httpOk && socksOk) {
          if (!done) {
            done = true;
            resolve({
              id,
              childProcess: child,
              ownershipRecord,
              configPath,
              logPath,
              socksPort,
              httpPort,
              egressIp,
              latencyMs,
              configRow,
              readyAt: new Date().toISOString()
            });
          }
          return;
        }
        if (Date.now() - startedAt > 2500) {
          if (child.pid) {
            await Platform.terminateProcess(child.pid, {
              ownershipRecord: ownershipRecord || undefined,
              expectedNames: ['xray']
            });
          }
          try { if (fs.existsSync(configPath)) fs.unlinkSync(configPath); } catch {}
          if (!done) {
            done = true;
            resolve(null);
          }
          return;
        }
        setTimeout(checkReady, 80);
      };

      setTimeout(checkReady, 80);
    });
  }

  /**
   * Claim the lowest-latency pre-warmed standby node immediately (<10ms).
   * Automatically triggers background replenishment for the next failover.
   */
  public claimStandby(excludeEgressIps?: Set<string>): ClaimedStandby | null {
    this.pruneDeadEntries();
    const cooled = this.getCooledDownIps();

    const candidates = Array.from(this.entries.values())
      .filter((e) => {
        if (e.egressIp && (cooled.has(e.egressIp) || excludeEgressIps?.has(e.egressIp))) {
          return false;
        }
        return true;
      })
      .sort((a, b) => (a.latencyMs || 99999) - (b.latencyMs || 99999));

    if (candidates.length === 0) return null;

    const chosen = candidates[0];
    this.entries.delete(chosen.id);
    this.emitStandbyChanged();

    // Replenish asynchronously without blocking the hot-swap caller
    this.replenish().catch(() => {});

    return {
      id: chosen.id,
      socksPort: chosen.socksPort,
      httpPort: chosen.httpPort,
      egressIp: chosen.egressIp,
      latencyMs: chosen.latencyMs,
      configRow: chosen.configRow,
      terminate: () => this.terminateEntry(chosen)
    };
  }

  public async stopAll(): Promise<void> {
    const all = Array.from(this.entries.values());
    this.entries.clear();
    await Promise.all(all.map((e) => this.terminateEntry(e)));
    this.emitStandbyChanged();
  }

  private async terminateEntry(entry: InternalStandbyEntry): Promise<void> {
    if (entry.childProcess.pid) {
      await Platform.terminateProcess(entry.childProcess.pid, {
        ownershipRecord: entry.ownershipRecord || undefined,
        expectedNames: ['xray']
      });
    }
    try {
      if (fs.existsSync(entry.configPath)) fs.unlinkSync(entry.configPath);
    } catch {}
  }

  private probePort(host: string, port: number, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('timeout', () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
      socket.connect(port, host);
    });
  }

  private emitStandbyChanged(): void {
    try {
      this.emit('standby_changed', this.listStandby());
    } catch {}
  }

  private emitCooldownsChanged(): void {
    try {
      this.emit('cooldowns_changed', this.listActiveCooldowns());
    } catch {}
  }
}
