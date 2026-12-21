import express, { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { db, initDatabase, getSetting, setSetting } from './db/database';
import { VpnEngine } from './vpn/vpn-engine';
import { SlotManager } from './vpn/slot-manager';
import { StandbyPool } from './vpn/standby-pool';
import { FailoverGateway, createFailoverGatewayRouter } from './vpn/failover-gateway';
import { OpenCodeService, APPROVED_FREE_MODELS } from './opencode/opencode-service';
import { ConnectionOrchestrator } from './orchestrator/connection-orchestrator';
import { ConfigFetcher } from './discovery/config-fetcher';
import { LatencyTester } from './tester/latency-tester';
import { PrivilegeWizard } from './security/privilege-wizard';
import {
  createCorsMiddleware,
  createSecurityGuardMiddleware,
  createAuthMiddleware,
  resolveBindHost,
  validateRemoteBindingConfig,
  setActiveBindHost,
  DEFAULT_BIND_HOST,
  maskAddress,
  sanitizeSubscriptionUrl
} from './security/api-guard';

export const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const { host: INITIAL_BIND_HOST, warning: hostWarning } = resolveBindHost();
if (hostWarning) {
  console.warn(hostWarning);
}
setActiveBindHost(INITIAL_BIND_HOST);

// Security Hardening: Restricted CORS with development-only origin allowlist
app.use(createCorsMiddleware(PORT, INITIAL_BIND_HOST));

// Security Hardening: Guard middleware for Host header validation and CSRF protection
app.use(createSecurityGuardMiddleware(PORT, INITIAL_BIND_HOST));

// Security Hardening: Mandatory Bearer token authentication for remote access
app.use(createAuthMiddleware());

// Transparent Local Failover Gateway (mounted before express.json to preserve raw streaming bodies)
app.use('/gateway', createFailoverGatewayRouter());

app.use(express.json({ limit: '10mb' }));

// Initialize SQLite database
initDatabase();

const orchestrator = ConnectionOrchestrator.getInstance();
const vpn = VpnEngine.getInstance();
const slotManager = SlotManager.getInstance();
const standbyPool = StandbyPool.getInstance();
const failoverGateway = FailoverGateway.getInstance();
const opencode = OpenCodeService.getInstance();

// Server-Sent Events (SSE) clients
const sseClients: Set<Response> = new Set();

function broadcastSse(payloadObj: Record<string, any>): void {
  const payload = `data: ${JSON.stringify(payloadObj)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}

orchestrator.on('progress', (data) => {
  broadcastSse(data);
});

slotManager.on('slots_changed', (slots) => {
  broadcastSse({
    type: 'slots_changed',
    slots,
    activeConnection: vpn.getActiveConfig()
  });
});

standbyPool.on('standby_changed', (standby) => {
  broadcastSse({
    type: 'standby_changed',
    standbyPool: standby
  });
});

standbyPool.on('cooldowns_changed', (cooldowns) => {
  broadcastSse({
    type: 'cooldowns_changed',
    cooldowns
  });
});

failoverGateway.on('failover', (evt) => {
  broadcastSse({
    type: 'gateway_failover',
    failover: evt,
    slots: slotManager.listSlots(),
    standbyPool: standbyPool.listStandby(),
    cooldowns: standbyPool.listActiveCooldowns()
  });
});

// SSE endpoint
app.get('/api/events', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  sseClients.add(res);

  // Send initial state immediately
  res.write(`data: ${JSON.stringify({
    phase: orchestrator.getStatus().phase,
    message: orchestrator.getStatus().message,
    stats: orchestrator.getStatus().stats,
    activeConnection: vpn.getActiveConfig(),
    slots: slotManager.listSlots(),
    standbyPool: standbyPool.listStandby(),
    cooldowns: standbyPool.listActiveCooldowns()
  })}\n\n`);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

// Dashboard Status
app.get('/api/status', async (req: Request, res: Response) => {
  const status = orchestrator.getStatus();
  const normalIp = await LatencyTester.getNormalPublicIp();
  res.json({
    ...status,
    normalIp,
    socksPort: getSetting('socks_port', '10808'),
    httpPort: getSetting('http_port', '10809'),
    scanCandidateLimit: getSetting('scan_candidate_limit', '100'),
    slotCount: parseInt(getSetting('slot_count', '3'), 10) || 3,
    autoFailoverEnabled: getSetting('auto_failover_enabled', 'true') === 'true',
    healthCheckIntervalSeconds: parseInt(getSetting('health_check_interval_seconds', '60'), 10) || 60,
    standbyPoolSize: standbyPool.getTargetPoolSize(),
    gatewayMaxRetries: failoverGateway.getMaxRetries(),
    standbyPool: standbyPool.listStandby(),
    cooldowns: standbyPool.listActiveCooldowns(),
    verificationModel: opencode.getApprovedVerificationModel(),
    approvedFreeModels: APPROVED_FREE_MODELS
  });
});

// Trigger "Find Working Connection" (single or multi-slot)
app.post('/api/workflow/start', async (req: Request, res: Response) => {
  const forceRefresh = Boolean(req.body.forceRefresh);
  const scanLimit = req.body.scanLimit;
  const targetCount = req.body.targetCount !== undefined ? parseInt(String(req.body.targetCount), 10) : undefined;
  const slotIds = Array.isArray(req.body.slotIds) ? req.body.slotIds.map((n: any) => parseInt(String(n), 10)).filter((n: number) => Number.isInteger(n) && n >= 1) : undefined;

  if (orchestrator.getStatus().isRunning) {
    return res.status(409).json({ error: 'Testing workflow already running' });
  }

  // Run asynchronously so response is returned immediately
  if ((targetCount && targetCount > 1) || (slotIds && slotIds.length > 0)) {
    orchestrator.findWorkingConnectionsForSlots({ targetCount, slotIds, forceRefreshSources: forceRefresh, scanLimit }).catch((err) => {
      console.error('Multi-slot workflow error:', err);
    });
  } else {
    orchestrator.findWorkingConnection(forceRefresh, scanLimit).catch((err) => {
      console.error('Workflow error:', err);
    });
  }

  res.json({ success: true, message: 'Workflow started' });
});

// =========================================================================
// Multi-Slot & Session Lease API
// =========================================================================

app.get('/api/slots', (req: Request, res: Response) => {
  res.json({ slots: slotManager.listSlots() });
});

app.post('/api/slots', (req: Request, res: Response) => {
  try {
    const { slotId, label, socksPort, httpPort } = req.body || {};
    const slot = slotManager.createSlot({
      slotId: slotId !== undefined ? parseInt(String(slotId), 10) : undefined,
      label: typeof label === 'string' ? label : undefined,
      socksPort: socksPort !== undefined ? parseInt(String(socksPort), 10) : undefined,
      httpPort: httpPort !== undefined ? parseInt(String(httpPort), 10) : undefined
    });
    res.status(201).json({ success: true, slot, slots: slotManager.listSlots() });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// Lease endpoints must be defined before :slotId param routes
app.post('/api/slots/lease', (req: Request, res: Response) => {
  try {
    const { slotId, pid, cwd, label } = req.body || {};
    const parsedSlotId = slotId !== undefined && slotId !== null && slotId !== '' ? parseInt(String(slotId), 10) : undefined;
    if (parsedSlotId !== undefined && (!Number.isInteger(parsedSlotId) || parsedSlotId < 1)) {
      return res.status(400).json({ error: 'Invalid slotId parameter' });
    }
    const parsedPid = pid !== undefined && pid !== null ? parseInt(String(pid), 10) : undefined;
    const lease = slotManager.acquireLease({
      slotId: parsedSlotId,
      pid: parsedPid && Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : undefined,
      cwd: typeof cwd === 'string' ? cwd : undefined,
      label: typeof label === 'string' ? label : undefined
    });
    res.json({ success: true, ...lease });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/slots/lease/:leaseId', (req: Request, res: Response) => {
  const leaseId = String(req.params.leaseId);
  const released = slotManager.releaseLease(leaseId);
  res.json({ success: true, released });
});

app.post('/api/slots/fill', (req: Request, res: Response) => {
  if (orchestrator.getStatus().isRunning) {
    return res.status(409).json({ error: 'Testing workflow already running' });
  }
  const forceRefresh = Boolean(req.body?.forceRefresh);
  const scanLimit = req.body?.scanLimit;
  const targetCount = req.body?.targetCount !== undefined
    ? parseInt(String(req.body.targetCount), 10)
    : (parseInt(getSetting('slot_count', '3'), 10) || 3);
  const slotIds = Array.isArray(req.body?.slotIds)
    ? req.body.slotIds.map((n: any) => parseInt(String(n), 10)).filter((n: number) => Number.isInteger(n) && n >= 1)
    : undefined;

  orchestrator.findWorkingConnectionsForSlots({
    targetCount,
    slotIds,
    forceRefreshSources: forceRefresh,
    scanLimit
  }).catch((err) => {
    console.error('Slot fill error:', err);
  });

  res.json({ success: true, message: 'Multi-slot fill started', targetCount });
});

app.post('/api/slots/stop-all', async (req: Request, res: Response) => {
  await slotManager.stopAll();
  res.json({ success: true, slots: slotManager.listSlots() });
});

app.patch('/api/slots/:slotId', async (req: Request, res: Response) => {
  try {
    const slotId = parseInt(String(req.params.slotId), 10);
    if (!Number.isInteger(slotId) || slotId < 1) {
      return res.status(400).json({ error: 'Invalid slotId' });
    }
    const { label, socksPort, httpPort } = req.body || {};
    const slot = await slotManager.updateSlot(slotId, {
      label: typeof label === 'string' ? label : undefined,
      socksPort: socksPort !== undefined ? parseInt(String(socksPort), 10) : undefined,
      httpPort: httpPort !== undefined ? parseInt(String(httpPort), 10) : undefined
    });
    res.json({ success: true, slot, slots: slotManager.listSlots() });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/slots/:slotId', async (req: Request, res: Response) => {
  try {
    const slotId = parseInt(String(req.params.slotId), 10);
    if (!Number.isInteger(slotId) || slotId < 1) {
      return res.status(400).json({ error: 'Invalid slotId' });
    }
    await slotManager.deleteSlot(slotId);
    res.json({ success: true, slots: slotManager.listSlots() });
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/slots/:slotId/activate', async (req: Request, res: Response) => {
  const slotId = parseInt(String(req.params.slotId), 10);
  const configId = parseInt(String(req.body?.configId), 10);
  const row = db.prepare('SELECT * FROM configs WHERE id = ?').get(configId) as any;
  if (!row) {
    return res.status(404).json({ error: 'Configuration not found' });
  }
  const slot = slotManager.getSlot(slotId);
  if (!slot) {
    return res.status(404).json({ error: `Slot ${slotId} not found` });
  }
  const started = await slotManager.startSlot(slotId, row, false);
  if (!started) {
    return res.status(500).json({ error: `Failed to start proxy engine for Slot ${slotId}` });
  }
  slotManager.lockSlotConfig(slotId, row, row.last_latency_ms ?? undefined, undefined, `Manually activated on Slot #${slotId}`);
  db.prepare('UPDATE configs SET is_active = 1 WHERE id = ?').run(configId);
  res.json({ success: true, slot: slotManager.getSlot(slotId), slots: slotManager.listSlots() });
});

