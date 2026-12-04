// native-launch.test.mjs — T23: digest-pinned native apps launch as real OS processes (task 1.5).
// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, appendFileSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from '../src/launcher.mjs';
import { sendObserveRequest } from '../src/exchange.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'launch-'));
const copyPkg = name => {
  const dir = tmp();
  cpSync(path.join(root, 'packages', name), dir, { recursive: true });
  return dir;
};
const opts = (dir, extra = {}) => ({
  packageJsonPath: path.join(dir, 'package.json'), packageRoot: dir, os: 'linux', arch: 'x86-64',
  socketPath: path.join(tmp(), 'w.sock'), workerId: `w-${path.basename(dir)}`, missionId: 'm', ...extra,
});
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a clean manifest starts two live, independent OS processes with recorded identities', async () => {
  const a = launch(opts(copyPkg('inspect')));
  const b = launch(opts(copyPkg('place')));
  try {
    assert.notEqual(a.pid, b.pid);
    assert.ok(alive(a.pid) && alive(b.pid));
    assert.match(a.artifactDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(a.packageId, 'inspect');
    assert.equal(b.packageId, 'place');
    await new Promise(r => setTimeout(r, 150));
    const obs = await sendObserveRequest(a.socketPath, { type: 'observe', objectId: 'block-1', missionId: 'm', workerId: a.workerId });
    assert.equal(obs.binChoice, 'red-bin');
  } finally {
    a.kill(); b.kill();
  }
});

test('a modified binary is rejected before any process starts', () => {
  const dir = copyPkg('inspect');
  appendFileSync(path.join(dir, 'bin/inspect'), 'tamper');
  assert.throws(() => launch(opts(dir)), /Digest mismatch/);
});

test('an incompatible OS or CPU is rejected before launch', () => {
  const dir = copyPkg('place');
  assert.throws(() => launch(opts(dir, { arch: 'arm64' })), /No artifact for linux\/arm64/);
  assert.throws(() => launch(opts(dir, { os: 'windows' })), /No artifact for windows\/x86-64/);
});

test('a manifest with a malformed digest is rejected', () => {
  const dir = copyPkg('inspect');
  const file = path.join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  pkg.artifacts[0].digest = 'sha256:abc';
  writeFileSync(file, JSON.stringify(pkg));
  assert.throws(() => launch(opts(dir)), /digest must be/);
});
