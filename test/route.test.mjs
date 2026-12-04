// route.test.mjs — multi-leg routes through a shared pad (T27, T29).
// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Workcell } from '../src/harness.mjs';
import { checkRoute, executeRoute, changeTool, reviseGoal } from '../src/route.mjs';
import { twoLegRoute, routeOrder, runRoute, ROUTE_MISSION } from '../src/route-experiment.mjs';

const dispatchedBy = (wc, id = 'block-2') => {
  const scene = wc.sceneState();
  const by = {};
  for (const c of scene.commands.filter(x => x.objectId === id)) by[c.robotId] = (by[c.robotId] ?? 0) + 1;
  return { by, scene };
};

// ── model ─────────────────────────────────────────────────────────────────────

test('T27 model: legs that meet at a pad both machines reach form a runnable route', () => {
  const { route, machines } = twoLegRoute();
  assert.deepEqual(checkRoute(route, machines), { ok: true });
});

test('T27 model: a destination machine on disconnected pad Q blocks the route with zero moves', async () => {
  const { route, machines } = twoLegRoute({ leg2Pads: ['Q', 'B'] });
  assert.deepEqual(checkRoute(route, machines), { ok: false, reason: 'pad-disconnected', legId: 'leg2', moves: 0 });
  let called = 0;
  const r = await executeRoute(route, machines, async () => { called++; return { status: 'placed', dispatches: 1 }; });
  assert.equal(r.status, 'blocked');
  assert.equal(r.dispatches, 0);
  assert.equal(called, 0);
});

test('T27 model: legs that do not share a pad are refused', () => {
  const { route, machines } = twoLegRoute();
  route.legs[1].fromPad = 'X';
  machines['slide-table'].pads = ['X', 'B'];
  assert.equal(checkRoute(route, machines).reason, 'pad-mismatch-between-legs');
});

test('T29 model: a changed tool invalidates only that leg and the completed first leg is reused', async () => {
  const { route, machines } = twoLegRoute();
  const first = await executeRoute(route, machines, async leg => ({ status: 'placed', dispatches: 1, receipt: { legId: leg.legId } }));
  assert.equal(first.status, 'complete');
  const changed = changeTool(first.route, 'leg2', 'suction-cup');
  assert.equal(changed.legs[0].status, 'complete');
  assert.deepEqual(changed.legs[0].receipt, first.route.legs[0].receipt);
  assert.equal(changed.legs[1].status, 'invalidated');
  const second = await executeRoute(changed, { ...machines, 'slide-table': { ...machines['slide-table'], toolId: 'suction-cup' } },
    async leg => ({ status: 'placed', dispatches: 1, receipt: { legId: leg.legId } }));
  assert.deepEqual(second.reused, ['leg1']);
  assert.deepEqual(second.ran, ['leg2']);
  assert.equal(second.dispatches, 1);
});

test('T29 model: a goal revision keeps links to historical receipts and needs fresh evidence only where the goal changed', () => {
  const { route } = twoLegRoute();
  route.legs[0].status = 'complete'; route.legs[0].receipt = { legId: 'leg1', at: 'x' };
  route.legs[1].status = 'complete'; route.legs[1].receipt = { legId: 'leg2', at: 'y' };
  const r2 = reviseGoal(route, 'goal-2', { leg2: { toLocation: 'red-bin' } });
  assert.equal(r2.goalRevision, 'goal-2');
  assert.deepEqual(r2.historicalReceipts.map(h => [h.goalRevision, h.legId]), [['goal-1', 'leg1'], ['goal-1', 'leg2']]);
  assert.match(r2.historicalReceipts[0].operationKey, /goal-1\/block-2\/leg1$/);
  assert.equal(r2.legs[0].status, 'complete');
  assert.deepEqual(r2.legs[0].reusedFrom, ['goal-1']);
  assert.equal(r2.legs[1].status, 'needs-fresh-evidence');
  assert.equal(r2.legs[1].receipt, null);
  assert.equal(route.legs[1].toLocation, 'blue-bin', 'the earlier revision is not rewritten');
});

// ── two independent robots over the simulated device ──────────────────────────

