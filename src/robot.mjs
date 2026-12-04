// robot.mjs — one robot's MatterPkg runtime.
//
// Each robot runs its own instance: its own identity, its own SQLite state
// root, its own installed native apps and its own decision authority. Robots
// are peers. Nothing here depends on a central controller, the package store
// or the operator console after the work order has been delivered.
//
// A robot can:
//   - answer an observation request by sensing its scene and running the
//     digest-pinned Inspect app            (role 'inspect')
//   - claim a block, run the digest-pinned Place app and command its own
//     device                               (role 'place', primary)
//   - recover a block after a peer's reply was lost, from the mission
//     information already delivered to it  (role 'place', backup)
//
// Peers exchange addressed messages over a transport (src/adapters). Every
// message and every evidence record carries the transport label.
//
// SPDX-License-Identifier: Apache-2.0

import os from 'node:os';
import path from 'node:path';
import { mkdirSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

import {
  openStore, closeStore, upsertObject, claimObject, recordObservation, recordPlacement, recordReceipt,
  recordWorkOrder, getWorkOrder, listWorkOrders, recordPeerEvent, recordDecision, recordPeerClaim, getObjectRow, getReceipt,
  getLatestReceipt, recordObservationRequest,
} from './store.mjs';
import { robotSnapshot } from './status.mjs';
import { logicalOperationKey } from './mission.mjs';
import { checkRoute } from './route.mjs';
import { launch, loadPackage, verifyPackageArtifact } from './launcher.mjs';
import { sendObserveRequest, sendPlaceRequest } from './exchange.mjs';
import { admitPlacement } from './admission.mjs';
import { decideRecovery } from './frankenstein.mjs';
import { openScene, closeScene, senseBlock, submitCommand, fenceObject, SceneError } from './scene.mjs';
import { assertTransport } from './adapters/transport.mjs';

const PLATFORM = { os: 'linux', arch: 'x86-64' };

function socketPathFor(label) {
  return path.join(os.tmpdir(), `matterpkg-app-${label}-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
}

function waitForSocket(socketPath, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = () => {
      if (existsSync(socketPath)) return resolve();
      if (Date.now() - start >= timeoutMs) return reject(new Error(`socket never appeared: ${socketPath}`));
      setTimeout(poll, 10);
    };
    poll();
  });
}

/**
 * @typedef {Object} RobotConfig
 * @property {string} robotId
 * @property {string} robotType
 * @property {number} maxMassG          payload limit of this robot
 * @property {string} toolId            tool currently mounted on this robot
 * @property {string} stateRoot         directory holding this robot's own state
 * @property {string} scenePath         simulated device file (SIMULATED)
 * @property {{ inspect?: string, place?: string }} packages  installed package directories
 * @property {object} transport         satisfies assertTransport()
 * @property {object} [faults]          fault injection for tests and the demo
 * @property {number} [recoveryTimeoutMs]  backup watchdog; 0 disables
 * @property {number} [observeTimeoutMs]
 * @property {boolean} [exitOnCrash]    real process exit when a crash fault fires
 */

export class RobotRuntime {
  /** @param {RobotConfig} cfg */
  constructor(cfg) {
    this.cfg = { recoveryTimeoutMs: 0, observeTimeoutMs: 2000, faults: {}, exitOnCrash: false, ...cfg };
    this.robot = {
      robotId: cfg.robotId, robotType: cfg.robotType, maxMassG: cfg.maxMassG, toolId: cfg.toolId,
    };
    this.transport = assertTransport(cfg.transport);
    this.pending = new Map();
    this.watchdogs = new Map();
    this.recovering = new Set();
    this.routing = new Set();
    this.dead = false;
    this.missions = new Map();
    mkdirSync(cfg.stateRoot, { recursive: true });
    this.store = openStore(path.join(cfg.stateRoot, 'robot.db'));
    this.scene = null;
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────

  async start() {
    // Rebuild mission information from this robot's own durable state.
    for (const order of listWorkOrders(this.store)) {
      this.missions.set(order.missionId, order);
      for (const [id, address] of Object.entries(order.peers ?? {})) this.transport.addPeer(id, address);
    }
    await this.transport.start(msg => this.#onMessage(msg));
    return this.identity();
  }

  async stop() {
    this.dead = true;
    for (const t of this.watchdogs.values()) clearTimeout(t);
    this.watchdogs.clear();
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.resolve(null); }
    this.pending.clear();
    await this.transport.stop();
    if (this.scene) { closeScene(this.scene); this.scene = null; }
    try { closeStore(this.store); } catch { /* already closed */ }
  }

  /** Simulated failure of this robot's runtime: it stops acting and stops answering. */
  async #crash(point) {
    this.dead = true;
    recordPeerEvent(this.store, {
      direction: 'local', type: 'crash', transport: this.transport.label,
      envelope: { robotId: this.robot.robotId, point, pid: process.pid },
    });
    if (this.cfg.exitOnCrash) process.exit(137);
    await this.transport.stop().catch(() => {});
  }

  identity() {
    return {
      robotId: this.robot.robotId,
      robotType: this.robot.robotType,
      toolId: this.robot.toolId,
      maxMassG: this.robot.maxMassG,
      pid: process.pid,
      roles: Object.keys(this.cfg.packages ?? {}),
      transport: this.transport.label,
      endpoint: this.transport.identity(),
      stateRoot: this.cfg.stateRoot,
    };
  }

  #sceneHandle() {
    if (!this.scene) this.scene = openScene(this.cfg.scenePath);
    return this.scene;
  }

  // ── messaging ───────────────────────────────────────────────────────────────

  #sender(role = null) {
    return {
      robotId: this.robot.robotId,
      workerId: role ? `${this.robot.robotId}/${role}` : null,
      pid: process.pid,
      transport: this.transport.label,
      endpoint: this.transport.identity(),
      mode: 'standalone-simulated-device',
    };
  }

  /**
   * Send one addressed message. Returns { delivered, error?, dropped? }.
   * Delivery is not execution; every attempt is recorded.
   */
  async send(to, type, missionId, payload, { correlationId = null, role = null, messageId = randomUUID() } = {}) {
    const message = {
      id: messageId, type, from: this.robot.robotId, to, missionId, correlationId,
      payload, sentAt: new Date().toISOString(), sender: this.#sender(role),
    };
    const drop = this.cfg.faults.dropOutbound ?? [];
    if (drop.includes(type)) {
      recordPeerEvent(this.store, { missionId, direction: 'out', messageId: message.id, type, peerId: to,
        transport: this.transport.label, envelope: { ...message, dropped: true, fault: 'dropOutbound' } });
      return { delivered: false, dropped: true };
    }
    try {
      const ack = await this.transport.send(to, message);
      recordPeerEvent(this.store, { missionId, direction: 'out', messageId: message.id, type, peerId: to,
        transport: this.transport.label, envelope: { ...message, ack } });
      return { delivered: true, ack, messageId: message.id };
    } catch (err) {
      recordPeerEvent(this.store, { missionId, direction: 'out', messageId: message.id, type, peerId: to,
        transport: this.transport.label, envelope: { ...message, error: err.message } });
      return { delivered: false, error: err.message };
    }
  }

  async #onMessage(msg) {
    if (this.dead || !msg || typeof msg.type !== 'string') return;
    recordPeerEvent(this.store, { missionId: msg.missionId ?? null, direction: 'in', messageId: msg.id, type: msg.type,
      peerId: msg.from, transport: this.transport.label, envelope: msg });
    try {
      switch (msg.type) {
        case 'work-order':      return await this.#onWorkOrder(msg);
        case 'observe-request': return await this.#onObserveRequest(msg);
        case 'observation':
        case 'observation-error': return this.#onObservation(msg);
        case 'claim':           return this.#onClaim(msg);
        case 'receipt':         return this.#onReceipt(msg);
        case 'recover-request': return await this.#onRecoverRequest(msg);
        case 'status-query':    return await this.#onStatusQuery(msg);
        default: return undefined;
      }
    } catch (err) {
      recordPeerEvent(this.store, { missionId: msg.missionId ?? null, direction: 'local', type: 'handler-error',
        peerId: msg.from, transport: this.transport.label, envelope: { type: msg.type, error: err.message } });
    }
    return undefined;
  }

  // ── handlers ────────────────────────────────────────────────────────────────

  async #onWorkOrder(msg) {
    const order = msg.payload;
    recordWorkOrder(this.store, order);
    this.missions.set(order.missionId, order);
    for (const [id, address] of Object.entries(order.peers ?? {})) this.transport.addPeer(id, address);
    for (const b of order.blocks) {
      upsertObject(this.store, { objectId: b.objectId, missionId: order.missionId, goalRevision: order.goalRevision, massG: b.massG });
    }
    await this.send(msg.from, 'work-order-ack', order.missionId, { goalRevision: order.goalRevision }, { correlationId: msg.id });
    if (order.route) {
      this.#advanceRoute(order).catch(err => recordPeerEvent(this.store, {
        missionId: order.missionId, direction: 'local', type: 'route-error', transport: this.transport.label,
        envelope: { error: err.message } }));
      return;
    }
    if (order.roles?.primary === this.robot.robotId) {
      this.runMission(order).catch(err => recordPeerEvent(this.store, {
        missionId: order.missionId, direction: 'local', type: 'mission-error', transport: this.transport.label,
        envelope: { error: err.message } }));
    }
  }

  async #onObserveRequest(msg) {
    if (!this.cfg.packages.inspect) return;
    const { objectId } = msg.payload;
    const order = this.#orderFor(msg.missionId);
    try {
      const observation = await this.observeLocally(objectId, msg.missionId, order?.goalRevision);
      await this.send(msg.from, 'observation', msg.missionId, observation, { correlationId: msg.id, role: 'inspect' });
    } catch (err) {
      await this.send(msg.from, 'observation-error', msg.missionId, { objectId, error: err.message }, { correlationId: msg.id });
    }
  }

  #onObservation(msg) {
    const waiter = this.pending.get(msg.correlationId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.pending.delete(msg.correlationId);
      waiter.resolve(msg.payload);
    }
  }

  #onClaim(msg) {
    const c = msg.payload;
    recordPeerClaim(this.store, {
      objectId: c.objectId, missionId: msg.missionId, goalRevision: c.goalRevision, massG: c.massG,
      workerId: c.workerId, claimGeneration: c.claimGeneration, operationKey: c.operationKey,
    });
    const order = this.#orderFor(msg.missionId);
    if (order?.roles?.backup === this.robot.robotId && this.cfg.recoveryTimeoutMs > 0) {
      this.#armWatchdog(msg.missionId, c.objectId);
    }
  }

  #onReceipt(msg) {
    const r = msg.payload;
    recordReceipt(this.store, {
      objectId: r.objectId, missionId: msg.missionId, destination: r.destination, workerId: r.workerId,
      robotId: msg.from, claimGeneration: r.claimGeneration, operationKey: r.operationKey,
      committedAt: r.committedAt, packageId: r.packageId ?? 'place', transport: this.transport.label,
      rawJson: JSON.stringify(r),
    });
    const key = `${msg.missionId}/${r.objectId}`;
    if (this.watchdogs.has(key)) { clearTimeout(this.watchdogs.get(key)); this.watchdogs.delete(key); }
    const order = this.#orderFor(msg.missionId);
    if (order?.route && r.legId) {
      this.#advanceRoute(order).catch(err => recordPeerEvent(this.store, {
        missionId: msg.missionId, direction: 'local', type: 'route-error', transport: this.transport.label,
        envelope: { error: err.message } }));
    }
  }

  async #onRecoverRequest(msg) {
    const result = await this.recover(msg.missionId, msg.payload.objectId, { trigger: `request:${msg.from}` });
    await this.send(msg.from, 'recovery-result', msg.missionId, result, { correlationId: msg.id });
  }

  async #onStatusQuery(msg) {
    await this.send(msg.from, 'status', msg.missionId, this.snapshot(msg.missionId), { correlationId: msg.id });
  }

  #armWatchdog(missionId, objectId) {
    const key = `${missionId}/${objectId}`;
    if (this.watchdogs.has(key)) clearTimeout(this.watchdogs.get(key));
    this.watchdogs.set(key, setTimeout(() => {
      this.watchdogs.delete(key);
      this.recover(missionId, objectId, { trigger: 'watchdog-timeout' }).catch(() => {});
    }, this.cfg.recoveryTimeoutMs));
  }

  #orderFor(missionId) {
    return this.missions.get(missionId) ?? getWorkOrder(this.store, missionId);
  }

  /** Read-only view of this robot's own evidence. */
  snapshot(missionId) {
    return robotSnapshot(this.store, missionId, this.identity());
  }

  // ── native apps ─────────────────────────────────────────────────────────────

  #installed(role) {
    const dir = this.cfg.packages[role];
    if (!dir) throw new Error(`no ${role} package installed on ${this.robot.robotId}`);
    const packageJsonPath = path.resolve(dir, 'package.json');
    const pkg = loadPackage(packageJsonPath);
    return { dir: path.resolve(dir), packageJsonPath, pkg };
  }

  /** Verify the installed package (identity + artifact digest) and return its record. */
  verifyInstalled(role) {
    const inst = this.#installed(role);
    verifyPackageArtifact(inst.pkg, PLATFORM.os, PLATFORM.arch, inst.dir);
    return inst;
  }

  async #runApp(role, workerLabel, missionId, send) {
    const inst = this.#installed(role);
    const socketPath = socketPathFor(`${this.robot.robotId}-${role}`);
    const workerId = `${this.robot.robotId}/${workerLabel}`;
    const handle = launch({
      packageJsonPath: inst.packageJsonPath, packageRoot: inst.dir, ...PLATFORM, socketPath, workerId, missionId,
    });
    try {
      await waitForSocket(socketPath);
      const response = await send(socketPath, workerId);
      await handle.waitForExit();
      return {
        response,
        app: { packageId: inst.pkg.id, version: inst.pkg.version, digest: handle.artifactDigest,
               identityDigest: inst.pkg.identityDigest ?? null, pid: handle.pid, workerId },
      };
    } catch (err) {
      handle.kill();
      throw err;
    }
  }

  /** Sense the local scene, run the Inspect app and return a typed observation. */
  async observeLocally(objectId, missionId, goalRevision = null) {
    const sensed = senseBlock(this.#sceneHandle(), objectId);
    const { response, app } = await this.#runApp('inspect', 'inspect', missionId, (socketPath, workerId) =>
      sendObserveRequest(socketPath, { type: 'observe', objectId, missionId, workerId }));
    let observedAt = sensed.observedAt;
    if (this.cfg.faults.staleObservationMs) {
      observedAt = new Date(Date.parse(observedAt) - this.cfg.faults.staleObservationMs).toISOString();
    }
    const observation = {
      objectId, missionId, goalRevision,
      location: sensed.location, sourceLocation: sensed.sourceLocation, massG: sensed.massG,
      fenceGeneration: sensed.fenceGeneration,
      color: response.color, binChoice: response.binChoice, frameRevision: response.frameRevision,
      observedAt, sensor: sensed.sensor, observer: { robotId: this.robot.robotId, workerId: app.workerId },
      app, transport: this.transport.label,
    };
    recordObservation(this.store, {
      objectId, missionId, color: response.color, binChoice: response.binChoice, frameRevision: response.frameRevision,
      observedAt, workerId: app.workerId, robotId: this.robot.robotId, packageId: app.packageId,
      transport: this.transport.label, rawJson: JSON.stringify(observation),
    });
    return observation;
  }

  /** Ask a peer to observe (or observe locally when this robot is the inspector). */
  async requestObservation(missionId, objectId, inspectorId, reason = 'requested') {
    const order = this.#orderFor(missionId);
    if (inspectorId === this.robot.robotId && this.cfg.packages.inspect) {
      return this.observeLocally(objectId, missionId, order?.goalRevision);
    }
    const messageId = randomUUID();
    const result = await new Promise(resolve => {
      // Register the waiter before sending so a fast reply cannot be missed.
      const timer = setTimeout(() => { this.pending.delete(messageId); resolve(null); }, this.cfg.observeTimeoutMs);
      this.pending.set(messageId, { resolve, timer });
      this.send(inspectorId, 'observe-request', missionId, { objectId, reason }, { messageId }).then(r => {
        if (!r.delivered && this.pending.has(messageId)) {
          clearTimeout(timer);
          this.pending.delete(messageId);
          resolve(null);
        }
      });
    });
    if (result && !result.error) {
      recordObservation(this.store, {
        objectId, missionId, color: result.color, binChoice: result.binChoice, frameRevision: result.frameRevision,
        observedAt: result.observedAt, workerId: result.observer?.workerId ?? inspectorId, robotId: inspectorId,
        packageId: result.app?.packageId ?? 'inspect', transport: this.transport.label, rawJson: JSON.stringify(result),
      });
    }
    return result && !result.error ? result : null;
  }

  async #runPlaceApp({ missionId, objectId, destination, generation, operationKey, massG }) {
    return this.#runApp('place', 'place', missionId, (socketPath, workerId) =>
      sendPlaceRequest(socketPath, {
        type: 'place', objectId, destination, missionId, workerId, claimGeneration: generation, operationKey,
        massG, maxMassG: this.robot.maxMassG,
      }));
  }

  /** Local admission against the verified, digest-pinned Place package. */
  #admit(massG) {
    let inst;
    try { inst = this.verifyInstalled('place'); } catch (err) {
      return { ok: false, reason: 'package_verification_failed', massG, limitG: this.robot.maxMassG, detail: err.message };
    }
    return admitPlacement({ pkg: inst.pkg, robot: this.robot, massG });
  }

  // ── primary path ────────────────────────────────────────────────────────────

  /** Process every block of the order that this robot has not already completed. */
  async runMission(order) {
    for (const block of order.blocks) {
      if (this.dead) return;
      const row = getObjectRow(this.store, block.objectId, order.missionId);
      if (row?.status === 'placed') continue;
      const outcome = await this.placeBlock(order, block);
      if (outcome.status !== 'placed') return;
    }
  }

  async placeBlock(order, block) {
    const { missionId, goalRevision } = order;
    const objectId = block.objectId;
    const peers = (order.peerIds ?? []).filter(id => id !== this.robot.robotId);

    const obs = await this.requestObservation(missionId, objectId, order.roles.inspector, 'primary-assignment');
    if (!obs) return this.#decide(order, objectId, 'unknown', 'no-observation', 0, ['fresh-source-observation'], {});

    const admission = this.#admit(obs.massG);
    if (!admission.ok) {
      this.#decide(order, objectId, 'refused', admission.reason, 0, [], { observation: obs, admission });
      await Promise.all(peers.map(p => this.send(p, 'decline', missionId, { objectId, reason: admission.reason })));
      return { status: 'declined', reason: admission.reason };
    }

    const row = getObjectRow(this.store, objectId, missionId);
    const generation = (row?.claimGeneration ?? 0) + 1;
    const operationKey = logicalOperationKey(missionId, goalRevision, objectId);
    const workerId = `${this.robot.robotId}/place`;
    claimObject(this.store, { objectId, missionId, workerId, robotId: this.robot.robotId, claimGeneration: generation, operationKey });
    const destination = obs.binChoice;
    recordPlacement(this.store, { objectId, missionId, destination, workerId, robotId: this.robot.robotId,
      claimGeneration: generation, operationKey, dispatchedAt: new Date().toISOString(), transport: this.transport.label });

    // Mission information goes out before the command so peers hold the claim if this robot is lost.
    await Promise.all(peers.map(p => this.send(p, 'claim', missionId, {
      objectId, goalRevision, massG: obs.massG, workerId, claimGeneration: generation, operationKey, destination,
    })));

    const { response, app } = await this.#runPlaceApp({ missionId, objectId, destination, generation, operationKey, massG: obs.massG });
    if (response.type !== 'receipt') {
      this.#decide(order, objectId, 'refused', response.reason ?? 'place-refused', 0, [], { observation: obs, app });
      return { status: 'declined', reason: response.reason };
    }

    const interrupt = this.cfg.faults.interrupt;
    const interruptHere = interrupt && interrupt.objectId === objectId;
    const queueOnly = interruptHere && interrupt.point === 'after-accept';
    const cmd = submitCommand(this.#sceneHandle(), { objectId, operationKey, generation, robotId: this.robot.robotId, workerId, destination },
      { execute: !queueOnly });
    if (queueOnly) { await this.#crash('after-accept'); return { status: 'crashed', point: 'after-accept' }; }
    if (cmd.state !== 'committed') {
      this.#decide(order, objectId, 'unknown', `device-${cmd.state}:${cmd.reason ?? ''}`, 1, [], { observation: obs, cmd });
      return { status: 'unresolved', reason: cmd.reason };
    }
    const receipt = { ...response, destination, committedAt: cmd.effectedAt, packageId: app.packageId, effectCommitted: true };
    recordReceipt(this.store, { objectId, missionId, destination, workerId, robotId: this.robot.robotId,
      claimGeneration: generation, operationKey, committedAt: cmd.effectedAt, packageId: app.packageId,
      transport: this.transport.label, rawJson: JSON.stringify(receipt) });
    this.#decide(order, objectId, 'placed', 'original-placed', 1, [], { observation: obs, app, cmd });
    if (interruptHere && interrupt.point === 'after-effect') { await this.#crash('after-effect'); return { status: 'crashed', point: 'after-effect' }; }
    await Promise.all(peers.map(p => this.send(p, 'receipt', missionId, receipt)));
    return { status: 'placed' };
  }

  /**
   * Execute one leg of a multi-leg route on this robot's own device interface.
   * The leg runs only when this robot's tool matches the leg, the block is
   * observed at the leg's source, and local admission passes.
   *
   * @param {{ missionId: string, goalRevision: string, objectId: string, inspectorId: string,
   *           leg: { legId: string, fromLocation: string, toLocation: string, toolId: string } }} job
   * @returns {Promise<{ status: 'placed'|'blocked'|'refused'|'unknown', reason: string, dispatches: number, receipt?: object }>}
   */
  async executeLeg({ missionId, goalRevision, objectId, inspectorId, leg }) {
    const order = { missionId, goalRevision };
    const obs = await this.requestObservation(missionId, objectId, inspectorId, `leg:${leg.legId}`);
    if (!obs) return { status: 'unknown', reason: 'no-observation', dispatches: 0 };
    if (obs.location !== leg.fromLocation) {
      this.#decide(order, objectId, 'blocked', 'not-at-leg-source', 0, [], { observation: obs, leg });
      return { status: 'blocked', reason: 'not-at-leg-source', dispatches: 0 };
    }
    const pads = this.cfg.pads ?? [];
    if (!pads.includes(leg.fromPad) || !pads.includes(leg.toPad)) {
      this.#decide(order, objectId, 'refused', 'pad-disconnected', 0, [], { observation: obs, leg, pads });
      return { status: 'refused', reason: 'pad-disconnected', dispatches: 0 };
    }
    if (leg.toolId !== this.robot.toolId) {
      this.#decide(order, objectId, 'refused', 'tool_mismatch', 0, [], { observation: obs, leg });
      return { status: 'refused', reason: 'tool_mismatch', dispatches: 0 };
    }
    const admission = this.#admit(obs.massG);
    if (!admission.ok) {
      this.#decide(order, objectId, 'refused', admission.reason, 0, [], { observation: obs, admission, leg });
      return { status: 'refused', reason: admission.reason, dispatches: 0 };
    }
    const generation = obs.fenceGeneration + 1;
    const operationKey = logicalOperationKey(missionId, goalRevision, objectId, leg.legId);
    const workerId = `${this.robot.robotId}/place`;
    recordPeerClaim(this.store, { objectId, missionId, goalRevision, massG: obs.massG, workerId, claimGeneration: generation, operationKey });
    recordPlacement(this.store, { objectId, missionId, destination: leg.toLocation, workerId, robotId: this.robot.robotId,
      claimGeneration: generation, operationKey, dispatchedAt: new Date().toISOString(), transport: this.transport.label });
    const { response, app } = await this.#runPlaceApp({ missionId, objectId, destination: leg.toLocation, generation, operationKey, massG: obs.massG });
    if (response.type !== 'receipt') return { status: 'refused', reason: response.reason ?? 'place-refused', dispatches: 0 };
    const cmd = submitCommand(this.#sceneHandle(), { objectId, operationKey, generation, robotId: this.robot.robotId, workerId,
      destination: leg.toLocation, fromLocation: leg.fromLocation });
    if (cmd.state !== 'committed') {
      this.#decide(order, objectId, 'unknown', `device-${cmd.state}:${cmd.reason ?? ''}`, 1, [], { observation: obs, cmd, leg });
      return { status: 'unknown', reason: `device-${cmd.state}`, dispatches: 1 };
    }
    const receipt = { ...response, destination: leg.toLocation, committedAt: cmd.effectedAt, packageId: app.packageId, effectCommitted: true, legId: leg.legId };
    recordReceipt(this.store, { objectId, missionId, destination: leg.toLocation, workerId, robotId: this.robot.robotId,
      claimGeneration: generation, operationKey, committedAt: cmd.effectedAt, packageId: app.packageId,
      transport: this.transport.label, rawJson: JSON.stringify(receipt) });
    this.#decide(order, objectId, 'placed', `leg-${leg.legId}-placed`, 1, [], { observation: obs, app, cmd, leg });
    return { status: 'placed', reason: 'placed', dispatches: 1, receipt };
  }

  // ── multi-leg route ─────────────────────────────────────────────────────────

  #legDone(order, leg) {
    const key = logicalOperationKey(order.missionId, order.goalRevision, order.route.objectId, leg.legId);
    return !!getReceipt(this.store, order.route.objectId, order.missionId, key);
  }

  /**
   * Run this robot's next leg when every earlier leg has a receipt. The whole
   * route is checked first; a disconnected pad stops it before any robot moves.
   * Each robot decides about its own leg; no robot sequences the others.
   */
  async #advanceRoute(order) {
    const { route } = order;
    const objectId = route.objectId;
    const busyKey = `${order.missionId}/${order.goalRevision}/${objectId}`;
    if (this.routing.has(busyKey)) return;
    this.routing.add(busyKey);
    try {
      await this.#advanceRouteOnce(order);
    } finally {
      this.routing.delete(busyKey);
    }
  }

  async #advanceRouteOnce(order) {
    const { route } = order;
    const objectId = route.objectId;
    const check = checkRoute(route, order.machines);
    if (!check.ok) {
      if (route.legs[0].machineId === this.robot.robotId && !this.#legDone(order, route.legs[0])) {
        this.#decide(order, objectId, 'blocked', check.reason, 0, [], { check });
      }
      return;
    }
    for (let i = 0; i < route.legs.length; i++) {
      const leg = route.legs[i];
      if (this.#legDone(order, leg)) continue;
      if (leg.machineId !== this.robot.robotId) return; // someone else's leg is next
      if (route.legs.slice(0, i).some(prev => !this.#legDone(order, prev))) return;
      const result = await this.executeLeg({
        missionId: order.missionId, goalRevision: order.goalRevision, objectId,
        inspectorId: order.roles.inspector, leg,
      });
      if (result.status === 'placed') {
        const peers = (order.peerIds ?? []).filter(id => id !== this.robot.robotId);
        await Promise.all(peers.map(p => this.send(p, 'receipt', order.missionId, result.receipt)));
      }
      return;
    }
  }

  #decide(order, objectId, decision, reason, dispatches, missing, evidence) {
    recordDecision(this.store, {
      objectId, missionId: order.missionId, goalRevision: order.goalRevision, robotId: this.robot.robotId,
      decision, reason, backupDispatches: dispatches, missingEvidence: missing,
      evidence: { ...evidence, robot: this.identity() },
    });
    return { status: decision, reason };
  }

  // ── backup path ─────────────────────────────────────────────────────────────

  /**
   * Decide, from this robot's own evidence, whether to place a block whose
   * original owner went silent. Never acts on a lost reply alone.
   *
   * @returns {Promise<{ decision: string, reason: string, backupDispatches: number, missingEvidence?: string[], ... }>}
   */
  async recover(missionId, objectId, { trigger = 'manual' } = {}) {
    const lockKey = `${missionId}/${objectId}`;
    if (this.recovering.has(lockKey)) return { decision: 'unknown', reason: 'recovery-in-progress', backupDispatches: 0 };
    this.recovering.add(lockKey);
    try {
      return await this.#recover(missionId, objectId, trigger);
    } finally {
      this.recovering.delete(lockKey);
    }
  }

  async #recover(missionId, objectId, trigger) {
    const order = this.#orderFor(missionId);
    if (!order) return { decision: 'unknown', reason: 'no-mission-information', backupDispatches: 0, missingEvidence: ['work-order'] };
    const row = getObjectRow(this.store, objectId, missionId);
    const localReceipt = getLatestReceipt(this.store, objectId, missionId);

    const observation = await this.requestObservation(missionId, objectId, order.roles.inspector, `recovery:${trigger}`);
    const sourceLocation = order.sourceLocation ?? 'tray';
    const admission = observation ? this.#admit(observation.massG) : null;
    const evidence = { objectId, missionId, observation, sourceLocation, receipt: localReceipt, admission };

    let fenceResult = null;
    let decision = decideRecovery({ ...evidence, fence: null });

    if (decision.decision === 'needs-fence') {
      const myGeneration = (row?.claimGeneration ?? 0) + 1;
      try {
        fenceResult = fenceObject(this.#sceneHandle(), {
          objectId, toGeneration: myGeneration, robotId: this.robot.robotId,
          operationKey: logicalOperationKey(missionId, order.goalRevision, objectId),
        });
      } catch (err) {
        if (!(err instanceof SceneError)) throw err;
        fenceResult = { status: 'unavailable', reason: err.code };
      }
      decision = decideRecovery({ ...evidence, fence: fenceResult });
      if (decision.decision === 'backup') {
        return this.#executeBackup(order, objectId, observation, admission, fenceResult, myGeneration, trigger, evidence);
      }
    }

    const record = { observation, admission, fence: fenceResult, trigger, receipt: localReceipt };
    if (decision.observationRequest) {
      recordObservationRequest(this.store, { objectId, missionId, reason: decision.reason, requestedAt: decision.observationRequest.requestedAt });
    }
    this.#decide(order, objectId, decision.decision, decision.reason, 0, decision.missingEvidence ?? [], record);
    return { ...decision, objectId, robotId: this.robot.robotId, endpoint: this.transport.identity(), trigger };
  }

  async #executeBackup(order, objectId, observation, admission, fence, generation, trigger, evidence) {
    const { missionId, goalRevision } = order;
    const operationKey = logicalOperationKey(missionId, goalRevision, objectId);
    const workerId = `${this.robot.robotId}/place`;
    const destination = observation.binChoice;
    claimObject(this.store, { objectId, missionId, workerId, robotId: this.robot.robotId, claimGeneration: generation, operationKey });
    recordPlacement(this.store, { objectId, missionId, destination, workerId, robotId: this.robot.robotId,
      claimGeneration: generation, operationKey, dispatchedAt: new Date().toISOString(), transport: this.transport.label });

    const { response, app } = await this.#runPlaceApp({ missionId, objectId, destination, generation, operationKey, massG: observation.massG });
    if (response.type !== 'receipt') {
      this.#decide(order, objectId, 'refused', response.reason ?? 'place-refused', 0, [], { ...evidence, fence, app, trigger });
      return { decision: 'refused', reason: response.reason, backupDispatches: 0, objectId, robotId: this.robot.robotId };
    }
    const cmd = submitCommand(this.#sceneHandle(), { objectId, operationKey, generation, robotId: this.robot.robotId, workerId, destination });
    if (cmd.state !== 'committed') {
      this.#decide(order, objectId, 'unknown', `device-${cmd.state}:${cmd.reason ?? ''}`, 1, [], { ...evidence, fence, app, cmd, trigger });
      return { decision: 'unknown', reason: `device-${cmd.state}`, backupDispatches: 1, objectId, robotId: this.robot.robotId };
    }
    const receipt = { ...response, destination, committedAt: cmd.effectedAt, packageId: app.packageId, effectCommitted: true };
    recordReceipt(this.store, { objectId, missionId, destination, workerId, robotId: this.robot.robotId,
      claimGeneration: generation, operationKey, committedAt: cmd.effectedAt, packageId: app.packageId,
      transport: this.transport.label, rawJson: JSON.stringify(receipt) });
    this.#decide(order, objectId, 'placed', 'backup-placed', 1, [], { ...evidence, fence, app, cmd, trigger });
    const peers = (order.peerIds ?? []).filter(id => id !== this.robot.robotId);
    await Promise.all(peers.map(p => this.send(p, 'receipt', missionId, receipt)));
    return { decision: 'backup', reason: 'backup-placed', backupDispatches: 1, objectId, robotId: this.robot.robotId,
             generation, receipt, endpoint: this.transport.identity(), trigger };
  }
}
