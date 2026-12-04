// frankenstein.test.mjs — unit tests for the recovery decision (tasks 4.2–4.4, 4.8).
//
// decideRecovery is pure: it decides from evidence the backup collected itself.
// Process-level behavior (real native apps, separate robots, a shared device)
// is covered in handoff.test.mjs.
//
// SPDX-License-Identifier: Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decideRecovery, isFreshObservation, describeUnresolved, requestObservation,
} from '../src/frankenstein.mjs';
import { openStore, closeStore, recordObservationRequest } from '../src/store.mjs';

const NOW = Date.parse('2026-01-01T00:00:30Z');
const iso = ms => new Date(ms).toISOString();
const obs = (location, ageMs = 1000, extra = {}) => ({
  location, observedAt: iso(NOW - ageMs), binChoice: 'blue-bin', massG: 100, ...extra,
});
const ADMIT = { ok: true, massG: 100, limitG: 120 };
const base = { objectId: 'b2', missionId: 'm1', sourceLocation: 'tray', now: NOW };

test('source seen, admitted, fence not yet attempted: needs a fence and issues no command', () => {
  const d = decideRecovery({ ...base, observation: obs('tray'), admission: ADMIT });
  assert.equal(d.decision, 'needs-fence');
  assert.equal(d.backupDispatches, 0);
});

test('source seen, admitted, old authority fenced: exactly one backup command', () => {
  const d = decideRecovery({ ...base, observation: obs('tray'), admission: ADMIT, fence: { status: 'fenced' } });
  assert.equal(d.decision, 'backup');
  assert.equal(d.backupDispatches, 1);
});

test('destination observed: zero commands, with or without a local receipt', () => {
  for (const receipt of [null, { destination: 'blue-bin' }]) {
    const d = decideRecovery({ ...base, observation: obs('blue-bin'), admission: ADMIT, receipt });
    assert.equal(d.decision, 'zero-dispatch');
    assert.equal(d.reason, 'destination-observed');
    assert.equal(d.backupDispatches, 0);
  }
});

test('the device reports the original effect committed before the fence: zero commands', () => {
  const d = decideRecovery({ ...base, observation: obs('tray'), admission: ADMIT, fence: { status: 'effect-already-committed' } });
  assert.equal(d.decision, 'zero-dispatch');
  assert.equal(d.backupDispatches, 0);
});

test('missing observation: unknown, observation requested, zero commands', () => {
  const d = decideRecovery({ ...base, observation: null, admission: null });
  assert.equal(d.decision, 'unknown');
  assert.equal(d.reason, 'no-observation');
  assert.deepEqual(d.missingEvidence, ['fresh-source-observation']);
  assert.equal(d.observationRequest.type, 'observe-request');
  assert.equal(d.backupDispatches, 0);
});

test('stale observation is unknown, not "not at source"', () => {
  const d = decideRecovery({ ...base, observation: obs('tray', 120_000), admission: ADMIT, fence: { status: 'fenced' } });
  assert.equal(d.decision, 'unknown');
  assert.equal(d.reason, 'stale-observation');
  assert.ok(d.observationRequest);
  assert.equal(d.backupDispatches, 0);
});

test('future-dated and unparseable timestamps are not fresh', () => {
  assert.equal(isFreshObservation({ observedAt: iso(NOW + 60_000) }, NOW), false);
  assert.equal(isFreshObservation({ observedAt: 'not-a-time' }, NOW), false);
  assert.equal(isFreshObservation(null, NOW), false);
});

test('unsettled old authority withholds the command even though the block is at source', () => {
  for (const fence of [{ status: 'unavailable', reason: 'fence-unavailable' }, { status: 'bogus' }]) {
    const d = decideRecovery({ ...base, observation: obs('tray'), admission: ADMIT, fence });
    assert.equal(d.decision, 'unknown');
    assert.equal(d.reason, 'old-authority-unsettled');
    assert.deepEqual(d.missingEvidence, ['old-authority-exclusion']);
    assert.equal(d.observationRequest, undefined, 'another observation would not settle authority');
    assert.equal(d.backupDispatches, 0);
  }
});

test('a newer owner already holds the object: unknown', () => {
  const d = decideRecovery({ ...base, observation: obs('tray'), admission: ADMIT, fence: { status: 'generation-superseded' } });
  assert.equal(d.decision, 'unknown');
  assert.equal(d.reason, 'generation-superseded');
});