test('T27 e2e: both legs complete through shared pad P, each by its own robot', async () => {
  const wc = new Workcell();
  try {
    wc.seed([{ objectId: 'block-2', massG: 100 }]);
    await runRoute(wc, routeOrder(twoLegRoute()));
    const { by, scene } = dispatchedBy(wc);
    assert.equal(scene.blocks[0].location, 'blue-bin');
    assert.deepEqual(by, { 'bench-gripper': 1, 'slide-table': 1 });
    assert.deepEqual(scene.effects.map(e => [e.robotId, e.fromLocation, e.toLocation]),
      [['bench-gripper', 'tray', 'pad-P'], ['slide-table', 'pad-P', 'blue-bin']]);
    assert.deepEqual(scene.effects.map(e => e.generation), [1, 2]);
  } finally { await wc.cleanup(); }
}, { timeout: 60_000 });

test('T27 e2e: slide-table on disconnected pad Q: the route is blocked and no robot moves the block', async () => {
  const wc = new Workcell();
  try {
    wc.seed([{ objectId: 'block-2', massG: 100 }]);
    const t = twoLegRoute({ leg2Pads: ['Q', 'B'] });
    await runRoute(wc, routeOrder(t), { robotOptions: { 'slide-table': { pads: ['Q', 'B'] } }, expectLegs: 1 });
    const { scene } = dispatchedBy(wc);
    assert.equal(scene.commands.length, 0, 'zero moves issued');
    assert.equal(scene.blocks[0].location, 'tray');
    const gripper = wc.readRobot('bench-gripper', ROUTE_MISSION);
    assert.equal(gripper.decisions.at(-1).decision, 'blocked');
    assert.equal(gripper.decisions.at(-1).reason, 'pad-disconnected');
  } finally { await wc.cleanup(); }
}, { timeout: 60_000 });

test('T29 e2e: the slide-table tool changes after leg 1: leg 2 is refused, leg 1 stays, and the rerun reuses it', async () => {
  const wc = new Workcell();
  try {
    wc.seed([{ objectId: 'block-2', massG: 100 }]);
    // The planned leg-2 tool is the slide plate, but this robot now carries a suction cup.
    await runRoute(wc, routeOrder(twoLegRoute()), { robotOptions: { 'slide-table': { toolId: 'suction-cup' } }, expectLegs: 2 });
    let { by, scene } = dispatchedBy(wc);
    assert.equal(scene.blocks[0].location, 'pad-P');
    assert.deepEqual(by, { 'bench-gripper': 1 });
    const refusal = wc.readRobot('slide-table', ROUTE_MISSION).decisions.at(-1);
    assert.equal(refusal.reason, 'tool_mismatch');
    // Re-plan leg 2 for the suction cup and deliver the new order to the same robots, from the same state.
    for (const id of Object.keys(wc.robots)) await wc.stopRobot(id);
    const next = twoLegRoute({ leg2Tool: 'suction-cup' });
    next.route = changeTool(twoLegRoute().route, 'leg2', 'suction-cup');
    for (const id of Object.keys(wc.robots)) await wc.startRobot(id, id === 'slide-table' ? { toolId: 'suction-cup' } : {});
    // suction-cup is not an admitted tool for the Place package, so the package itself refuses.
    const op = await wc.startOperator();
    await op.startMission(routeOrder(next), Object.keys(wc.robots));
    await wc.stopOperator();
    await new Promise(r => setTimeout(r, 1500));
    ({ by, scene } = dispatchedBy(wc));
    assert.deepEqual(by, { 'bench-gripper': 1 }, 'leg 1 is not repeated and the unadmitted tool still moves nothing');
    assert.equal(wc.readRobot('slide-table', ROUTE_MISSION).decisions.at(-1).reason, 'tool_not_admitted');
    // An admitted tool on the same robot: leg 2 runs once, leg 1 is reused.
    for (const id of Object.keys(wc.robots)) await wc.stopRobot(id);
    for (const id of Object.keys(wc.robots)) await wc.startRobot(id);
    const op2 = await wc.startOperator();
    await op2.startMission(routeOrder(twoLegRoute()), Object.keys(wc.robots));
    await wc.stopOperator();
    await wc.waitFor(() => wc.sceneState().blocks[0].location === 'blue-bin', { timeoutMs: 8000, label: 'leg 2' });
    ({ by, scene } = dispatchedBy(wc));
    assert.deepEqual(by, { 'bench-gripper': 1, 'slide-table': 1 });
    assert.equal(scene.effects.filter(e => e.toLocation === 'pad-P').length, 1, 'leg 1 effect happened once');
  } finally { await wc.cleanup(); }
}, { timeout: 120_000 });
