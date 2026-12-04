// exchange.test.mjs — unit tests for src/exchange.mjs
//
// Tests run with Node.js built-in test runner (`node --test`).
// All socket tests spin up a minimal net.Server in-process — no binaries needed.
//
// SPDX-License-Identifier: Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { unlink } from 'node:fs/promises';
import {
  sendObserveRequest,
  sendPlaceRequest,
  exchangeEnvelope,
  recordObservation,
} from '../src/exchange.mjs';
import { createRobotIdentity, createWorkerSession, createObjectRecord } from '../src/mission.mjs';

// ── Test helpers ──────────────────────────────────────────────────────────────

/** Allocate a unique temp socket path. */
function tmpSocket(label) {
  return path.join(os.tmpdir(), `matterpkg-test-${label}-${process.pid}.sock`);
}

/**
 * Start a minimal Unix socket server that handles ONE connection:
 * reads the newline-delimited request, calls handler(parsed), and writes
 * JSON.stringify(response) + '\n'.  Returns { server, close }.
 */
function oneShot(socketPath, handler) {
  return new Promise((resolve) => {
    const server = net.createServer(async (conn) => {
      let buf = '';
      conn.on('data', async (chunk) => {
        buf += chunk.toString();
        if (!buf.includes('\n')) return;
        const parsed = JSON.parse(buf.trim());
        const response = await handler(parsed);
        conn.write(JSON.stringify(response) + '\n');
        conn.end();
      });
    });
    server.listen(socketPath, () => resolve({
      server,
      close() {
        return new Promise((r) => server.close(() => {
          unlink(socketPath).catch(() => {}).then(r);
        }));
      },
    }));
  });
}

/** Build a minimal frozen WorkerSession for tests. */
function makeSession(overrides = {}) {
  const robot = createRobotIdentity('bot-1', 'bench-gripper', 500);
  return createWorkerSession({
    workerId:       'worker-inspect-1',
    role:           'inspect',
    robot,
    packageId:      'inspect',
    packageVersion: '1.0.0',
    artifactDigest: 'sha256:' + 'a'.repeat(64),
    transport:      'local',
    missionId:      'mission-test-1',
    ...overrides,
  });
}

// ── exchangeEnvelope ──────────────────────────────────────────────────────────

