// megas-adapter.test.mjs — transport contract, local transport, and the gated live Megas run (T24 live path).
//
// The live test runs only when MATTERPKG_MEGAS_ADAPTER points at the private adapter. It then
// drives real Megas Moves agent mailboxes; without it the live run is reported as not performed.
//
// SPDX-License-Identifier: Apache-2.0

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalSocketTransport, assertTransport } from '../src/adapters/transport.mjs';
import { loadMegasTransport, MegasAdapterUnavailable } from '../src/adapters/megas.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'tr-'));

test('without a configured adapter the Megas transport is reported unavailable, never faked', async () => {
  await assert.rejects(loadMegasTransport({ selfId: 'x' }, { adapterPath: undefined }), MegasAdapterUnavailable);
});

test('an adapter module must export createMegasTransport', async () => {
  const dir = tmp();
  const file = path.join(dir, 'bad.mjs');
  (await import('node:fs')).writeFileSync(file, 'export const nope = 1;\n');
  await assert.rejects(loadMegasTransport({ selfId: 'x' }, { adapterPath: file }), /createMegasTransport/);
});

test('the transport contract rejects an object that cannot deliver, and labels must be local or megas', () => {
  assert.throws(() => assertTransport({ label: 'local', selfId: 'a' }), /missing/);
  const ok = new LocalSocketTransport({ selfId: 'a', socketPath: path.join(tmp(), 'a.sock') });
  assert.equal(assertTransport(ok), ok);
  assert.throws(() => assertTransport(Object.assign(Object.create(ok), { label: 'smoke-signals' })), /label/);
});

test('local transport delivers an addressed message and reports an unreachable peer', async () => {
  const dir = tmp();
  const a = new LocalSocketTransport({ selfId: 'a', socketPath: path.join(dir, 'a.sock') });
  const b = new LocalSocketTransport({ selfId: 'b', socketPath: path.join(dir, 'b.sock') });
  const got = [];
  await a.start(async () => {});
  await b.start(async m => { got.push(m); });
  a.addPeer('b', b.socketPath);
  a.addPeer('ghost', path.join(dir, 'ghost.sock'));
  const ack = await a.send('b', { id: '1', type: 'ping', from: 'a' });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(ack.delivered, true);
  assert.equal(got[0].type, 'ping');
  await assert.rejects(a.send('ghost', { id: '2' }), /unreachable:ghost/);
  await assert.rejects(a.send('nobody', { id: '3' }), /unknown-peer/);
  await a.stop(); await b.stop();
});

const live = process.env.MATTERPKG_MEGAS_ADAPTER;
test('T24 live: three robot processes with their own Megas sessions complete both lost-reply branches',
  { skip: live ? false : 'MATTERPKG_MEGAS_ADAPTER not set: live Megas run NOT performed', timeout: 600_000 }, () => {
    const out = path.join(tmp(), 'live.json');
    const run = spawnSync(process.execPath, [path.join(root, 'scripts/live-megas-handoff.mjs'), '--out', out],
      { cwd: root, encoding: 'utf8', timeout: 590_000 });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const ev = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(ev.label.transport, 'live-megas-moves-agent-mailbox');
    assert.equal(ev.label.devices, 'simulated-scene');
    const pre = ev.results['lost-reply-before-effect'];
    const post = ev.results['lost-reply-after-effect'];
    assert.equal(pre.backupDispatches, 1);
    assert.equal(pre.block2, 'blue-bin');
    assert.equal(post.backupDispatches, 0);
    assert.equal(post.backupDeviceCommands, 0);
    for (const [robot, s] of Object.entries(pre.sessions)) {
      assert.equal(s.nonMegasPeerEvents, 0, `${robot}: every peer event carries the megas label`);
      assert.ok(s.megasPeerEvents > 0);
    }
    const ids = Object.values(ev.megasMessages).flat().map(m => m.message_id);
    assert.ok(ids.length > 10 && ids.every(id => /^msg_[0-9a-f]{32}$/.test(id)), 'Megas mailbox message ids are captured');
    assert.ok(Object.values(ev.megasMessages).flat().every(m => m.authority_granted === false));
  });
