// mission.mjs — plain-data mission and worker session model for robot-local handoff.
//
// All factories are pure functions; no classes.  Worker identity and robot identity
// are always stored as separate top-level fields — never merged or flattened.
//
// Architecture note: agents and native apps on a robot issue commands only to that
// robot.  During a mission, peers exchange addressed work offers, responses and
// evidence.  Each receiving robot evaluates its own installed capabilities before
// accepting or declining a work offer.
//
// SPDX-License-Identifier: Apache-2.0

// ── Local predicates (do not import from matterpkg.mjs — that is UI-facing) ──

/** Nonempty bounded string with no leading/trailing whitespace. */
const token = value =>
  typeof value === 'string' && value.length > 0 && value.length <= 180 && value.trim() === value;

/** Finite positive number (strictly greater than zero). */
const positive = value =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

// ── Allowed enum values ───────────────────────────────────────────────────────

const ROLES = new Set(['inspect', 'place', 'backup']);
const TRANSPORTS = new Set(['local', 'megas']);

// ── JSDoc types ───────────────────────────────────────────────────────────────

/**
 * @typedef {Object} RobotIdentity
 * @property {string} robotId       - Stable machine ID, e.g. 'bench-gripper-1'
 * @property {string} robotType     - Profile type, e.g. 'bench-gripper'
 * @property {number} maxMassG      - Declared payload limit for this session (grams)
 */

/**
 * @typedef {Object} WorkerSession
 * @property {string}        workerId        - Unique ID for this session, e.g. 'worker-inspect-1'
 * @property {string}        role            - 'inspect' | 'place' | 'backup'
 * @property {RobotIdentity} robot           - The robot this worker runs on
 * @property {string}        packageId       - e.g. 'inspect' or 'place'
 * @property {string}        packageVersion
 * @property {string}        artifactDigest
 * @property {string}        transport       - 'local' | 'megas'
 * @property {string}        missionId
 */

/**
 * @typedef {Object} ObjectRecord
 * @property {string}      objectId
 * @property {string|null} color          - 'red' | 'blue', or null until classified
 * @property {string|null} binChoice      - 'red-bin' | 'blue-bin', or null until classified
 * @property {number}      massG
 * @property {string}      status         - 'in-tray' | 'pending' | 'placed' | 'unknown'
 * @property {string|null} owner          - workerId of current claimant, or null
 * @property {number}      claimGeneration
 */

/**
 * @typedef {Object} Mission
 * @property {string}          missionId
 * @property {string}          goalRevision  - e.g. 'goal-1'
 * @property {WorkerSession[]} workers
 * @property {ObjectRecord[]}  objects
 * @property {string}          status        - 'open' | 'complete' | 'interrupted'
 */

// ── Factory functions ─────────────────────────────────────────────────────────

/**
 * Create a frozen RobotIdentity.
 *
 * @param {string} robotId
 * @param {string} robotType
 * @param {number} maxMassG
 * @returns {RobotIdentity}
 */
export function createRobotIdentity(robotId, robotType, maxMassG) {
  if (!token(robotId))   throw new TypeError('robotId must be a nonempty bounded string.');
  if (!token(robotType)) throw new TypeError('robotType must be a nonempty bounded string.');
  if (!positive(maxMassG)) throw new TypeError('maxMassG must be a finite positive number.');
  return Object.freeze({ robotId, robotType, maxMassG });
}

/**
 * Create a frozen WorkerSession.
 *
 * Worker identity fields (workerId, role, packageId, packageVersion,
 * artifactDigest, transport, missionId) and the robot identity object are
 * stored as separate top-level properties — never merged or flattened.
 *
 * @param {{ workerId: string, role: string, robot: RobotIdentity,
 *            packageId: string, packageVersion: string, artifactDigest: string,
 *            transport: string, missionId: string }} options
 * @returns {WorkerSession}
 */
export function createWorkerSession(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object.');
  }
  const { workerId, role, robot, packageId, packageVersion, artifactDigest, transport, missionId } = options;

  if (!token(workerId))        throw new TypeError('workerId must be a nonempty bounded string.');
  if (!ROLES.has(role))        throw new TypeError('role must be "inspect", "place", or "backup".');
  if (!TRANSPORTS.has(transport)) throw new TypeError('transport must be "local" or "megas".');
  if (!token(packageId))       throw new TypeError('packageId must be a nonempty bounded string.');
  if (!token(packageVersion))  throw new TypeError('packageVersion must be a nonempty bounded string.');
  if (!token(artifactDigest))  throw new TypeError('artifactDigest must be a nonempty bounded string.');
  if (!token(missionId))       throw new TypeError('missionId must be a nonempty bounded string.');

  // Validate robot is a RobotIdentity (checks for the three required fields).
  if (robot === null || typeof robot !== 'object' || Array.isArray(robot)) {
    throw new TypeError('robot must be a RobotIdentity object.');
  }
  if (!token(robot.robotId))    throw new TypeError('robot.robotId must be a nonempty bounded string.');
  if (!token(robot.robotType))  throw new TypeError('robot.robotType must be a nonempty bounded string.');
  if (!positive(robot.maxMassG)) throw new TypeError('robot.maxMassG must be a finite positive number.');

  // Worker identity and robot identity are stored as separate top-level fields.
  return Object.freeze({
    workerId,
    role,
    robot,         // kept as its own nested object — not spread/merged
    packageId,
    packageVersion,
    artifactDigest,
    transport,
    missionId,
  });
}

