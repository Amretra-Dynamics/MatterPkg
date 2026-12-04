// scene.mjs — simulated virtual workcell: the shared object/device.
//
// SIMULATED. This module stands in for the physical device that two robots
// could both try to command. It is the one place where the shared resource's
// execution boundary lives, so it is the place that can:
//   - serialize authority for a block with a monotonic fence generation,
//   - re-validate generation, source location and operation key at the moment
//     a command takes effect (not only when it was accepted),
//   - deduplicate by logical operation key,
//   - commit the scene change and its effect record in one transaction.
//
// Scheduling and decisions stay on each robot. The scene file is also the
// independent oracle the tests and the demo read to check final positions.
// A real actuator needs its own supported fencing evidence; a software token
// cannot cancel motion already queued on a device. `fenceSupported: false`
// models a device that offers no such boundary.
//
// SPDX-License-Identifier: Apache-2.0

import Database from 'better-sqlite3';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS blocks (
  objectId        TEXT PRIMARY KEY,
  location        TEXT NOT NULL,
  sourceLocation  TEXT NOT NULL,
  massG           REAL NOT NULL,
  fenceGeneration INTEGER NOT NULL DEFAULT 0,
  fenceOwner      TEXT
);
CREATE TABLE IF NOT EXISTS commands (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  objectId     TEXT NOT NULL,
  operationKey TEXT NOT NULL,
  generation   INTEGER NOT NULL,
  robotId      TEXT NOT NULL,
  workerId     TEXT,
  destination  TEXT NOT NULL,
  fromLocation TEXT,
  state        TEXT NOT NULL,
  reason       TEXT,
  acceptedAt   TEXT NOT NULL,
  effectedAt   TEXT
);
CREATE TABLE IF NOT EXISTS effects (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  objectId     TEXT NOT NULL,
  operationKey TEXT NOT NULL UNIQUE,
  generation   INTEGER NOT NULL,
  robotId      TEXT NOT NULL,
  fromLocation TEXT NOT NULL,
  toLocation   TEXT NOT NULL,
  effectedAt   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export class SceneError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'SceneError';
    this.code = code;
  }
}

/** @param {string} dbPath */
export function openScene(dbPath) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);
  return { db, path: dbPath };
}

export function closeScene(scene) {
  scene.db.close();
}

const nowIso = () => new Date().toISOString();

