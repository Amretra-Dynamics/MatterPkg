import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolvePackage, runFixture, verifyTaskOutcome, compareResolutions } from '../src/matterpkg.mjs';
import { evaluate, loadInputs } from '../scripts/evaluate.mjs';

const inputs = await loadInputs();
const { catalog } = inputs;
const [sort, count, transfer] = catalog.packages;
const profile = (id) => catalog.profiles.find((item) => item.id === id);
const byObject = (scene) => Object.fromEntries(scene.objects.map((obj) => [obj.id, obj.location]));

test('one unchanged package sorts the two objects through two declared adapters', () => {
  const original = structuredClone(catalog.scene);
  const states = [];
  for (const id of ['bench-gripper', 'slide-table']) {
    const result = runFixture(sort, profile(id), catalog.scene);
    assert.equal(result.status, 'completed', result.reason);
    assert.deepEqual(byObject(result.finalScene), { R1: 'red-bin', B1: 'blue-bin' });
    assert.ok(result.trace.length > 0);
    const phases = result.trace.map((entry) => entry.phase);
    if (id === 'bench-gripper') {
      for (const phase of ['lift', 'carry', 'place']) assert.ok(phases.includes(phase), phase);
      assert.ok(!phases.includes('slide'));
    } else {
      assert.ok(phases.includes('slide'));
      assert.ok(!phases.includes('lift'));
    }
    states.push(result.resolution.bindings);
  }
  assert.notDeepEqual(states[0], states[1]);
  assert.deepEqual(catalog.scene, original);
});

test('unknown fixture tool evidence blocks sort and preserves the original world', () => {
  const result = runFixture(sort, profile('lab-prototype'), catalog.scene);
  assert.equal(result.status, 'blocked');
  assert.equal(result.trace.length, 0);
  assert.deepEqual(result.finalScene, catalog.scene);
  assert.equal(result.resolution.checks.find((c) => c.id === 'load')?.status, 'unverified');
});

test('observation-only counting skips load checks and changes no positions', () => {
  for (const id of ['bench-gripper', 'slide-table', 'lab-prototype']) {
    const result = runFixture(count, profile(id), catalog.scene);
    assert.equal(result.status, 'completed', result.reason);
    assert.deepEqual({ ...result.counts }, { red: 1, blue: 1 });
    assert.deepEqual(result.finalScene, catalog.scene);
  }
});

test('renamed package and robot with a different destination mapping control the actual scene', () => {
  const pkg = structuredClone(sort);
  pkg.id = 'reverse-routing';
  pkg.recipe.steps[1].by = { red: 'blue-bin', blue: 'red-bin' };
  const selected = { ...profile('bench-gripper'), id: 'renamed-inline-profile' };
  const result = runFixture(pkg, selected, catalog.scene);
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(byObject(result.finalScene), { R1: 'blue-bin', B1: 'red-bin' });
});

test('known overload invalidates the load check and preserves the software check', () => {
  const before = resolvePackage(transfer, profile('cell-light-tool'));
  const after = resolvePackage(transfer, profile('cell-heavy-tool'));
  assert.equal(before.status, 'ready');
  assert.equal(after.checks.find((c) => c.id === 'load')?.status, 'incompatible');
  const difference = compareResolutions(before, after);
  assert.ok(difference.changed.includes('load'));
  assert.ok(difference.unchanged.includes('software:scene-core'));
  const scene = catalog.scenes['load-transfer'];
  assert.equal(runFixture(transfer, profile('cell-light-tool'), scene).finalScene.objects[0].location, 'destination');
  assert.equal(runFixture(transfer, profile('cell-heavy-tool'), scene).trace.length, 0);
});

test('a reused rating bound to the prior tool is unknown', () => {
  const result = resolvePackage(transfer, profile('cell-old-evidence'));
  assert.equal(result.status, 'blocked');
  assert.equal(result.checks.find((c) => c.id === 'load')?.status, 'unverified');
});