/**
 * Create a mutable ObjectRecord with defaults.
 *
 * @param {string} objectId
 * @param {number} massG
 * @returns {ObjectRecord}
 */
export function createObjectRecord(objectId, massG) {
  if (!token(objectId)) throw new TypeError('objectId must be a nonempty bounded string.');
  if (!positive(massG)) throw new TypeError('massG must be a finite positive number.');
  return {
    objectId,
    color: null,
    binChoice: null,
    massG,
    status: 'in-tray',
    owner: null,
    claimGeneration: 0,
  };
}

/**
 * Create a Mission with empty workers and objects arrays, status 'open'.
 *
 * @param {string} missionId
 * @param {string} goalRevision
 * @returns {Mission}
 */
export function createMission(missionId, goalRevision) {
  if (!token(missionId))    throw new TypeError('missionId must be a nonempty bounded string.');
  if (!token(goalRevision)) throw new TypeError('goalRevision must be a nonempty bounded string.');
  return {
    missionId,
    goalRevision,
    workers: [],
    objects: [],
    status: 'open',
  };
}

/**
 * Add a WorkerSession to a mission.  Throws if the workerId already exists.
 *
 * @param {Mission} mission
 * @param {WorkerSession} workerSession
 * @returns {Mission}
 */
export function addWorker(mission, workerSession) {
  if (mission.workers.some(w => w.workerId === workerSession.workerId)) {
    throw new Error(`Worker ${workerSession.workerId} already exists in mission ${mission.missionId}.`);
  }
  mission.workers.push(workerSession);
  return mission;
}

/**
 * Add an ObjectRecord to a mission.  Throws if the objectId already exists.
 *
 * @param {Mission} mission
 * @param {ObjectRecord} objectRecord
 * @returns {Mission}
 */
export function addObject(mission, objectRecord) {
  if (mission.objects.some(o => o.objectId === objectRecord.objectId)) {
    throw new Error(`Object ${objectRecord.objectId} already exists in mission ${mission.missionId}.`);
  }
  mission.objects.push(objectRecord);
  return mission;
}

/**
 * Find a WorkerSession by workerId, or return null.
 *
 * @param {Mission} mission
 * @param {string} workerId
 * @returns {WorkerSession|null}
 */
export function findWorker(mission, workerId) {
  return mission.workers.find(w => w.workerId === workerId) ?? null;
}

/**
 * Find an ObjectRecord by objectId, or return null.
 *
 * @param {Mission} mission
 * @param {string} objectId
 * @returns {ObjectRecord|null}
 */
export function findObject(mission, objectId) {
  return mission.objects.find(o => o.objectId === objectId) ?? null;
}

/**
 * Assign an object to a worker.  Verifies robot payload capacity before
 * accepting — a robot that would exceed its declared maxMassG refuses the claim.
 *
 * Increments claimGeneration so stale responses from peers can be detected.
 *
 * @param {Mission} mission
 * @param {string}  objectId
 * @param {string}  workerId
 * @returns {ObjectRecord}
 */
export function assignObject(mission, objectId, workerId) {
  const object = findObject(mission, objectId);
  if (!object) throw new Error(`Object ${objectId} not found in mission ${mission.missionId}.`);

  const worker = findWorker(mission, workerId);
  if (!worker) throw new Error(`Worker ${workerId} not found in mission ${mission.missionId}.`);

  // Each robot evaluates its own declared payload limit before accepting.
  if (worker.robot.maxMassG < object.massG) {
    throw new Error(
      `Worker ${workerId} robot ${worker.robot.robotId} maxMassG ${worker.robot.maxMassG} < object massG ${object.massG}`
    );
  }

  object.claimGeneration += 1;
  object.owner = workerId;
  object.status = 'pending';
  return object;
}

/**
 * Deprecated alias kept for callers that still pass a claim generation.
 * Returns the stable logical key: `"<missionId>/<goalRevision>/<objectId>/leg1"`.
 * Retries and replacement owners share this key; the generation travels
 * separately so an old command is fenced by generation and a repeated
 * command is deduplicated by key.
 */
export function generateOperationKey(missionId, objectId, goalRevision, _claimGeneration) {
  // The logical operation key is stable across retries and owners. The claim
  // generation is carried separately; it is intentionally not part of the key.
  return logicalOperationKey(missionId, goalRevision, objectId, 'leg1');
}

/**
 * Stable operation key for one leg of one block in one goal revision.
 * @param {string} missionId
 * @param {string} goalRevision
 * @param {string} objectId
 * @param {string} [leg='leg1']
 * @returns {string}
 */
export function logicalOperationKey(missionId, goalRevision, objectId, leg = 'leg1') {
  return `${missionId}/${goalRevision}/${objectId}/${leg}`;
}

/**
 * Mark an object as placed, verifying the caller holds the current claim
 * generation.  A stale generation means a peer reply was superseded — the
 * backup rule: issue zero replacement moves if the block is already in its
 * destination.
 *
 * @param {Mission} mission
 * @param {string}  objectId
 * @param {number}  claimGeneration - must match the current generation on the record
 * @returns {ObjectRecord}
 */
export function completeObject(mission, objectId, claimGeneration) {
  const object = findObject(mission, objectId);
  if (!object) throw new Error(`Object ${objectId} not found in mission ${mission.missionId}.`);

  if (claimGeneration !== object.claimGeneration) {
    throw new Error(
      `Stale claim generation ${claimGeneration}, current is ${object.claimGeneration}`
    );
  }

  object.status = 'placed';
  return object;
}
