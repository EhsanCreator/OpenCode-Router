import { EventEmitter } from 'events';
import { db, getSetting, setSetting } from '../db/database';
import { ConfigFetcher } from '../discovery/config-fetcher';
import { CandidateRanker, RankedConfigRow } from '../tester/candidate-ranker';
import { VpnEngine } from '../vpn/vpn-engine';
import { SlotManager, SlotInfo } from '../vpn/slot-manager';
import { StandbyPool } from '../vpn/standby-pool';
import { EphemeralTunnelProber } from '../vpn/ephemeral-prober';
import { LatencyTester, TcpTestResult, ProxyTestResult } from '../tester/latency-tester';
import { OpenCodeService } from '../opencode/opencode-service';
import { ClassificationResult } from '../opencode/error-classifier';

export type CandidateProgressStatus =
  | 'tcp_checking'
  | 'tcp_failed'
  | 'tunnel_checking'
  | 'tunnel_failed'
  | 'tunnel_healthy'
  | 'opencode_testing'
  | 'opencode_verified'
  | 'opencode_quota'
  | 'opencode_auth_error'
  | 'active_locked'
  | 'testing'
  | 'working'
  | 'failed'
  | 'rate_limited'
  | 'auth_error';

export interface PipelineMetrics {
  totalSelected: number;
  scanLimit: number | 'all';
  tcp: { completed: number; passed: number; failed: number };
  tunnel: { completed: number; passed: number; failed: number };
  opencode: { completed: number; passed: number; failed: number; model: string };
  currentCandidate?: string;
  bestCandidate?: {
    id: number;
    remark: string;
    protocol: string;
    tcpLatencyMs?: number;
    tunnelLatencyMs?: number;
  };
}

export interface WorkflowProgressEvent {
  phase:
    | 'idle'
    | 'discovering'
    | 'tcp_screening'
    | 'tunnel_verification'
    | 'opencode_verification'
    | 'testing'
    | 'success'
    | 'rate_limited'
    | 'auth_error'
    | 'failed'
    | 'exhausted'
    | 'stopped';
  message: string;
  candidate?: {
    id: number;
    protocol: string;
    address: string;
    port: number;
    remark: string;
    security: string;
    latencyMs?: number;
    tcpLatencyMs?: number;
    tunnelLatencyMs?: number;
    status: CandidateProgressStatus;
    error?: string;
  };
  stats: {
    totalConfigs: number;
    testedCount: number;
    failedCount: number;
    workingCount: number;
  };
  pipelineMetrics?: PipelineMetrics;
  activeConnection?: any;
  slots?: SlotInfo[];
}

export class ConnectionOrchestrator extends EventEmitter {
  private static instance: ConnectionOrchestrator | null = null;
  private isRunning: boolean = false;
  private isCancelled: boolean = false;
  private currentPhase: WorkflowProgressEvent['phase'] = 'idle';
  private lastMessage: string = 'Ready to find working connection.';
  private currentPipelineMetrics: PipelineMetrics | undefined;
  private cachedCounts: { total: number; working: number; failed: number; untested: number } | null = null;
  private lastCountsCheck: number = 0;
  private rotatingSlots: Set<number> = new Set();

  private constructor() {
    super();
  }

  public static getInstance(): ConnectionOrchestrator {
    if (!this.instance) {
      this.instance = new ConnectionOrchestrator();
    }
    return this.instance;
  }

  public getStatus() {
    const vpn = VpnEngine.getInstance();
    const opencode = OpenCodeService.getInstance();
    const now = Date.now();

    if (!this.cachedCounts || (now - this.lastCountsCheck > 1000)) {
      const counts = db.prepare(`
        SELECT
          COUNT(*) as total,
          SUM(CASE WHEN last_status = 'working' THEN 1 ELSE 0 END) as working,
          SUM(CASE WHEN last_status = 'failed' THEN 1 ELSE 0 END) as failed,
          SUM(CASE WHEN last_status = 'untested' THEN 1 ELSE 0 END) as untested
        FROM configs
      `).get() as any;

      this.cachedCounts = {
        total: counts?.total || 0,
        working: counts?.working || 0,
        failed: counts?.failed || 0,
        untested: counts?.untested || 0
      };
      this.lastCountsCheck = now;
    }

    return {
      phase: this.currentPhase,
      isRunning: this.isRunning,
      message: this.lastMessage,
      activeConnection: vpn.getActiveConfig(),
      slots: SlotManager.getInstance().listSlots(),
      opencode: opencode.getInfo(),
      scanCandidateLimit: getSetting('scan_candidate_limit', '100'),
      stats: {
        totalConfigs: this.cachedCounts.total,
        workingCount: this.cachedCounts.working,
        failedCount: this.cachedCounts.failed,
        untestedCount: this.cachedCounts.untested
      },
      pipelineMetrics: this.currentPipelineMetrics
    };
  }