test('exchangeEnvelope preserves message fields and adds _envelope', () => {
  const session = makeSession();
  const msg = { type: 'observation', color: 'red', binChoice: 'red-bin' };
  const wrapped = exchangeEnvelope(session, msg);

  // Original fields survive.
  assert.equal(wrapped.type, 'observation');
  assert.equal(wrapped.color, 'red');
  assert.equal(wrapped.binChoice, 'red-bin');

  // Envelope carries all provenance fields.
  const env = wrapped._envelope;
  assert.equal(env.workerId,       'worker-inspect-1');
  assert.equal(env.robotId,        'bot-1');
  assert.equal(env.packageId,      'inspect');
  assert.equal(env.packageVersion, '1.0.0');
  assert.equal(env.artifactDigest, 'sha256:' + 'a'.repeat(64));
  assert.equal(env.transport,      'local');
  assert.equal(env.missionId,      'mission-test-1');
  assert.match(env.sentAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
});

test('exchangeEnvelope does not mutate the original message', () => {
  const session = makeSession();
  const msg = { type: 'observation', color: 'blue' };
  const original = { ...msg };
  exchangeEnvelope(session, msg);
  assert.deepEqual(msg, original);
});

test('exchangeEnvelope is a pure function — two calls with same session differ only in sentAt', () => {
  const session = makeSession();
  const msg = { type: 'x' };
  const a = exchangeEnvelope(session, msg);
  const b = exchangeEnvelope(session, msg);
  // All fields except sentAt must be identical.
  const { sentAt: _sa, ...aRest } = a._envelope;
  const { sentAt: _sb, ...bRest } = b._envelope;
  assert.deepEqual(aRest, bRest);
});

// ── recordObservation ─────────────────────────────────────────────────────────

test('recordObservation stamps color, binChoice and _observation on the record', () => {
  const session = makeSession();
  const rec     = createObjectRecord('block-R1', 100);
  const obs     = { type: 'observation', color: 'red', binChoice: 'red-bin' };

  const result = recordObservation(rec, obs, session);

  assert.equal(result.color,     'red');
  assert.equal(result.binChoice, 'red-bin');
  assert.ok(result._observation, '_observation must be set');
  assert.equal(result._observation._envelope.workerId, 'worker-inspect-1');
  assert.equal(result._observation._envelope.robotId,  'bot-1');
});

test('recordObservation returns the same mutable record it received', () => {
  const session = makeSession();
  const rec = createObjectRecord('block-B1', 80);
  const obs = { type: 'observation', color: 'blue', binChoice: 'blue-bin' };
  const result = recordObservation(rec, obs, session);
  assert.equal(result, rec); // identity, not a copy
});

// ── sendObserveRequest ────────────────────────────────────────────────────────

test('sendObserveRequest resolves with the observation when type is correct', async () => {
  const sockPath = tmpSocket('obs-ok');
  const { close } = await oneShot(sockPath, (req) => ({
    type:      'observation',
    objectId:  req.objectId,
    color:     'red',
    binChoice: 'red-bin',
  }));

  try {
    const result = await sendObserveRequest(sockPath, {
      type: 'observe', objectId: 'R1', missionId: 'm1', workerId: 'w1',
    });
    assert.equal(result.type,      'observation');
    assert.equal(result.color,     'red');
    assert.equal(result.binChoice, 'red-bin');
  } finally {
    await close();
  }
});

test('sendObserveRequest throws when the server returns an unexpected type', async () => {
  const sockPath = tmpSocket('obs-bad-type');
  const { close } = await oneShot(sockPath, () => ({ type: 'error', reason: 'unknown' }));

  try {
    await assert.rejects(
      () => sendObserveRequest(sockPath, {
        type: 'observe', objectId: 'R1', missionId: 'm1', workerId: 'w1',
      }),
      /Expected response type "observation" but got "error"/
    );
  } finally {
    await close();
  }
});

test('sendObserveRequest throws on timeout', async () => {
  const sockPath = tmpSocket('obs-timeout');
  // Server that accepts but never replies — simulates a stalled worker.
  const conns = [];
  const server = net.createServer((conn) => { conns.push(conn); });
  await new Promise((r) => server.listen(sockPath, r));

  try {
    await assert.rejects(
      () => sendObserveRequest(sockPath, {
        type: 'observe', objectId: 'R1', missionId: 'm1', workerId: 'w1',
      }, { timeoutMs: 50 }),
      /timeout/i
    );
  } finally {
    // Destroy all held connections so the server can close immediately.
    for (const c of conns) c.destroy();
    await new Promise((r) => server.close(r));
    await unlink(sockPath).catch(() => {});
  }
});

// ── sendPlaceRequest ──────────────────────────────────────────────────────────

test('sendPlaceRequest resolves when the server returns "receipt"', async () => {
  const sockPath = tmpSocket('place-receipt');
  const { close } = await oneShot(sockPath, (req) => ({
    type:         'receipt',
    objectId:     req.objectId,
    destination:  req.destination,
    operationKey: req.operationKey,
  }));

  try {
    const result = await sendPlaceRequest(sockPath, {
      type: 'place', objectId: 'R1', destination: 'red-bin',
      missionId: 'm1', workerId: 'w1',
      claimGeneration: 1, operationKey: 'op-1',
      massG: 100, maxMassG: 150,
    });
    assert.equal(result.type, 'receipt');
  } finally {
    await close();
  }
});

test('sendPlaceRequest resolves when the server returns "refused"', async () => {
  const sockPath = tmpSocket('place-refused');
  const { close } = await oneShot(sockPath, () => ({
    type:   'refused',
    reason: 'mass exceeds maxMassG',
  }));

  try {
    const result = await sendPlaceRequest(sockPath, {
      type: 'place', objectId: 'R1', destination: 'red-bin',
      missionId: 'm1', workerId: 'w1',
      claimGeneration: 1, operationKey: 'op-2',
      massG: 137, maxMassG: 120,
    });
    assert.equal(result.type, 'refused');
  } finally {
    await close();
  }
});

test('sendPlaceRequest throws when the server returns an unexpected type', async () => {
  const sockPath = tmpSocket('place-bad-type');
  const { close } = await oneShot(sockPath, () => ({ type: 'observation' }));

  try {
    await assert.rejects(
      () => sendPlaceRequest(sockPath, {
        type: 'place', objectId: 'R1', destination: 'red-bin',
        missionId: 'm1', workerId: 'w1',
        claimGeneration: 1, operationKey: 'op-3',
        massG: 100, maxMassG: 150,
      }),
      /Expected response type "receipt" or "refused" but got "observation"/
    );
  } finally {
    await close();
  }
});

test('sendPlaceRequest throws on timeout', async () => {
  const sockPath = tmpSocket('place-timeout');
  const conns = [];
  const server = net.createServer((conn) => { conns.push(conn); });
  await new Promise((r) => server.listen(sockPath, r));

  try {
    await assert.rejects(
      () => sendPlaceRequest(sockPath, {
        type: 'place', objectId: 'R1', destination: 'red-bin',
        missionId: 'm1', workerId: 'w1',
        claimGeneration: 1, operationKey: 'op-4',
        massG: 100, maxMassG: 150,
      }, { timeoutMs: 50 }),
      /timeout/i
    );
  } finally {
    for (const c of conns) c.destroy();
    await new Promise((r) => server.close(r));
    await unlink(sockPath).catch(() => {});
  }
});

// ── sendWhenReady: a bound-but-not-yet-listening app must not abort the mission ──

test('sendWhenReady retries a refused connection until the app is listening, then sends once', async () => {
  const { sendWhenReady } = await import('../src/exchange.mjs');
  const net = await import('node:net');
  const { mkdtempSync } = await import('node:fs');
  const os = await import('node:os');
  const sock = (await import('node:path')).join(mkdtempSync((await import('node:path')).join(os.tmpdir(), 'rdy-')), 'a.sock');
  let accepted = 0;
  // Bind first (the file exists), listen only later: connects are refused in between.
  const server = net.createServer(c => { accepted++; c.end(JSON.stringify({ type: 'observation', ok: true }) + '\n'); });
  setTimeout(() => server.listen(sock), 120);
  const res = await sendWhenReady(sock, () => sendObserveRequest(sock, { type: 'observe' }, { timeoutMs: 1000 }), 3000);
  assert.equal(res.ok, true);
  assert.equal(accepted, 1);
  server.close();
});

test('sendWhenReady does not retry errors other than a refused connection', async () => {
  const { sendWhenReady } = await import('../src/exchange.mjs');
  let calls = 0;
  await assert.rejects(sendWhenReady('/x', async () => { calls++; throw new Error('bad payload'); }, 1000), /bad payload/);
  assert.equal(calls, 1);
});

test('sendWhenReady gives up with a clear error when the app never accepts', async () => {
  const { sendWhenReady } = await import('../src/exchange.mjs');
  const err = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  await assert.rejects(sendWhenReady('/never.sock', async () => { throw err; }, 80), /never accepted a connection/);
});
