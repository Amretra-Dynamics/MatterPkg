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
      megas: e.envelope?.ack?.megas ?? e.envelope?._megas ?? null,
      from: e.envelope?.from ?? null, to: e.envelope?.to ?? null,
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
      observedLocation: latestEvidence(latestObs, receipts),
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

/** Newest of: the latest sensor observation, or a receipt that is newer than it. */
function latestEvidence(obs, receipts) {
  const candidates = [];
  if (obs) candidates.push({ location: obs.raw.location ?? null, observedAt: obs.observedAt, by: obs.robotId,
                              transport: obs.transport, kind: 'observation' });
  for (const r of receipts) {
    candidates.push({ location: r.destination, observedAt: r.committedAt, by: r.robotId, transport: r.transport, kind: 'receipt' });
  }
  return candidates.sort((a, b) => a.observedAt.localeCompare(b.observedAt)).at(-1) ?? null;
}

/** Plain-text table for the CLI. */
export function renderTable(rows) {
  const head = ['block', 'expected', 'observed', 'owner', 'decision', 'reason', 'dispatched', 'scene (sim)'];
  const body = rows.map(r => [
    r.objectId,
    r.expectedLocation ?? '-',
    r.observedLocation ? `${r.observedLocation.location} (${r.observedLocation.kind})` : '-',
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

// ── editable controls and revision record ─────────────────────────────────────

const INTERRUPTS = { 'before-effect': 'after-accept', 'after-effect': 'after-effect', none: null };

/**
 * Parse the operator's editable controls (CLI flags):
 *   --interrupt before-effect|after-effect|none   where the original robot is lost
 *   --mass <grams>                                 load of the second block
 *   --no-fence                                     device offers no execution fence
 *
 * @param {string[]} argv
 * @returns {{ interrupt: string|null, massG: number, fenceSupported: boolean, controls: object }}
 */
export function parseControls(argv) {
  const get = flag => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const point = get('--interrupt') ?? 'before-effect';
  if (!(point in INTERRUPTS)) throw new Error(`--interrupt must be one of ${Object.keys(INTERRUPTS).join(', ')}`);
  const massG = get('--mass') === undefined ? 100 : Number(get('--mass'));
  if (!Number.isFinite(massG) || massG <= 0) throw new Error('--mass must be a positive number of grams');
  const fenceSupported = !argv.includes('--no-fence');
  return { interrupt: INTERRUPTS[point], massG, fenceSupported, controls: { interrupt: point, massG, fenceSupported } };
}

/**
 * Attach the tested revision to a status snapshot.
 * @param {object[]} rows
 * @param {{ goalRevision: string, kiroSpec: string, codeRef: string, regression: string, controls?: object }} meta
 */
export function withRevision(rows, meta) {
  return {
    revision: { goalRevision: meta.goalRevision, kiroSpec: meta.kiroSpec, codeRef: meta.codeRef,
                regression: meta.regression, controls: meta.controls ?? null, recordedAt: new Date().toISOString() },
    rows,
  };
}

const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Minimal HTML table, one row per block, with the controls echoed as read-only fields. */
export function renderHtml({ revision, rows }) {
  const cells = r => [
    r.objectId, r.expectedLocation ?? '-', r.observedLocation ? `${r.observedLocation.location} (${r.observedLocation.kind})` : '-',
    r.owner ? `${r.owner.workerId} @ generation ${r.owner.generation}` : '-',
    `${r.decision}${r.decidedBy ? ` (${r.decidedBy})` : ''}`,
    r.reason + (r.missingEvidence.length ? ` — missing: ${r.missingEvidence.join(', ')}` : ''),
    Object.entries(r.dispatchedBy).map(([k, v]) => `${k}: ${v}`).join(', ') || '0',
    r.simulatedSceneOracle?.location ?? '-',
  ];
  const head = ['Block', 'Expected', 'Observed', 'Owner', 'Decision', 'Reason', 'Commands sent', 'Scene oracle (simulated)'];
  return `<!doctype html><meta charset="utf-8"><title>MatterPkg operator status</title>
<style>body{font:14px system-ui;margin:2rem}table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:.35rem .6rem;text-align:left}
th{background:#eee}.k{color:#555}</style>
<h1>MatterPkg operator status</h1>
<p class="k">Simulated devices. Evidence read from each robot's own state; the operator console only observes.</p>
<form><label>Interruption point <input name="interrupt" value="${esc(revision.controls?.interrupt ?? '')}" readonly></label>
<label>Load (g) <input name="mass" value="${esc(revision.controls?.massG ?? '')}" size="5" readonly></label>
<p class="k">Re-run: <code>node scripts/operator-view.mjs --interrupt ${esc(revision.controls?.interrupt ?? 'before-effect')} --mass ${esc(revision.controls?.massG ?? 100)}</code></p></form>
<table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead>
<tbody>${rows.map(r => `<tr>${cells(r).map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>
<h2>Tested revision</h2>
<ul><li>Goal revision: ${esc(revision.goalRevision)}</li><li>Kiro spec: ${esc(revision.kiroSpec)}</li>
<li>Code reference: ${esc(revision.codeRef)}</li><li>Regression: ${esc(revision.regression)}</li>
<li>Recorded: ${esc(revision.recordedAt)}</li></ul>`;
}