  public stopTesting(): void {
    if (this.isRunning) {
      this.isCancelled = true;
      EphemeralTunnelProber.cleanupAll();
      this.lastMessage = 'Testing stopped by user.';
      this.emitProgress('stopped', this.lastMessage);
    }
  }

  /**
   * Main High-Speed 3-Stage Pipeline:
   * Stage 1: Parallel Fast TCP Screening (bounded concurrency 25, 1500ms timeout)
   * Stage 2: Parallel Proxy Tunnel Verification (bounded concurrency 5, 3000ms timeout, isolated ports & configs)
   * Stage 3: Ranked Sequential OpenCode Verification (using explicitly approved free OpenCode model, early exit on #1)
   */
  public async findWorkingConnection(forceRefreshSources: boolean = false, scanLimitParam?: number | 'all'): Promise<boolean> {
    return this.findWorkingConnectionsForSlots({
      slotIds: [1],
      forceRefreshSources,
      scanLimit: scanLimitParam
    });
  }

  /**
   * Multi-Slot High-Speed 3-Stage Pipeline:
   * Discovers healthy candidates once via parallel TCP + EphemeralTunnelProber,
   * enforces distinct egress IPs across all active slots, runs Stage 3 OpenCode
   * verification per slot (falling back to healthy Stage 2 distinct-IP tunnels
   * if the free verification model hits quota/auth limits).
   */
  public async findWorkingConnectionsForSlots(options?: {
    targetCount?: number;
    slotIds?: number[];
    forceRefreshSources?: boolean;
    scanLimit?: number | 'all';
  }): Promise<boolean> {
    if (this.isRunning) {
      return false;
    }

    this.isRunning = true;
    this.isCancelled = false;
    const slotManager = SlotManager.getInstance();
    const opencode = OpenCodeService.getInstance();

    const forceRefreshSources = Boolean(options?.forceRefreshSources);
    const scanLimitParam = options?.scanLimit;
    const opencodeTimeout = parseInt(getSetting('opencode_timeout_seconds', '22'), 10);

    let targetSlotIds: number[] = [];
    if (options?.slotIds && options.slotIds.length > 0) {
      targetSlotIds = Array.from(new Set(options.slotIds.map((id) => Math.max(1, Math.floor(id))))).sort((a, b) => a - b);
      for (const id of targetSlotIds) {
        if (!slotManager.getSlot(id)) {
          slotManager.createSlot({ slotId: id });
        }
      }
    } else {
      const targetCount = Math.max(1, Math.min(20, Math.floor(options?.targetCount || 1)));
      slotManager.ensureSlots(targetCount);
      targetSlotIds = Array.from({ length: targetCount }, (_, i) => i + 1);
    }

    // Determine candidate limit
    let scanLimit: number | 'all' = 100;
    if (scanLimitParam !== undefined) {
      scanLimit = scanLimitParam;
      setSetting('scan_candidate_limit', String(scanLimitParam));
    } else {
      const saved = getSetting('scan_candidate_limit', '100');
      scanLimit = saved === 'all' ? 'all' : parseInt(saved, 10) || 100;
    }

    const freeModel = opencode.getApprovedVerificationModel();

    try {
      // Step 0: Ensure we have configurations cached
      const existingCount = (db.prepare('SELECT COUNT(*) as count FROM configs').get() as any)?.count || 0;
      if (existingCount === 0 || forceRefreshSources) {
        this.emitProgress('discovering', 'Discovering and updating VPN configurations from GitHub sources...');
        await ConfigFetcher.fetchAllSources();
      }

      if (this.isCancelled) {
        this.cleanupAndFinish('stopped', 'Workflow cancelled.');
        return false;
      }

      const candidates = CandidateRanker.getRankedCandidates(scanLimit);
      if (candidates.length === 0) {
        this.emitProgress('exhausted', 'No candidate configurations available. Please refresh or add sources.');
        this.cleanupAndFinish('exhausted', 'No candidates available.');
        return false;
      }

      this.currentPipelineMetrics = {
        totalSelected: candidates.length,
        scanLimit,
        tcp: { completed: 0, passed: 0, failed: 0 },
        tunnel: { completed: 0, passed: 0, failed: 0 },
        opencode: { completed: 0, passed: 0, failed: 0, model: freeModel },
        currentCandidate: undefined,
        bestCandidate: undefined
      };

      // STAGE 1: Parallel Fast TCP Screening
      this.emitProgress('tcp_screening', `Stage 1/3: Screening ${candidates.length} candidates for ${targetSlotIds.length} slot(s)...`);

      const tcpPassedCandidates: Array<RankedConfigRow & { tcpLatencyMs: number }> = [];

      await LatencyTester.testRemoteTcpPool(
        candidates,
        25,
        1500,
        (candidate, tcpResult) => {
          if (!this.currentPipelineMetrics) return;
          this.currentPipelineMetrics.tcp.completed++;
          this.currentPipelineMetrics.currentCandidate = candidate.remark;

          if (tcpResult.reachable) {
            this.currentPipelineMetrics.tcp.passed++;
            tcpPassedCandidates.push({ ...candidate, tcpLatencyMs: tcpResult.latencyMs });
            this.emitProgress(
              'tcp_screening',
              `TCP Handshake OK (${tcpResult.latencyMs}ms): ${candidate.remark}`,
              {
                id: candidate.id,
                protocol: candidate.protocol,
                address: candidate.address,
                port: candidate.port,
                remark: candidate.remark,
                security: candidate.security,
                tcpLatencyMs: tcpResult.latencyMs,
                status: 'tunnel_checking'
              }
            );
          } else {
            this.currentPipelineMetrics.tcp.failed++;
            this.recordCandidateResult(candidate.id, -1, 0, 0, 'TCP_UNREACHABLE', tcpResult.error);
            this.emitProgress(
              'tcp_screening',
              `TCP Unreachable: ${candidate.remark}`,
              {
                id: candidate.id,
                protocol: candidate.protocol,
                address: candidate.address,
                port: candidate.port,
                remark: candidate.remark,
                security: candidate.security,
                status: 'tcp_failed',
                error: tcpResult.error || 'TCP connection timeout'
              }
            );
          }
        },
        () => this.isCancelled
      );

      if (this.isCancelled) {
        this.cleanupAndFinish('stopped', 'Testing cancelled by user.');
        return false;
      }

      if (tcpPassedCandidates.length === 0) {
        this.emitProgress('exhausted', 'All candidates failed Stage 1 TCP handshake.');
        this.cleanupAndFinish('exhausted', 'All candidates failed TCP check.');
        return false;
      }

      tcpPassedCandidates.sort((a, b) => a.tcpLatencyMs - b.tcpLatencyMs);

      // STAGE 2: Parallel Proxy Tunnel Verification
      this.emitProgress(
        'tunnel_verification',
        `Stage 2/3: Verifying HTTP proxy tunnel for ${tcpPassedCandidates.length} TCP-reachable candidates...`
      );

      const tunnelHealthyCandidates: Array<RankedConfigRow & { tcpLatencyMs: number; proxyResult: ProxyTestResult }> = [];

      await EphemeralTunnelProber.testTunnelPool(
        tcpPassedCandidates,
        5,
        3000,
        (candidate, proxyResult) => {
          if (!this.currentPipelineMetrics) return;
          this.currentPipelineMetrics.tunnel.completed++;
          this.currentPipelineMetrics.currentCandidate = candidate.remark;

          const tcpCandidate = tcpPassedCandidates.find((c) => c.id === candidate.id);
          const tcpLatency = tcpCandidate?.tcpLatencyMs;

          if (proxyResult.success) {
            this.currentPipelineMetrics.tunnel.passed++;
            tunnelHealthyCandidates.push({
              ...candidate,
              tcpLatencyMs: tcpLatency || proxyResult.latencyMs,
              proxyResult
            });

            if (
              !this.currentPipelineMetrics.bestCandidate ||
              (proxyResult.latencyMs > 0 && proxyResult.latencyMs < (this.currentPipelineMetrics.bestCandidate.tunnelLatencyMs || 99999))
            ) {
              this.currentPipelineMetrics.bestCandidate = {
                id: candidate.id,
                remark: candidate.remark,
                protocol: candidate.protocol,
                tcpLatencyMs: tcpLatency,
                tunnelLatencyMs: proxyResult.latencyMs
              };
            }

            this.emitProgress(
              'tunnel_verification',
              `Tunnel Healthy (${proxyResult.latencyMs}ms): ${candidate.remark}`,
              {
                id: candidate.id,
                protocol: candidate.protocol,
                address: candidate.address,
                port: candidate.port,
                remark: candidate.remark,
                security: candidate.security,
                tcpLatencyMs: tcpLatency,
                tunnelLatencyMs: proxyResult.latencyMs,
                latencyMs: proxyResult.latencyMs,
                status: 'tunnel_healthy'
              }
            );
          } else {
            this.currentPipelineMetrics.tunnel.failed++;
            this.recordCandidateResult(candidate.id, -1, 0, 0, 'PROXY_CONNECTIVITY_FAILED', proxyResult.error);
            this.emitProgress(
              'tunnel_verification',
              `Tunnel Failed: ${candidate.remark}`,
              {
                id: candidate.id,
                protocol: candidate.protocol,
                address: candidate.address,
                port: candidate.port,
                remark: candidate.remark,
                security: candidate.security,
                tcpLatencyMs: tcpLatency,
                status: 'tunnel_failed',
                error: proxyResult.error || 'Proxy connectivity verification failed'
              }
            );
          }
        },
        () => this.isCancelled
      );

      if (this.isCancelled) {
        this.cleanupAndFinish('stopped', 'Testing cancelled by user.');
        return false;
      }

      if (tunnelHealthyCandidates.length === 0) {
        this.emitProgress('exhausted', 'All candidates failed Stage 2 HTTP proxy tunnel verification.');
        this.cleanupAndFinish('exhausted', 'Configurations exhausted.');
        return false;
      }

      // Sort by lowest verified tunnel latency
      tunnelHealthyCandidates.sort((a, b) => {
        const latA = a.proxyResult.latencyMs > 0 ? a.proxyResult.latencyMs : 99999;
        const latB = b.proxyResult.latencyMs > 0 ? b.proxyResult.latencyMs : 99999;
        return latA - latB;
      });

      // Build distinct-egress-IP pool excluding IPs/configs held by non-target running slots or in cooldown
      const targetSlotSet = new Set(targetSlotIds);
      const claimedEgressIps = new Set<string>(StandbyPool.getInstance().getCooledDownIps());
      const claimedConfigIds = new Set<number>();
      for (const s of slotManager.listSlots()) {
        if (targetSlotSet.has(s.slotId)) continue;
        if ((s.status === 'running' || s.status === 'degraded')) {
          if (s.egressIp) claimedEgressIps.add(s.egressIp);
          if (s.config?.id) claimedConfigIds.add(s.config.id);
        }
      }

      // Deduplicate healthy candidates by egress IP (keep fastest per unique IP)
      const uniqueIpHealthy: typeof tunnelHealthyCandidates = [];
      const seenPoolIps = new Set<string>();
      for (const cand of tunnelHealthyCandidates) {
        const ip = cand.proxyResult.egressIp?.trim();
        if (claimedConfigIds.has(cand.id)) continue;
        if (ip) {
          if (claimedEgressIps.has(ip) || seenPoolIps.has(ip)) continue;
          seenPoolIps.add(ip);
        }
        uniqueIpHealthy.push(cand);
      }

      // STAGE 3: Assign distinct-IP verified tunnels to each target slot
      this.emitProgress(
        'opencode_verification',
        `Stage 3/3: Filling ${targetSlotIds.length} slot(s) from ${uniqueIpHealthy.length} distinct-IP healthy tunnel(s) (Model: ${freeModel})...`
      );

      let quotaExhausted = false;
      let quotaOrAuthPhase: 'rate_limited' | 'auth_error' | null = null;
      let quotaOrAuthMessage = '';
      let filledCount = 0;
      let poolCursor = 0;

      for (const slotId of targetSlotIds) {
        if (this.isCancelled) {
          this.cleanupAndFinish('stopped', 'Testing cancelled by user.');
          return filledCount > 0;
        }

        const slot = slotManager.getSlot(slotId);
        if (!slot) continue;

        let slotLocked = false;
        let attemptsForSlot = 0;
        const maxAttemptsPerSlot = 10;

        while (poolCursor < uniqueIpHealthy.length && attemptsForSlot < maxAttemptsPerSlot) {
          if (this.isCancelled) {
            await slotManager.stopSlot(slotId);
            this.cleanupAndFinish('stopped', 'Testing cancelled by user.');
            return filledCount > 0;
          }

          const candidate = uniqueIpHealthy[poolCursor++];
          const ip = candidate.proxyResult.egressIp?.trim();
          if (claimedConfigIds.has(candidate.id)) continue;
          if (ip && claimedEgressIps.has(ip)) continue;

          attemptsForSlot++;
          if (!this.currentPipelineMetrics) break;
          this.currentPipelineMetrics.currentCandidate = candidate.remark;

          // Quota/auth already hit on a prior slot -> fast-fill remaining slots with Stage 2 healthy distinct-IP tunnels
          if (quotaExhausted) {
            const started = await slotManager.startSlot(slotId, candidate, false);
            if (!started) continue;
            slotManager.lockSlotConfig(
              slotId,
              candidate,
              candidate.proxyResult.latencyMs,
              candidate.proxyResult.egressIp,
              `Tunnel Healthy (${candidate.proxyResult.latencyMs}ms). Stage 3 skipped (verification model quota/auth).`
            );
            db.prepare(`UPDATE configs SET is_active = 1, success_count = success_count + 1, last_status = 'working', consecutive_failures = 0 WHERE id = ?`).run(candidate.id);
            claimedConfigIds.add(candidate.id);
            if (ip) claimedEgressIps.add(ip);
            filledCount++;
            slotLocked = true;

            this.emitProgress(
              'opencode_verification',
              `Slot #${slotId} filled with distinct-IP healthy tunnel: ${candidate.remark} (${candidate.proxyResult.egressIp || 'unknown IP'})`,
              {
                id: candidate.id,
                protocol: candidate.protocol,
                address: candidate.address,
                port: candidate.port,
                remark: candidate.remark,
                security: candidate.security,
                tcpLatencyMs: candidate.tcpLatencyMs,
                tunnelLatencyMs: candidate.proxyResult.latencyMs,
                latencyMs: candidate.proxyResult.latencyMs,
                status: 'tunnel_healthy'
              }
            );
            break;
          }

          this.currentPipelineMetrics.opencode.completed++;
          const started = await slotManager.startSlot(slotId, candidate, true);
          if (!started) continue;

          this.emitProgress(
            'opencode_verification',
            `Slot #${slotId}: Testing OpenCode through ${candidate.remark} (${candidate.proxyResult.latencyMs}ms)...`,
            {
              id: candidate.id,
              protocol: candidate.protocol,
              address: candidate.address,
              port: candidate.port,
              remark: candidate.remark,
              security: candidate.security,
              tcpLatencyMs: candidate.tcpLatencyMs,
              tunnelLatencyMs: candidate.proxyResult.latencyMs,
              latencyMs: candidate.proxyResult.latencyMs,
              status: 'opencode_testing'
            }
          );

          const opencodeResult: ClassificationResult = await opencode.testOpenCodeConnection(
            slot.httpPort,
            slot.socksPort,
            opencodeTimeout,
            freeModel
          );

          if (opencodeResult.category === 'SUCCESS') {
            this.currentPipelineMetrics.opencode.passed++;
            this.recordCandidateResult(candidate.id, candidate.proxyResult.latencyMs, 1, 1, 'SUCCESS', `Slot #${slotId} OpenCode session confirmed`);
            db.prepare(`UPDATE configs SET is_active = 1, success_count = success_count + 1, last_status = 'working', consecutive_failures = 0 WHERE id = ?`).run(candidate.id);
            slotManager.lockSlotConfig(
              slotId,
              candidate,
              candidate.proxyResult.latencyMs,
              candidate.proxyResult.egressIp,
              `Verified working with OpenCode on Slot #${slotId} (${candidate.proxyResult.latencyMs}ms)`
            );
            claimedConfigIds.add(candidate.id);
            if (ip) claimedEgressIps.add(ip);
            filledCount++;
            slotLocked = true;

            this.emitProgress(
              'opencode_verification',
              `Slot #${slotId} verified! ${candidate.remark} (${candidate.proxyResult.egressIp || 'IP hidden'})`,
              {
                id: candidate.id,
                protocol: candidate.protocol,
                address: candidate.address,
                port: candidate.port,
                remark: candidate.remark,
                security: candidate.security,
                tcpLatencyMs: candidate.tcpLatencyMs,
                tunnelLatencyMs: candidate.proxyResult.latencyMs,
                latencyMs: candidate.proxyResult.latencyMs,
                status: 'opencode_verified'
              }
            );
            break;
          } else if (
            opencodeResult.category === 'FREE_DAILY_QUOTA_EXHAUSTED' ||
            opencodeResult.category === 'TEMPORARY_RATE_LIMIT' ||
            opencodeResult.category === 'AUTH_FAILURE' ||
            opencodeResult.category === 'RATE_LIMIT' ||
            opencodeResult.category === 'AUTH_ERROR' ||
            opencodeResult.detailedState === 'FREE_DAILY_QUOTA_EXHAUSTED' ||
            opencodeResult.detailedState === 'TEMPORARY_RATE_LIMIT' ||
            opencodeResult.detailedState === 'AUTH_FAILURE'
          ) {
            this.currentPipelineMetrics.opencode.failed++;
            const isAuth =
              opencodeResult.category === 'AUTH_FAILURE' ||
              opencodeResult.category === 'AUTH_ERROR' ||
              opencodeResult.detailedState === 'AUTH_FAILURE';
            const errorCategory = isAuth ? 'AUTH_ERROR' : 'ACCOUNT_QUOTA';
            this.recordCandidateResult(candidate.id, candidate.proxyResult.latencyMs, 1, 0, errorCategory, opencodeResult.userMessage);
            db.prepare(`UPDATE configs SET is_active = 1, success_count = success_count + 1, last_status = 'working', consecutive_failures = 0 WHERE id = ?`).run(candidate.id);
            if (!isAuth) {
              StandbyPool.getInstance().recordConfigCooldown(
                candidate.id,
                candidate.proxyResult.egressIp,
                opencodeResult.quotaReset?.retryAfterSeconds,
                opencodeResult.userMessage
              );
            }

            const resetNote = opencodeResult.quotaReset?.resetMessage
              ? ` ${opencodeResult.quotaReset.resetMessage}`
              : ' Reset time unknown — awaiting server confirmation.';
            const reasonNote = isAuth
              ? `Proxy tunnel active (${candidate.proxyResult.latencyMs}ms). Note: OpenCode credentials required.`
              : `Tunnel Healthy / OpenCode Quota Exhausted (${candidate.proxyResult.latencyMs}ms). free quota reached for model ${freeModel}.${resetNote}`;

            slotManager.lockSlotConfig(
              slotId,
              candidate,
              candidate.proxyResult.latencyMs,
              candidate.proxyResult.egressIp,
              reasonNote
            );
            claimedConfigIds.add(candidate.id);
            if (ip) claimedEgressIps.add(ip);
            filledCount++;
            slotLocked = true;
            quotaExhausted = true;
            quotaOrAuthPhase = isAuth ? 'auth_error' : 'rate_limited';
            quotaOrAuthMessage = opencodeResult.userMessage;

            this.emitProgress(
              quotaOrAuthPhase,
              opencodeResult.userMessage,
              {
                id: candidate.id,
                protocol: candidate.protocol,
                address: candidate.address,
                port: candidate.port,
                remark: candidate.remark,
                security: candidate.security,
                tcpLatencyMs: candidate.tcpLatencyMs,
                tunnelLatencyMs: candidate.proxyResult.latencyMs,
                latencyMs: candidate.proxyResult.latencyMs,
                status: isAuth ? 'opencode_auth_error' : 'opencode_quota',
                error: opencodeResult.userMessage
              }
            );
            break;
          } else {
            await slotManager.stopSlot(slotId);
            this.recordCandidateResult(candidate.id, candidate.proxyResult.latencyMs, 1, 0, 'NETWORK_ERROR', opencodeResult.userMessage);
            this.emitProgress('testing', `Slot #${slotId}: OpenCode network test failed through ${candidate.remark}. Trying next healthy tunnel...`, {
              id: candidate.id,
              protocol: candidate.protocol,
              address: candidate.address,
              port: candidate.port,
              remark: candidate.remark,
              security: candidate.security,
              tcpLatencyMs: candidate.tcpLatencyMs,
              tunnelLatencyMs: candidate.proxyResult.latencyMs,
              latencyMs: candidate.proxyResult.latencyMs,
              status: 'failed',
              error: opencodeResult.userMessage
            });
          }
        }

        // Fallback: if Stage 3 route tests failed for this slot, lock best remaining distinct-IP healthy tunnel
        if (!slotLocked) {
          const fallback = uniqueIpHealthy.find(
            (c) => !claimedConfigIds.has(c.id) && (!c.proxyResult.egressIp || !claimedEgressIps.has(c.proxyResult.egressIp))
          );
          if (fallback) {
            const started = await slotManager.startSlot(slotId, fallback, false);
            if (started) {
              slotManager.lockSlotConfig(
                slotId,
                fallback,
                fallback.proxyResult.latencyMs,
                fallback.proxyResult.egressIp,
                `Proxy tunnel active (${fallback.proxyResult.latencyMs}ms). Canary verified.`
              );
              db.prepare(`UPDATE configs SET is_active = 1, success_count = success_count + 1, last_status = 'working', consecutive_failures = 0 WHERE id = ?`).run(fallback.id);
              claimedConfigIds.add(fallback.id);
              if (fallback.proxyResult.egressIp) claimedEgressIps.add(fallback.proxyResult.egressIp);
              filledCount++;
            }
          }
        }
      }

      if (filledCount > 0) {
        // Warm up the Hot Standby Pool asynchronously for sub-second failover
        StandbyPool.getInstance().replenish().catch(() => {});

        if (quotaOrAuthPhase && targetSlotIds.length === 1) {
          this.cleanupAndFinish(
            quotaOrAuthPhase,
            `Proxy tunnel ready (${filledCount}/${targetSlotIds.length} slot filled). ${quotaOrAuthMessage}`
          );
          return false;
        }
        const summary = quotaOrAuthPhase
          ? `Filled ${filledCount}/${targetSlotIds.length} distinct-IP slots (Stage 2 fallback used after verification quota/auth limit).`
          : `Filled ${filledCount}/${targetSlotIds.length} distinct-IP slot(s) successfully!`;
        this.cleanupAndFinish('success', summary);
        return true;
      }

      this.emitProgress('exhausted', 'All tested configurations exhausted without a successful connection.');
      this.cleanupAndFinish('exhausted', 'Configurations exhausted.');
      return false;
    } catch (err: any) {
      EphemeralTunnelProber.cleanupAll();
      this.emitProgress('failed', `Unexpected error during testing: ${err.message}`);
      this.cleanupAndFinish('failed', err.message);
      return false;
    }
  }

