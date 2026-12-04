#!/usr/bin/env node
// live-megas-handoff.mjs — the lost-reply handoff over live Megas Moves agent sessions.
//
// EVIDENCE LABELS
//   transport : LIVE Megas Moves 0.5.0 agent mailbox (one MCP session per robot process)
//   topology  : one Megas installation on this host, NOT one harness on each of several robots
//   devices   : SIMULATED scene (src/scene.mjs)
//   hardware  : none
//
// Needs the private adapter:  MATTERPKG_MEGAS_ADAPTER=/path/to/megas-adapter.mjs
// Usage: node scripts/live-megas-handoff.mjs [--out evidence/live-megas.json]
// SPDX-License-Identifier: Apache-2.0

import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Workcell } from '../src/harness.mjs';
import { buildCheckpoint, runBlock2, collect, deviceCommands, MISSION_ID } from '../src/experiment.mjs';
import { MegasAdapterUnavailable, loadMegasTransport } from '../src/adapters/megas.mjs';

const outIdx = process.argv.indexOf('--out');
const out = outIdx > 0 ? process.argv[outIdx + 1] : 'evidence/live-megas.json';
const runId = `run${randomBytes(3).toString('hex')}`;

try {
  const probe = await loadMegasTransport({ selfId: 'probe', peers: {} });
  await probe.stop();
} catch (err) {
  if (err instanceof MegasAdapterUnavailable) {
    console.error(`BLOCKED: ${err.message}\nNo live Megas run was performed and none is claimed.`);
    process.exit(2);
  }
  console.error(`BLOCKED: Megas Moves is not usable here: ${err.message}\nNo live Megas run was performed and none is claimed.`);
  process.exit(2);
}

const wc = new Workcell({ transport: 'megas', runId });
const results = {};
try {
  await buildCheckpoint(wc, { observeTimeoutMs: 30_000 });
  for (const [label, variant] of [['lost-reply-before-effect', { interrupt: 'after-accept', drainAfter: true }],
                                  ['lost-reply-after-effect', { interrupt: 'after-effect' }]]) {
    const r = await runBlock2(wc, { ...variant, observeTimeoutMs: 30_000, recoveryTimeoutMs: 25_000 });
    await wc.cleanup({ keep: true });
    const c = collect(wc);
    const sessions = Object.fromEntries(Object.entries(c.snapshots).map(([id, s]) => {
      const events = s.peerEvents.filter(e => e.transport === 'megas');
      return [id, { megasPeerEvents: events.length, nonMegasPeerEvents: s.peerEvents.length - events.length }];
    }));
    const backup = c.snapshots['slide-table'];
    const megasIds = backup.peerEvents.length;
    results[label] = {
      decision: r.backupDecision.decision, reason: r.backupDecision.reason, backupDispatches: r.backupDecision.backupDispatches,
      block2: c.scene.blocks.find(b => b.objectId === 'block-2').location,
      effectsForBlock2: c.scene.effects.filter(e => e.objectId === 'block-2').map(e => ({ robotId: e.robotId, generation: e.generation })),
      backupDeviceCommands: deviceCommands(c.scene, 'slide-table', 'block-2').length,
      sessions, backupMailboxEvents: megasIds,
    };
    console.log(label, JSON.stringify(results[label]));
  }
  const final = collect(wc);
  const megasMessages = Object.fromEntries(Object.entries(final.snapshots).map(([id, snap]) => [id,
    snap.peerEvents.filter(e => e.megas).map(e => ({ direction: e.direction, type: e.type, from: e.from, to: e.to,
      message_id: e.megas.message_id, sequence: e.megas.sequence, trace_id: e.megas.trace_id,
      sender_agent: e.megas.sender_agent, authority_granted: e.megas.authority_granted ?? false }))]));
  const evidence = {
    label: { transport: 'live-megas-moves-agent-mailbox', megasVersion: '0.5.0', devices: 'simulated-scene', hardware: 'none',
             topology: 'one local Megas installation, one MCP session per robot process' },
    runId, missionId: MISSION_ID, results,
    note: 'megasMessages lists the second run (the state saved before it was reset). Message ids come from the Megas mailbox, not from MatterPkg.',
    megasMessages,
  };
  writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n');
  console.log(`wrote ${out}`);
} finally {
  await wc.cleanup({ keep: false });
}
