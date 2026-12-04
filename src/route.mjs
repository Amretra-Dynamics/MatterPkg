// route.mjs — staged multi-leg routes (follow-on FR-21 / T27, T29).
//
// A route moves one block through several legs, each with a source pad, a
// destination pad and a tool. The route layer decides whether the whole route
// can run before any robot moves, and what survives a change:
//
//   - legs meet only through a pad both machines actually reach (shared pad)
//   - a disconnected pad blocks the route with zero moves
//   - a changed tool invalidates that leg and keeps the completed legs
//   - a new goal revision keeps links to the receipts of earlier revisions and
//     asks for fresh evidence only where the goal changed
//
// Pure functions over plain data. Dispatching a leg is the caller's job
// (RobotRuntime.executeLeg for the simulated workcell).
//
// SPDX-License-Identifier: Apache-2.0

import { logicalOperationKey } from './mission.mjs';

/**
 * @typedef {Object} Leg
 * @property {string} legId
 * @property {string} machineId            robot that performs the leg
 * @property {string} fromLocation         where the block must be before the leg
 * @property {string} toLocation           where the block is after the leg
 * @property {string} fromPad              pad the machine picks from
 * @property {string} toPad                pad the machine places to
 * @property {string} toolId
 * @property {'pending'|'complete'|'invalidated'|'needs-fresh-evidence'} status
 * @property {object|null} receipt         receipt of the completed leg
 * @property {string[]} [reusedFrom]       goal revisions whose receipt this leg reuses
 */

/**
 * @typedef {Object} Route
 * @property {string} missionId
 * @property {string} goalRevision
 * @property {string} objectId
 * @property {Leg[]} legs
 * @property {Array<{ goalRevision: string, legId: string, operationKey: string, receipt: object }>} historicalReceipts
 */

/** @returns {Route} */
export function createRoute({ missionId, goalRevision, objectId, legs }) {
  return {
    missionId, goalRevision, objectId,
    legs: legs.map(l => ({ status: 'pending', receipt: null, ...l })),
    historicalReceipts: [],
  };
}

/**
 * Can the whole route run? Never moves anything.
 *
 * @param {Route} route
 * @param {Record<string, { pads: string[], toolId: string }>} machines
 * @returns {{ ok: true } | { ok: false, reason: string, legId: string, moves: 0 }}
 */
export function checkRoute(route, machines) {
  for (let i = 0; i < route.legs.length; i++) {
    const leg = route.legs[i];
    const machine = machines[leg.machineId];
    if (!machine) return { ok: false, reason: 'unknown-machine', legId: leg.legId, moves: 0 };
    if (!machine.pads.includes(leg.fromPad) || !machine.pads.includes(leg.toPad)) {
      return { ok: false, reason: 'pad-disconnected', legId: leg.legId, moves: 0 };
    }
    const next = route.legs[i + 1];
    if (next && leg.toPad !== next.fromPad) {
      return { ok: false, reason: 'pad-mismatch-between-legs', legId: next.legId, moves: 0 };
    }
  }
  return { ok: true };
}

/**
 * Run the legs that are not already complete, in order, stopping at the first
 * leg that does not finish. Nothing is dispatched when `checkRoute` fails.
 *
 * @param {Route} route
 * @param {Record<string, { pads: string[], toolId: string }>} machines
 * @param {(leg: Leg, route: Route) => Promise<{ status: string, reason?: string, dispatches: number, receipt?: object }>} runLeg
 * @returns {Promise<{ route: Route, status: 'complete'|'blocked'|'stopped', reason?: string, dispatches: number, ran: string[], reused: string[] }>}
 */
export async function executeRoute(route, machines, runLeg) {
  const check = checkRoute(route, machines);
  if (!check.ok) return { route, status: 'blocked', reason: check.reason, dispatches: 0, ran: [], reused: [] };
  const next = structuredClone(route);
  let dispatches = 0;
  const ran = [];
  const reused = [];
  for (const leg of next.legs) {
    if (leg.status === 'complete') { reused.push(leg.legId); continue; }
    const result = await runLeg(leg, next);
    dispatches += result.dispatches ?? 0;
    ran.push(leg.legId);
    if (result.status !== 'placed') {
      return { route: next, status: 'stopped', reason: result.reason, dispatches, ran, reused };
    }
    leg.status = 'complete';
    leg.receipt = result.receipt ?? null;
  }
  return { route: next, status: 'complete', dispatches, ran, reused };
}

/**
 * The tool for one leg changed. That leg (and only that leg) must be re-run;
 * completed legs keep their results.
 *
 * @returns {Route}
 */
export function changeTool(route, legId, toolId) {
  const next = structuredClone(route);
  const leg = next.legs.find(l => l.legId === legId);
  if (!leg) throw new Error(`No leg ${legId}`);
  if (leg.toolId === toolId) return next;
  leg.toolId = toolId;
  leg.status = 'invalidated';
  leg.receipt = null;
  return next;
}

/**
 * Start a new goal revision. Receipts of the previous revision stay linked in
 * `historicalReceipts`. A leg whose goal fields are unchanged keeps its result
 * (marked as reused); a changed leg needs fresh evidence before it can run.
 *
 * @param {Route} route
 * @param {string} goalRevision
 * @param {Record<string, Partial<Pick<Leg, 'toLocation'|'toPad'|'fromLocation'|'fromPad'|'machineId'|'toolId'>>>} changes  by legId
 * @returns {Route}
 */
export function reviseGoal(route, goalRevision, changes = {}) {
  const next = structuredClone(route);
  next.goalRevision = goalRevision;
  for (const leg of next.legs) {
    if (leg.receipt) {
      next.historicalReceipts.push({
        goalRevision: route.goalRevision, legId: leg.legId,
        operationKey: logicalOperationKey(route.missionId, route.goalRevision, route.objectId, leg.legId),
        receipt: leg.receipt,
      });
    }
    const change = changes[leg.legId];
    if (change && Object.keys(change).length) {
      Object.assign(leg, change);
      leg.status = 'needs-fresh-evidence';
      leg.receipt = null;
    } else if (leg.status === 'complete') {
      leg.reusedFrom = [...(leg.reusedFrom ?? []), route.goalRevision];
    }
  }
  return next;
}