function getMeta(scene, key, fallback) {
  const row = scene.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

/**
 * Seed or reseed the scene.
 * @param {object} scene
 * @param {Array<{ objectId: string, massG: number, location?: string }>} blocks
 * @param {{ fenceSupported?: boolean }} [options]
 */
export function seedScene(scene, blocks, { fenceSupported = true } = {}) {
  const run = scene.db.transaction(() => {
    scene.db.exec('DELETE FROM blocks; DELETE FROM commands; DELETE FROM effects;');
    const ins = scene.db.prepare(
      'INSERT INTO blocks (objectId, location, sourceLocation, massG) VALUES (?, ?, ?, ?)');
    for (const b of blocks) {
      const loc = b.location ?? 'tray';
      ins.run(b.objectId, loc, loc, b.massG);
    }
    setSceneMode(scene, { fenceSupported, online: true });
  });
  run();
}

/** @param {{ fenceSupported?: boolean, online?: boolean }} mode */
export function setSceneMode(scene, mode) {
  const put = scene.db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  if (mode.fenceSupported !== undefined) put.run('fenceSupported', JSON.stringify(!!mode.fenceSupported));
  if (mode.online !== undefined) put.run('online', JSON.stringify(!!mode.online));
}

function requireOnline(scene) {
  if (!getMeta(scene, 'online', true)) throw new SceneError('scene-offline', 'Scene device is offline.');
}

/**
 * Sensor reading for one block (what an observer would see right now).
 * @returns {{ objectId: string, location: string, sourceLocation: string, massG: number,
 *             observedAt: string, sensor: string, fenceGeneration: number }}
 */
export function senseBlock(scene, objectId) {
  requireOnline(scene);
  const b = scene.db.prepare('SELECT * FROM blocks WHERE objectId = ?').get(objectId);
  if (!b) throw new SceneError('unknown-object', `No block ${objectId} in the scene.`);
  return {
    objectId,
    location: b.location,
    sourceLocation: b.sourceLocation,
    massG: b.massG,
    fenceGeneration: b.fenceGeneration,
    observedAt: nowIso(),
    sensor: 'simulated-scene',
  };
}

function applyCommand(scene, cmdRow) {
  // Effect-time validation. Runs inside the caller's transaction.
  const db = scene.db;
  const block = db.prepare('SELECT * FROM blocks WHERE objectId = ?').get(cmdRow.objectId);
  const refuse = reason => {
    db.prepare("UPDATE commands SET state = 'refused', reason = ? WHERE id = ?").run(reason, cmdRow.id);
    return { state: 'refused', reason, commandId: cmdRow.id };
  };
  if (!block) return refuse('unknown-object');
  if (db.prepare('SELECT 1 FROM effects WHERE operationKey = ?').get(cmdRow.operationKey)) {
    db.prepare("UPDATE commands SET state = 'duplicate', reason = 'operation-already-committed' WHERE id = ?")
      .run(cmdRow.id);
    return { state: 'duplicate', reason: 'operation-already-committed', commandId: cmdRow.id };
  }
  if (cmdRow.generation < block.fenceGeneration) return refuse('stale-generation');
  if (block.location !== (cmdRow.fromLocation ?? block.sourceLocation)) return refuse('not-at-source');
  const at = nowIso();
  db.prepare('UPDATE blocks SET location = ?, fenceGeneration = ?, fenceOwner = ? WHERE objectId = ?')
    .run(cmdRow.destination, Math.max(block.fenceGeneration, cmdRow.generation), cmdRow.robotId, cmdRow.objectId);
  db.prepare(`INSERT INTO effects (objectId, operationKey, generation, robotId, fromLocation, toLocation, effectedAt)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(cmdRow.objectId, cmdRow.operationKey, cmdRow.generation, cmdRow.robotId, block.location, cmdRow.destination, at);
  db.prepare("UPDATE commands SET state = 'committed', effectedAt = ? WHERE id = ?").run(at, cmdRow.id);
  return { state: 'committed', commandId: cmdRow.id, effectedAt: at };
}

/**
 * Deliver a command to the device. Acceptance and effect are separate:
 * with `execute: false` the command is queued (accepted, no effect yet) and
 * takes effect only when `executeAccepted` runs.
 *
 * @param {object} scene
 * @param {{ objectId: string, operationKey: string, generation: number, robotId: string,
 *           workerId?: string, destination: string, fromLocation?: string }} cmd
 * @param {{ execute?: boolean }} [options]
 * @returns {{ state: 'accepted'|'committed'|'refused'|'duplicate', reason?: string, commandId: number }}
 */
export function submitCommand(scene, cmd, { execute = true } = {}) {
  requireOnline(scene);
  const run = scene.db.transaction(() => {
    const info = scene.db.prepare(`
      INSERT INTO commands (objectId, operationKey, generation, robotId, workerId, destination, fromLocation, state, acceptedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'accepted', ?)`)
      .run(cmd.objectId, cmd.operationKey, cmd.generation, cmd.robotId, cmd.workerId ?? null, cmd.destination, cmd.fromLocation ?? null, nowIso());
    const row = scene.db.prepare('SELECT * FROM commands WHERE id = ?').get(Number(info.lastInsertRowid));
    const block = scene.db.prepare('SELECT * FROM blocks WHERE objectId = ?').get(cmd.objectId);
    if (block && cmd.generation < block.fenceGeneration) {
      scene.db.prepare("UPDATE commands SET state = 'refused', reason = 'stale-generation' WHERE id = ?").run(row.id);
      return { state: 'refused', reason: 'stale-generation', commandId: row.id };
    }
    if (block && cmd.generation > block.fenceGeneration) {
      scene.db.prepare('UPDATE blocks SET fenceGeneration = ?, fenceOwner = ? WHERE objectId = ?')
        .run(cmd.generation, cmd.robotId, cmd.objectId);
    }
    if (!execute) return { state: 'accepted', commandId: row.id };
    return applyCommand(scene, row);
  });
  return run.immediate();
}

/**
 * Run queued (accepted) commands. Each is re-validated at effect time, so a
 * command accepted before a fence was raised is refused here.
 * @returns {Array<{ commandId: number, objectId: string, state: string, reason?: string }>}
 */
export function executeAccepted(scene, { objectId } = {}) {
  requireOnline(scene);
  const run = scene.db.transaction(() => {
    const rows = scene.db.prepare(
      "SELECT * FROM commands WHERE state = 'accepted' AND (? IS NULL OR objectId = ?) ORDER BY id")
      .all(objectId ?? null, objectId ?? null);
    return rows.map(r => ({ objectId: r.objectId, robotId: r.robotId, ...applyCommand(scene, r) }));
  });
  return run.immediate();
}

/**
 * Raise the fence for one block to `toGeneration` so that no command from an
 * earlier generation can take effect. Commands already accepted at a lower
 * generation are withdrawn in the same transaction ("work already accepted"
 * is accounted for). Returns `effect-already-committed` when the original
 * placement already took effect, so the caller can issue zero commands.
 *
 * @returns {{ status: 'fenced', fenceGeneration: number, withdrawn: number[] }
 *         | { status: 'effect-already-committed', effect: object }
 *         | { status: 'generation-superseded', fenceGeneration: number }}
 * @throws {SceneError} 'scene-offline' or 'fence-unavailable'
 */
export function fenceObject(scene, { objectId, toGeneration, robotId, operationKey = null }) {
  requireOnline(scene);
  if (!getMeta(scene, 'fenceSupported', true)) {
    throw new SceneError('fence-unavailable', 'Device offers no execution fence for this resource.');
  }
  const run = scene.db.transaction(() => {
    const block = scene.db.prepare('SELECT * FROM blocks WHERE objectId = ?').get(objectId);
    if (!block) throw new SceneError('unknown-object', `No block ${objectId} in the scene.`);
    const effect = scene.db.prepare(
      'SELECT * FROM effects WHERE objectId = ? AND (? IS NULL OR operationKey = ?) ORDER BY id LIMIT 1')
      .get(objectId, operationKey, operationKey);
    if (effect) return { status: 'effect-already-committed', effect };
    if (toGeneration <= block.fenceGeneration) {
      return { status: 'generation-superseded', fenceGeneration: block.fenceGeneration };
    }
    const queued = scene.db.prepare(
      "SELECT id FROM commands WHERE objectId = ? AND state = 'accepted' AND generation < ?")
      .all(objectId, toGeneration).map(r => r.id);
    for (const id of queued) {
      scene.db.prepare("UPDATE commands SET state = 'withdrawn', reason = 'fenced' WHERE id = ?").run(id);
    }
    scene.db.prepare('UPDATE blocks SET fenceGeneration = ?, fenceOwner = ? WHERE objectId = ?')
      .run(toGeneration, robotId, objectId);
    return { status: 'fenced', fenceGeneration: toGeneration, withdrawn: queued };
  });
  return run.immediate();
}

/** Independent oracle view: final positions, effects and every command with its outcome. */
export function sceneState(scene) {
  return {
    blocks: scene.db.prepare('SELECT * FROM blocks ORDER BY objectId').all(),
    effects: scene.db.prepare('SELECT * FROM effects ORDER BY id').all(),
    commands: scene.db.prepare('SELECT * FROM commands ORDER BY id').all(),
    fenceSupported: getMeta(scene, 'fenceSupported', true),
    online: getMeta(scene, 'online', true),
  };
}

/** Change the true mass of a block in the simulated scene (the operator edits the workpiece). */
export function setBlockMass(scene, objectId, massG) {
  const info = scene.db.prepare('UPDATE blocks SET massG = ? WHERE objectId = ?').run(massG, objectId);
  if (info.changes !== 1) throw new SceneError('unknown-object', `No block ${objectId} in the scene.`);
}
