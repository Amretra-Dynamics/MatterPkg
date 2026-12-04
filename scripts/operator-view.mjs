#!/usr/bin/env node
// operator-view.mjs — run the second-block interruption with editable controls and show per-block status.
//
// Usage:
//   node scripts/operator-view.mjs [--interrupt before-effect|after-effect|none] [--mass 137] [--no-fence]
//                                  [--html out.html] [--json out.json]
//
// SIMULATED devices, real OS processes, local transport. The console only observes:
// each robot decided from its own evidence.
//
// SPDX-License-Identifier: Apache-2.0

import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Workcell } from '../src/harness.mjs';
import { buildCheckpoint, runBlock2, collect, MISSION_ID, GOAL_REVISION } from '../src/experiment.mjs';
import { blockStatus, renderTable, renderHtml, withRevision, parseControls } from '../src/status.mjs';

const argv = process.argv.slice(2);
const flag = f => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const { interrupt, massG, fenceSupported, controls } = parseControls(argv);

const wc = new Workcell();
try {
  await buildCheckpoint(wc);
  await runBlock2(wc, { interrupt, massG, fenceSupported });
  await wc.cleanup({ keep: true });
  const { snapshots, scene } = collect(wc);
  const rows = blockStatus({ missionId: MISSION_ID, snapshots, scene });
  const codeRef = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  const snapshot = withRevision(rows, {
    goalRevision: GOAL_REVISION, kiroSpec: '.kiro/specs/native-robot-handoff', codeRef,
    regression: 'node --test (handoff, scene, route, decision suites)', controls,
  });
  console.log(`controls: interrupt=${controls.interrupt} mass=${controls.massG} g fence=${controls.fenceSupported}`);
  console.log(renderTable(rows));
  console.log(`revision: ${snapshot.revision.goalRevision} | spec ${snapshot.revision.kiroSpec} | code ${codeRef}`);
  if (flag('--html')) writeFileSync(flag('--html'), renderHtml(snapshot));
  if (flag('--json')) writeFileSync(flag('--json'), JSON.stringify(snapshot, null, 2) + '\n');
} finally {
  await wc.cleanup();
}
