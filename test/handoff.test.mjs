// handoff.test.mjs — end-to-end handoff between independent robot processes.
//
// Covers T24 (two workers, per-object evidence), T25 (one-move / zero-move /
// unknown recovery from the same checkpoint), T26 (payload rejection) and T28
// (restart durability, delayed old command, duplicate delivery).
//
// SIMULATED devices, real OS processes, local transport. Nothing here is live
// Megas or physical-robot evidence.
//
// SPDX-License-Identifier: Apache-2.0

import test, { before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Workcell } from '../src/harness.mjs';
import { buildCheckpoint, runBlock2, collect, deviceCommands, MISSION_ID } from '../src/experiment.mjs';
import { submitCommand, openScene, closeScene } from '../src/scene.mjs';
import { blockStatus } from '../src/status.mjs';

let wc;
let checkpointRun;

before(async () => {
  wc = new Workcell();
  checkpointRun = await buildCheckpoint(wc);
}, { timeout: 60_000 });

after(async () => { await wc.cleanup(); });
// A failing test must not leave robot processes running for the tests after it.
afterEach(async () => { await wc.cleanup({ keep: true }); });

const reset = () => wc.cleanup({ keep: true });
const block2 = c => c.scene.blocks.find(b => b.objectId === 'block-2');
const effectsFor = (c, id) => c.scene.effects.filter(e => e.objectId === id);
const row = (c, id) => blockStatus({ missionId: MISSION_ID, snapshots: c.snapshots, scene: c.scene }).find(r => r.objectId === id);

test('T24 checkpoint: two robot processes sorted block 1 and the team keeps its evidence', () => {
  const c = collect(wc);
  // The checkpointed state is read back from disk, so this also shows evidence is durable.
  assert.deepEqual(checkpointRun.acks, { 'inspect-arm': 'work-order-ack', 'bench-gripper': 'work-order-ack', 'slide-table': 'work-order-ack' });
  assert.equal(c.snapshots['bench-gripper'].receipts.length, 1);
  assert.equal(c.snapshots['bench-gripper'].receipts[0].objectId, 'block-1');
  assert.equal(c.snapshots['slide-table'].receipts[0].robotId, 'bench-gripper', 'backup mirrors the peer receipt as evidence');
  assert.equal(c.scene.blocks.find(b => b.objectId === 'block-1').location, 'red-bin');
  assert.equal(block2(c).location, 'tray');
});

test('T24 identity: each robot has its own process, state root and labeled transport', async () => {
  const ids = await Promise.all(['inspect-arm', 'bench-gripper', 'slide-table'].map(id => wc.startRobot(id)));
  try {
    assert.equal(new Set(ids.map(i => i.pid)).size, 3);
    assert.equal(new Set(ids.map(i => i.stateRoot)).size, 3);
    assert.ok(ids.every(i => i.transport === 'local' && i.endpoint.kind === 'local-unix-socket'));
    assert.deepEqual(ids.map(i => i.roles), [['inspect'], ['place'], ['place']]);
  } finally { await reset(); }
});

test('T25 lost reply BEFORE the effect, block still in the tray: the backup moves it exactly once', async () => {
  const r = await runBlock2(wc, { interrupt: 'after-accept', drainAfter: true });
  await reset();
  const c = collect(wc);
  assert.equal(r.backupDecision.decision, 'placed');
  assert.equal(r.backupDecision.reason, 'backup-placed');
  assert.equal(r.backupDecision.backupDispatches, 1);
  assert.equal(block2(c).location, 'blue-bin');
  assert.equal(effectsFor(c, 'block-2').length, 1);
  assert.equal(effectsFor(c, 'block-2')[0].robotId, 'slide-table');
  assert.equal(deviceCommands(c.scene, 'slide-table', 'block-2').length, 1);
  const original = deviceCommands(c.scene, 'bench-gripper', 'block-2');
  assert.equal(original.length, 1);
  assert.equal(original[0].state, 'withdrawn', 'the old authority was fenced before the backup acted');
  assert.deepEqual(r.lateDrain, [], 'the old command cannot take effect when the device runs its queue');
  assert.equal(row(c, 'block-1').decision, 'placed', 'the completed first block is preserved');
  assert.equal(effectsFor(c, 'block-1').length, 1);
  assert.equal(row(c, 'block-2').dispatchedBy['slide-table'], 1);
});