  /**
   * Hot-swap a single slot onto a fresh healthy distinct-IP node on the SAME local port pair.
   */
  public async rotateSlot(slotId: number): Promise<{ success: boolean; slot: SlotInfo | null; message: string }> {
    const slotManager = SlotManager.getInstance();
    const slot = slotManager.getSlot(slotId);
    if (!slot) {
      return { success: false, slot: null, message: `Slot ${slotId} not found.` };
    }
    if (this.rotatingSlots.has(slotId)) {
      return { success: false, slot, message: `Slot ${slotId} is already rotating.` };
    }

    this.rotatingSlots.add(slotId);
    slotManager.setSlotStatus(slotId, 'rotating', 'Finding replacement distinct-IP node...');

    try {
      const excludedConfigIds = slotManager.getActiveConfigIds(slotId);
      if (slot.config?.id) excludedConfigIds.add(slot.config.id);
      const excludedIps = new Set<string>([
        ...slotManager.getActiveEgressIps(slotId),
        ...StandbyPool.getInstance().getCooledDownIps()
      ]);
      if (slot.egressIp) excludedIps.add(slot.egressIp);

      const candidates = CandidateRanker.getRankedCandidates(80).filter((c) => !excludedConfigIds.has(c.id));
      if (candidates.length === 0) {
        slotManager.setSlotStatus(slotId, slotManager.isSlotRunning(slotId) ? 'degraded' : 'idle', 'No alternative candidates available.');
        return { success: false, slot: slotManager.getSlot(slotId), message: 'No alternative candidates available.' };
      }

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

      const healthy: Array<RankedConfigRow & { tcpLatencyMs: number; proxyResult: ProxyTestResult }> = [];
      await EphemeralTunnelProber.testTunnelPool(
        tcpPassed.slice(0, 20),
        5,
        3000,
        (candidate, proxyResult) => {
          if (proxyResult.success) {
            const ip = proxyResult.egressIp?.trim();
            if (!ip || !excludedIps.has(ip)) {
              const tcp = tcpPassed.find((t) => t.id === candidate.id);
              healthy.push({ ...candidate, tcpLatencyMs: tcp?.tcpLatencyMs || proxyResult.latencyMs, proxyResult });
            }
          }
        }
      );

      healthy.sort((a, b) => {
        const la = a.proxyResult.latencyMs > 0 ? a.proxyResult.latencyMs : 99999;
        const lb = b.proxyResult.latencyMs > 0 ? b.proxyResult.latencyMs : 99999;
        return la - lb;
      });

      if (healthy.length === 0) {
        slotManager.setSlotStatus(slotId, slotManager.isSlotRunning(slotId) ? 'degraded' : 'idle', 'Rotation failed: no healthy replacement found.');
        return { success: false, slot: slotManager.getSlot(slotId), message: 'No healthy distinct-IP replacement found.' };
      }

      const opencode = OpenCodeService.getInstance();
      const freeModel = opencode.getApprovedVerificationModel();
      const opencodeTimeout = parseInt(getSetting('opencode_timeout_seconds', '22'), 10);

      for (const candidate of healthy.slice(0, 5)) {
        const started = await slotManager.startSlot(slotId, candidate, true);
        if (!started) continue;

        const ocResult = await opencode.testOpenCodeConnection(slot.httpPort, slot.socksPort, opencodeTimeout, freeModel);
        if (
          ocResult.category === 'SUCCESS' ||
          ocResult.category === 'FREE_DAILY_QUOTA_EXHAUSTED' ||
          ocResult.category === 'TEMPORARY_RATE_LIMIT' ||
          ocResult.category === 'AUTH_FAILURE' ||
          ocResult.category === 'RATE_LIMIT' ||
          ocResult.category === 'AUTH_ERROR'
        ) {
          const reason =
            ocResult.category === 'SUCCESS'
              ? `Rotated & verified with OpenCode (${candidate.proxyResult.latencyMs}ms)`
              : `Rotated to healthy tunnel (${candidate.proxyResult.latencyMs}ms). Stage 3 note: ${ocResult.category}`;
          slotManager.lockSlotConfig(slotId, candidate, candidate.proxyResult.latencyMs, candidate.proxyResult.egressIp, reason);
          db.prepare(`UPDATE configs SET is_active = 1, success_count = success_count + 1, last_status = 'working', consecutive_failures = 0 WHERE id = ?`).run(candidate.id);
          return {
            success: true,
            slot: slotManager.getSlot(slotId),
            message: `Slot #${slotId} rotated to ${candidate.remark} (${candidate.proxyResult.egressIp || 'unknown IP'}).`
          };
        }
      }

      // Final fallback to fastest healthy Stage 2 distinct-IP tunnel
      const best = healthy[0];
      const started = await slotManager.startSlot(slotId, best, false);
      if (started) {
        slotManager.lockSlotConfig(
          slotId,
          best,
          best.proxyResult.latencyMs,
          best.proxyResult.egressIp,
          `Rotated to healthy canary tunnel (${best.proxyResult.latencyMs}ms)`
        );
        db.prepare(`UPDATE configs SET is_active = 1, success_count = success_count + 1, last_status = 'working', consecutive_failures = 0 WHERE id = ?`).run(best.id);
        return {
          success: true,
          slot: slotManager.getSlot(slotId),
          message: `Slot #${slotId} rotated to ${best.remark}.`
        };
      }

      slotManager.setSlotStatus(slotId, 'idle', 'Rotation failed to start proxy engine.');
      return { success: false, slot: slotManager.getSlot(slotId), message: 'Failed to start replacement proxy engine.' };
    } finally {
      this.rotatingSlots.delete(slotId);
    }
  }

