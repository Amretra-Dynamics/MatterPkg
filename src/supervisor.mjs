// supervisor.mjs — mission supervisor for two-worker, two-object batch execution.
//
// Manages the full lifecycle of a batch run: launch workers, process each
// object (observe → assign → dispatch → receipt), handle interrupt scenarios
// (pre-commit / post-commit), save checkpoints, and return a structured result.
//
// Architecture (robot-local): both Inspect and Place binaries handle one
// connection then exit, so each is launched fresh per object.  The task spec
// says "Inspect worker stays up for the whole batch" but the binary itself
// exits after one request; the supervisor therefore re-launches Inspect for
// each object while still treating it logically as one persistent session.
//
// SPDX-License-Identifier: Apache-2.0

import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';

import {
  createMission,
  addObject,
  addWorker,
  createWorkerSession,
  assignObject,
  completeObject,
  findObject,
  generateOperationKey,
} from './mission.mjs';

import {
  openStore,
  closeStore,
  upsertObject,
  recordObservation  as storeRecordObservation,
  recordPlacement,
  recordReceipt,
  claimObject,
  saveCheckpoint,
  getObjectRow,
} from './store.mjs';

import { launch, loadPackage } from './launcher.mjs';

import {
  sendObserveRequest,
  sendPlaceRequest,
  exchangeEnvelope,
  recordObservation  as missionRecordObservation,
} from './exchange.mjs';

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Build a unique temporary socket path for one worker invocation.
 * @param {string} label
 * @returns {string}
 */
function makeSocketPath(label) {
  const rand = Math.floor(Math.random() * 0xfffff).toString(16).padStart(5, '0');
  return path.join(os.tmpdir(), `matterpkg-${label}-${Date.now()}-${rand}.sock`);
}

/**
 * Poll until the socket file at `socketPath` exists (the binary has called
 * bind and is ready to accept), up to `timeoutMs`.
 *
 * We check for the socket file rather than attempting a connection because
 * both the Inspect and Place binaries handle exactly one connection per
 * invocation.  An actual connect/destroy probe would consume that slot before
 * the real request is sent.
 *
 * @param {string} socketPath
 * @param {number} [timeoutMs=3000]
 * @returns {Promise<void>}
 */