test('T25 lost reply AFTER the effect, block already in its bin: the backup issues zero commands', async () => {
  const r = await runBlock2(wc, { interrupt: 'after-effect' });
  await reset();
  const c = collect(wc);
  assert.equal(r.backupDecision.decision, 'zero-dispatch');
  assert.equal(r.backupDecision.reason, 'destination-observed');
  assert.equal(r.backupDecision.backupDispatches, 0);
  assert.equal(deviceCommands(c.scene, 'slide-table', 'block-2').length, 0);
  assert.equal(c.snapshots['slide-table'].placements.filter(p => p.objectId === 'block-2' && p.robotId === 'slide-table').length, 0);
  assert.equal(effectsFor(c, 'block-2').length, 1);
  assert.equal(effectsFor(c, 'block-2')[0].robotId, 'bench-gripper');
  assert.equal(block2(c).location, 'blue-bin');
  assert.equal(effectsFor(c, 'block-1').length, 1);
});

test('T25 both branches start from the same checkpoint and the same lost reply', async () => {
  const lost = async point => {
    const r = await runBlock2(wc, { interrupt: point });
    await reset();
    const c = collect(wc);
    const inbound = c.snapshots['slide-table'].peerEvents.filter(e => e.direction === 'in' && e.type === 'receipt');
    return { r, inbound: inbound.length };
  };
  const pre = await lost('after-accept');
  const post = await lost('after-effect');
  // In both runs the backup received the claim for block 2 but never the receipt.
  assert.equal(pre.inbound, 1, 'only the block-1 receipt reached the backup');
  assert.equal(post.inbound, 1);
  assert.equal(pre.r.backupDecision.backupDispatches, 1);
  assert.equal(post.r.backupDecision.backupDispatches, 0);
});

test('T25 source visible but the old command cannot be excluded: zero commands, unresolved, and the late effect proves the caution', async () => {
  const r = await runBlock2(wc, { interrupt: 'after-accept', fenceSupported: false });
  const d = r.backupDecision;
  assert.equal(d.decision, 'unknown');
  assert.equal(d.reason, 'old-authority-unsettled');
  assert.deepEqual(d.missingEvidence, ['old-authority-exclusion']);
  assert.equal(d.backupDispatches, 0);
  const before = collect(wc);
  assert.equal(block2(before).location, 'tray');
  assert.equal(row(before, 'block-2').decision, 'unknown');
  // Without the withholding, a second command would race the queued one.
  const late = wc.drainDeviceQueue('block-2');
  assert.equal(late[0].state, 'committed');
  assert.equal(late[0].robotId, 'bench-gripper');
  await reset();
  const c = collect(wc);
  assert.equal(effectsFor(c, 'block-2').length, 1);
  assert.equal(deviceCommands(c.scene, 'slide-table', 'block-2').length, 0);
});

test('T25 no usable observation (inspector unreachable): unknown, observation requested, zero commands', async () => {
  const r = await runBlock2(wc, { interrupt: 'after-accept', inspectorUp: false });
  await reset();
  const c = collect(wc);
  const d = r.backupDecision;
  assert.equal(d.decision, 'unknown');
  assert.equal(d.reason, 'no-observation');
  assert.deepEqual(d.missingEvidence, ['fresh-source-observation']);
  assert.equal(d.backupDispatches, 0);
  assert.equal(c.snapshots['slide-table'].observationRequests.filter(q => q.objectId === 'block-2').length, 1);
  assert.equal(row(c, 'block-2').openObservationRequests.length, 1);
  assert.equal(deviceCommands(c.scene, 'slide-table', 'block-2').length, 0);
  assert.equal(block2(c).location, 'tray');
});

test('T25 stale observation is not trusted: unknown and another observation requested', async () => {
  const r = await runBlock2(wc, { interrupt: 'after-accept', staleObservationMs: 120_000 });
  await reset();
  const c = collect(wc);
  assert.equal(r.backupDecision.decision, 'unknown');
  assert.equal(r.backupDecision.reason, 'stale-observation');
  assert.equal(c.snapshots['slide-table'].observationRequests.length, 1);
  assert.equal(deviceCommands(c.scene, 'slide-table', 'block-2').length, 0);
});