app.post('/api/slots/:slotId/stop', async (req: Request, res: Response) => {
  const slotId = parseInt(String(req.params.slotId), 10);
  await slotManager.stopSlot(slotId);
  res.json({ success: true, slot: slotManager.getSlot(slotId), slots: slotManager.listSlots() });
});

app.post('/api/slots/:slotId/test', async (req: Request, res: Response) => {
  const slotId = parseInt(String(req.params.slotId), 10);
  const slot = slotManager.getSlot(slotId);
  if (!slot || !slot.config) {
    return res.status(400).json({ error: `No active configuration on Slot ${slotId}` });
  }
  const proxyTest = await LatencyTester.testProxyHttp(slot.httpPort, 3000);
  const opencodeTest = await opencode.testOpenCodeConnection(slot.httpPort, slot.socksPort, 15);
  res.json({ slotId, active: slot.config, proxyTest, opencodeTest });
});

app.post('/api/slots/:slotId/rotate', async (req: Request, res: Response) => {
  const slotId = parseInt(String(req.params.slotId), 10);
  const result = await orchestrator.rotateSlot(slotId);
  res.status(result.success ? 200 : 500).json({ ...result, slots: slotManager.listSlots() });
});

// =========================================================================
// Hot Standby Pool & IP Cooldown API
// =========================================================================

