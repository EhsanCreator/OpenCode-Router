import assert from 'assert';
import http from 'http';
import path from 'path';
import { spawn } from 'child_process';
import { db, initDatabase } from '../src/backend/db/database';
import { SlotManager } from '../src/backend/vpn/slot-manager';
import { Platform, ProcessOwnershipRecord } from '../src/backend/platform/platform';
import { startServer } from '../src/backend/server';

function httpRequest(
  url: string,
  method: string = 'GET',
  body?: Record<string, any>
): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload)
            }
          : undefined
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode || 0, data: raw ? JSON.parse(raw) : {} });
          } catch {
            resolve({ status: res.statusCode || 0, data: { raw } });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function runMultiSlotTests() {
  console.log('====================================================');
  console.log('🧪 Starting Multi-Slot & macOS Ownership Test Suite');
  console.log('====================================================\n');

  initDatabase();
  const slotManager = SlotManager.getInstance();

  // Save clean snapshot of slots created by test so we clean up afterwards
  const createdSlotIds: number[] = [];
  const createdLeaseIds: string[] = [];

  try {
    // Test 1: Consecutive port allocation formula
    console.log('▶ Test 1: Default Port Allocation Formula');
    {
      const p1 = slotManager.getDefaultPortsForSlot(1);
      const p2 = slotManager.getDefaultPortsForSlot(2);
      const p3 = slotManager.getDefaultPortsForSlot(3);
      assert.strictEqual(p2.socksPort, p1.socksPort + 2, 'Slot 2 SOCKS = Slot 1 + 2');
      assert.strictEqual(p2.httpPort, p1.httpPort + 2, 'Slot 2 HTTP = Slot 1 + 2');
      assert.strictEqual(p3.socksPort, p1.socksPort + 4, 'Slot 3 SOCKS = Slot 1 + 4');
      assert.strictEqual(p3.httpPort, p1.httpPort + 4, 'Slot 3 HTTP = Slot 1 + 4');
      console.log(`  ✔ Port formula verified (1: ${p1.socksPort}/${p1.httpPort}, 2: ${p2.socksPort}/${p2.httpPort}, 3: ${p3.socksPort}/${p3.httpPort}).\n`);
    }

    // Test 2: Port conflict & ephemeral range validation
    console.log('▶ Test 2: Port Conflict & Ephemeral Range Guard');
    {
      const s1 = slotManager.getSlot(1)!;
      assert.throws(() => slotManager.validatePorts(s1.socksPort, s1.httpPort), 'Should reject duplicate Slot 1 ports');
      assert.throws(() => slotManager.validatePorts(12000, 12000), 'Should reject identical SOCKS & HTTP ports');
      assert.throws(() => slotManager.validatePorts(11800, 11850), 'Should reject EphemeralTunnelProber range');
      assert.throws(() => slotManager.validatePorts(11899, 12001), 'Should reject boundary of ephemeral range');
      assert.doesNotThrow(() => slotManager.validatePorts(22808, 22809));
      console.log('  ✔ Port validation rejects collisions, identical pairs, and 11800-11899 reserved range.\n');
    }

    // Test 3: Slot CRUD
    console.log('▶ Test 3: Slot CRUD Operations');
    {
      const slotA = slotManager.createSlot({ slotId: 91, label: 'Test Slot 91', socksPort: 23808, httpPort: 23809 });
      createdSlotIds.push(slotA.slotId);
      assert.strictEqual(slotA.slotId, 91);
      assert.strictEqual(slotA.socksPort, 23808);
      assert.strictEqual(slotA.httpPort, 23809);
      assert.strictEqual(slotA.label, 'Test Slot 91');

      const updated = await slotManager.updateSlot(91, { label: 'Renamed Slot 91', socksPort: 23810, httpPort: 23811 });
      assert.strictEqual(updated.label, 'Renamed Slot 91');
      assert.strictEqual(updated.socksPort, 23810);
      assert.strictEqual(updated.httpPort, 23811);

      await assert.rejects(() => slotManager.deleteSlot(1), 'Slot 1 must be protected from deletion');

      await slotManager.deleteSlot(91);
      assert.strictEqual(slotManager.getSlot(91), null, 'Deleted slot should no longer exist');
      console.log('  ✔ Slot create, update, Slot 1 delete protection, and delete verified.\n');
    }

    // Test 4: Session lease auto-balancing, pinning, release, and dead PID pruning
    console.log('▶ Test 4: Session Lease Auto-Balancing & Dead PID Pruning');
    {
      // Create 3 temporary slots with dummy alive child processes to simulate running slots
      const testSlots = [92, 93, 94];
      const dummyChildren: Array<{ pid: number; kill: () => void }> = [];

      for (let i = 0; i < testSlots.length; i++) {
        const sid = testSlots[i];
        const socks = 24800 + i * 2;
        const httpP = 24801 + i * 2;
        slotManager.createSlot({ slotId: sid, label: `Lease Test ${sid}`, socksPort: socks, httpPort: httpP });
        createdSlotIds.push(sid);

        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' });
        dummyChildren.push({
          pid: child.pid!,
          kill: () => {
            try {
              process.kill(child.pid!, 'SIGKILL');
            } catch {}
          }
        });

        db.prepare(`
          UPDATE proxy_slots SET status = 'running', pid = ?, egress_ip = ?, latency_ms = ?
          WHERE slot_id = ?
        `).run(child.pid, `203.0.113.${10 + i}`, 50 + i * 10, sid);
      }

      // Check active egress IP tracking
      const activeIps = slotManager.getActiveEgressIps();
      assert(activeIps.has('203.0.113.10'), 'Active egress IPs should include slot 92');
      assert(activeIps.has('203.0.113.11'), 'Active egress IPs should include slot 93');
      assert(activeIps.has('203.0.113.12'), 'Active egress IPs should include slot 94');

      // Acquire 3 auto-balanced leases using our own alive PID so they are not pruned
      const l1 = slotManager.acquireLease({ pid: process.pid, cwd: '/tmp/proj-a' });
      const l2 = slotManager.acquireLease({ pid: process.pid, cwd: '/tmp/proj-b' });
      const l3 = slotManager.acquireLease({ pid: process.pid, cwd: '/tmp/proj-c' });
      createdLeaseIds.push(l1.leaseId, l2.leaseId, l3.leaseId);

      // Should distribute across 3 distinct running slots (92, 93, 94)
      const assignedIds = new Set([l1.slotId, l2.slotId, l3.slotId]);
      assert.strictEqual(assignedIds.size, 3, `Expected 3 distinct auto-leased slots, got ${Array.from(assignedIds).join(',')}`);

      // Explicit pinning
      const pinned = slotManager.acquireLease({ slotId: 94, pid: process.pid, cwd: '/tmp/proj-d' });
      createdLeaseIds.push(pinned.leaseId);
      assert.strictEqual(pinned.slotId, 94, 'Explicit slotId lease must pin to Slot 94');

      // Dead PID pruning (insert directly to simulate a leased process that exited after leasing)
      const deadLeaseId = 'dead-lease-test-id';
      db.prepare(`
        INSERT INTO session_leases (lease_id, slot_id, pid, cwd)
        VALUES (?, ?, ?, ?)
      `).run(deadLeaseId, 92, 999999, '/tmp/dead');
      const pruned = slotManager.pruneDeadLeases();
      assert(pruned >= 1, 'Dead PID lease should be pruned');
      const slot92After = slotManager.getSlot(92)!;
      assert(!slot92After.leases.some((l) => l.leaseId === deadLeaseId), 'Dead lease must be removed');

      // Explicit release
      assert.strictEqual(slotManager.releaseLease(pinned.leaseId), true);

      // Cleanup dummy processes & reset test slot DB state before deleting
      for (const d of dummyChildren) d.kill();
      for (const sid of testSlots) {
        db.prepare("UPDATE proxy_slots SET status = 'idle', pid = NULL, egress_ip = NULL WHERE slot_id = ?").run(sid);
      }

      console.log('  ✔ Auto-balancing distributed 3 leases across 3 distinct running slots, pinning, release, and dead-PID pruning verified.\n');
    }

    // Test 5: macOS/POSIX process ownership & termination
    console.log(`▶ Test 5: Platform Process Ownership Verification (${process.platform})`);
    {
      const markerArg = path.join('/tmp', `ocr-ownership-test-${Date.now()}.json`);
      const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, 15000)`, markerArg], {
        stdio: 'ignore'
      });
      await new Promise((r) => setTimeout(r, 150));

      const record: ProcessOwnershipRecord = {
        pid: child.pid!,
        ownerId: 'test-owner',
        executablePath: process.execPath,
        configPath: markerArg,
        commandLinePattern: path.basename(markerArg),
        startedAt: Date.now()
      };

      assert.strictEqual(Platform.isTargetProcess(child.pid!, ['node']), true, 'isTargetProcess should match node');
      assert.strictEqual(Platform.verifyProcessOwnership(record), true, 'verifyProcessOwnership should succeed for matching child');

      const wrongRecord: ProcessOwnershipRecord = {
        ...record,
        configPath: '/tmp/nonexistent-wrong-config.json'
      };
      assert.strictEqual(Platform.verifyProcessOwnership(wrongRecord), false, 'verifyProcessOwnership must fail closed on wrong config path');

      const terminated = await Platform.terminateProcess(child.pid!, { ownershipRecord: record, timeoutMs: 800 });
      assert.strictEqual(terminated, true, 'terminateProcess should terminate verified owned child');
      assert.strictEqual(Platform.isProcessAlive(child.pid!), false, 'Terminated child must no longer be alive');
      console.log('  ✔ Process detection, ownership validation, fail-closed mismatch, and clean termination verified.\n');
    }

    // Test 6: Live REST API smoke tests
    console.log('▶ Test 6: Multi-Slot REST API Smoke Tests');
    {
      const testPort = 32145;
      const server = startServer(testPort, '127.0.0.1');
      const base = `http://127.0.0.1:${testPort}`;

      try {
        const statusRes = await httpRequest(`${base}/api/status`);
        assert.strictEqual(statusRes.status, 200);
        assert(Array.isArray(statusRes.data.slots), '/api/status should include slots array');
        assert.strictEqual(typeof statusRes.data.autoFailoverEnabled, 'boolean');

        const createRes = await httpRequest(`${base}/api/slots`, 'POST', {
          slotId: 95,
          label: 'API Slot 95',
          socksPort: 25808,
          httpPort: 25809
        });
        assert.strictEqual(createRes.status, 201);
        createdSlotIds.push(95);

        const listRes = await httpRequest(`${base}/api/slots`);
        assert.strictEqual(listRes.status, 200);
        assert(listRes.data.slots.some((s: any) => s.slotId === 95));

        const leaseRes = await httpRequest(`${base}/api/slots/lease`, 'POST', {
          slotId: 95,
          pid: process.pid,
          cwd: '/tmp/api-test'
        });
        assert.strictEqual(leaseRes.status, 200);
        assert.strictEqual(leaseRes.data.success, true);
        assert.strictEqual(leaseRes.data.slotId, 95);
        assert.strictEqual(leaseRes.data.httpPort, 25809);
        assert.strictEqual(leaseRes.data.socksPort, 25808);
        createdLeaseIds.push(leaseRes.data.leaseId);

        const delLeaseRes = await httpRequest(`${base}/api/slots/lease/${leaseRes.data.leaseId}`, 'DELETE');
        assert.strictEqual(delLeaseRes.status, 200);
        assert.strictEqual(delLeaseRes.data.released, true);

        const delSlotRes = await httpRequest(`${base}/api/slots/95`, 'DELETE');
        assert.strictEqual(delSlotRes.status, 200);
        console.log('  ✔ /api/status, /api/slots CRUD, and /api/slots/lease endpoints verified.\n');
      } finally {
        slotManager.stopHealthMonitor();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }

    console.log('====================================================');
    console.log('🎉 ALL MULTI-SLOT & OWNERSHIP TESTS PASSED!');
    console.log('====================================================\n');
  } finally {
    // Ensure cleanup of any leftover test rows
    for (const lid of createdLeaseIds) {
      try {
        slotManager.releaseLease(lid);
      } catch {}
    }
    for (const sid of createdSlotIds) {
      try {
        if (slotManager.getSlot(sid)) {
          await slotManager.deleteSlot(sid);
        }
      } catch {}
    }
    slotManager.stopHealthMonitor();
  }
}

runMultiSlotTests().catch((err) => {
  console.error('❌ Multi-slot test suite failed:', err);
  process.exit(1);
});
