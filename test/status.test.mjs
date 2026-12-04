// status.test.mjs — operator status model and editable controls (tasks 7.1–7.4).
// SPDX-License-Identifier: Apache-2.0
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Workcell } from '../src/harness.mjs';
import { buildCheckpoint, runBlock2, collect, MISSION_ID } from '../src/experiment.mjs';
import { blockStatus, renderTable, renderHtml, withRevision, parseControls } from '../src/status.mjs';

let wc;
before(async () => { wc = new Workcell(); await buildCheckpoint(wc); }, { timeout: 60_000 });
after(async () => { await wc.cleanup(); });

async function status(variant) {
  await runBlock2(wc, variant);
  await wc.cleanup({ keep: true });
  const { snapshots, scene } = collect(wc);
  return blockStatus({ missionId: MISSION_ID, snapshots, scene });
}

test('T25 status: a pre-commit interruption reads as a backup placement with both peers named', async () => {
  const rows = await status({ interrupt: 'after-accept' });
  const b2 = rows.find(r => r.objectId === 'block-2');
  assert.equal(b2.decision, 'placed');
  assert.equal(b2.decidedBy, 'slide-table');
  assert.equal(b2.reason, 'backup-placed');
  assert.equal(b2.expectedLocation, 'blue-bin');
  assert.equal(b2.observedLocation.location, 'blue-bin');
  assert.deepEqual(b2.owner, { workerId: 'slide-table/place', generation: 2, knownBy: b2.owner.knownBy });
  assert.equal(b2.simulatedSceneOracle.location, 'blue-bin');
  assert.deepEqual(b2.simulatedSceneOracle.effects.map(e => e.robotId), ['slide-table']);
  const b1 = rows.find(r => r.objectId === 'block-1');
  assert.equal(b1.decision, 'placed');
  assert.equal(b1.decidedBy, 'bench-gripper');
});

test('T25 status: a post-commit interruption reads as zero commands from the backup', async () => {
  const rows = await status({ interrupt: 'after-effect' });
  const b2 = rows.find(r => r.objectId === 'block-2');
  assert.equal(b2.decision, 'zero-dispatch');
  assert.equal(b2.reason, 'destination-observed');
  assert.equal(b2.dispatchedBy['slide-table'], undefined);
  assert.deepEqual(b2.simulatedSceneOracle.effects.map(e => e.robotId), ['bench-gripper']);
});

test('T26 status: the 137 g refusal shows its reason and leaves the block in the tray', async () => {
  const rows = await status({ interrupt: 'after-accept', massG: 137 });
  const b2 = rows.find(r => r.objectId === 'block-2');
  assert.equal(b2.decision, 'refused');
  assert.equal(b2.reason, 'mass_exceeds_robot_limit');
  assert.equal(b2.decidedBy, 'slide-table');
  assert.equal(b2.simulatedSceneOracle.location, 'tray');
  assert.match(renderTable(rows), /mass_exceeds_robot_limit/);
});

test('unresolved status lists the missing evidence and the open observation request', async () => {
  const rows = await status({ interrupt: 'after-accept', inspectorUp: false });
  const b2 = rows.find(r => r.objectId === 'block-2');
  assert.equal(b2.decision, 'unknown');
  assert.deepEqual(b2.missingEvidence, ['fresh-source-observation']);
  assert.equal(b2.openObservationRequests.length, 1);
});

test('controls round-trip: interruption point, load and fence flags parse and echo into the view', () => {
  const c = parseControls(['--interrupt', 'after-effect', '--mass', '137', '--no-fence']);
  assert.deepEqual(c, { interrupt: 'after-effect', massG: 137, fenceSupported: false,
    controls: { interrupt: 'after-effect', massG: 137, fenceSupported: false } });
  assert.equal(parseControls([]).interrupt, 'after-accept');
  assert.equal(parseControls(['--interrupt', 'none']).interrupt, null);
  assert.throws(() => parseControls(['--interrupt', 'sideways']), /--interrupt/);
  assert.throws(() => parseControls(['--mass', '-3']), /--mass/);
  const html = renderHtml(withRevision([], { goalRevision: 'goal-1', kiroSpec: 'spec', codeRef: 'abc', regression: 'r', controls: c.controls }));
  assert.match(html, /value="after-effect"/);
  assert.match(html, /value="137"/);
});

test('every status snapshot records goal revision, Kiro spec, code reference and regression', () => {
  const snap = withRevision([], { goalRevision: 'goal-1', kiroSpec: '.kiro/specs/native-robot-handoff', codeRef: '9b8e5f6', regression: 'node --test' });
  assert.deepEqual(Object.keys(snap.revision).sort(),
    ['codeRef', 'controls', 'goalRevision', 'kiroSpec', 'recordedAt', 'regression']);
  assert.equal(snap.revision.goalRevision, 'goal-1');
});
