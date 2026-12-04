// transport.mjs — peer transport contract and the local Unix-socket transport.
//
// A transport only delivers messages between robots. It has no authority to
// select a machine, grant control or launch an application: each receiving
// robot decides for itself from its own installed apps, tools, load and
// observations.
//
// Contract (every transport, including the live Megas adapter):
//   label                         'local' | 'megas'   — written into every evidence record
//   selfId                        this robot's peer id
//   identity()                    { kind, robotId, sessionId?, taskId?, ... } — what the
//                                 interface actually exposes; never invented
//   start(onMessage)              begin delivering inbound messages (async fn(message))
//   send(toId, message)           resolves { delivered: true, ... } once the message is
//                                 handed to the peer endpoint; rejects when it is not
//   addPeer(id, address)          learn a peer address from mission information
//   stop()
//
// Delivery acknowledgement is not execution. `send` resolving says nothing
// about whether the receiver acted.
//
// SPDX-License-Identifier: Apache-2.0

import net from 'node:net';
import { existsSync, unlinkSync, mkdirSync } from 'node:fs';
import path from 'node:path';

export const REQUIRED_TRANSPORT_METHODS = ['start', 'send', 'addPeer', 'stop', 'identity'];

/** Throws unless `t` satisfies the transport contract. */
export function assertTransport(t) {
  for (const m of REQUIRED_TRANSPORT_METHODS) {
    if (typeof t?.[m] !== 'function') throw new TypeError(`transport is missing ${m}()`);
  }
  if (t.label !== 'local' && t.label !== 'megas') throw new TypeError('transport.label must be "local" or "megas"');
  if (typeof t.selfId !== 'string' || !t.selfId) throw new TypeError('transport.selfId is required');
  return t;
}

export class LocalSocketTransport {
  /**
   * @param {{ selfId: string, socketPath: string, peers?: Record<string,string> }} options
   */
  constructor({ selfId, socketPath, peers = {} }) {
    this.label = 'local';
    this.selfId = selfId;
    this.socketPath = socketPath;
    this.peers = new Map(Object.entries(peers));
    this.server = null;
    this.connections = new Set();
  }

  identity() {
    return { kind: 'local-unix-socket', robotId: this.selfId, socketPath: this.socketPath, harness: null };
  }

  addPeer(id, address) {
    if (id !== this.selfId) this.peers.set(id, address);
  }

  async start(onMessage) {
    mkdirSync(path.dirname(this.socketPath), { recursive: true });
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
    this.server = net.createServer(conn => {
      this.connections.add(conn);
      let buf = '';
      conn.on('data', chunk => {
        buf += chunk.toString();
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          Promise.resolve(onMessage(msg)).catch(() => {});
        }
      });
      conn.on('close', () => this.connections.delete(conn));
      conn.on('error', () => {});
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, resolve);
    });
  }

  send(toId, message, { timeoutMs = 2000 } = {}) {
    const address = this.peers.get(toId);
    if (!address) return Promise.reject(new Error(`unknown-peer:${toId}`));
    return new Promise((resolve, reject) => {
      const client = net.createConnection(address);
      const timer = setTimeout(() => { client.destroy(); reject(new Error(`send-timeout:${toId}`)); }, timeoutMs);
      client.once('error', err => { clearTimeout(timer); reject(new Error(`unreachable:${toId}:${err.code ?? err.message}`)); });
      client.once('connect', () => {
        client.end(JSON.stringify(message) + '\n', () => {
          clearTimeout(timer);
          resolve({ delivered: true, transport: 'local' });
        });
      });
    });
  }

  async stop() {
    for (const c of this.connections) c.destroy();
    await new Promise(resolve => (this.server ? this.server.close(() => resolve()) : resolve()));
    if (existsSync(this.socketPath)) { try { unlinkSync(this.socketPath); } catch { /* already gone */ } }
  }
}
