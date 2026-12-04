#!/usr/bin/env node
// frankenstein-demo.mjs — the same lost reply, twice, from one checkpoint.
//
// EVIDENCE LABELS
//   apps      : compiled Linux x86-64 Inspect and Place binaries, digest-verified, real OS processes
//   robots    : three independent MatterPkg runtimes (own process, own state root) on one host
//   devices   : SIMULATED scene (src/scene.mjs); no physical robot is involved
//   transport : local Unix sockets (no live Megas in this run; see scripts/live-megas-handoff.mjs)
//
// Usage: node scripts/frankenstein-demo.mjs [--out evidence/frankenstein-local.json]
// SPDX-License-Identifier: Apache-2.0

import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Workcell } from '../src/harness.mjs';
import { buildCheckpoint, runBlock2, collect, deviceCommands, MISSION_ID } from '../src/experiment.mjs';
import { blockStatus, renderTable } from '../src/status.mjs';

const outIdx = process.argv.indexOf('--out');
const out = outIdx > 0 ? process.argv[outIdx + 1] : 'evidence/frankenstein-local.json';

const CASES = [
  ['A', 'Lost reply BEFORE the effect (block still in the tray)', { interrupt: 'after-accept', drainAfter: true }],
  ['B', 'Lost reply AFTER the effect (block already in its bin)', { interrupt: 'after-effect' }],
  ['C', 'Source visible, but the old command cannot be excluded (device has no fence)', { interrupt: 'after-accept', fenceSupported: false }],
  ['D', 'Observation missing (inspector unreachable)', { interrupt: 'after-accept', inspectorUp: false }],
  ['E', 'Load changed 100 g -> 137 g; the 120 g backup', { interrupt: 'after-accept', massG: 137 }],
];

const wc = new Workcell();
const report = [];
try {
  console.log('Building the shared checkpoint: block 1 sorted by inspect-arm + bench-gripper ...');
  await buildCheckpoint(wc);
  const ident = await Promise.all(['inspect-arm', 'bench-gripper', 'slide-table'].map(id => wc.startRobot(id)));
  console.log('Robot processes (each its own state root):');
  for (const i of ident) console.log(`  ${i.robotId.padEnd(14)} pid ${i.pid}  tool ${i.toolId}  max ${i.maxMassG} g  apps ${i.roles.join(',')}`);
  await wc.cleanup({ keep: true });

  for (const [id, title, variant] of CASES) {
    const r = await runBlock2(wc, variant);
    await wc.cleanup({ keep: true });
    const c = collect(wc);
    const b2 = c.scene.blocks.find(b => b.objectId === 'block-2');
    const entry = {
      case: id, title, variant,
      backupDecision: r.backupDecision.decision, reason: r.backupDecision.reason,
      backupCommandsToDevice: deviceCommands(c.scene, 'slide-table', 'block-2').length,
      missingEvidence: r.backupDecision.missingEvidence,
      block2Location: b2.location,
      effectsOnBlock2: c.scene.effects.filter(e => e.objectId === 'block-2').map(e => ({ robot: e.robotId, generation: e.generation })),
      originalCommandStates: deviceCommands(c.scene, 'bench-gripper', 'block-2').map(x => x.state),
      lateDrain: r.lateDrain,
      block1Preserved: c.scene.effects.filter(e => e.objectId === 'block-1').length === 1,
      status: blockStatus({ missionId: MISSION_ID, snapshots: c.snapshots, scene: c.scene }),
    };
    report.push(entry);
    console.log(`\n[${id}] ${title}`);
    console.log(`    backup decision : ${entry.backupDecision} (${entry.reason})${entry.missingEvidence?.length ? ` missing ${entry.missingEvidence}` : ''}`);
    console.log(`    commands sent by the backup: ${entry.backupCommandsToDevice}`);
    console.log(`    block-2 final   : ${entry.block2Location}  effects ${JSON.stringify(entry.effectsOnBlock2)}  block-1 preserved: ${entry.block1Preserved}`);
  }

  const last = report.at(-1);
  console.log('\nOperator status (case E):\n' + renderTable(last.status));

  const codeRef = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({
    label: { apps: 'compiled linux-x86-64 binaries, real OS processes', robots: 'three independent runtimes on one host',
             devices: 'simulated-scene', hardware: 'none', transport: 'local-unix-socket', liveMegas: false },
    codeRef, missionId: MISSION_ID, cases: report.map(({ status, ...rest }) => rest),
  }, null, 2) + '\n');
  console.log(`\nwrote ${out}`);
} finally {
  await wc.cleanup();
}