app.get('/api/standby', (req: Request, res: Response) => {
  res.json({
    standby: standbyPool.listStandby(),
    cooldowns: standbyPool.listActiveCooldowns(),
    standbyPoolSize: standbyPool.getTargetPoolSize(),
    isReplenishing: standbyPool.isReplenishing()
  });
});

app.post('/api/standby/replenish', (req: Request, res: Response) => {
  if (standbyPool.isReplenishing()) {
    return res.status(409).json({ error: 'Standby pool replenishment already running' });
  }
  standbyPool.replenish().catch((err) => {
    console.error('[StandbyPool] Replenish error:', err);
  });
  res.json({ success: true, message: 'Standby pool replenishment started' });
});

app.get('/api/cooldowns', (req: Request, res: Response) => {
  res.json({ cooldowns: standbyPool.listActiveCooldowns() });
});

app.delete('/api/cooldowns/:ip', (req: Request, res: Response) => {
  const ip = decodeURIComponent(String(req.params.ip));
  const cleared = standbyPool.clearCooldown(ip);
  res.json({ success: true, cleared, cooldowns: standbyPool.listActiveCooldowns() });
});

// Update Settings
app.post('/api/settings', (req: Request, res: Response) => {
  const { key, value } = req.body;
  if (!key || typeof key !== 'string') {
    return res.status(400).json({ error: 'Setting key is required' });
  }
  setSetting(key, String(value));
  res.json({ success: true, key, value });
});

