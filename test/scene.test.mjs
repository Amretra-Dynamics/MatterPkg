// scene.test.mjs — the simulated device enforces the execution boundary (tasks 4.5–4.7).
// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  openScene, seedScene, senseBlock, submitCommand, executeAccepted, fenceObject, sceneState, setSceneMode, SceneError,
} from '../src/scene.mjs';

function scene(options) {
  const s = openScene(path.join(mkdtempSync(path.join(os.tmpdir(), 'scene-')), 's.db'));
  seedScene(s, [{ objectId: 'b', massG: 100 }], options);
  return s;
}
const cmd = (generation, robotId, extra = {}) => ({
  objectId: 'b', operationKey: 'm/g/b/leg1', generation, robotId, destination: 'blue-bin', ...extra,
});

test('a command takes effect once and moves the block', () => {
  const s = scene();
  assert.equal(submitCommand(s, cmd(1, 'r1')).state, 'committed');
  assert.equal(senseBlock(s, 'b').location, 'blue-bin');
  assert.equal(sceneState(s).effects.length, 1);
});

test('a duplicate delivery of the same operation key causes no second effect', () => {
  const s = scene();
  submitCommand(s, cmd(1, 'r1'));
  const again = submitCommand(s, cmd(1, 'r1'));
  assert.notEqual(again.state, 'committed');
  assert.equal(sceneState(s).effects.length, 1);
});

test('an accepted command is re-validated when it takes effect: fenced work is withdrawn', () => {
  const s = scene();
  assert.equal(submitCommand(s, cmd(1, 'old'), { execute: false }).state, 'accepted');
  const fence = fenceObject(s, { objectId: 'b', toGeneration: 2, robotId: 'backup' });
  assert.equal(fence.status, 'fenced');
  assert.equal(fence.withdrawn.length, 1);
  assert.deepEqual(executeAccepted(s), []);
  assert.equal(senseBlock(s, 'b').location, 'tray');
  assert.equal(submitCommand(s, cmd(2, 'backup')).state, 'committed');
});

test('a delayed command from an old generation cannot affect the scene after transfer', () => {
  const s = scene();
  fenceObject(s, { objectId: 'b', toGeneration: 2, robotId: 'backup' });
  submitCommand(s, cmd(2, 'backup'));
  const late = submitCommand(s, cmd(1, 'old', { operationKey: 'other-key' }));
  assert.equal(late.state, 'refused');
  assert.equal(late.reason, 'stale-generation');
  assert.equal(sceneState(s).effects.length, 1);
  assert.equal(sceneState(s).effects[0].robotId, 'backup');
});

test('a fence after the original effect reports it instead of fencing', () => {
  const s = scene();
  submitCommand(s, cmd(1, 'old'));
  assert.equal(fenceObject(s, { objectId: 'b', toGeneration: 2, robotId: 'backup' }).status, 'effect-already-committed');
});

test('a fence below the current generation is superseded', () => {
  const s = scene();
  fenceObject(s, { objectId: 'b', toGeneration: 3, robotId: 'x' });
  assert.equal(fenceObject(s, { objectId: 'b', toGeneration: 2, robotId: 'y' }).status, 'generation-superseded');
});

test('a device without a fence boundary cannot exclude the old command', () => {
  const s = scene({ fenceSupported: false });
  submitCommand(s, cmd(1, 'old'), { execute: false });
  assert.throws(() => fenceObject(s, { objectId: 'b', toGeneration: 2, robotId: 'backup' }),
    e => e instanceof SceneError && e.code === 'fence-unavailable');
  // The queued command is still live and takes effect later.
  assert.equal(executeAccepted(s)[0].state, 'committed');
});

test('an offline device refuses to sense or fence', () => {
  const s = scene();
  setSceneMode(s, { online: false });
  assert.throws(() => senseBlock(s, 'b'), e => e.code === 'scene-offline');
  assert.throws(() => fenceObject(s, { objectId: 'b', toGeneration: 2, robotId: 'x' }), e => e.code === 'scene-offline');
});

test('a command for a block that already left the source is refused at effect time', () => {
  const s = scene();
  submitCommand(s, cmd(1, 'r1'));
  const r = submitCommand(s, cmd(2, 'r2', { operationKey: 'second-key' }));
  assert.equal(r.state, 'refused');
  assert.equal(r.reason, 'not-at-source');
});