test('local admission failure refuses before any fence is raised', () => {
  const admission = { ok: false, reason: 'mass_exceeds_robot_limit', massG: 137, limitG: 120 };
  const d = decideRecovery({ ...base, observation: obs('tray', 1000, { massG: 137 }), admission });
  assert.equal(d.decision, 'refused');
  assert.equal(d.reason, 'mass_exceeds_robot_limit');
  assert.equal(d.backupDispatches, 0);
});

test('contradictory evidence stays unresolved', () => {
  const cases = [
    { observation: obs('red-bin'), reason: 'contradictory-location' },
    { observation: obs('tray'), receipt: { destination: 'blue-bin' }, reason: 'contradictory-evidence' },
    { observation: obs('blue-bin'), receipt: { destination: 'red-bin' }, reason: 'contradictory-evidence' },
  ];
  for (const c of cases) {
    const d = decideRecovery({ ...base, admission: ADMIT, fence: { status: 'fenced' }, ...c });
    assert.equal(d.decision, 'unknown', c.reason);
    assert.equal(d.reason, c.reason);
    assert.equal(d.backupDispatches, 0);
  }
});

test('identical lost reply, different evidence: one command, zero commands, or unknown', () => {
  const lostReply = { ...base, receipt: null, admission: ADMIT };
  const stillInTray = decideRecovery({ ...lostReply, observation: obs('tray'), fence: { status: 'fenced' } });
  const alreadyPlaced = decideRecovery({ ...lostReply, observation: obs('blue-bin') });
  const noEvidence = decideRecovery({ ...lostReply, observation: null });
  assert.deepEqual([stillInTray.backupDispatches, alreadyPlaced.backupDispatches, noEvidence.backupDispatches], [1, 0, 0]);
  assert.deepEqual([stillInTray.decision, alreadyPlaced.decision, noEvidence.decision], ['backup', 'zero-dispatch', 'unknown']);
});

// ── describeUnresolved / requestObservation ───────────────────────────────────

test('describeUnresolved maps evidence tokens to next steps', () => {
  const d = describeUnresolved('B1', ['fresh-source-observation', 'old-authority-exclusion', 'mystery']);
  assert.equal(d.status, 'unresolved');
  assert.equal(d.observationRequested, true);
  assert.equal(d.nextSteps.length, 3);
  assert.match(d.nextSteps[2], /mystery/);
  assert.equal(describeUnresolved('B1', []).nextSteps.length, 0);
  assert.equal(describeUnresolved('B1', ['old-authority-exclusion']).observationRequested, false);
});

test('requestObservation builds a timestamped request without sending anything', async () => {
  const a = requestObservation('B1', 'm1', 'r');
  assert.equal(a.type, 'observe-request');
  assert.equal(a.objectId, 'B1');
  assert.ok(!Number.isNaN(Date.parse(a.requestedAt)));
});

// ── recordObservationRequest (store) ─────────────────────────────────────────

test('recordObservationRequest — inserts a row and returns its id', () => {
  const store = openStore(':memory:');
  const req = requestObservation('B1', 'm1', 'source location uncertain');
  const id = recordObservationRequest(store, req);
  assert.ok(typeof id === 'number' && id >= 1);
  closeStore(store);
});

test('recordObservationRequest — multiple requests get distinct ids', () => {
  const store = openStore(':memory:');
  const r1 = requestObservation('B1', 'm1', 'reason A');
  const r2 = requestObservation('B2', 'm1', 'reason B');
  const id1 = recordObservationRequest(store, r1);
  const id2 = recordObservationRequest(store, r2);
  assert.notEqual(id1, id2);
  closeStore(store);
});

test('recordObservationRequest — stored row is queryable via raw SQL', () => {
  const store = openStore(':memory:');
  const req = requestObservation('B1', 'm1', 'destination uncertain');
  recordObservationRequest(store, req);
  const row = store.db.prepare(
    'SELECT * FROM observation_requests WHERE objectId = ? AND missionId = ?'
  ).get('B1', 'm1');
  assert.ok(row, 'row should exist');
  assert.equal(row.objectId, 'B1');
  assert.equal(row.missionId, 'm1');
  assert.equal(row.reason, 'destination uncertain');
  assert.ok(typeof row.requestedAt === 'string');
  assert.equal(row.resolvedAt, null);
  assert.equal(row.resolvedBy, null);
  closeStore(store);
});