// Stop Testing
app.post('/api/workflow/stop', (req: Request, res: Response) => {
  orchestrator.stopTesting();
  res.json({ success: true, message: 'Workflow cancellation requested' });
});

// Disconnect VPN
app.post('/api/vpn/disconnect', async (req: Request, res: Response) => {
  await vpn.stop();
  res.json({ success: true, message: 'VPN disconnected' });
});

// Test current active connection
app.post('/api/vpn/test-current', async (req: Request, res: Response) => {
  const active = vpn.getActiveConfig();
  if (!active) {
    return res.status(400).json({ error: 'No active VPN configuration' });
  }

  const httpPort = parseInt(getSetting('http_port', '10809'), 10);
  const socksPort = parseInt(getSetting('socks_port', '10808'), 10);

  const proxyTest = await LatencyTester.testProxyHttp(httpPort, 3000);
  const opencodeTest = await opencode.testOpenCodeConnection(httpPort, socksPort, 15);

  res.json({
    active,
    proxyTest,
    opencodeTest
  });
});

// Get Paginated & Filtered Configurations
app.get('/api/configs', (req: Request, res: Response) => {
  const page = parseInt(req.query.page as string, 10) || 1;
  const limit = Math.min(parseInt(req.query.limit as string, 10) || 20, 100);
  const offset = (page - 1) * limit;
  const status = (req.query.status as string) || '';
  const protocol = (req.query.protocol as string) || '';
  const search = (req.query.search as string) || '';

  let whereClauses: string[] = [];
  let params: any[] = [];

  if (status) {
    whereClauses.push('last_status = ?');
    params.push(status);
  }
  if (protocol) {
    whereClauses.push('protocol = ?');
    params.push(protocol);
  }
  if (search) {
    whereClauses.push('(remark LIKE ? OR address LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }

  const whereStr = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const total = (db.prepare(`SELECT COUNT(*) as count FROM configs ${whereStr}`).get(...params) as any)?.count || 0;
  const items = db.prepare(`
    SELECT
      id, protocol, address, port, remark, security, network,
      last_tested_at, last_latency_ms, last_status, consecutive_failures, success_count, is_active, created_at
    FROM configs
    ${whereStr}
    ORDER BY is_active DESC, success_count DESC, id ASC
    LIMIT ? OFFSET ?
  `).all(...params, limit, offset);

  res.json({
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit)
    }
  });
});

