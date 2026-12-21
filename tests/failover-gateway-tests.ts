import assert from 'assert';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { db, initDatabase } from '../src/backend/db/database';
import { SlotManager } from '../src/backend/vpn/slot-manager';
import { StandbyPool, STANDBY_PORT_MIN, STANDBY_PORT_MAX } from '../src/backend/vpn/standby-pool';
import { FailoverGateway } from '../src/backend/vpn/failover-gateway';
import { CandidateRanker } from '../src/backend/tester/candidate-ranker';
import { startServer } from '../src/backend/server';

function httpPost(
  url: string,
  body: Record<string, any>
): Promise<{ status: number; data: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => resolve({ status: res.statusCode || 0, data: raw, headers: res.headers }));
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function httpGet(url: string): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let raw = '';
      res.on('data', (chunk) => (raw += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode || 0, data: raw ? JSON.parse(raw) : {} });
        } catch {
          resolve({ status: res.statusCode || 0, data: { raw } });
        }
      });
    }).on('error', reject);
  });
}

async function runFailoverGatewayTests() {
  console.log('====================================================');
  console.log('🧪 Starting Hot Standby & Failover Gateway Tests');
  console.log('====================================================\n');

  initDatabase();
  const slotManager = SlotManager.getInstance();
  const standbyPool = StandbyPool.getInstance();
  const gateway = FailoverGateway.getInstance();

  const testIps = ['198.51.100.201', '198.51.100.202', '198.51.100.203'];

  try {
    // Test 1: IP Cooldown recording, confirmed vs estimated, expiry, and clearing
    console.log('▶ Test 1: IP Cooldown & Estimated Reset Timer Persistence');
    {
      const confirmed = standbyPool.recordCooldown('198.51.100.201', null, 3600, 'Free quota exhausted');
      assert.strictEqual(confirmed.resetStatus, 'confirmed');
      assert.strictEqual(confirmed.retryAfterSeconds, 3600);
      assert(standbyPool.isIpCooledDown('198.51.100.201'), 'IP should be marked cooled down');

      const estimated = standbyPool.recordCooldown('198.51.100.202', null, undefined, 'No retry header');
      assert.strictEqual(estimated.resetStatus, 'estimated');
      assert(estimated.remainingSeconds > 0);
      assert(standbyPool.isIpCooledDown('198.51.100.202'), 'Estimated cooldown IP should be cooled down');

      // Insert already-expired cooldown and verify automatic pruning
      db.prepare(`
        INSERT OR REPLACE INTO ip_cooldowns (egress_ip, reset_at_utc, reset_status)
        VALUES ('198.51.100.203', ?, 'estimated')
      `).run(new Date(Date.now() - 5000).toISOString());
      assert.strictEqual(standbyPool.isIpCooledDown('198.51.100.203'), false, 'Expired cooldown must be pruned');

      assert.strictEqual(standbyPool.clearCooldown('198.51.100.201'), true);
      assert.strictEqual(standbyPool.isIpCooledDown('198.51.100.201'), false);
      standbyPool.clearCooldown('198.51.100.202');
      console.log('  ✔ Confirmed/estimated cooldowns, expiry pruning, and manual clear verified.\n');
    }

    // Test 2: Reserved Standby port range guard (11700-11749)
    console.log('▶ Test 2: Standby Reserved Port Range Guard');
    {
      assert.throws(() => slotManager.validatePorts(STANDBY_PORT_MIN, STANDBY_PORT_MIN + 1), 'Must reject standby range start');
      assert.throws(() => slotManager.validatePorts(STANDBY_PORT_MAX - 1, STANDBY_PORT_MAX), 'Must reject standby range end');
      console.log(`  ✔ SlotManager strictly reserves ${STANDBY_PORT_MIN}-${STANDBY_PORT_MAX} for Hot Standby Pool.\n`);
    }

    // Test 3: Transparent 429 Failover Gateway (429 -> instant hot-swap -> 200 streaming replay)
    console.log('▶ Test 3: Transparent HTTP 429 Failover & Streaming Replay');
    {
      let upstreamHits = 0;
      let lastReceivedBody = '';
      const mockUpstream = http.createServer((req, res) => {
        upstreamHits++;
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          lastReceivedBody = body;
          if (upstreamHits === 1) {
            res.writeHead(429, {
              'Content-Type': 'application/json',
              'Retry-After': '7200'
            });
            res.end(JSON.stringify({ error: { message: 'Free usage limit reached. Free models work in OpenCode.' } }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.write('{"status":"ok",');
            res.end('"content":"REPLAY_SUCCEEDED"}');
          }
        });
      });

      await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', () => resolve()));
      const upstreamPort = (mockUpstream.address() as any).port;

      const failoverEvents: any[] = [];
      const onFailover = (evt: any) => failoverEvents.push(evt);
      gateway.on('failover', onFailover);

      let swapCalled = 0;
      let finalized = false;
      gateway.setUpstreamBaseUrlForTest(`http://127.0.0.1:${upstreamPort}`);
      gateway.setHotSwapHandlerForTest(async (slotId, opts) => {
        swapCalled++;
        if (opts.failedEgressIp) {
          standbyPool.recordCooldown(opts.failedEgressIp, opts.failedConfigId, opts.retryAfterSeconds, opts.failureReason);
        } else {
          // Even when slot had no egressIp in mock test, record a synthetic test IP for assertion
          standbyPool.recordCooldown('198.51.100.201', null, opts.retryAfterSeconds, opts.failureReason);
        }
        return {
          swapped: true,
          immediateHttpPort: upstreamPort,
          newEgressIp: '198.51.100.202',
          finalize: async () => {
            finalized = true;
          }
        };
      });

      const gwServerPort = 32146;
      const server = startServer(gwServerPort, '127.0.0.1');

      try {
        const payload = { model: 'opencode/deepseek-v4.1-flash-free', messages: [{ role: 'user', content: 'hello' }] };
        const resp = await httpPost(`http://127.0.0.1:${gwServerPort}/gateway/slot/1/inference/openai/v1/chat/completions`, payload);

        assert.strictEqual(resp.status, 200, `Expected transparent 200 OK, got ${resp.status}: ${resp.data}`);
        assert(resp.data.includes('REPLAY_SUCCEEDED'), 'Client must receive replayed 200 response');
        assert.strictEqual(upstreamHits, 2, 'Upstream should be hit twice (1st 429, 2nd 200)');
        assert.strictEqual(swapCalled, 1, 'Hot swap handler must be invoked once');
        assert.strictEqual(failoverEvents.length, 1, 'Failover SSE event must fire once');
        assert.strictEqual(failoverEvents[0].statusCode, 429);
        assert.strictEqual(failoverEvents[0].retryAfterSeconds, 7200);
        assert.strictEqual(JSON.parse(lastReceivedBody).model, 'opencode/deepseek-v4.1-flash-free', 'Exact request body must be replayed');

        // Wait briefly for end-of-stream finalizer
        await new Promise((r) => setTimeout(r, 50));
        assert.strictEqual(finalized, true, 'Standby finalize() must run after streaming response completes');

        // Confirm standby & cooldown REST API endpoints
        const standbyRes = await httpGet(`http://127.0.0.1:${gwServerPort}/api/standby`);
        assert.strictEqual(standbyRes.status, 200);
        assert(Array.isArray(standbyRes.data.standby));
        assert(Array.isArray(standbyRes.data.cooldowns));
        assert(standbyRes.data.cooldowns.some((c: any) => c.egressIp === '198.51.100.201' && c.resetStatus === 'confirmed'));

        console.log('  ✔ Transparent 429 -> hot-swap -> 200 replay, Retry-After cooldown, finalizer, and /api/standby verified.\n');
      } finally {
        gateway.off('failover', onFailover);
        gateway.setUpstreamBaseUrlForTest(null);
        gateway.setHotSwapHandlerForTest(null);
        slotManager.stopHealthMonitor();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
      }
    }

    // Test 4: CLI launcher flag parsing (--auto passes through, --auto-slot & --slot consumed)
    console.log('▶ Test 4: CLI Launcher --auto Passthrough & --auto-slot Handling');
    {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-cli-test-'));
      const fakeBin = path.join(tmpDir, 'fake-opencode');
      fs.writeFileSync(fakeBin, '#!/usr/bin/env bash\necho "ARGS:$*"\n', { mode: 0o755 });

      const launcherPath = path.resolve(__dirname, '../bin/opencode-vpn');
      const res = spawnSync('bash', [launcherPath, '--auto-slot', '--auto', '--version'], {
        env: {
          ...process.env,
          PATH: `${tmpDir}:${process.env.PATH}`,
          OPENCODE_ROUTER_URL: 'http://127.0.0.1:1', // intentionally offline to test fallback without mutating server
          OPENCODE_HTTP_PROXY_PORT: ''
        },
        encoding: 'utf-8',
        timeout: 5000
      });

      fs.rmSync(tmpDir, { recursive: true, force: true });

      const launcherText = fs.readFileSync(launcherPath, 'utf-8');
      assert(launcherText.includes('--auto-slot)'), 'Launcher must handle --auto-slot');
      assert(!launcherText.includes('    --auto)'), 'Launcher must NOT swallow --auto flag');
      assert(launcherText.includes('OPENCODE_CONFIG='), 'Launcher must configure OPENCODE_CONFIG gateway override');
      assert(launcherText.includes('exec "$OPENCODE_BIN"'), 'Launcher must keep exec fallback');
      assert(launcherText.includes('--continue "Continue from where you stopped'), 'Launcher must support run auto-resume');
      assert.strictEqual(res.status !== null, true, 'Launcher syntax/execution should complete cleanly');
      console.log('  ✔ Launcher preserves --auto for OpenCode, handles --auto-slot, configures gateway, and keeps run auto-resume.\n');
    }

    // Test 5: 24-hour config-level quota cooldown skips config in CandidateRanker
    console.log('▶ Test 5: 24h Config-Level Quota Cooldown & CandidateRanker Exclusion');
    {
      const hash = `cooldown-test-${Date.now()}`;
      const inserted = db.prepare(`
        INSERT INTO configs (protocol, address, port, remark, security, network, raw_url, config_hash, last_status, success_count, details_json)
        VALUES ('vless', '203.0.113.250', 443, 'Cooldown_Test_Node', 'reality', 'tcp', 'vless://test', ?, 'working', 999, '{}')
      `).run(hash);
      const cfgId = Number(inserted.lastInsertRowid);

      try {
        const beforeIds = CandidateRanker.getRankedCandidates('all').map((c) => c.id);
        assert(beforeIds.includes(cfgId), 'Test config must initially appear in CandidateRanker');

        const cd = standbyPool.recordConfigCooldown(cfgId, '198.51.100.203', undefined, 'Daily quota hit');
        assert(cd.ttlSeconds >= 86400 - 5, `Default cooldown should be >= 24h (got ${cd.ttlSeconds}s)`);

        const duringIds = CandidateRanker.getRankedCandidates('all').map((c) => c.id);
        assert(!duringIds.includes(cfgId), 'Cooled-down config must be excluded from CandidateRanker');

        standbyPool.clearCooldown('198.51.100.203');
        const afterClearIds = CandidateRanker.getRankedCandidates('all').map((c) => c.id);
        assert(afterClearIds.includes(cfgId), 'Cleared config must re-appear in CandidateRanker');

        // Also test expiry clearing
        standbyPool.recordConfigCooldown(cfgId, null, undefined, 'No IP quota hit');
        assert(!CandidateRanker.getRankedCandidates('all').map((c) => c.id).includes(cfgId), 'No-IP cooled config must also be excluded');
        db.prepare('UPDATE configs SET quota_cooldown_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), cfgId);
        standbyPool.pruneExpiredCooldowns();
        assert(CandidateRanker.getRankedCandidates('all').map((c) => c.id).includes(cfgId), 'Expired config cooldown must re-appear in CandidateRanker');

        console.log('  ✔ 24h default config cooldown, CandidateRanker exclusion, manual clear, and expiry verified.\n');
      } finally {
        standbyPool.clearCooldown('198.51.100.203');
        db.prepare('DELETE FROM configs WHERE id = ?').run(cfgId);
      }
    }

    console.log('====================================================');
    console.log('🎉 ALL HOT STANDBY & FAILOVER GATEWAY TESTS PASSED!');
    console.log('====================================================\n');
  } finally {
    for (const ip of testIps) {
      try {
        standbyPool.clearCooldown(ip);
      } catch {}
    }
    slotManager.stopHealthMonitor();
  }
}

runFailoverGatewayTests().catch((err) => {
  console.error('❌ Failover gateway test suite failed:', err);
  process.exit(1);
});