function waitForSocket(socketPath, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    function attempt() {
      if (existsSync(socketPath)) {
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Socket file never appeared after ${timeoutMs} ms: ${socketPath}`));
        return;
      }
      setTimeout(attempt, 10);
    }
    attempt();
  });
}

/**
 * @deprecated Use generateOperationKey from mission.mjs instead.
 * Retained for reference; call sites below use generateOperationKey directly.
 */
// function makeOperationKey(missionId, objectId) { ... }

// ── Package helper ────────────────────────────────────────────────────────────

/**
 * Resolve the package.json path and package root from a package directory.
 * @param {string} packageDir
 * @returns {{ packageJsonPath: string, packageRoot: string }}
 */
function resolvePackagePaths(packageDir) {
  return {
    packageJsonPath: path.resolve(packageDir, 'package.json'),
    packageRoot: path.resolve(packageDir),
  };
}

// ── runBatch ──────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} BatchOptions
 * @property {string}   missionId
 * @property {string}   goalRevision
 * @property {string}   dbPath
 * @property {Array<{ objectId: string, massG: number }>} objects
 * @property {string}   inspectPackageDir
 * @property {string}   placePackageDir
 * @property {import('./mission.mjs').RobotIdentity} inspectRobot
 * @property {import('./mission.mjs').RobotIdentity} placeRobot
 * @property {string|null} interruptAfterObject
 * @property {'pre-commit'|'post-commit'|null} interruptTiming
 * @property {'local'} transport
 */

/**
 * @typedef {Object} BatchResult
 * @property {string}                              missionId
 * @property {string[]}                            completed
 * @property {string|null}                         interrupted
 * @property {string|null}                         interruptTiming
 * @property {number|null}                         checkpointId
 * @property {Map<string, 'placed'|'pending'|'in-tray'>} objectStatuses
 * @property {number}                              dispatchCount
 * @property {number}                              receiptCount
 */

/**
 * Run a full two-worker batch.  Inspect and Place are native binaries that
 * each handle one connection and exit; the supervisor re-launches them per
 * object to serve each request.
 *
 * @param {BatchOptions} options
 * @returns {Promise<BatchResult>}
 */
export async function runBatch(options) {
  const {
    missionId,
    goalRevision,
    dbPath,
    objects,
    inspectPackageDir,
    placePackageDir,
    inspectRobot,
    placeRobot,
    interruptAfterObject = null,
    interruptTiming = null,
    transport = 'local',
  } = options;

  // ── 1. Open store ──────────────────────────────────────────────────────────
  const store = openStore(dbPath);

  // ── 2. Create mission and object records ───────────────────────────────────
  const mission = createMission(missionId, goalRevision);

  for (const { objectId, massG } of objects) {
    const rec = {
      objectId,
      color: null,
      binChoice: null,
      massG,
      status: 'in-tray',
      owner: null,
      claimGeneration: 0,
    };
    addObject(mission, rec);
    upsertObject(store, { objectId, missionId, goalRevision, massG });
  }

  // ── 3. Create worker sessions ──────────────────────────────────────────────
  const { packageJsonPath: inspPkgPath, packageRoot: inspPkgRoot } = resolvePackagePaths(inspectPackageDir);
  const { packageJsonPath: plcPkgPath,  packageRoot: plcPkgRoot  } = resolvePackagePaths(placePackageDir);

  // Load package metadata once to populate worker session fields.
  const inspPkg = loadPackage(inspPkgPath);
  const plcPkg  = loadPackage(plcPkgPath);

  const inspectWorkerId = `worker-inspect-${missionId}`;
  const placeWorkerId   = `worker-place-${missionId}`;

  // The artifactDigest comes from the first matching artifact (linux/x86-64).
  function firstArtifactDigest(pkg) {
    return pkg.artifacts[0]?.digest ?? 'sha256:' + '0'.repeat(64);
  }

  const inspectWorker = createWorkerSession({
    workerId:        inspectWorkerId,
    role:            'inspect',
    robot:           inspectRobot,
    packageId:       inspPkg.id,
    packageVersion:  inspPkg.version,
    artifactDigest:  firstArtifactDigest(inspPkg),
    transport,
    missionId,
  });
  addWorker(mission, inspectWorker);

  const placeWorker = createWorkerSession({
    workerId:        placeWorkerId,
    role:            'place',
    robot:           placeRobot,
    packageId:       plcPkg.id,
    packageVersion:  plcPkg.version,
    artifactDigest:  firstArtifactDigest(plcPkg),
    transport,
    missionId,
  });
  addWorker(mission, placeWorker);

  // ── 4–5. Process each object ───────────────────────────────────────────────
  let dispatchCount = 0;
  let receiptCount  = 0;
  let interrupted   = null;
  let checkpointId  = null;

  for (const { objectId, massG } of objects) {
    // ── 4a. Observe (Inspect binary — launched fresh per object) ─────────────
    const inspSocketPath = makeSocketPath(`inspect-${objectId}`);
    const inspHandle = launch({
      packageJsonPath: inspPkgPath,
      packageRoot:     inspPkgRoot,
      os:              'linux',
      arch:            'x86-64',
      socketPath:      inspSocketPath,
      workerId:        inspectWorkerId,
      missionId,
    });

    await waitForSocket(inspSocketPath);

    const observeRequest = exchangeEnvelope(inspectWorker, {
      type:      'observe',
      objectId,
      missionId,
      workerId:  inspectWorkerId,
    });

    const observation = await sendObserveRequest(inspSocketPath, observeRequest);

    // Wait for inspect to exit cleanly.
    await inspHandle.waitForExit();

    // Record observation on the in-memory ObjectRecord.
    const objRec = findObject(mission, objectId);
    missionRecordObservation(objRec, observation, inspectWorker);

    // Record observation in the store.
    storeRecordObservation(store, {
      objectId,
      missionId,
      color:         observation.color         ?? null,
      binChoice:     observation.binChoice      ?? null,
      frameRevision: observation.frameRevision  ?? null,
      observedAt:    observation.observedAt     ?? new Date().toISOString(),
      workerId:      inspectWorkerId,
      robotId:       inspectRobot.robotId,
      packageId:     inspPkg.id,
      transport,
      rawJson:       JSON.stringify(observation),
    });

    // ── 4b. Assign object to place worker ────────────────────────────────────
    assignObject(mission, objectId, placeWorkerId);
    // objRec.claimGeneration is now incremented by assignObject.
    const currentGen = objRec.claimGeneration; // new generation (store still holds currentGen - 1)

    // ── 4c. Record placement dispatch in the store ───────────────────────────
    const operationKey = generateOperationKey(missionId, objectId, goalRevision, currentGen);
    const destination  = observation.binChoice ?? 'unknown-bin';
    const dispatchedAt = new Date().toISOString();

    // Sync claim into the store.  claimObject requires the new generation to be
    // exactly current + 1; assignObject already incremented objRec.claimGeneration,
    // so currentGen is the new value and currentGen - 1 is what the store still holds.
    claimObject(store, {
      objectId,
      missionId,
      workerId:        placeWorkerId,
      robotId:         placeRobot.robotId,
      claimGeneration: currentGen, // new generation = current store value + 1
      operationKey,
    });

    recordPlacement(store, {
      objectId,
      missionId,
      destination,
      workerId:        placeWorkerId,
      robotId:         placeRobot.robotId,
      claimGeneration: currentGen,
      operationKey,
      dispatchedAt,
      transport,
    });

    // ── 4d. Send place request (Place binary — launched fresh per placement) ──
    const plcSocketPath = makeSocketPath(`place-${objectId}`);
    const plcHandle = launch({
      packageJsonPath: plcPkgPath,
      packageRoot:     plcPkgRoot,
      os:              'linux',
      arch:            'x86-64',
      socketPath:      plcSocketPath,
      workerId:        placeWorkerId,
      missionId,
    });

    await waitForSocket(plcSocketPath);

    const placeRequest = exchangeEnvelope(placeWorker, {
      type:            'place',
      objectId,
      destination,
      missionId,
      workerId:        placeWorkerId,
      claimGeneration: currentGen,
      operationKey,
      massG,
      maxMassG:        placeRobot.maxMassG,
    });

    const placeResponse = await sendPlaceRequest(plcSocketPath, placeRequest);
    dispatchCount += 1;

    // ── 4e. Interrupt branch ──────────────────────────────────────────────────
    if (interruptAfterObject === objectId) {
      plcHandle.kill();
      await plcHandle.waitForExit();

      if (interruptTiming === 'pre-commit') {
        // Do NOT write receipt; mark object pending.
        objRec.status = 'pending';
        const snap = buildSnapshot(mission, store, missionId, objects);
        checkpointId = saveCheckpoint(store, missionId, snap);
        interrupted = objectId;
        break;

      } else if (interruptTiming === 'post-commit') {
        // Write receipt first, then treat as interrupted.
        if (placeResponse.type === 'receipt') {
          recordReceipt(store, buildReceiptRecord(placeResponse, missionId, objectId, destination,
            placeWorkerId, placeRobot.robotId, currentGen, operationKey, plcPkg.id, transport));
          receiptCount += 1;
        }
        completeObject(mission, objectId, currentGen);
        const snap = buildSnapshot(mission, store, missionId, objects);
        checkpointId = saveCheckpoint(store, missionId, snap);
        interrupted = objectId;
        break;
      }
    }

    // ── 4f. Normal path: write receipt and complete ───────────────────────────
    await plcHandle.waitForExit();

    if (placeResponse.type === 'receipt') {
      recordReceipt(store, buildReceiptRecord(placeResponse, missionId, objectId, destination,
        placeWorkerId, placeRobot.robotId, currentGen, operationKey, plcPkg.id, transport));
      receiptCount += 1;
      completeObject(mission, objectId, currentGen);
    }
    // If 'refused', object stays 'pending'.
  }

  // ── 6. Close store and collect results ────────────────────────────────────
  const objectStatuses = new Map();
  for (const { objectId } of objects) {
    const rec = findObject(mission, objectId);
    objectStatuses.set(objectId, rec.status);
  }

  const completed = [];
  for (const [oid, status] of objectStatuses) {
    if (status === 'placed') completed.push(oid);
  }

  closeStore(store);

  return {
    missionId,
    completed,
    interrupted,
    interruptTiming,
    checkpointId,
    objectStatuses,
    dispatchCount,
    receiptCount,
  };
}

// ── buildReceiptRecord ────────────────────────────────────────────────────────

/**
 * Build the receipt argument object for recordReceipt() from a raw place
 * response.
 */
function buildReceiptRecord(placeResponse, missionId, objectId, destination,
  workerId, robotId, claimGeneration, operationKey, packageId, transport) {
  return {
    objectId,
    missionId,
    destination,
    workerId,
    robotId,
    claimGeneration,
    operationKey,
    committedAt: placeResponse.committedAt ?? new Date().toISOString(),
    packageId,
    transport,
    rawJson: JSON.stringify(placeResponse),
  };
}

// ── buildSnapshot ─────────────────────────────────────────────────────────────

/**
 * Build the checkpoint snapshot — a compact record of mission state at the
 * point of interruption.
 */
function buildSnapshot(mission, store, missionId, objects) {
  const objectSnapshots = objects.map(({ objectId }) => {
    const rec = findObject(mission, objectId);
    const row = getObjectRow(store, objectId, missionId);
    return {
      objectId,
      status:          rec.status,
      owner:           rec.owner,
      claimGeneration: rec.claimGeneration,
      color:           rec.color,
      binChoice:       rec.binChoice,
      massG:           rec.massG,
      operationKey:    row?.operationKey ?? null,
    };
  });
  return {
    missionId,
    goalRevision:  mission.goalRevision,
    snapshotAt:    new Date().toISOString(),
    objectSnapshots,
    workerIds:     mission.workers.map(w => w.workerId),
  };
}