// Manually test a single configuration
app.post('/api/configs/test-single', async (req: Request, res: Response) => {
  const configId = parseInt(req.body.id, 10);
  const row = db.prepare('SELECT * FROM configs WHERE id = ?').get(configId) as any;
  if (!row) {
    return res.status(404).json({ error: 'Configuration not found' });
  }

  const httpPort = parseInt(getSetting('http_port', '10809'), 10);
  const socksPort = parseInt(getSetting('socks_port', '10808'), 10);

  const tcp = await LatencyTester.testRemoteTcp(row.address, row.port, 2000);
  if (!tcp.reachable) {
    return res.json({
      success: false,
      step: 'tcp',
      error: `TCP Unreachable: ${tcp.error}`
    });
  }

  const started = await vpn.start(row, socksPort, httpPort);
  if (!started) {
    return res.json({
      success: false,
      step: 'vpn_start',
      error: 'Proxy engine failed to start'
    });
  }

  const proxyTest = await LatencyTester.testProxyHttp(httpPort, 3500);
  if (!proxyTest.success) {
    await vpn.stop();
    return res.json({
      success: false,
      step: 'proxy_probe',
      error: proxyTest.error
    });
  }

  const opencodeTest = await opencode.testOpenCodeConnection(httpPort, socksPort, 15);
  await vpn.stop();

  res.json({
    success: opencodeTest.category === 'SUCCESS',
    tcp,
    proxyTest,
    opencodeTest
  });
});

// Manually activate a configuration (supports optional slotId, defaults to 1)
app.post('/api/configs/:id/activate', async (req: Request, res: Response) => {
  const id = parseInt(String(req.params.id), 10);
  const slotId = req.body?.slotId !== undefined ? parseInt(String(req.body.slotId), 10) : 1;
  const row = db.prepare('SELECT * FROM configs WHERE id = ?').get(id) as any;
  if (!row) {
    return res.status(404).json({ error: 'Configuration not found' });
  }
  const slot = slotManager.getSlot(slotId);
  if (!slot) {
    return res.status(404).json({ error: `Slot ${slotId} not found` });
  }

  const started = await slotManager.startSlot(slotId, row, false);
  if (!started) {
    return res.status(500).json({ error: 'Failed to start proxy engine' });
  }

  slotManager.lockSlotConfig(slotId, row, row.last_latency_ms ?? undefined, undefined, `Manually activated on Slot #${slotId}`);
  db.prepare('UPDATE configs SET is_active = 1 WHERE id = ?').run(id);

  res.json({
    success: true,
    message: `Activated ${row.remark || row.address} on Slot #${slotId}`,
    active: vpn.getActiveConfig(),
    slot: slotManager.getSlot(slotId),
    slots: slotManager.listSlots()
  });
});

// Delete a configuration
app.delete('/api/configs/:id', (req: Request, res: Response) => {
  const id = parseInt(String(req.params.id), 10);
  db.prepare('DELETE FROM configs WHERE id = ?').run(id);
  res.json({ success: true, message: 'Configuration deleted' });
});

// Import Configurations or raw text
app.post('/api/configs/import', (req: Request, res: Response) => {
  const { rawText, name } = req.body;
  if (!rawText || typeof rawText !== 'string') {
    return res.status(400).json({ error: 'Missing rawText parameter' });
  }

  const result = ConfigFetcher.importRawText(rawText, name);
  res.json({ success: true, ...result });
});

