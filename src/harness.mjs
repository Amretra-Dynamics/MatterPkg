// harness.mjs — launch a virtual workcell of independent robot processes.
//
// SIMULATED DEVICES, REAL PROCESSES. Every robot is its own OS process with its
// own state root, its own socket and its own installed copies of the native
// apps, run through scripts/robot-node.mjs. They share only the simulated
// scene file, which stands in for the physical device. This shared-host layout
// is the standalone topology; it is not a deployment on separate robots.
//
// Used by the demo scripts and the end-to-end tests.
//
// SPDX-License-Identifier: Apache-2.0

import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openScene, closeScene, seedScene, sceneState, setSceneMode, executeAccepted } from './scene.mjs';
import { openStore, closeStore } from './store.mjs';
import { robotSnapshot } from './status.mjs';
import { OperatorConsole } from './operator.mjs';
import { loadMegasTransport } from './adapters/megas.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_ROBOTS = {
  'inspect-arm':   { robotType: 'inspect-camera', maxMassG: 500, toolId: 'camera', roles: ['inspect'] },
  'bench-gripper': { robotType: 'bench-gripper', maxMassG: 250, toolId: 'parallel-gripper', roles: ['place'], pads: ['T', 'P'] },
  'slide-table':   { robotType: 'slide-table', maxMassG: 120, toolId: 'slide-plate', roles: ['place'], pads: ['P', 'B'] },
};

export const DEFAULT_ROLES = { inspector: 'inspect-arm', primary: 'bench-gripper', backup: 'slide-table' };

export class Workcell {
  /** @param {{ root?: string, robots?: object }} [options] */
  constructor({ root, robots = DEFAULT_ROBOTS, transport = 'local', runId = null } = {}) {
    this.transport = transport;
    // Live mailbox hops take seconds; every wait scales with the transport.
    this.timeScale = transport === 'megas' ? 8 : 1;
    this.runId = runId;
    if (runId) process.env.MATTERPKG_RUN_ID = runId; // the console runs in this process and must share the namespace
    this.root = root ?? mkdtempSync(path.join(os.tmpdir(), 'mpkg-'));
    this.robots = robots;
    this.children = new Map();
    this.operator = null;
    mkdirSync(this.root, { recursive: true });
    this.scenePath = path.join(this.root, 'scene', 'scene.db');
    mkdirSync(path.dirname(this.scenePath), { recursive: true });
  }

  stateRoot(robotId) { return path.join(this.root, 'robots', robotId); }
  socketPath(id) { return path.join(this.root, 'sock', `${id}.sock`); }
  storePath(robotId) { return path.join(this.stateRoot(robotId), 'robot.db'); }

  /** Seed the simulated scene (blocks start in the tray). */
  seed(blocks, options) {
    const scene = openScene(this.scenePath);
    seedScene(scene, blocks, options);
    closeScene(scene);
  }

  withScene(fn) {
    const scene = openScene(this.scenePath);
    try { return fn(scene); } finally { closeScene(scene); }
  }

  sceneState() { return this.withScene(sceneState); }
  setSceneMode(mode) { return this.withScene(s => setSceneMode(s, mode)); }
  /** Let the device run the commands it had already accepted. */
  drainDeviceQueue(objectId) { return this.withScene(s => executeAccepted(s, { objectId })); }

  /** Install the native packages into a robot's own state root (what the package store distributes). */
  installPackages(robotId) {
    const spec = this.robots[robotId];
    const packages = {};
    for (const role of spec.roles) {
      const dest = path.join(this.stateRoot(robotId), 'packages', role);
      if (!existsSync(dest)) cpSync(path.join(repoRoot, 'packages', role), dest, { recursive: true });
      packages[role] = dest;
    }
    return packages;
  }

  peerMap() {
    return Object.fromEntries(Object.keys(this.robots).map(id => [id, this.socketPath(id)]));
  }

