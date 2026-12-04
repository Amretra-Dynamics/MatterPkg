// store.mjs — SQLite evidence store for robot-local mission data.
//
// Records claim generations, operation keys, observations, placements,
// receipts, and checkpoints — all the durable evidence the Frankenstein
// decision logic (task 4) reads to determine whether a backup robot may
// place a block.
//
// Uses the better-sqlite3 synchronous API throughout; no async/await.
// All multi-step writes run inside explicit transactions.
//
// SPDX-License-Identifier: Apache-2.0

import Database from 'better-sqlite3';

// ── Schema ────────────────────────────────────────────────────────────────────

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS objects (
  objectId        TEXT NOT NULL,
  missionId       TEXT NOT NULL,
  goalRevision    TEXT NOT NULL,
  massG           REAL NOT NULL,
  status          TEXT NOT NULL DEFAULT 'in-tray',
  owner           TEXT,
  claimGeneration INTEGER NOT NULL DEFAULT 0,
  operationKey    TEXT,
  PRIMARY KEY (objectId, missionId)
);

CREATE TABLE IF NOT EXISTS observations (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  objectId      TEXT NOT NULL,
  missionId     TEXT NOT NULL,
  color         TEXT,
  binChoice     TEXT,
  frameRevision INTEGER,
  observedAt    TEXT NOT NULL,
  workerId      TEXT NOT NULL,
  robotId       TEXT NOT NULL,
  packageId     TEXT NOT NULL,
  transport     TEXT NOT NULL,
  rawJson       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS placements (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  objectId        TEXT NOT NULL,
  missionId       TEXT NOT NULL,
  destination     TEXT NOT NULL,
  workerId        TEXT NOT NULL,
  robotId         TEXT NOT NULL,
  claimGeneration INTEGER NOT NULL,
  operationKey    TEXT NOT NULL,
  dispatchedAt    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  transport       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS receipts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  objectId        TEXT NOT NULL,
  missionId       TEXT NOT NULL,
  destination     TEXT NOT NULL,
  workerId        TEXT NOT NULL,
  robotId         TEXT NOT NULL,
  claimGeneration INTEGER NOT NULL,
  operationKey    TEXT NOT NULL,
  committedAt     TEXT NOT NULL,
  packageId       TEXT NOT NULL,
  transport       TEXT NOT NULL,
  rawJson         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkpoints (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  missionId    TEXT NOT NULL,
  createdAt    TEXT NOT NULL,
  snapshotJson TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS work_orders (
  missionId    TEXT NOT NULL,
  goalRevision TEXT NOT NULL,
  receivedAt   TEXT NOT NULL,
  orderJson    TEXT NOT NULL,
  PRIMARY KEY (missionId, goalRevision)
);

CREATE TABLE IF NOT EXISTS peer_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  missionId  TEXT,
  direction  TEXT NOT NULL,
  messageId  TEXT,
  type       TEXT NOT NULL,
  peerId     TEXT,
  transport  TEXT NOT NULL,
  recordedAt TEXT NOT NULL,
  envelopeJson TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  objectId         TEXT NOT NULL,
  missionId        TEXT NOT NULL,
  goalRevision     TEXT,
  robotId          TEXT NOT NULL,
  decision         TEXT NOT NULL,
  reason           TEXT NOT NULL,
  backupDispatches INTEGER NOT NULL DEFAULT 0,
  missingEvidence  TEXT,
  evidenceJson     TEXT NOT NULL,
  decidedAt        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS observation_requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  objectId    TEXT NOT NULL,
  missionId   TEXT NOT NULL,
  reason      TEXT NOT NULL,
  requestedAt TEXT NOT NULL,
  resolvedAt  TEXT,
  resolvedBy  TEXT
);
`;

// ── openStore ─────────────────────────────────────────────────────────────────

/**
 * Open (or create) the SQLite database at `dbPath`, apply the schema, and
 * return a store handle containing all evidence-management methods.
 *
 * @param {string} dbPath - File path for the SQLite database, or ':memory:'
 * @returns {object} store handle
 */
export function openStore(dbPath) {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA_SQL);

  // Pre-compile statements once for the lifetime of the store.
  const stmts = {
    upsertObject: db.prepare(`
      INSERT OR REPLACE INTO objects
        (objectId, missionId, goalRevision, massG, status, owner, claimGeneration, operationKey)
      VALUES
        (@objectId, @missionId, @goalRevision, @massG,
         COALESCE((SELECT status        FROM objects WHERE objectId=@objectId AND missionId=@missionId), 'in-tray'),
         (SELECT owner          FROM objects WHERE objectId=@objectId AND missionId=@missionId),
         COALESCE((SELECT claimGeneration FROM objects WHERE objectId=@objectId AND missionId=@missionId), 0),
         (SELECT operationKey   FROM objects WHERE objectId=@objectId AND missionId=@missionId))
    `),

    insertObservation: db.prepare(`
      INSERT INTO observations
        (objectId, missionId, color, binChoice, frameRevision,
         observedAt, workerId, robotId, packageId, transport, rawJson)
      VALUES
        (@objectId, @missionId, @color, @binChoice, @frameRevision,
         @observedAt, @workerId, @robotId, @packageId, @transport, @rawJson)
    `),

    insertPlacement: db.prepare(`
      INSERT INTO placements
        (objectId, missionId, destination, workerId, robotId,
         claimGeneration, operationKey, dispatchedAt, status, transport)
      VALUES
        (@objectId, @missionId, @destination, @workerId, @robotId,
         @claimGeneration, @operationKey, @dispatchedAt, 'pending', @transport)
    `),

    insertReceipt: db.prepare(`
      INSERT INTO receipts
        (objectId, missionId, destination, workerId, robotId,
         claimGeneration, operationKey, committedAt, packageId, transport, rawJson)
      VALUES
        (@objectId, @missionId, @destination, @workerId, @robotId,
         @claimGeneration, @operationKey, @committedAt, @packageId, @transport, @rawJson)
    `),

    commitPlacement: db.prepare(`
      UPDATE placements
         SET status = 'committed'
       WHERE operationKey = @operationKey
    `),

    selectObject: db.prepare(`
      SELECT * FROM objects WHERE objectId = @objectId AND missionId = @missionId
    `),

    updateObjectClaim: db.prepare(`
      UPDATE objects
         SET owner           = @workerId,
             claimGeneration = @claimGeneration,
             operationKey    = @operationKey,
             status          = 'pending'
       WHERE objectId = @objectId AND missionId = @missionId
    `),

    updateObjectRevoke: db.prepare(`
      UPDATE objects
         SET owner  = NULL,
             status = 'unknown'
       WHERE objectId = @objectId AND missionId = @missionId
    `),

    selectReceiptByKey: db.prepare(`
      SELECT * FROM receipts
       WHERE objectId = @objectId AND missionId = @missionId AND operationKey = @operationKey
       LIMIT 1
    `),

    latestObservation: db.prepare(`
      SELECT * FROM observations
       WHERE objectId = @objectId AND missionId = @missionId
       ORDER BY id DESC
       LIMIT 1
    `),

    selectReceipt: db.prepare(`
      SELECT * FROM receipts
       WHERE objectId = @objectId AND missionId = @missionId AND operationKey = @operationKey
       LIMIT 1
    `),

    insertCheckpoint: db.prepare(`
      INSERT INTO checkpoints (missionId, createdAt, snapshotJson)
      VALUES (@missionId, @createdAt, @snapshotJson)
    `),

    latestCheckpoint: db.prepare(`
      SELECT snapshotJson FROM checkpoints
       WHERE missionId = @missionId
       ORDER BY id DESC
       LIMIT 1
    `),

    latestReceipt: db.prepare(`
      SELECT * FROM receipts
       WHERE objectId = @objectId AND missionId = @missionId
       ORDER BY id DESC
       LIMIT 1
    `),

    insertObservationRequest: db.prepare(`
      INSERT INTO observation_requests
        (objectId, missionId, reason, requestedAt)
      VALUES
        (@objectId, @missionId, @reason, @requestedAt)
    `),
  };

  return { db, stmts };
}

// ── upsertObject ──────────────────────────────────────────────────────────────

/**
 * Insert or replace an object row, preserving any existing status/owner/
 * claimGeneration/operationKey if the row already exists.
 *
 * @param {object} store
 * @param {{ objectId: string, missionId: string, goalRevision: string, massG: number }} param1
 */
export function upsertObject(store, { objectId, missionId, goalRevision, massG }) {
  store.stmts.upsertObject.run({ objectId, missionId, goalRevision, massG });
}

// ── recordObservation ─────────────────────────────────────────────────────────

/**
 * Insert a row into observations.
 *
 * @param {object} store
 * @param {{ objectId, missionId, color, binChoice, frameRevision,
 *            observedAt, workerId, robotId, packageId, transport, rawJson }} obs
 * @returns {number} inserted row id
 */
export function recordObservation(store, obs) {
  const result = store.stmts.insertObservation.run({
    objectId:      obs.objectId,
    missionId:     obs.missionId,
    color:         obs.color         ?? null,
    binChoice:     obs.binChoice     ?? null,
    frameRevision: obs.frameRevision ?? null,
    observedAt:    obs.observedAt,
    workerId:      obs.workerId,
    robotId:       obs.robotId,
    packageId:     obs.packageId,
    transport:     obs.transport,
    rawJson:       obs.rawJson,
  });
  return Number(result.lastInsertRowid);
}

// ── recordPlacement ───────────────────────────────────────────────────────────

/**
 * Insert a pending placement row.
 *
 * @param {object} store
 * @param {{ objectId, missionId, destination, workerId, robotId,
 *            claimGeneration, operationKey, dispatchedAt, transport }} placement
 * @returns {number} inserted row id
 */
export function recordPlacement(store, placement) {
  const result = store.stmts.insertPlacement.run({
    objectId:        placement.objectId,
    missionId:       placement.missionId,
    destination:     placement.destination,
    workerId:        placement.workerId,
    robotId:         placement.robotId,
    claimGeneration: placement.claimGeneration,
    operationKey:    placement.operationKey,
    dispatchedAt:    placement.dispatchedAt,
    transport:       placement.transport,
  });
  return Number(result.lastInsertRowid);
}

// ── recordReceipt ─────────────────────────────────────────────────────────────

/**
 * Insert a receipt row and mark the matching placement as 'committed'.
 * Both writes run in one transaction.
 *
 * @param {object} store
 * @param {{ objectId, missionId, destination, workerId, robotId,
 *            claimGeneration, operationKey, committedAt, packageId, transport, rawJson }} receipt
 * @returns {number} inserted row id
 */
export function recordReceipt(store, receipt) {
  const run = store.db.transaction(() => {
    const r = store.stmts.insertReceipt.run({
      objectId:        receipt.objectId,
      missionId:       receipt.missionId,
      destination:     receipt.destination,
      workerId:        receipt.workerId,
      robotId:         receipt.robotId,
      claimGeneration: receipt.claimGeneration,
      operationKey:    receipt.operationKey,
      committedAt:     receipt.committedAt,
      packageId:       receipt.packageId,
      transport:       receipt.transport,
      rawJson:         receipt.rawJson,
    });
    store.stmts.commitPlacement.run({ operationKey: receipt.operationKey });
    store.db.prepare(
      "UPDATE objects SET status = 'placed' WHERE objectId = ? AND missionId = ?")
      .run(receipt.objectId, receipt.missionId);
    return r;
  });
  const result = run();
  return Number(result.lastInsertRowid);
}

// ── claimObject ───────────────────────────────────────────────────────────────

/**
 * Atomically read-verify-update an object claim.
 *
 * A new claim must arrive with `claimGeneration` exactly one ahead of the
 * current stored value.  This generation fence ensures that a delayed command
 * from an old generation can never commit — a fresh assignment always uses a
 * generation that supersedes every outstanding command from the prior owner.
 *
 * Writes `claimGeneration + 1`, `owner = workerId`, `operationKey`, and
 * `status = 'pending'`.
 *
 * Throws `"Stale claim: generation <n> is not next after <current> for object <id>"`
 * if `options.claimGeneration !== currentRow.claimGeneration + 1`.
 *
 * @param {object} store
 * @param {{ objectId, missionId, workerId, robotId, claimGeneration, operationKey }} options
 * @returns {object} the updated row
 */
export function claimObject(store, { objectId, missionId, workerId, robotId, claimGeneration, operationKey }) {
  const run = store.db.transaction(() => {
    const row = store.stmts.selectObject.get({ objectId, missionId });
    const current = row ? row.claimGeneration : 0;
    // A new claim must be exactly one generation ahead of the current stored value.
    // This prevents any delayed old-generation command from committing.
    if (claimGeneration !== current + 1) {
      throw new Error(
        `Stale claim: generation ${claimGeneration} is not next after ${current} for object ${objectId}`
      );
    }
    store.stmts.updateObjectClaim.run({ objectId, missionId, workerId, claimGeneration, operationKey });
    return store.stmts.selectObject.get({ objectId, missionId });
  });
  return run();
}

// ── revokeOwnership ───────────────────────────────────────────────────────────

/**
 * Revoke ownership from a worker in one transaction.
 *
 * Verifies that `workerId` is the current owner AND that `claimGeneration`
 * matches the stored generation.  On success, sets `owner = null` and
 * `status = 'unknown'` — the old worker is excluded, but no new owner has been
 * assigned yet (generation fence: the original robot's outstanding command can
 * no longer take effect).
 *
 * Throws `"Cannot revoke: owner mismatch or stale generation for object <id>"`
 * if either check fails.
 *
 * @param {object} store
 * @param {string} objectId
 * @param {string} missionId
 * @param {string} workerId
 * @param {number} claimGeneration
 * @returns {object} the updated row
 */
export function revokeOwnership(store, objectId, missionId, workerId, claimGeneration) {
  const run = store.db.transaction(() => {
    const row = store.stmts.selectObject.get({ objectId, missionId });
    if (!row || row.owner !== workerId || row.claimGeneration !== claimGeneration) {
      throw new Error(`Cannot revoke: owner mismatch or stale generation for object ${objectId}`);
    }
    store.stmts.updateObjectRevoke.run({ objectId, missionId });
    return store.stmts.selectObject.get({ objectId, missionId });
  });
  return run();
}

// ── getOrCreateOperationKey ───────────────────────────────────────────────────

/**
 * Check whether a receipt already exists for this `operationKey`.
 *
 * Returns `{ existed: true, receipt: <row> }` when a receipt is found, so the
 * caller can skip re-dispatching.  Returns `{ existed: false, receipt: null }`
 * when no receipt exists yet.
 *
 * This makes backup retries idempotent: if a receipt already exists for the
 * key, the backup does not dispatch again.
 *
 * @param {object} store
 * @param {string} objectId
 * @param {string} missionId
 * @param {string} operationKey
 * @returns {{ existed: boolean, receipt: object|null }}
 */
export function getOrCreateOperationKey(store, objectId, missionId, operationKey) {
  const receipt = store.stmts.selectReceiptByKey.get({ objectId, missionId, operationKey }) ?? null;
  if (receipt) {
    return { existed: true, receipt };
  }
  return { existed: false, receipt: null };
}



/**
 * Return the most recent observation for this object/mission, or null.
 *
 * @param {object} store
 * @param {string} objectId
 * @param {string} missionId
 * @returns {object|null}
 */
export function getLatestObservation(store, objectId, missionId) {
  return store.stmts.latestObservation.get({ objectId, missionId }) ?? null;
}

// ── getReceipt ────────────────────────────────────────────────────────────────

/**
 * Return the receipt matching objectId + missionId + operationKey, or null.
 *
 * @param {object} store
 * @param {string} objectId
 * @param {string} missionId
 * @param {string} operationKey
 * @returns {object|null}
 */
export function getReceipt(store, objectId, missionId, operationKey) {
  return store.stmts.selectReceipt.get({ objectId, missionId, operationKey }) ?? null;
}

// ── getObjectRow ──────────────────────────────────────────────────────────────

/**
 * Return the full object row, or null if not found.
 *
 * @param {object} store
 * @param {string} objectId
 * @param {string} missionId
 * @returns {object|null}
 */
export function getObjectRow(store, objectId, missionId) {
  return store.stmts.selectObject.get({ objectId, missionId }) ?? null;
}

// ── saveCheckpoint ────────────────────────────────────────────────────────────

/**
 * Serialize `snapshotData` as JSON and insert a checkpoint row.
 *
 * @param {object} store
 * @param {string} missionId
 * @param {object} snapshotData - Any JSON-serialisable object
 * @returns {number} inserted row id
 */
export function saveCheckpoint(store, missionId, snapshotData) {
  const result = store.stmts.insertCheckpoint.run({
    missionId,
    createdAt:    new Date().toISOString(),
    snapshotJson: JSON.stringify(snapshotData),
  });
  return Number(result.lastInsertRowid);
}

// ── loadLatestCheckpoint ──────────────────────────────────────────────────────

/**
 * Return the parsed snapshot from the most recent checkpoint for `missionId`,
 * or null if none exists.
 *
 * @param {object} store
 * @param {string} missionId
 * @returns {object|null}
 */
export function loadLatestCheckpoint(store, missionId) {
  const row = store.stmts.latestCheckpoint.get({ missionId });
  if (!row) return null;
  return JSON.parse(row.snapshotJson);
}

// ── getLatestReceipt ──────────────────────────────────────────────────────────

/**
 * Return the most recent receipt for this object/mission (by id DESC), or null.
 *
 * Unlike getReceipt(), this does not require a known operationKey.  Used by
 * the Frankenstein post-commit path to detect completion without knowing which
 * operation key was used by the original robot.
 *
 * @param {object} store
 * @param {string} objectId
 * @param {string} missionId
 * @returns {object|null}
 */
export function getLatestReceipt(store, objectId, missionId) {
  return store.stmts.latestReceipt.get({ objectId, missionId }) ?? null;
}

// ── recordObservationRequest ──────────────────────────────────────────────────

/**
 * Insert a row into observation_requests so the operator view (task 7) can
 * query pending requests and dispatch inspectors.
 *
 * The row is intentionally left with resolvedAt = NULL and resolvedBy = NULL
 * until the operator marks it resolved; a later migration or task may add that
 * update path.
 *
 * @param {object} store
 * @param {{ objectId: string, missionId: string, reason: string, requestedAt: string }} req
 * @returns {number} inserted row id
 */
export function recordObservationRequest(store, { objectId, missionId, reason, requestedAt }) {
  const result = store.stmts.insertObservationRequest.run({
    objectId,
    missionId,
    reason,
    requestedAt,
  });
  return Number(result.lastInsertRowid);
}

// ── work orders, peer events, decisions ───────────────────────────────────────

/** Persist the mission information delivered to this robot (idempotent per mission + revision). */
export function recordWorkOrder(store, order) {
  store.db.prepare(`INSERT OR REPLACE INTO work_orders (missionId, goalRevision, receivedAt, orderJson)
                    VALUES (?, ?, ?, ?)`)
    .run(order.missionId, order.goalRevision, new Date().toISOString(), JSON.stringify(order));
}

/** Latest work order for a mission, or null. */
export function getWorkOrder(store, missionId) {
  const row = store.db.prepare(
    'SELECT orderJson FROM work_orders WHERE missionId = ? ORDER BY rowid DESC LIMIT 1').get(missionId);
  return row ? JSON.parse(row.orderJson) : null;
}

/** Every work order this robot has stored, oldest first (used to rebuild state after a restart). */
export function listWorkOrders(store) {
  return store.db.prepare('SELECT orderJson FROM work_orders ORDER BY rowid').all().map(r => JSON.parse(r.orderJson));
}

/** Every message this robot sent or received, labeled with its transport. */
export function recordPeerEvent(store, { missionId = null, direction, messageId = null, type, peerId = null,
                                         transport, envelope }) {
  store.db.prepare(`INSERT INTO peer_events (missionId, direction, messageId, type, peerId, transport, recordedAt, envelopeJson)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(missionId, direction, messageId, type, peerId, transport, new Date().toISOString(), JSON.stringify(envelope));
}

export function listPeerEvents(store, missionId) {
  return store.db.prepare('SELECT * FROM peer_events WHERE missionId = ? ORDER BY id').all(missionId)
    .map(r => ({ ...r, envelope: JSON.parse(r.envelopeJson) }));
}

/** Append one decision (decisions are never overwritten; the latest row is current). */
export function recordDecision(store, d) {
  store.db.prepare(`INSERT INTO decisions (objectId, missionId, goalRevision, robotId, decision, reason,
                                           backupDispatches, missingEvidence, evidenceJson, decidedAt)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(d.objectId, d.missionId, d.goalRevision ?? null, d.robotId, d.decision, d.reason,
         d.backupDispatches ?? 0, JSON.stringify(d.missingEvidence ?? []), JSON.stringify(d.evidence ?? {}),
         new Date().toISOString());
}

export function listDecisions(store, missionId, objectId = null) {
  return store.db.prepare(
    'SELECT * FROM decisions WHERE missionId = ? AND (? IS NULL OR objectId = ?) ORDER BY id')
    .all(missionId, objectId, objectId)
    .map(r => ({ ...r, missingEvidence: JSON.parse(r.missingEvidence ?? '[]'), evidence: JSON.parse(r.evidenceJson) }));
}

/**
 * Mirror a claim announced by a peer. The peer owns the claim; this robot only
 * keeps the evidence so it can fence from the right generation later.
 * Returns false when the announced generation is not newer than what is known.
 */
export function recordPeerClaim(store, { objectId, missionId, goalRevision, massG = 0, workerId, claimGeneration,
                                         operationKey }) {
  const run = store.db.transaction(() => {
    store.stmts.upsertObject.run({ objectId, missionId, goalRevision, massG });
    const row = store.stmts.selectObject.get({ objectId, missionId });
    if (claimGeneration <= row.claimGeneration) return false;
    store.stmts.updateObjectClaim.run({ objectId, missionId, workerId, claimGeneration, operationKey });
    return true;
  });
  return run();
}

/** All placements (dispatches) this robot has recorded, optionally for one object. */
export function listPlacements(store, missionId, objectId = null) {
  return store.db.prepare(
    'SELECT * FROM placements WHERE missionId = ? AND (? IS NULL OR objectId = ?) ORDER BY id')
    .all(missionId, objectId, objectId);
}

export function listReceipts(store, missionId) {
  return store.db.prepare('SELECT * FROM receipts WHERE missionId = ? ORDER BY id').all(missionId);
}

export function listObjects(store, missionId) {
  return store.db.prepare('SELECT * FROM objects WHERE missionId = ? ORDER BY objectId').all(missionId);
}

export function listObservations(store, missionId, objectId = null) {
  return store.db.prepare(
    'SELECT * FROM observations WHERE missionId = ? AND (? IS NULL OR objectId = ?) ORDER BY id')
    .all(missionId, objectId, objectId);
}

export function listObservationRequests(store, missionId) {
  return store.db.prepare('SELECT * FROM observation_requests WHERE missionId = ? ORDER BY id').all(missionId);
}

// ── closeStore ────────────────────────────────────────────────────────────────

/**
 * Close the database connection.
 *
 * @param {object} store
 */
export function closeStore(store) {
  store.db.close();
}
