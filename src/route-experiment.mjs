// route-experiment.mjs — two-leg route through a pad, run by two independent robots.
//
//   leg 1: bench-gripper   tray  -> pad-P   (pads T -> P)
//   leg 2: slide-table     pad-P -> blue-bin (pads P -> B)
//
// SIMULATED devices, real OS processes, local transport.
//
// SPDX-License-Identifier: Apache-2.0

import { createRoute } from './route.mjs';
import { Workcell, DEFAULT_ROLES } from './harness.mjs';

export const ROUTE_MISSION = 'route-mission';

export function twoLegRoute({ goalRevision = 'goal-1', leg2Tool = 'slide-plate', leg2Pads = ['P', 'B'] } = {}) {
  const route = createRoute({
    missionId: ROUTE_MISSION, goalRevision, objectId: 'block-2',
    legs: [
      { legId: 'leg1', machineId: 'bench-gripper', fromLocation: 'tray', toLocation: 'pad-P', fromPad: 'T', toPad: 'P', toolId: 'parallel-gripper' },
      { legId: 'leg2', machineId: 'slide-table', fromLocation: 'pad-P', toLocation: 'blue-bin', fromPad: 'P', toPad: 'B', toolId: leg2Tool },
    ],
  });
  const machines = {
    'bench-gripper': { pads: ['T', 'P'], toolId: 'parallel-gripper' },
    'slide-table': { pads: leg2Pads, toolId: leg2Tool },
  };
  return { route, machines };
}

export function routeOrder({ route, machines }) {
  return { missionId: route.missionId, goalRevision: route.goalRevision, sourceLocation: 'tray', roles: DEFAULT_ROLES,
           blocks: [{ objectId: route.objectId, massG: 100 }], route, machines };
}

/** Start all robots, deliver one route order, return when every leg that can finish has. */
export async function runRoute(wc, order, { robotOptions = {}, expectLegs = 2, settleMs = 1500 } = {}) {
  for (const id of Object.keys(wc.robots)) await wc.startRobot(id, robotOptions[id] ?? {});
  const op = await wc.startOperator();
  const acks = await op.startMission(order, Object.keys(wc.robots));
  await wc.stopOperator();
  const legReceipts = () => Object.values(wc.readAll(order.missionId)).flatMap(s => s.receipts)
    .filter(r => r.robotId && JSON.parse(r.rawJson).legId);
  const done = await wc.waitFor(() => new Set(legReceipts().map(r => r.operationKey)).size >= expectLegs, { timeoutMs: 8000 })
    .then(() => true).catch(() => false);
  await new Promise(r => setTimeout(r, done ? 200 : settleMs));
  return { acks };
}

export { Workcell };
