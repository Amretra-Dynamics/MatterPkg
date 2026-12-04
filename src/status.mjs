// status.mjs — operator status model.
//
// Reads robot-local evidence (each robot's own SQLite state) and, when given,
// the simulated scene as a separately labeled oracle. It joins them into one
// row per block. The operator console only observes; every robot decided from
// its own evidence.
//
// SPDX-License-Identifier: Apache-2.0

import {
  listObjects, listPlacements, listReceipts, listDecisions, listObservations, listObservationRequests,
  getWorkOrder, listPeerEvents,
} from './store.mjs';

/** One robot's evidence for a mission, as plain data. */
export function robotSnapshot(store, missionId, identity = null) {
  return {
    robot: identity,
    workOrder: getWorkOrder(store, missionId),
    objects: listObjects(store, missionId),
    placements: listPlacements(store, missionId),
    receipts: listReceipts(store, missionId),
    decisions: listDecisions(store, missionId),
    observations: listObservations(store, missionId),
    observationRequests: listObservationRequests(store, missionId),
    peerEvents: listPeerEvents(store, missionId).map(e => ({
      direction: e.direction, type: e.type, peerId: e.peerId, transport: e.transport, recordedAt: e.recordedAt,
      messageId: e.messageId, dropped: !!e.envelope?.dropped, error: e.envelope?.error ?? null,
    })),
  };
}

/**
 * Join per-robot snapshots into one record per block.
 *
 * @param {{ missionId: string,
 *           snapshots: Record<string, object>,           robotId -> robotSnapshot()
 *           scene?: { blocks: object[], effects: object[], commands: object[] } }} input  scene = sceneState()
 * @returns {Array<object>}
 */
export function blockStatus({ missionId, snapshots, scene = null }) {
  const robots = Object.keys(snapshots);
  const ids = new Set();
  for (const r of robots) {
    for (const o of snapshots[r].objects) ids.add(o.objectId);
    for (const o of snapshots[r].workOrder?.blocks ?? []) ids.add(o.objectId);
  }
  const rows = [];
  for (const objectId of [...ids].sort()) {
    const obs = robots.flatMap(r => snapshots[r].observations.filter(o => o.objectId === objectId)
      .map(o => ({ ...o, raw: JSON.parse(o.rawJson), seenBy: r })))
      .sort((a, b) => a.observedAt.localeCompare(b.observedAt));
    const latestObs = obs.at(-1) ?? null;
    const expected = [...obs].reverse().find(o => o.binChoice)?.binChoice ?? null;

    const claims = robots.flatMap(r => snapshots[r].objects.filter(o => o.objectId === objectId && o.owner)
      .map(o => ({ robot: r, owner: o.owner, generation: o.claimGeneration })));
    const topClaim = claims.sort((a, b) => b.generation - a.generation)[0] ?? null;

    const decisions = robots.flatMap(r => snapshots[r].decisions.filter(d => d.objectId === objectId)
      .map(d => ({ ...d, robotId: d.robotId })))
      .sort((a, b) => a.decidedAt.localeCompare(b.decidedAt) || a.id - b.id);
    const latestDecision = decisions.at(-1) ?? null;

    const dispatchedBy = {};
    for (const r of robots) {
      const n = snapshots[r].placements.filter(p => p.objectId === objectId && p.robotId === r).length;
      if (n) dispatchedBy[r] = n;
    }
    const receipts = robots.flatMap(r => snapshots[r].receipts.filter(x => x.objectId === objectId && x.robotId === r)
      .map(x => ({ robotId: x.robotId, workerId: x.workerId, generation: x.claimGeneration, destination: x.destination,
                   committedAt: x.committedAt, transport: x.transport })));
    const open = robots.flatMap(r => snapshots[r].observationRequests.filter(q => q.objectId === objectId && !q.resolvedAt)
      .map(q => ({ robotId: r, reason: q.reason, requestedAt: q.requestedAt })));

    const sceneBlock = scene?.blocks.find(b => b.objectId === objectId) ?? null;
    rows.push({
      objectId,
      missionId,
      expectedLocation: expected,
      observedLocation: latestObs ? { location: latestObs.raw.location ?? null, observedAt: latestObs.observedAt,
                                      by: latestObs.robotId, transport: latestObs.transport } : null,
      owner: topClaim ? { workerId: topClaim.owner, generation: topClaim.generation, knownBy: topClaim.robot } : null,
      decision: latestDecision?.decision ?? 'none',
      decidedBy: latestDecision?.robotId ?? null,
      reason: latestDecision?.reason ?? 'no decision recorded',
      missingEvidence: latestDecision?.missingEvidence ?? [],
      openObservationRequests: open,
      dispatchedBy,
      receipts,
      simulatedSceneOracle: sceneBlock ? { location: sceneBlock.location, effects:
        scene.effects.filter(e => e.objectId === objectId).map(e => ({ robotId: e.robotId, generation: e.generation, to: e.toLocation })) } : null,
    });
  }
  return rows;
}

/** Plain-text table for the CLI. */
export function renderTable(rows) {
  const head = ['block', 'expected', 'observed', 'owner', 'decision', 'reason', 'dispatched', 'scene (sim)'];
  const body = rows.map(r => [
    r.objectId,
    r.expectedLocation ?? '-',
    r.observedLocation?.location ?? '-',
    r.owner ? `${r.owner.workerId}@g${r.owner.generation}` : '-',
    `${r.decision}${r.decidedBy ? ` (${r.decidedBy})` : ''}`,
    r.reason + (r.missingEvidence.length ? ` [missing: ${r.missingEvidence.join(', ')}]` : ''),
    Object.entries(r.dispatchedBy).map(([k, v]) => `${k}:${v}`).join(' ') || '0',
    r.simulatedSceneOracle?.location ?? '-',
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map(b => String(b[i]).length)));
  const line = cols => cols.map((c, i) => String(c).padEnd(widths[i])).join('  ');
  return [line(head), line(widths.map(w => '-'.repeat(w))), ...body.map(line)].join('\n');
}