test('T26 changing the mass from 100 g to 137 g: the 120 g backup declines with the measured reason', async () => {
  const r = await runBlock2(wc, { interrupt: 'after-accept', massG: 137, drainAfter: true });
  await reset();
  const c = collect(wc);
  const d = r.backupDecision;
  assert.equal(d.decision, 'refused');
  assert.equal(d.reason, 'mass_exceeds_robot_limit');
  assert.equal(d.evidence.admission.massG, 137);
  assert.equal(d.evidence.admission.limitG, 120);
  assert.equal(d.backupDispatches, 0);
  assert.equal(deviceCommands(c.scene, 'slide-table', 'block-2').length, 0);
  assert.equal(c.snapshots['slide-table'].placements.filter(p => p.objectId === 'block-2' && p.robotId === 'slide-table').length, 0);
  // The original robot (250 g) had accepted the same 137 g block; its queued command is the only one.
  assert.equal(deviceCommands(c.scene, 'bench-gripper', 'block-2')[0].state, 'committed');
});

test('T26 the same 137 g block that the 120 g robot declines is placed by the 250 g robot', async () => {
  await runBlock2(wc, { interrupt: null, massG: 137 });
  const c = collect(wc);
  await reset();
  assert.equal(block2(c).location, 'blue-bin');
  assert.equal(effectsFor(c, 'block-2')[0].robotId, 'bench-gripper');
});

test('T28 backup restarts after the original is lost and still recovers from its stored evidence', async () => {
  const r = await runBlock2(wc, { interrupt: 'after-accept', restartBackup: true, drainAfter: true });
  await reset();
  const c = collect(wc);
  assert.equal(r.backupDecision.decision, 'placed');
  assert.equal(effectsFor(c, 'block-2').length, 1);
  assert.equal(effectsFor(c, 'block-1').length, 1, 'block 1 receipt and effect survive the restart');
  assert.equal(c.snapshots['slide-table'].receipts.filter(x => x.objectId === 'block-1').length, 1);
});

test('T28 a delayed old-generation command and a duplicate delivery cause no further effect', async () => {
  const r = await runBlock2(wc, { interrupt: 'after-accept' });
  assert.equal(r.backupDecision.decision, 'placed');
  const scene = openScene(wc.scenePath);
  try {
    const key = 'mission-1/goal-1/block-2/leg1';
    const delayed = submitCommand(scene, { objectId: 'block-2', operationKey: key, generation: 1, robotId: 'bench-gripper', destination: 'blue-bin' });
    assert.notEqual(delayed.state, 'committed');
    const duplicate = submitCommand(scene, { objectId: 'block-2', operationKey: key, generation: 2, robotId: 'slide-table', destination: 'blue-bin' });
    assert.notEqual(duplicate.state, 'committed');
  } finally { closeScene(scene); }
  // Re-asking the backup to recover is idempotent: the block is observed at its destination.
  await wc.startOperator();
  const again = (await wc.operator.recover('slide-table', MISSION_ID, 'block-2'))?.payload;
  await wc.stopOperator();
  await reset();
  const c = collect(wc);
  assert.equal(again.decision, 'zero-dispatch');
  assert.equal(effectsFor(c, 'block-2').length, 1);
  assert.equal(deviceCommands(c.scene, 'slide-table', 'block-2').filter(x => x.state === 'committed').length, 1);
});

test('FR-19 every evidence record and message carries its transport label', async () => {
  await runBlock2(wc, { interrupt: 'after-effect' });
  await reset();
  const c = collect(wc);
  for (const snap of Object.values(c.snapshots)) {
    assert.ok(snap.peerEvents.length > 0);
    assert.ok(snap.peerEvents.every(e => e.transport === 'local'));
    assert.ok(snap.observations.every(o => o.transport === 'local'));
    assert.ok(snap.receipts.every(o => o.transport === 'local'));
  }
});

test('the backup decided without the console or the package store: both were stopped before the interruption', async () => {
  const r = await runBlock2(wc, { interrupt: 'after-accept' });
  assert.equal(wc.operator, null);
  assert.equal(r.backupDecision.decision, 'placed');
  await reset();
});