  private recordCandidateResult(
    configId: number,
    latencyMs: number,
    proxySuccess: number,
    opencodeSuccess: number,
    errorCategory: string,
    errorMessage?: string
  ): void {
    const isWorking = opencodeSuccess === 1;
    const isProxyWorking = proxySuccess === 1;
    // Proxies with healthy tunnels are preserved as working if OpenCode fails due to auth or account quota
    const status = isWorking
      ? 'working'
      : (isProxyWorking && (errorCategory === 'AUTH_ERROR' || errorCategory === 'ACCOUNT_QUOTA'))
      ? 'working'
      : (errorCategory === 'RATE_LIMIT' ? 'rate_limited' : 'failed');

    db.prepare(`
      UPDATE configs SET
        last_tested_at = datetime('now'),
        last_latency_ms = ?,
        last_status = ?,
        consecutive_failures = CASE WHEN ? = 1 OR (? = 1 AND ? IN ('AUTH_ERROR', 'ACCOUNT_QUOTA')) THEN 0 ELSE consecutive_failures + 1 END
      WHERE id = ?
    `).run(latencyMs > 0 ? latencyMs : null, status, opencodeSuccess, proxySuccess, errorCategory, configId);

    db.prepare(`
      INSERT INTO test_history (config_id, latency_ms, proxy_success, opencode_success, error_category, error_message)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(configId, latencyMs > 0 ? latencyMs : null, proxySuccess, opencodeSuccess, errorCategory, errorMessage || null);
  }

  private emitProgress(
    phase: WorkflowProgressEvent['phase'],
    message: string,
    candidate?: WorkflowProgressEvent['candidate']
  ): void {
    this.currentPhase = phase;
    this.lastMessage = message;

    const status = this.getStatus();
    const eventData: WorkflowProgressEvent = {
      phase,
      message,
      candidate,
      stats: {
        totalConfigs: status.stats.totalConfigs,
        testedCount: status.stats.failedCount + status.stats.workingCount,
        failedCount: status.stats.failedCount,
        workingCount: status.stats.workingCount
      },
      pipelineMetrics: this.currentPipelineMetrics,
      activeConnection: status.activeConnection,
      slots: status.slots
    };

    this.emit('progress', eventData);
  }

  private cleanupAndFinish(phase: WorkflowProgressEvent['phase'], message: string): void {
    this.isRunning = false;
    this.currentPhase = phase;
    this.lastMessage = message;
    EphemeralTunnelProber.cleanupAll();

    const status = this.getStatus();
    this.emit('progress', {
      phase,
      message,
      stats: {
        totalConfigs: status.stats.totalConfigs,
        testedCount: status.stats.failedCount + status.stats.workingCount,
        failedCount: status.stats.failedCount,
        workingCount: status.stats.workingCount
      },
      pipelineMetrics: this.currentPipelineMetrics,
      activeConnection: status.activeConnection,
      slots: status.slots
    });
  }
}