const goal = {
  runId: 'r1', objectId: 'B1', frame: 'table', destination: 'blue-bin',
  nowMs: 1000, startedAtMs: 950, maxAgeMs: 100, clock: 'run-clock', mode: 'fixture',
};
const motion = { status: 'succeeded' };
const observation = {
  runId: 'r1', objectId: 'B1', frame: 'table', location: 'blue-bin',
  observedAtMs: 980, clock: 'run-clock', mode: 'fixture', source: 'independent-fixture-camera',
};
test('the same motion can correspond to three distinct task outcomes', () => {
  for (const [evidence, expected] of [
    [observation, 'completed'], [{ ...observation, location: 'tray' }, 'failed'], [null, 'unknown'],
  ]) {
    const report = verifyTaskOutcome(goal, motion, evidence);
    assert.equal(report.motion, 'succeeded');
    assert.equal(report.task, expected, report.reason);
  }
});

test('expired, future, wrong-frame, unrelated and clock-uncertain observations cannot prove a task', () => {
  for (const changes of [
    { observedAtMs: 800 }, { observedAtMs: 1005 }, { frame: 'other' }, { objectId: 'R2' },
    { runId: 'second-run' }, { clock: 'uncorrelated-clock' }, { uncertaintyMs: 250 },
  ]) {
    const result = verifyTaskOutcome(goal, motion, { ...observation, ...changes });
    assert.equal(result.task, 'unknown', JSON.stringify(changes));
  }
});

test('a recent observation from before this action started cannot prove a postcondition', () => {
  const result = verifyTaskOutcome({ ...goal, startedAtMs: 998 }, motion, { ...observation, observedAtMs: 995 });
  assert.equal(result.task, 'unknown', result.reason);
});

test('synthetic evidence and synthetic execution cannot claim physical completion', () => {
  const result = verifyTaskOutcome({ ...goal, mode: 'hardware-observed' }, motion, observation);
  assert.equal(result.task, 'unknown', result.reason);
  const hardware = { ...profile('bench-gripper'), mode: 'hardware-observed' };
  const run = runFixture(sort, hardware, catalog.scene);
  assert.notEqual(run.status, 'completed');
  assert.equal(run.trace.length, 0);
});

test('comparison checks numerical constraints and separately counts unsupported approvals', async () => {
  const report = evaluate(inputs);
  const archived = await readFile(new URL('../fixtures/comparison-results.json', import.meta.url), 'utf8');
  assert.deepEqual(report, JSON.parse(archived));
  const heavy = report.cases.find(({ id }) => id === 'heavy-gripper');
  assert.equal(heavy.baseline, 'incompatible');
  for (const item of report.cases) assert.equal(item.resolver, item.expected, item.id);
  assert.ok(report.baseline.approvalsOnUnknown > report.resolver.approvalsOnUnknown);
  assert.equal(report.resolver.falseApprovalsOnKnownIncompatible, 0);
  assert.equal(report.resolver.falseRefusalsOnKnownEligible, 0);
});

test('a heavier workpiece in the input world cannot bypass the declared item limit', () => {
  const scene = structuredClone(catalog.scene);
  scene.objects[1].massG = 101;
  const run = runFixture(sort, profile('bench-gripper'), scene);
  assert.equal(run.status, 'failed');
  assert.equal(run.trace.length, 0);
  assert.deepEqual(run.finalScene, scene);
});

test('a failed lookup after processing the first object leaves both objects in the tray', () => {
  const pkg = structuredClone(sort);
  delete pkg.recipe.steps[1].by.blue;
  const run = runFixture(pkg, profile('bench-gripper'), catalog.scene);
  assert.equal(run.status, 'failed');
  assert.equal(run.trace.length, 0);
  assert.deepEqual(byObject(run.finalScene), { R1: 'tray', B1: 'tray' });
});
