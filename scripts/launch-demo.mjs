#!/usr/bin/env node
// launch-demo.mjs — end-to-end demo for the MatterPkg native robot handoff.
//
// Architecture note: each worker is robot-local.  The Inspect robot binds
// its own socket; the Place robot binds its own.  They are independent OS
// processes, as the workspace architecture rule requires.
//
// Usage: node scripts/launch-demo.mjs
//
// SPDX-License-Identifier: Apache-2.0

import { launch } from '../src/launcher.mjs';
import { sendObserveRequest, sendPlaceRequest, sendWhenReady } from '../src/exchange.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// ── helpers ──────────────────────────────────────────────────────────────────

/**
 * Poll until the socket file appears (the worker has called bind+listen).
 * Times out after `timeoutMs` milliseconds.
 */
function waitForSocket(socketPath, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (existsSync(socketPath)) return resolve();
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Socket did not appear in ${timeoutMs} ms: ${socketPath}`));
      }
      setTimeout(check, 20);
    };
    check();
  });
}

// ── main ─────────────────────────────────────────────────────────────────────

const INSPECT_SOCKET = '/tmp/matterpkg-inspect-demo.sock';
const PLACE_SOCKET   = '/tmp/matterpkg-place-demo.sock';

console.log('=== MatterPkg native robot handoff demo ===\n');

// 1. Launch Inspect worker (robot-local: binds its own socket).
const inspectHandle = launch({
  packageJsonPath: path.join(repoRoot, 'packages', 'inspect', 'package.json'),
  packageRoot:     path.join(repoRoot, 'packages', 'inspect'),
  os:    'linux',
  arch:  'x86-64',
  socketPath: INSPECT_SOCKET,
  workerId:   'inspect-1',
  missionId:  'demo-mission',
  env: {},
});

// 2. Launch Place worker (robot-local: binds its own socket).
const placeHandle = launch({
  packageJsonPath: path.join(repoRoot, 'packages', 'place', 'package.json'),
  packageRoot:     path.join(repoRoot, 'packages', 'place'),
  os:    'linux',
  arch:  'x86-64',
  socketPath: PLACE_SOCKET,
  workerId:   'place-1',
  missionId:  'demo-mission',
  env: {},
});

// Capture stderr so test failures are visible but don't clutter the demo.
inspectHandle.process.stderr.on('data', (d) => process.stderr.write(`[inspect stderr] ${d}`));
placeHandle.process.stderr.on('data',   (d) => process.stderr.write(`[place stderr] ${d}`));

// 3. Print PIDs and artifact digests.
console.log(`Inspect PID:       ${inspectHandle.pid}`);
console.log(`Inspect digest:    ${inspectHandle.artifactDigest}`);
console.log(`Place PID:         ${placeHandle.pid}`);
console.log(`Place digest:      ${placeHandle.artifactDigest}`);
console.log();

// 4. Wait for both sockets to appear, then send requests.
await waitForSocket(INSPECT_SOCKET);
await waitForSocket(PLACE_SOCKET);

// 4a. Observation request to the Inspect worker.
console.log('--- Observation request ---');
const observation = await sendWhenReady(INSPECT_SOCKET, () => sendObserveRequest(INSPECT_SOCKET, {
  type:      'observe',
  objectId:  'block-R1',
  missionId: 'demo-mission',
  workerId:  'inspect-1',
}));
console.log('Response:', JSON.stringify(observation, null, 2));
console.log();

// 5a. Place request (massG 100, maxMassG 150) — should succeed.
console.log('--- Place request (massG 100, maxMassG 150) ---');
const receipt = await sendWhenReady(PLACE_SOCKET, () => sendPlaceRequest(PLACE_SOCKET, {
  type:           'place',
  objectId:       'block-R1',
  destination:    observation.binChoice ?? 'red-bin',
  missionId:      'demo-mission',
  workerId:       'place-1',
  claimGeneration: 1,
  operationKey:   'op-demo-1',
  massG:          100,
  maxMassG:       150,
}));
console.log('Response:', JSON.stringify(receipt, null, 2));
console.log();

// The Place worker accepted one connection and exited.  Restart it for the
// second request (each C binary handles exactly one connection then exits).
// Wait for it to exit cleanly first.
const exitCode1 = await placeHandle.waitForExit();
console.log(`Place worker (place-1) exited with code ${exitCode1} after receipt.`);
console.log();

// Launch a new Place worker for the refusal test.
const placeHandle2 = launch({
  packageJsonPath: path.join(repoRoot, 'packages', 'place', 'package.json'),
  packageRoot:     path.join(repoRoot, 'packages', 'place'),
  os:    'linux',
  arch:  'x86-64',
  socketPath: PLACE_SOCKET,
  workerId:   'place-2',
  missionId:  'demo-mission',
  env: {},
});
placeHandle2.process.stderr.on('data', (d) => process.stderr.write(`[place2 stderr] ${d}`));
console.log(`Place worker 2 PID: ${placeHandle2.pid}`);

await waitForSocket(PLACE_SOCKET);

// 6. Place request with massG 137, maxMassG 120 — should be refused.
console.log('--- Place request (massG 137, maxMassG 120) —- expecting refusal ---');
const refusal = await sendWhenReady(PLACE_SOCKET, () => sendPlaceRequest(PLACE_SOCKET, {
  type:           'place',
  objectId:       'block-B1',
  destination:    'blue-bin',
  missionId:      'demo-mission',
  workerId:       'place-2',
  claimGeneration: 1,
  operationKey:   'op-demo-2',
  massG:          137,
  maxMassG:       120,
}));
console.log('Response:', JSON.stringify(refusal, null, 2));
console.log();

// 7. Kill Inspect (it already exited after one connection; kill is a no-op if so).
inspectHandle.kill();
placeHandle2.kill();

const [inspectExit, place2Exit] = await Promise.all([
  inspectHandle.waitForExit(),
  placeHandle2.waitForExit(),
]);

// 8. Final summary.
console.log(
  `Demo complete. Inspect PID ${inspectHandle.pid} exited ${inspectExit},` +
  ` Place PID ${placeHandle2.pid} exited ${place2Exit}.`
);
