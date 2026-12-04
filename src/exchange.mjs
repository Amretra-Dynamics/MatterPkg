// exchange.mjs — typed IPC message routing between robot-local worker processes.
//
// Architecture: each worker runs on its own robot, binds its own Unix socket,
// and evaluates requests against that robot's local constraints.  This module
// only routes messages and stamps provenance; it makes no admission decision.
//
// Every outbound message is wrapped with an _envelope that records which worker
// on which robot sent it, which package artifact was running, the transport
// mechanism, and the wall-clock send time.  Receiving robots can use the
// envelope to verify provenance without contacting a shared service.
//
// No external npm dependencies — uses only Node.js built-ins.
//
// SPDX-License-Identifier: Apache-2.0

import net from 'node:net';

// ── Internal helpers ──────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Open a Unix socket connection to `socketPath`, write `JSON.stringify(payload)
 * + '\n'`, collect the first newline-terminated response, and return the parsed
 * object.  Rejects on timeout, connection error, or bad JSON.
 *
 * @param {string} socketPath
 * @param {object} payload
 * @param {number} timeoutMs
 * @returns {Promise<object>}
 */
function socketRoundTrip(socketPath, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath);
    let buf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      client.destroy();
      reject(new Error(`IPC timeout after ${timeoutMs} ms on ${socketPath}`));
    }, timeoutMs);

    function finish(fn) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      fn();
    }

    client.on('connect', () => {
      client.write(JSON.stringify(payload) + '\n');
    });

    client.on('data', (chunk) => {
      buf += chunk.toString();
      if (!buf.includes('\n')) return;
      finish(() => {
        let parsed;
        try {
          parsed = JSON.parse(buf.trim());
        } catch (err) {
          reject(new Error(`Bad JSON from ${socketPath}: ${buf.slice(0, 120)}`));
          return;
        }
        resolve(parsed);
      });
    });

    client.on('error', (err) => finish(() => reject(err)));
  });
}

// ── Exported functions ────────────────────────────────────────────────────────

/**
 * Wait until the native app is accepting connections.
 *
 * The apps bind() the socket file and only then listen(), and they accept exactly one
 * connection, so the file's existence does not mean the app is ready, and a probe
 * connection would use up the accept. A refused connect transfers no bytes and does not
 * consume the accept, so `send` is retried on ECONNREFUSED (and ENOENT) only. Any other
 * error, including a response that arrived, is returned immediately.
 */
export async function sendWhenReady(socketPath, send, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    try {
      return await send();
    } catch (err) {
      const notReady = err?.code === 'ECONNREFUSED' || err?.code === 'ENOENT';
      if (!notReady || Date.now() - start >= timeoutMs) {
        throw notReady ? new Error(`app never accepted a connection on ${socketPath}: ${err.code}`) : err;
      }
      await new Promise(r => setTimeout(r, 10));
    }
  }
}

/**
 * Send an observation request to the Inspect worker at `socketPath`.
 *
 * The request must carry `{ type: 'observe', objectId, missionId, workerId }`.
 * The expected response type is `'observation'`.  Returns the parsed response.
 * Throws on timeout, bad JSON, or an unexpected response type.
 *
 * @param {string} socketPath
 * @param {{ type: 'observe', objectId: string, missionId: string, workerId: string }} request
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<object>}
 */
export async function sendObserveRequest(socketPath, request, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const response = await socketRoundTrip(socketPath, request, timeoutMs);
  if (response.type !== 'observation') {
    throw new Error(
      `Expected response type "observation" but got "${response.type}" from ${socketPath}`
    );
  }
  return response;
}

/**
 * Send a place request to the Place worker at `socketPath`.
 *
 * The request must carry:
 *   `{ type: 'place', objectId, destination, missionId, workerId,
 *      claimGeneration, operationKey, massG, maxMassG }`
 *
 * Both `'receipt'` and `'refused'` are valid response types — the Place worker
 * makes the admission decision locally.  Returns the parsed response.
 * Throws on timeout, bad JSON, or any type other than `'receipt'` / `'refused'`.
 *
 * @param {string} socketPath
 * @param {{ type: 'place', objectId: string, destination: string,
 *            missionId: string, workerId: string, claimGeneration: number,
 *            operationKey: string, massG: number, maxMassG: number }} request
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<object>}
 */
export async function sendPlaceRequest(socketPath, request, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const response = await socketRoundTrip(socketPath, request, timeoutMs);
  if (response.type !== 'receipt' && response.type !== 'refused') {
    throw new Error(
      `Expected response type "receipt" or "refused" but got "${response.type}" from ${socketPath}`
    );
  }
  return response;
}

/**
 * Wrap an outbound message with a provenance envelope.
 *
 * The envelope records the sending worker's identity (workerId, robot.robotId),
 * the running artifact (packageId, packageVersion, artifactDigest), the
 * transport mechanism, the mission context, and the wall-clock send time.
 * The receiving robot uses these fields to attribute the message without
 * contacting a shared authority.
 *
 * This is a pure function: it does not send anything.
 *
 * @param {import('./mission.mjs').WorkerSession} workerSession
 * @param {object} message  - Any serialisable message object
 * @returns {object}  - A new object: `{ ...message, _envelope: { ... } }`
 */
export function exchangeEnvelope(workerSession, message) {
  return {
    ...message,
    _envelope: {
      workerId:        workerSession.workerId,
      robotId:         workerSession.robot.robotId,
      packageId:       workerSession.packageId,
      packageVersion:  workerSession.packageVersion,
      artifactDigest:  workerSession.artifactDigest,
      transport:       workerSession.transport,
      missionId:       workerSession.missionId,
      sentAt:          new Date().toISOString(),
    },
  };
}

/**
 * Stamp an observation onto a mutable ObjectRecord and attach a provenance
 * envelope so downstream consumers can trace which robot produced the reading.
 *
 * Mutates `objectRecord` in place and returns it.
 *
 * @param {import('./mission.mjs').ObjectRecord} objectRecord - Mutable record from mission.mjs
 * @param {object} observation - Parsed observation response from the Inspect binary
 * @param {import('./mission.mjs').WorkerSession} workerSession - Session of the robot that ran Inspect
 * @returns {import('./mission.mjs').ObjectRecord}
 */
export function recordObservation(objectRecord, observation, workerSession) {
  objectRecord.color     = observation.color;
  objectRecord.binChoice = observation.binChoice;
  objectRecord._observation = exchangeEnvelope(workerSession, observation);
  return objectRecord;
}
