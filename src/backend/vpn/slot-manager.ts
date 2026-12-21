import { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { db, getSetting } from '../db/database';
import { XrayConfigBuilder } from './xray-config-builder';
import { safeWriteSensitiveFile, ensureSecureDirectory } from '../security/file-guard';
import { Platform, ProcessOwnershipRecord } from '../platform/platform';
import { LatencyTester } from '../tester/latency-tester';
import { StandbyPool, STANDBY_PORT_MIN, STANDBY_PORT_MAX } from './standby-pool';

export type SlotStatus = 'idle' | 'starting' | 'running' | 'degraded' | 'rotating';

export interface ActiveConfigInfo {
  id: number;
  protocol: string;
  address: string;
  port: number;
  remark: string;
  security: string;
  network: string;
  latency_ms?: number;
  egress_ip?: string;
  reason?: string;
  connected_at: string;
}

export interface SlotConfigRow {
  id: number;
  protocol: string;
  address: string;
  port: number;
  remark: string;
  security: string;
  network: string;
  details_json: string;
}

export interface SessionLeaseInfo {
  leaseId: string;
  slotId: number;
  pid: number | null;
  cwd: string | null;
  label: string | null;
  createdAt: string;
  lastHeartbeatAt: string;
}

export interface SlotInfo {
  slotId: number;
  label: string;
  socksPort: number;
  httpPort: number;
  status: SlotStatus;
  pid: number | null;
  config: ActiveConfigInfo | null;
  egressIp: string | null;
  latencyMs: number | null;
  reason: string | null;
  connectedAt: string | null;
  lastCheckedAt: string | null;
  consecutiveHealthFailures: number;
  leases: SessionLeaseInfo[];
}

export interface LeaseResult {
  leaseId: string;
  slotId: number;
  label: string;
  socksPort: number;
  httpPort: number;
  egressIp: string | null;
  status: SlotStatus;
}

interface SlotRuntimeState {
  childProcess: ChildProcess | null;
  currentConfig: ActiveConfigInfo | null;
  ownershipRecord: ProcessOwnershipRecord | null;
}

interface PersistedSlotStateEntry {
  slotId: number;
  pid: number;
  socksPort: number;
  httpPort: number;
  config: ActiveConfigInfo;
  ownershipRecord: ProcessOwnershipRecord | null;
}

const EPHEMERAL_PORT_MIN = 11800;
const EPHEMERAL_PORT_MAX = 11899;

export class SlotManager extends EventEmitter {
  private static instance: SlotManager | null = null;
  private runtimes: Map<number, SlotRuntimeState> = new Map();
  private binPath: string;
  private slotsStatePath: string;
  private legacyStatePath: string;
  private configsDir: string;
  private logsDir: string;
  private activeConfigPath: string;
  private xrayLogPath: string;

  private healthTimer: NodeJS.Timeout | null = null;
  private lastHealthCheckAt: number = 0;
  private healthCheckInProgress: boolean = false;
  private rotatingSlots: Set<number> = new Set();

  private constructor() {
    super();
    const paths = Platform.getPaths();
    this.binPath = Platform.resolveXrayBinary();

    ensureSecureDirectory(paths.dataDir);
    ensureSecureDirectory(paths.configsDir);
    ensureSecureDirectory(paths.logsDir);

    this.configsDir = paths.configsDir;
    this.logsDir = paths.logsDir;
    this.activeConfigPath = paths.activeConfigPath;
    this.xrayLogPath = paths.xrayLogPath;
    this.legacyStatePath = paths.activeStatePath;
    this.slotsStatePath = path.join(paths.dataDir, 'slots-state.json');

    this.ensureSlotRowExists(1);
    this.recoverPreviousProcesses();

    StandbyPool.getInstance().bindSlotInspector(
      () => this.getActiveEgressIps(),
      () => this.getActiveConfigIds()
    );
  }

  public static getInstance(): SlotManager {
    if (!this.instance) {
      this.instance = new SlotManager();
    }
    return this.instance;
  }

  public getBinaryPath(): string {
    return this.binPath;
  }

  public getSlotConfigPath(slotId: number): string {
    return slotId === 1
      ? this.activeConfigPath
      : path.join(this.configsDir, `slot-${slotId}-xray.json`);
  }

  public getSlotLogPath(slotId: number): string {
    return slotId === 1
      ? this.xrayLogPath
      : path.join(this.logsDir, `xray-slot-${slotId}.log`);
  }

  /**
   * Default consecutive port allocation preserving Slot 1 backward compatibility:
   * Slot 1: 10808 / 10809, Slot 2: 10810 / 10811, Slot N: base + (N - 1) * 2
   */
  public getDefaultPortsForSlot(slotId: number): { socksPort: number; httpPort: number } {
    const baseSocks = parseInt(getSetting('socks_port', '10808'), 10) || 10808;
    const baseHttp = parseInt(getSetting('http_port', '10809'), 10) || 10809;
    const offset = Math.max(0, slotId - 1) * 2;
    return {
      socksPort: baseSocks + offset,
      httpPort: baseHttp + offset
    };
  }

  /**
   * Validate a local SOCKS5/HTTP port pair against valid range, EphemeralTunnelProber range,
   * and existing slots.
   */
  public validatePorts(socksPort: number, httpPort: number, excludeSlotId?: number): void {
    if (!Number.isInteger(socksPort) || socksPort < 1024 || socksPort > 65535) {
      throw new Error(`Invalid SOCKS port ${socksPort}. Must be an integer between 1024 and 65535.`);
    }
    if (!Number.isInteger(httpPort) || httpPort < 1024 || httpPort > 65535) {
      throw new Error(`Invalid HTTP port ${httpPort}. Must be an integer between 1024 and 65535.`);
    }
    if (socksPort === httpPort) {
      throw new Error(`SOCKS port (${socksPort}) and HTTP port (${httpPort}) must be different.`);
    }
    if (
      (socksPort >= STANDBY_PORT_MIN && socksPort <= STANDBY_PORT_MAX) ||
      (httpPort >= STANDBY_PORT_MIN && httpPort <= STANDBY_PORT_MAX)
    ) {
      throw new Error(
        `Ports ${STANDBY_PORT_MIN}-${STANDBY_PORT_MAX} are reserved for the Hot Standby Pool.`
      );
    }
    if (
      (socksPort >= EPHEMERAL_PORT_MIN && socksPort <= EPHEMERAL_PORT_MAX) ||
      (httpPort >= EPHEMERAL_PORT_MIN && httpPort <= EPHEMERAL_PORT_MAX)
    ) {
      throw new Error(
        `Ports ${EPHEMERAL_PORT_MIN}-${EPHEMERAL_PORT_MAX} are reserved for ephemeral tunnel probing.`
      );
    }

    const existing = excludeSlotId !== undefined
      ? (db.prepare('SELECT slot_id, socks_port, http_port FROM proxy_slots WHERE slot_id != ?').all(excludeSlotId) as any[])
      : (db.prepare('SELECT slot_id, socks_port, http_port FROM proxy_slots').all() as any[]);

    for (const row of existing) {
      if (row.socks_port === socksPort || row.http_port === socksPort) {
        throw new Error(`SOCKS port ${socksPort} is already used by Slot ${row.slot_id}.`);
      }
      if (row.socks_port === httpPort || row.http_port === httpPort) {
        throw new Error(`HTTP port ${httpPort} is already used by Slot ${row.slot_id}.`);
      }
    }
  }

  private getRuntime(slotId: number): SlotRuntimeState {
    let rt = this.runtimes.get(slotId);
    if (!rt) {
      rt = {
        childProcess: null,
        currentConfig: null,
        ownershipRecord: null
      };
      this.runtimes.set(slotId, rt);
    }
    return rt;
  }

  private ensureSlotRowExists(slotId: number): void {
    const existing = db.prepare('SELECT slot_id FROM proxy_slots WHERE slot_id = ?').get(slotId);
    if (!existing) {
      const ports = this.allocateFreePortPair(slotId);
      db.prepare(`
        INSERT OR IGNORE INTO proxy_slots (slot_id, label, socks_port, http_port, status)
        VALUES (?, ?, ?, ?, 'idle')
      `).run(slotId, `Slot ${slotId}`, ports.socksPort, ports.httpPort);
    }
  }

  private allocateFreePortPair(preferredSlotId: number): { socksPort: number; httpPort: number } {
    const usedRows = db.prepare('SELECT socks_port, http_port FROM proxy_slots').all() as Array<{
      socks_port: number;
      http_port: number;
    }>;
    const usedPorts = new Set<number>();
    for (const r of usedRows) {
      usedPorts.add(r.socks_port);
      usedPorts.add(r.http_port);
    }

    let candidate = this.getDefaultPortsForSlot(preferredSlotId);
    let attempts = 0;
    while (attempts < 500) {
      const { socksPort, httpPort } = candidate;
      const inEphemeral =
        (socksPort >= EPHEMERAL_PORT_MIN && socksPort <= EPHEMERAL_PORT_MAX) ||
        (httpPort >= EPHEMERAL_PORT_MIN && httpPort <= EPHEMERAL_PORT_MAX);
      const collides = usedPorts.has(socksPort) || usedPorts.has(httpPort);
      if (!inEphemeral && !collides && socksPort <= 65535 && httpPort <= 65535) {
        return candidate;
      }
      candidate = { socksPort: socksPort + 2, httpPort: httpPort + 2 };
      attempts++;
    }
    throw new Error('Could not find an available local port pair for new slot.');
  }

  /**
   * Ensure slots 1..count exist in proxy_slots.
   */
  public ensureSlots(count: number): SlotInfo[] {
    const target = Math.max(1, Math.min(20, Math.floor(count)));
    let created = false;
    for (let id = 1; id <= target; id++) {
      const exists = db.prepare('SELECT slot_id FROM proxy_slots WHERE slot_id = ?').get(id);
      if (!exists) {
        const ports = this.allocateFreePortPair(id);
        db.prepare(`
          INSERT OR IGNORE INTO proxy_slots (slot_id, label, socks_port, http_port, status)
          VALUES (?, ?, ?, ?, 'idle')
        `).run(id, `Slot ${id}`, ports.socksPort, ports.httpPort);
        created = true;
      }
    }
    if (created) {
      this.emitSlotsChanged();
    }
    return this.listSlots();
  }

  /**
   * Create a new proxy slot with automatic or custom ID/ports.
   */
  public createSlot(options?: {
    slotId?: number;
    label?: string;
    socksPort?: number;
    httpPort?: number;
  }): SlotInfo {
    let slotId = options?.slotId;
    if (slotId !== undefined) {
      if (!Number.isInteger(slotId) || slotId < 1) {
        throw new Error(`Invalid slotId: ${slotId}`);
      }
      const existing = db.prepare('SELECT slot_id FROM proxy_slots WHERE slot_id = ?').get(slotId);
      if (existing) {
        throw new Error(`Slot ${slotId} already exists.`);
      }
    } else {
      const maxRow = db.prepare('SELECT MAX(slot_id) as maxId FROM proxy_slots').get() as { maxId: number | null };
      slotId = (maxRow?.maxId || 0) + 1;
    }

    const defaultPorts = this.allocateFreePortPair(slotId);
    const socksPort = options?.socksPort !== undefined ? Number(options.socksPort) : defaultPorts.socksPort;
    const httpPort = options?.httpPort !== undefined ? Number(options.httpPort) : defaultPorts.httpPort;
    this.validatePorts(socksPort, httpPort);

    const label = options?.label?.trim() || `Slot ${slotId}`;
    db.prepare(`
      INSERT INTO proxy_slots (slot_id, label, socks_port, http_port, status)
      VALUES (?, ?, ?, ?, 'idle')
    `).run(slotId, label, socksPort, httpPort);

    this.saveStateFiles();
    this.emitSlotsChanged();
    return this.getSlot(slotId)!;
  }

  /**
   * Update slot metadata or ports. If ports change while running, restarts Xray with the bound config.
   */
  public async updateSlot(
    slotId: number,
    updates: { label?: string; socksPort?: number; httpPort?: number }
  ): Promise<SlotInfo> {
    const row = db.prepare('SELECT * FROM proxy_slots WHERE slot_id = ?').get(slotId) as any;
    if (!row) {
      throw new Error(`Slot ${slotId} not found.`);
    }

    const nextLabel = updates.label !== undefined ? updates.label.trim() || row.label : row.label;
    const nextSocks = updates.socksPort !== undefined ? Number(updates.socksPort) : row.socks_port;
    const nextHttp = updates.httpPort !== undefined ? Number(updates.httpPort) : row.http_port;
    const portsChanged = nextSocks !== row.socks_port || nextHttp !== row.http_port;

    if (portsChanged) {
      this.validatePorts(nextSocks, nextHttp, slotId);
    }

    db.prepare(`
      UPDATE proxy_slots SET label = ?, socks_port = ?, http_port = ? WHERE slot_id = ?
    `).run(nextLabel, nextSocks, nextHttp, slotId);

    if (portsChanged && this.isSlotRunning(slotId) && row.config_id) {
      const cfg = db.prepare('SELECT * FROM configs WHERE id = ?').get(row.config_id) as SlotConfigRow | undefined;
      if (cfg) {
        const started = await this.startSlot(slotId, cfg, false);
        if (started) {
          this.lockSlotConfig(slotId, cfg, row.latency_ms ?? undefined, row.egress_ip ?? undefined, row.reason ?? undefined);
        }
      }
    } else {
      this.saveStateFiles();
      this.emitSlotsChanged();
    }

    return this.getSlot(slotId)!;
  }

  /**
   * Delete a slot (Slot 1 is protected from deletion for backward compatibility).
   */
  public async deleteSlot(slotId: number): Promise<void> {
    if (slotId === 1) {
      throw new Error('Slot 1 cannot be deleted. Use stop to disconnect it instead.');
    }
    const row = db.prepare('SELECT * FROM proxy_slots WHERE slot_id = ?').get(slotId);
    if (!row) {
      throw new Error(`Slot ${slotId} not found.`);
    }

    await this.stopSlot(slotId);
    db.prepare('DELETE FROM proxy_slots WHERE slot_id = ?').run(slotId);
    this.runtimes.delete(slotId);

    const cfgPath = this.getSlotConfigPath(slotId);
    try {
      if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);
    } catch {}

    this.saveStateFiles();
    this.emitSlotsChanged();
  }

  public isSlotRunning(slotId: number): boolean {
    const rt = this.runtimes.get(slotId);
    if (rt?.childProcess?.pid) {
      return Platform.isProcessAlive(rt.childProcess.pid);
    }
    if (rt?.ownershipRecord?.pid) {
      return Platform.isProcessAlive(rt.ownershipRecord.pid);
    }
    const row = db.prepare('SELECT pid FROM proxy_slots WHERE slot_id = ?').get(slotId) as { pid: number | null } | undefined;
    if (row?.pid) {
      return Platform.isProcessAlive(row.pid);
    }
    return false;
  }

  public getActiveConfig(slotId: number = 1): ActiveConfigInfo | null {
    if (!this.isSlotRunning(slotId)) {
      return null;
    }
    const rt = this.getRuntime(slotId);
    if (rt.currentConfig) {
      return rt.currentConfig;
    }
    const row = db.prepare(`
      SELECT s.*, c.protocol, c.address, c.port, c.remark, c.security, c.network
      FROM proxy_slots s
      LEFT JOIN configs c ON s.config_id = c.id
      WHERE s.slot_id = ?
    `).get(slotId) as any;
    if (row && row.config_id && row.protocol) {
      rt.currentConfig = {
        id: row.config_id,
        protocol: row.protocol,
        address: row.address,
        port: row.port,
        remark: row.remark || '',
        security: row.security || 'none',
        network: row.network || 'tcp',
        latency_ms: row.latency_ms ?? undefined,
        egress_ip: row.egress_ip ?? undefined,
        reason: row.reason ?? undefined,
        connected_at: row.connected_at || new Date().toISOString()
      };
      return rt.currentConfig;
    }
    return null;
  }

  public getSlot(slotId: number): SlotInfo | null {
    this.pruneDeadLeases();
    const row = db.prepare(`
      SELECT s.*, c.protocol, c.address, c.port, c.remark, c.security, c.network
      FROM proxy_slots s
      LEFT JOIN configs c ON s.config_id = c.id
      WHERE s.slot_id = ?
    `).get(slotId) as any;
    if (!row) return null;
    return this.buildSlotInfo(row);
  }

  public listSlots(): SlotInfo[] {
    this.pruneDeadLeases();
    const rows = db.prepare(`
      SELECT s.*, c.protocol, c.address, c.port, c.remark, c.security, c.network
      FROM proxy_slots s
      LEFT JOIN configs c ON s.config_id = c.id
      ORDER BY s.slot_id ASC
    `).all() as any[];
    return rows.map((row) => this.buildSlotInfo(row));
  }

  private buildSlotInfo(row: any): SlotInfo {
    const running = this.isSlotRunning(row.slot_id);
    const rt = this.getRuntime(row.slot_id);
    const leaseRows = db.prepare(`
      SELECT lease_id, slot_id, pid, cwd, label, created_at, last_heartbeat_at
      FROM session_leases
      WHERE slot_id = ?
      ORDER BY created_at ASC
    `).all(row.slot_id) as any[];

    const leases: SessionLeaseInfo[] = leaseRows.map((l) => ({
      leaseId: l.lease_id,
      slotId: l.slot_id,
      pid: l.pid ?? null,
      cwd: l.cwd ?? null,
      label: l.label ?? null,
      createdAt: l.created_at,
      lastHeartbeatAt: l.last_heartbeat_at
    }));

    let config: ActiveConfigInfo | null = null;
    if (running) {
      if (rt.currentConfig) {
        config = rt.currentConfig;
      } else if (row.config_id && row.protocol) {
        config = {
          id: row.config_id,
          protocol: row.protocol,
          address: row.address,
          port: row.port,
          remark: row.remark || '',
          security: row.security || 'none',
          network: row.network || 'tcp',
          latency_ms: row.latency_ms ?? undefined,
          egress_ip: row.egress_ip ?? undefined,
          reason: row.reason ?? undefined,
          connected_at: row.connected_at || new Date().toISOString()
        };
      }
    }

    let status: SlotStatus = row.status as SlotStatus;
    if (this.rotatingSlots.has(row.slot_id)) {
      status = 'rotating';
    } else if (!running && (status === 'running' || status === 'degraded')) {
      status = 'idle';
    }

    return {
      slotId: row.slot_id,
      label: row.label || `Slot ${row.slot_id}`,
      socksPort: row.socks_port,
      httpPort: row.http_port,
      status,
      pid: running ? (rt.childProcess?.pid ?? rt.ownershipRecord?.pid ?? row.pid ?? null) : null,
      config,
      egressIp: running ? (row.egress_ip ?? config?.egress_ip ?? null) : null,
      latencyMs: running ? (row.latency_ms ?? config?.latency_ms ?? null) : null,
      reason: running ? (row.reason ?? config?.reason ?? null) : (row.reason ?? null),
      connectedAt: running ? (row.connected_at ?? config?.connected_at ?? null) : null,
      lastCheckedAt: row.last_checked_at ?? null,
      consecutiveHealthFailures: row.consecutive_health_failures || 0,
      leases
    };
  }

  public setSlotStatus(slotId: number, status: SlotStatus, reason?: string): void {
    if (status === 'rotating') {
      this.rotatingSlots.add(slotId);
    } else {
      this.rotatingSlots.delete(slotId);
    }
    if (reason !== undefined) {
      db.prepare('UPDATE proxy_slots SET status = ?, reason = ? WHERE slot_id = ?').run(status, reason, slotId);
    } else {
      db.prepare('UPDATE proxy_slots SET status = ? WHERE slot_id = ?').run(status, slotId);
    }
    this.emitSlotsChanged();
  }

  /**
   * Start an isolated Xray process for a specific slot using its assigned local port pair.
   */
  public async startSlot(
    slotId: number,
    configRow: SlotConfigRow,
    isTesting: boolean = false,
    overridePorts?: { socksPort: number; httpPort: number }
  ): Promise<boolean> {
    this.ensureSlotRowExists(slotId);
    await this.stopSlot(slotId, true);

    const slotRow = db.prepare('SELECT socks_port, http_port FROM proxy_slots WHERE slot_id = ?').get(slotId) as {
      socks_port: number;
      http_port: number;
    };
    const socksPort = overridePorts?.socksPort ?? slotRow.socks_port;
    const httpPort = overridePorts?.httpPort ?? slotRow.http_port;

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

    const configFilePath = this.getSlotConfigPath(slotId);
    const logFilePath = this.getSlotLogPath(slotId);
    safeWriteSensitiveFile(configFilePath, JSON.stringify(xrayConfig, null, 2));

    const logFd = fs.openSync(logFilePath, 'a', 0o600);
    try {
      fs.fchmodSync(logFd, 0o600);
    } catch {}

    const rt = this.getRuntime(slotId);

    if (!isTesting) {
      db.prepare('UPDATE proxy_slots SET status = ? WHERE slot_id = ?').run('starting', slotId);
    }

    return new Promise<boolean>((resolve) => {
      const child = Platform.safeSpawn(this.binPath, ['run', '-c', configFilePath], {
        stdio: ['ignore', logFd, logFd],
        detached: true,
        windowsHide: true
      });
      child.unref();

      rt.childProcess = child;
      if (child.pid) {
        rt.ownershipRecord = {
          pid: child.pid,
          ownerId: crypto.randomUUID(),
          executablePath: path.resolve(this.binPath),
          configPath: path.resolve(configFilePath),
          commandLinePattern: path.basename(configFilePath),
          startedAt: Date.now()
        };
      }

      let hasExited = false;
      let resolved = false;

      child.on('error', (err) => {
        console.error(`[SlotManager] Slot ${slotId} spawn error:`, err.message);
        hasExited = true;
        try { fs.closeSync(logFd); } catch {}
        this.clearSlotDbState(slotId, false);
        if (!resolved) {
          resolved = true;
          resolve(false);
        }
      });

      child.on('exit', () => {
        hasExited = true;
        if (rt.childProcess === child) {
          rt.childProcess = null;
          rt.ownershipRecord = null;
          rt.currentConfig = null;
        }
        try { fs.closeSync(logFd); } catch {}
        this.clearSlotDbState(slotId, true);
      });

      const startTime = Date.now();
      const checkPorts = async () => {
        if (hasExited) {
          if (!resolved) {
            resolved = true;
            resolve(false);
          }
          return;
        }

        const httpReady = await this.probePort('127.0.0.1', httpPort, 200);
        const socksReady = await this.probePort('127.0.0.1', socksPort, 200);

        if (httpReady && socksReady) {
          if (!isTesting) {
            rt.currentConfig = {
              id: configRow.id,
              protocol: configRow.protocol,
              address: configRow.address,
              port: configRow.port,
              remark: configRow.remark,
              security: configRow.security,
              network: configRow.network,
              connected_at: new Date().toISOString()
            };
            this.persistSlotConfigToDb(slotId, rt.currentConfig, child.pid || null, 'running');
            this.saveStateFiles();
            this.emitSlotsChanged();
          }
          if (!resolved) {
            resolved = true;
            resolve(true);
          }
          return;
        }

        if (Date.now() - startTime > 3000) {
          console.warn(`[SlotManager] Slot ${slotId} port readiness timed out (${socksPort}/${httpPort})`);
          await this.stopSlot(slotId, true);
          if (!resolved) {
            resolved = true;
            resolve(false);
          }
          return;
        }

        setTimeout(checkPorts, 100);
      };

      setTimeout(checkPorts, 100);
    });
  }

  /**
   * Lock a verified configuration onto a slot and persist state.
   */
  public lockSlotConfig(
    slotId: number,
    configRow: {
      id: number;
      protocol: string;
      address: string;
      port: number;
      remark: string;
      security: string;
      network: string;
    },
    latencyMs?: number,
    egressIp?: string,
    reason?: string
  ): void {
    this.ensureSlotRowExists(slotId);
    const rt = this.getRuntime(slotId);
    const pid = rt.childProcess?.pid ?? rt.ownershipRecord?.pid ?? null;

    rt.currentConfig = {
      id: configRow.id,
      protocol: configRow.protocol,
      address: configRow.address,
      port: configRow.port,
      remark: configRow.remark,
      security: configRow.security,
      network: configRow.network,
      latency_ms: latencyMs,
      egress_ip: egressIp,
      reason: reason || 'Verified working connection',
      connected_at: new Date().toISOString()
    };

    this.rotatingSlots.delete(slotId);
    this.persistSlotConfigToDb(slotId, rt.currentConfig, pid, 'running');
    try {
      db.prepare('UPDATE configs SET is_active = 1 WHERE id = ?').run(configRow.id);
    } catch {}
    this.saveStateFiles();
    this.emitSlotsChanged();
  }

  /**
   * Stop only the Xray process belonging to the given slot.
   */
  public async stopSlot(slotId: number, silent: boolean = false): Promise<void> {
    const rt = this.runtimes.get(slotId);
    const configPath = this.getSlotConfigPath(slotId);

    if (rt?.childProcess?.pid) {
      await Platform.terminateProcess(rt.childProcess.pid, {
        ownershipRecord: rt.ownershipRecord || undefined,
        expectedNames: ['xray']
      });
    } else if (rt?.ownershipRecord?.pid) {
      await Platform.terminateProcess(rt.ownershipRecord.pid, {
        ownershipRecord: rt.ownershipRecord,
        expectedNames: ['xray']
      });
    } else {
      const row = db.prepare('SELECT pid FROM proxy_slots WHERE slot_id = ?').get(slotId) as { pid: number | null } | undefined;
      if (row?.pid) {
        await Platform.terminateProcess(row.pid, {
          ownershipRecord: {
            pid: row.pid,
            configPath,
            executablePath: this.binPath
          },
          expectedNames: ['xray']
        });
      }
    }

    if (rt) {
      rt.childProcess = null;
      rt.ownershipRecord = null;
      rt.currentConfig = null;
    }

    this.clearSlotDbState(slotId, !silent);
  }

  public async stopAll(): Promise<void> {
    const slots = db.prepare('SELECT slot_id FROM proxy_slots').all() as Array<{ slot_id: number }>;
    await Promise.all(slots.map((s) => this.stopSlot(s.slot_id, true)));
    this.saveStateFiles();
    this.emitSlotsChanged();
  }

  /**
   * Sub-second hot-swap using a pre-warmed node from StandbyPool.
   * Records cooldown for the failed egress IP and returns the immediate standby proxy ports
   * plus a `finalize()` callback that rebinds the slot's persistent ports and retires the temp standby process.
   */
  public async hotSwapFromStandby(
    slotId: number,
    options?: {
      failedEgressIp?: string | null;
      failedConfigId?: number | null;
      retryAfterSeconds?: number;
      failureReason?: string;
    }
  ): Promise<{
    swapped: boolean;
    immediateHttpPort?: number;
    immediateSocksPort?: number;
    newEgressIp?: string | null;
    newConfigId?: number;
    finalize?: () => Promise<void>;
  }> {
    const standbyPool = StandbyPool.getInstance();
    if (options?.failedEgressIp) {
      standbyPool.recordCooldown(
        options.failedEgressIp,
        options.failedConfigId ?? null,
        options.retryAfterSeconds,
        options.failureReason || `Slot #${slotId} quota/failure`
      );
    }

    const claimed = standbyPool.claimStandby(this.getActiveEgressIps(slotId));
    if (!claimed) {
      return { swapped: false };
    }

    const finalize = async () => {
      try {
        const started = await this.startSlot(slotId, claimed.configRow, false);
        if (started) {
          this.lockSlotConfig(
            slotId,
            claimed.configRow,
            claimed.latencyMs ?? undefined,
            claimed.egressIp ?? undefined,
            `Hot-swapped from Standby Pool (${claimed.latencyMs ?? '?'}ms)`
          );
          try {
            db.prepare("UPDATE configs SET is_active = 1, success_count = success_count + 1, last_status = 'working', consecutive_failures = 0 WHERE id = ?").run(claimed.configRow.id);
          } catch {}
        }
      } finally {
        await claimed.terminate().catch(() => {});
      }
    };

    return {
      swapped: true,
      immediateHttpPort: claimed.httpPort,
      immediateSocksPort: claimed.socksPort,
      newEgressIp: claimed.egressIp,
      newConfigId: claimed.configRow.id,
      finalize
    };
  }

  /**
   * Return the set of egress IPs currently held by running slots (optionally excluding one slot).
   */
  public getActiveEgressIps(excludeSlotId?: number): Set<string> {
    const ips = new Set<string>();
    const slots = this.listSlots();
    for (const s of slots) {
      if (excludeSlotId !== undefined && s.slotId === excludeSlotId) continue;
      if ((s.status === 'running' || s.status === 'degraded') && s.egressIp) {
        ips.add(s.egressIp);
      }
    }
    return ips;
  }

  /**
   * Return the set of config IDs currently bound to running slots (optionally excluding one slot).
   */
  public getActiveConfigIds(excludeSlotId?: number): Set<number> {
    const ids = new Set<number>();
    const slots = this.listSlots();
    for (const s of slots) {
      if (excludeSlotId !== undefined && s.slotId === excludeSlotId) continue;
      if ((s.status === 'running' || s.status === 'degraded') && s.config?.id) {
        ids.add(s.config.id);
      }
    }
    return ids;
  }

  /**
   * Prune session leases whose client PID is no longer alive.
   */
  public pruneDeadLeases(): number {
    const rows = db.prepare('SELECT lease_id, pid FROM session_leases WHERE pid IS NOT NULL').all() as Array<{
      lease_id: string;
      pid: number;
    }>;
    let removed = 0;
    const delStmt = db.prepare('DELETE FROM session_leases WHERE lease_id = ?');
    for (const row of rows) {
      if (row.pid && !Platform.isProcessAlive(row.pid)) {
        delStmt.run(row.lease_id);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Acquire a session lease on an explicit slot or via smart auto-balancing across running slots.
   */
  public acquireLease(options?: {
    slotId?: number;
    pid?: number;
    cwd?: string;
    label?: string;
  }): LeaseResult {
    this.pruneDeadLeases();
    this.ensureSlotRowExists(1);

    let chosenSlot: SlotInfo | null = null;

    if (options?.slotId !== undefined) {
      chosenSlot = this.getSlot(options.slotId);
      if (!chosenSlot) {
        throw new Error(`Slot ${options.slotId} does not exist.`);
      }
    } else {
      const allSlots = this.listSlots();
      const runningSlots = allSlots.filter((s) => s.status === 'running');
      if (runningSlots.length > 0) {
        runningSlots.sort((a, b) => {
          if (a.leases.length !== b.leases.length) return a.leases.length - b.leases.length;
          const latA = a.latencyMs && a.latencyMs > 0 ? a.latencyMs : Number.MAX_SAFE_INTEGER;
          const latB = b.latencyMs && b.latencyMs > 0 ? b.latencyMs : Number.MAX_SAFE_INTEGER;
          if (latA !== latB) return latA - latB;
          return a.slotId - b.slotId;
        });
        chosenSlot = runningSlots[0];
      } else {
        chosenSlot = allSlots.find((s) => s.slotId === 1) || allSlots[0];
      }
    }

    const leaseId = crypto.randomUUID();
    const pid = options?.pid && Number.isInteger(options.pid) && options.pid > 0 ? options.pid : null;
    const cwd = options?.cwd ? String(options.cwd).slice(0, 500) : null;
    const label = options?.label ? String(options.label).slice(0, 120) : null;

    db.prepare(`
      INSERT INTO session_leases (lease_id, slot_id, pid, cwd, label)
      VALUES (?, ?, ?, ?, ?)
    `).run(leaseId, chosenSlot.slotId, pid, cwd, label);

    this.emitSlotsChanged();

    return {
      leaseId,
      slotId: chosenSlot.slotId,
      label: chosenSlot.label,
      socksPort: chosenSlot.socksPort,
      httpPort: chosenSlot.httpPort,
      egressIp: chosenSlot.egressIp,
      status: chosenSlot.status
    };
  }

  public releaseLease(leaseId: string): boolean {
    const info = db.prepare('DELETE FROM session_leases WHERE lease_id = ?').run(leaseId);
    if (info.changes > 0) {
      this.emitSlotsChanged();
      return true;
    }
    return false;
  }

  /**
   * Start background health check monitor (unref'd interval so process exit is never blocked).
   */
  public startHealthMonitor(onFailoverNeeded: (slotId: number) => Promise<void>): void {
    if (this.healthTimer) return;
    this.lastHealthCheckAt = Date.now();

    this.healthTimer = setInterval(() => {
      if (this.healthCheckInProgress) return;
      const enabled = getSetting('auto_failover_enabled', 'true') === 'true';
      if (!enabled) return;

      const intervalSec = Math.max(15, parseInt(getSetting('health_check_interval_seconds', '60'), 10) || 60);
      if (Date.now() - this.lastHealthCheckAt < intervalSec * 1000) {
        return;
      }

      this.lastHealthCheckAt = Date.now();
      this.runHealthCheckCycle(onFailoverNeeded).catch((err) => {
        console.error('[SlotManager] Health check error:', err?.message || err);
      });
    }, 10000);

    this.healthTimer.unref();
  }

  public stopHealthMonitor(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  private async runHealthCheckCycle(onFailoverNeeded: (slotId: number) => Promise<void>): Promise<void> {
    this.healthCheckInProgress = true;
    try {
      const slots = db.prepare(`
        SELECT slot_id, http_port, status, config_id, consecutive_health_failures
        FROM proxy_slots
        WHERE status IN ('running', 'degraded') AND config_id IS NOT NULL
        ORDER BY slot_id ASC
      `).all() as Array<{
        slot_id: number;
        http_port: number;
        status: string;
        config_id: number;
        consecutive_health_failures: number;
      }>;

      for (const s of slots) {
        if (this.rotatingSlots.has(s.slot_id)) continue;

        const alive = this.isSlotRunning(s.slot_id);
        let healthy = false;
        let latencyMs: number | null = null;
        let egressIp: string | null = null;

        if (alive) {
          const probe = await LatencyTester.testProxyHttp(s.http_port, 3000);
          healthy = probe.success;
          if (probe.success) {
            latencyMs = probe.latencyMs;
            egressIp = probe.egressIp || null;
          }
        }

        if (healthy) {
          db.prepare(`
            UPDATE proxy_slots SET
              status = 'running',
              consecutive_health_failures = 0,
              last_checked_at = datetime('now'),
              latency_ms = COALESCE(?, latency_ms),
              egress_ip = COALESCE(?, egress_ip)
            WHERE slot_id = ?
          `).run(latencyMs, egressIp, s.slot_id);
          this.emitSlotsChanged();
        } else {
          const failures = (s.consecutive_health_failures || 0) + 1;
          db.prepare(`
            UPDATE proxy_slots SET
              status = 'degraded',
              consecutive_health_failures = ?,
              last_checked_at = datetime('now')
            WHERE slot_id = ?
          `).run(failures, s.slot_id);
          this.emitSlotsChanged();

          if (!alive || failures >= 2) {
            const autoEnabled = getSetting('auto_failover_enabled', 'true') === 'true';
            if (autoEnabled && !this.rotatingSlots.has(s.slot_id)) {
              await onFailoverNeeded(s.slot_id);
            }
          }
        }
      }
    } finally {
      this.healthCheckInProgress = false;
    }
  }

  private persistSlotConfigToDb(
    slotId: number,
    cfg: ActiveConfigInfo,
    pid: number | null,
    status: SlotStatus
  ): void {
    const slotRow = db.prepare('SELECT socks_port, http_port FROM proxy_slots WHERE slot_id = ?').get(slotId) as {
      socks_port: number;
      http_port: number;
    };
    try {
      db.prepare(`
        UPDATE proxy_slots SET
          config_id = ?,
          pid = ?,
          egress_ip = ?,
          latency_ms = ?,
          status = ?,
          reason = ?,
          connected_at = ?,
          consecutive_health_failures = 0
        WHERE slot_id = ?
      `).run(
        cfg.id,
        pid,
        cfg.egress_ip || null,
        cfg.latency_ms ?? null,
        status,
        cfg.reason || null,
        cfg.connected_at,
        slotId
      );

      // Mirror Slot 1 into legacy active_connection table for backward compatibility
      if (slotId === 1) {
        db.prepare(`
          INSERT INTO active_connection (id, config_id, pid, socks_port, http_port, egress_ip, latency_ms, reason, connected_at)
          VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            config_id = excluded.config_id,
            pid = excluded.pid,
            socks_port = excluded.socks_port,
            http_port = excluded.http_port,
            egress_ip = excluded.egress_ip,
            latency_ms = excluded.latency_ms,
            reason = excluded.reason,
            connected_at = excluded.connected_at
        `).run(
          cfg.id,
          pid,
          slotRow.socks_port,
          slotRow.http_port,
          cfg.egress_ip || null,
          cfg.latency_ms ?? null,
          cfg.reason || null,
          cfg.connected_at
        );
      }
    } catch (e) {
      console.error(`[SlotManager] Failed to persist Slot ${slotId} DB state:`, e);
    }
  }

  private clearSlotDbState(slotId: number, emitEvent: boolean): void {
    try {
      const prev = db.prepare('SELECT config_id FROM proxy_slots WHERE slot_id = ?').get(slotId) as {
        config_id: number | null;
      } | undefined;

      db.prepare(`
        UPDATE proxy_slots SET
          config_id = NULL,
          pid = NULL,
          egress_ip = NULL,
          latency_ms = NULL,
          status = 'idle',
          consecutive_health_failures = 0
        WHERE slot_id = ?
      `).run(slotId);

      if (prev?.config_id) {
        const stillUsed = db.prepare('SELECT COUNT(*) as cnt FROM proxy_slots WHERE config_id = ? AND status != ?')
          .get(prev.config_id, 'idle') as { cnt: number };
        if (!stillUsed || stillUsed.cnt === 0) {
          db.prepare('UPDATE configs SET is_active = 0 WHERE id = ?').run(prev.config_id);
        }
      }

      if (slotId === 1) {
        db.prepare('DELETE FROM active_connection WHERE id = 1').run();
      }
    } catch {}

    this.saveStateFiles();
    if (emitEvent) {
      this.emitSlotsChanged();
    }
  }

  private saveStateFiles(): void {
    const entries: PersistedSlotStateEntry[] = [];
    const slotRows = db.prepare('SELECT slot_id, socks_port, http_port FROM proxy_slots ORDER BY slot_id ASC').all() as Array<{
      slot_id: number;
      socks_port: number;
      http_port: number;
    }>;

    for (const row of slotRows) {
      const rt = this.runtimes.get(row.slot_id);
      const pid = rt?.childProcess?.pid ?? rt?.ownershipRecord?.pid;
      if (pid && rt?.currentConfig && Platform.isProcessAlive(pid)) {
        entries.push({
          slotId: row.slot_id,
          pid,
          socksPort: row.socks_port,
          httpPort: row.http_port,
          config: rt.currentConfig,
          ownershipRecord: rt.ownershipRecord
        });
      }
    }

    try {
      safeWriteSensitiveFile(this.slotsStatePath, JSON.stringify({ slots: entries }, null, 2));
    } catch (e) {
      console.error('[SlotManager] Failed to save slots-state.json:', e);
    }

    // Mirror Slot 1 into legacy active-connection.json
    const slot1 = entries.find((e) => e.slotId === 1);
    try {
      if (slot1) {
        safeWriteSensitiveFile(this.legacyStatePath, JSON.stringify({
          pid: slot1.pid,
          config: slot1.config,
          ownershipRecord: slot1.ownershipRecord
        }, null, 2));
      } else if (fs.existsSync(this.legacyStatePath)) {
        fs.unlinkSync(this.legacyStatePath);
      }
    } catch {}
  }

  private recoverPreviousProcesses(): void {
    const recoveredSlotIds = new Set<number>();

    if (fs.existsSync(this.slotsStatePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.slotsStatePath, 'utf-8'));
        const entries: PersistedSlotStateEntry[] = Array.isArray(parsed?.slots) ? parsed.slots : [];
        for (const entry of entries) {
          if (!entry?.pid || !entry?.slotId) continue;
          const record: ProcessOwnershipRecord = entry.ownershipRecord || {
            pid: entry.pid,
            configPath: this.getSlotConfigPath(entry.slotId),
            executablePath: this.binPath
          };

          if (Platform.verifyProcessOwnership(record)) {
            this.ensureSlotRowExists(entry.slotId);
            const rt = this.getRuntime(entry.slotId);
            rt.currentConfig = entry.config;
            rt.ownershipRecord = record;
            recoveredSlotIds.add(entry.slotId);
            console.log(`[SlotManager] Re-attached to owned Xray instance for Slot ${entry.slotId} (PID: ${entry.pid})`);
          } else {
            console.warn(`[SlotManager] Stale Slot ${entry.slotId} PID ${entry.pid} discarded: ownership check failed.`);
            this.clearSlotDbState(entry.slotId, false);
          }
        }
      } catch {
        // ignore corrupt state file
      }
    }

    // Legacy fallback recovery for Slot 1 if not already recovered from slots-state.json
    if (!recoveredSlotIds.has(1) && fs.existsSync(this.legacyStatePath)) {
      try {
        const state = JSON.parse(fs.readFileSync(this.legacyStatePath, 'utf-8'));
        if (state?.pid) {
          const record: ProcessOwnershipRecord = state.ownershipRecord || {
            pid: state.pid,
            configPath: this.activeConfigPath,
            executablePath: this.binPath
          };
          if (Platform.verifyProcessOwnership(record)) {
            const rt = this.getRuntime(1);
            rt.currentConfig = state.config;
            rt.ownershipRecord = record;
            recoveredSlotIds.add(1);
            console.log(`[SlotManager] Re-attached to legacy Slot 1 Xray instance (PID: ${state.pid})`);
          } else {
            console.warn(`[SlotManager] Stale legacy PID ${state.pid} discarded: ownership check failed.`);
            this.clearSlotDbState(1, false);
          }
        }
      } catch {
        this.clearSlotDbState(1, false);
      }
    }

    // Ensure DB rows for non-recovered slots are reset to idle
    const activeRows = db.prepare("SELECT slot_id FROM proxy_slots WHERE status IN ('running', 'degraded', 'starting', 'rotating')").all() as Array<{
      slot_id: number;
    }>;
    for (const row of activeRows) {
      if (!recoveredSlotIds.has(row.slot_id)) {
        this.clearSlotDbState(row.slot_id, false);
      }
    }

    this.saveStateFiles();
  }

  private async probePort(host: string, port: number, timeoutMs: number): Promise<boolean> {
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

  private emitSlotsChanged(): void {
    try {
      this.emit('slots_changed', this.listSlots());
    } catch {}
  }
}
