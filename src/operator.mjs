// operator.mjs — operator console client.
//
// The console may observe a mission and start a work order. It has no control
// over any robot's hardware and is not needed once the work order is delivered.
//
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { LocalSocketTransport } from './adapters/transport.mjs';

export class OperatorConsole {
  /** @param {{ operatorId?: string, socketPath: string, peers: Record<string,string>, transport?: object }} options */
  constructor({ operatorId = 'operator', socketPath, peers = {}, transport = null, requestTimeoutMs = 10_000 }) {
    this.requestTimeoutMs = requestTimeoutMs;
    this.operatorId = operatorId;
    this.peers = peers;
    this.transport = transport ?? new LocalSocketTransport({ selfId: operatorId, socketPath, peers });
    this.waiters = new Map();
    this.inbox = [];
  }

  async start() {
    await this.transport.start(async msg => {
      this.inbox.push(msg);
      const w = this.waiters.get(msg.correlationId);
      if (w) { clearTimeout(w.timer); this.waiters.delete(msg.correlationId); w.resolve(msg); }
    });
  }

  async stop() {
    for (const w of this.waiters.values()) { clearTimeout(w.timer); w.resolve(null); }
    await this.transport.stop();
  }

  /** Send one message and wait for the reply correlated to it. Resolves null on timeout or send failure. */
  async request(to, type, missionId, payload, { timeoutMs = this.requestTimeoutMs } = {}) {
    const id = randomUUID();
    const message = { id, type, from: this.operatorId, to, missionId, correlationId: null, payload,
      sentAt: new Date().toISOString(), sender: { robotId: null, operatorId: this.operatorId,
        transport: this.transport.label, endpoint: this.transport.identity() } };
    const reply = new Promise(resolve => {
      const timer = setTimeout(() => { this.waiters.delete(id); resolve(null); }, timeoutMs);
      this.waiters.set(id, { resolve, timer });
    });
    try { await this.transport.send(to, message); } catch (err) {
      const w = this.waiters.get(id);
      if (w) { clearTimeout(w.timer); this.waiters.delete(id); }
      return { error: err.message };
    }
    return reply;
  }

  /** Deliver the same work order to every robot and wait for each acknowledgement. */
  async startMission(order, robotIds) {
    const full = { ...order, peers: { ...this.peers, [this.operatorId]: this.transport.socketPath }, peerIds: robotIds };
    const acks = await Promise.all(robotIds.map(id => this.request(id, 'work-order', order.missionId, full)));
    return Object.fromEntries(robotIds.map((id, i) => [id, acks[i]?.type ?? acks[i]?.error ?? 'no-ack']));
  }

  recover(robotId, missionId, objectId, opts) {
    return this.request(robotId, 'recover-request', missionId, { objectId }, opts);
  }

  async status(robotId, missionId) {
    const reply = await this.request(robotId, 'status-query', missionId, {});
    return reply?.payload ?? null;
  }
}
