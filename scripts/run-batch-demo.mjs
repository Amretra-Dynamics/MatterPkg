#!/usr/bin/env node
// run-batch-demo.mjs — end-to-end demonstration of runBatch with interrupt scenarios.
//
// Three runs:
//   1. Full batch, no interruption — both objects complete.
//   2. Interrupt B1 pre-commit — R1 placed, B1 pending, checkpoint saved.
//   3. Interrupt B1 post-commit — R1 and B1 both placed, checkpoint saved.
//
// Each run uses a fresh in-memory SQLite database.
//
// Usage: node scripts/run-batch-demo.mjs
//
// SPDX-License-Identifier: Apache-2.0

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRobotIdentity } from '../src/mission.mjs';
import { runBatch } from '../src/supervisor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ── Package directories ───────────────────────────────────────────────────────

const INSPECT_DIR = path.join(ROOT, 'packages', 'inspect');
const PLACE_DIR   = path.join(ROOT, 'packages', 'place');

// ── Robot identities ──────────────────────────────────────────────────────────

// Inspect robot — observe only, no payload limit enforced.
const inspectRobot = createRobotIdentity('bench-inspect-1', 'bench-inspect', 500);

// Place robot — 500 g payload limit, well above the 100 g test objects.
const placeRobot = createRobotIdentity('bench-place-1', 'bench-place', 500);

// ── Object manifest ───────────────────────────────────────────────────────────

const objects = [
  { objectId: 'R1', massG: 100 },
  { objectId: 'B1', massG: 100 },
];

// ── Run helper ────────────────────────────────────────────────────────────────

/**
 * Run one batch and return the BatchResult.
 * Uses ':memory:' SQLite so each run is fully independent.
 */
async function run(label, interruptAfterObject, interruptTiming) {
  const missionId = `demo-${label}-${Date.now()}`;
  const result = await runBatch({
    missionId,
    goalRevision:          'goal-1',
    dbPath:                ':memory:',
    objects,
    inspectPackageDir:     INSPECT_DIR,
    placePackageDir:       PLACE_DIR,
    inspectRobot,
    placeRobot,
    interruptAfterObject,
    interruptTiming,
    transport:             'local',
  });
  return result;
}

// ── Main ──────────────────────────────────────────────────────────────────────

console.log('\nMatterPkg batch demo — robot-local two-worker mission\n');

const r1 = await run('no-interrupt',  null,  null);
const r2 = await run('pre-commit-B1', 'B1', 'pre-commit');
const r3 = await run('post-commit-B1','B1', 'post-commit');

// ── Assertions ────────────────────────────────────────────────────────────────

function assert(condition, msg) {
  if (!condition) {
    console.error(`\nAssertion failed: ${msg}`);
    process.exit(1);
  }
}

// Run 1
assert(r1.objectStatuses.get('R1') === 'placed',  'Run 1: R1 should be placed');
assert(r1.objectStatuses.get('B1') === 'placed',  'Run 1: B1 should be placed');
assert(r1.dispatchCount === 2,                     'Run 1: dispatch count should be 2');
assert(r1.receiptCount  === 2,                     'Run 1: receipt count should be 2');
assert(r1.interrupted   === null,                  'Run 1: no interrupt');
assert(r1.checkpointId  === null,                  'Run 1: no checkpoint');

// Run 2
assert(r2.objectStatuses.get('R1') === 'placed',  'Run 2: R1 should be placed');
assert(r2.objectStatuses.get('B1') === 'pending', 'Run 2: B1 should be pending');
assert(r2.dispatchCount === 2,                     'Run 2: dispatch count should be 2');
assert(r2.receiptCount  === 1,                     'Run 2: receipt count should be 1');
assert(r2.interrupted   === 'B1',                  'Run 2: B1 interrupted');
assert(r2.checkpointId  !== null,                  'Run 2: checkpoint saved');

// Run 3
assert(r3.objectStatuses.get('R1') === 'placed',  'Run 3: R1 should be placed');
assert(r3.objectStatuses.get('B1') === 'placed',  'Run 3: B1 should be placed');
assert(r3.dispatchCount === 2,                     'Run 3: dispatch count should be 2');
assert(r3.receiptCount  === 2,                     'Run 3: receipt count should be 2');
assert(r3.interrupted   === 'B1',                  'Run 3: B1 interrupted (post-commit)');
assert(r3.checkpointId  !== null,                  'Run 3: checkpoint saved');

// ── Summary table ─────────────────────────────────────────────────────────────

function row(label, result) {
  const r1s = result.objectStatuses.get('R1') ?? '?';
  const b1s = result.objectStatuses.get('B1') ?? '?';
  const ck  = result.checkpointId !== null ? String(result.checkpointId) : 'none';
  return `  ${label.padEnd(26)} R1=${r1s.padEnd(7)} B1=${b1s.padEnd(7)}  dispatches=${result.dispatchCount}  receipts=${result.receiptCount}  checkpoint=${ck}`;
}

console.log('Results:');
console.log(row('Run 1 (no interrupt):',      r1));
console.log(row('Run 2 (pre-commit B1):',     r2));
console.log(row('Run 3 (post-commit B1):',    r3));
console.log('\nAll assertions passed.\n');