// Get GitHub Sources (with sensitive query tokens redacted)
app.get('/api/sources', (req: Request, res: Response) => {
  const sources = db.prepare('SELECT * FROM sources ORDER BY id ASC').all() as any[];
  const sanitizedSources = sources.map((s) => ({
    ...s,
    url: sanitizeSubscriptionUrl(s.url)
  }));
  res.json({ sources: sanitizedSources });
});

// Add Source
app.post('/api/sources', (req: Request, res: Response) => {
  const { name, url } = req.body;
  if (!name || !url) {
    return res.status(400).json({ error: 'Name and URL are required' });
  }

  try {
    const result = db.prepare('INSERT INTO sources (name, url) VALUES (?, ?)').run(name, url);
    res.json({ success: true, id: result.lastInsertRowid });
  } catch (err: any) {
    res.status(409).json({ error: 'Source URL already exists' });
  }
});

// Refresh single source
app.post('/api/sources/:id/refresh', async (req: Request, res: Response) => {
  const id = parseInt(String(req.params.id), 10);
  const summaries = await ConfigFetcher.fetchAllSources(id);
  res.json({ success: true, summary: summaries[0] });
});

// Refresh all sources
app.post('/api/sources/refresh-all', async (req: Request, res: Response) => {
  const summaries = await ConfigFetcher.fetchAllSources();
  res.json({ success: true, summaries });
});

// Delete Source
app.delete('/api/sources/:id', (req: Request, res: Response) => {
  const id = parseInt(String(req.params.id), 10);
  db.prepare('DELETE FROM sources WHERE id = ?').run(id);
  res.json({ success: true });
});

// Diagnostics
app.get('/api/diagnostics', (req: Request, res: Response) => {
  const opencodeInfo = { ...opencode.getInfo() };
  const userHome = os.homedir() || process.env.USERPROFILE || process.env.HOME || '';
  const sanitizePath = (p?: string): string => {
    if (!p) return '';
    if (userHome) {
      const normalizedP = path.normalize(p);
      const normalizedHome = path.normalize(userHome);
      if (normalizedP.toLowerCase().startsWith(normalizedHome.toLowerCase())) {
        return '~' + normalizedP.slice(normalizedHome.length);
      }
    }
    return p;
  };

  opencodeInfo.configPath = sanitizePath(opencodeInfo.configPath);
  const privilegeStatus = { ...PrivilegeWizard.checkStatus() };
  privilegeStatus.setupScriptPath = sanitizePath(privilegeStatus.setupScriptPath);
  const launcherPath = sanitizePath(opencode.getLauncherPath());
  const history = db.prepare(`
    SELECT h.*, c.remark, c.protocol, c.address, c.port
    FROM test_history h
    JOIN configs c ON h.config_id = c.id
    ORDER BY h.id DESC
    LIMIT 15
  `).all() as any[];

  const sanitizedHistory = history.map((item) => ({
    ...item,
    address: maskAddress(item.address)
  }));

  res.json({
    opencode: opencodeInfo,
    privilege: privilegeStatus,
    launcherScript: launcherPath,
    history: sanitizedHistory
  });
});

// Serve static frontend files if built
const frontendDist = path.resolve(__dirname, '../frontend/dist');
if (fs.existsSync(frontendDist)) {
  app.use(express.static(frontendDist));
  app.use((req: Request, res: Response) => {
    res.sendFile(path.join(frontendDist, 'index.html'));
  });
}

export function startServer(port: number = PORT, host?: string) {
  const { host: bindHost, warning } = resolveBindHost(host);
  if (warning) {
    console.warn(warning);
  }
  // Validate that remote binding is protected by an API key
  validateRemoteBindingConfig(bindHost, process.env.OPENCODE_ROUTER_API_KEY);
  setActiveBindHost(bindHost);

  return app.listen(port, bindHost, () => {
    slotManager.startHealthMonitor(async (slotId) => {
      await orchestrator.rotateSlot(slotId);
    });
    console.log(`[OpenCode Router] Backend server running on http://${bindHost}:${port}`);
  });
}

if (require.main === module) {
  startServer();
}