  /** Start one robot as its own process. Resolves with its identity once it is accepting messages. */
  async startRobot(robotId, { faults = {}, recoveryTimeoutMs = 0, observeTimeoutMs = 2000, toolId = null, pads = null } = {}) {
    if (this.children.has(robotId)) throw new Error(`${robotId} already running`);
    const spec = this.robots[robotId];
    const cfg = {
      robotId, robotType: spec.robotType, maxMassG: spec.maxMassG, toolId: toolId ?? spec.toolId,
      pads: pads ?? spec.pads ?? [],
      stateRoot: this.stateRoot(robotId), scenePath: this.scenePath, socketPath: this.socketPath(robotId),
      packages: this.installPackages(robotId), faults, recoveryTimeoutMs, observeTimeoutMs,
      transport: this.transport,
    };
    const child = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'robot-node.mjs'), JSON.stringify(cfg)],
      { stdio: ['ignore', 'pipe', 'pipe'], cwd: repoRoot,
        env: { ...process.env, ...(this.runId ? { MATTERPKG_RUN_ID: this.runId } : {}) } });
    const entry = { child, stderr: '', exited: false, exitCode: null };
    child.stderr.on('data', d => { entry.stderr += d; });
    child.on('exit', code => { entry.exited = true; entry.exitCode = code; });
    this.children.set(robotId, entry);
    const identity = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`${robotId} did not start: ${entry.stderr}`)), 30_000);
      child.stdout.on('data', d => {
        buf += d;
        const m = buf.match(/READY (.*)\n/);
        if (m) { clearTimeout(timer); resolve(JSON.parse(m[1])); }
      });
      child.on('exit', code => { clearTimeout(timer); reject(new Error(`${robotId} exited ${code}: ${entry.stderr}`)); });
    });
    entry.identity = identity;
    return identity;
  }

  isRunning(robotId) {
    const e = this.children.get(robotId);
    return !!e && !e.exited;
  }

  exitCode(robotId) { return this.children.get(robotId)?.exitCode ?? null; }

  async stopRobot(robotId, signal = 'SIGTERM') {
    const e = this.children.get(robotId);
    if (!e) return;
    if (!e.exited) {
      const done = new Promise(resolve => e.child.once('exit', resolve));
      e.child.kill(signal);
      await Promise.race([done, new Promise(r => setTimeout(r, 3000))]);
      if (!e.exited) e.child.kill('SIGKILL');
    }
    this.children.delete(robotId);
  }

  async startOperator() {
    const transport = this.transport === 'megas'
      ? await loadMegasTransport({ selfId: 'operator', peers: this.peerMap() })
      : null;
    this.operator = new OperatorConsole({ socketPath: this.socketPath('operator'), peers: this.peerMap(), transport,
      requestTimeoutMs: 10_000 * this.timeScale });
    await this.operator.start();
    return this.operator;
  }

  async stopOperator() {
    if (this.operator) await this.operator.stop();
    this.operator = null;
  }

  /** Poll until `fn()` is truthy. */
  async waitFor(fn, { timeoutMs = 10_000, intervalMs = 50, label = 'condition' } = {}) {
    timeoutMs *= this.timeScale;
    const start = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
      await new Promise(r => setTimeout(r, intervalMs));
    }
  }

  /** Read one robot's own evidence straight from its state root (works while the robot is down). */
  readRobot(robotId, missionId) {
    if (!existsSync(this.storePath(robotId))) return null;
    const store = openStore(this.storePath(robotId));
    try { return robotSnapshot(store, missionId, { robotId }); } finally { closeStore(store); }
  }

  readAll(missionId) {
    return Object.fromEntries(Object.keys(this.robots).map(id => [id, this.readRobot(id, missionId)]).filter(([, v]) => v));
  }

  /** Stop everything, then copy every robot's state root and the scene to `name`. */
  async checkpoint(name) {
    for (const id of [...this.children.keys()]) await this.stopRobot(id);
    await this.stopOperator();
    // Merge the WAL into the main files so a plain directory copy is a complete snapshot.
    this.withScene(s => s.db.pragma('wal_checkpoint(TRUNCATE)'));
    for (const id of Object.keys(this.robots)) {
      if (!existsSync(this.storePath(id))) continue;
      const st = openStore(this.storePath(id));
      st.db.pragma('wal_checkpoint(TRUNCATE)');
      closeStore(st);
    }
    const dest = path.join(this.root, 'checkpoints', name);
    rmSync(dest, { recursive: true, force: true });
    cpSync(path.join(this.root, 'robots'), path.join(dest, 'robots'), { recursive: true });
    cpSync(path.join(this.root, 'scene'), path.join(dest, 'scene'), { recursive: true });
    return dest;
  }

  /** Replace live state with a saved checkpoint so a run starts from identical evidence. */
  restore(name) {
    const src = path.join(this.root, 'checkpoints', name);
    for (const sub of ['robots', 'scene']) {
      rmSync(path.join(this.root, sub), { recursive: true, force: true });
      cpSync(path.join(src, sub), path.join(this.root, sub), { recursive: true });
    }
  }

  async cleanup({ keep = false } = {}) {
    for (const id of [...this.children.keys()]) await this.stopRobot(id);
    await this.stopOperator();
    if (!keep) rmSync(this.root, { recursive: true, force: true });
  }

  listFiles(sub) { return readdirSync(path.join(this.root, sub)); }
}
