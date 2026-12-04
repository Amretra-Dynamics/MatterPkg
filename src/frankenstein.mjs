// frankenstein.mjs — the recovery decision a backup robot makes after a lost reply.
//
// `decideRecovery` is a pure function over evidence the backup collected on its
// own side. It never talks to a peer, the package store or the console; the
// robot runtime (robot.mjs) gathers the evidence and performs the effects.
//
// Rules (first match wins):
//   1. No observation, or one that is stale / from the future   → unknown, observe again
//   2. Block seen at the intended destination                    → zero commands
//      (a local receipt that names another destination contradicts it → unknown)
//   3. Block seen somewhere else                                 → unknown, contradictory
//   4. Block seen at source:
//        local receipt claims it was placed                      → unknown, contradictory
//        local admission fails (mass, tool, package)             → refused, zero commands
//        old authority not yet excluded                          → needs-fence (no command yet)
//        device reports the original effect already committed    → zero commands
//        newer owner already holds the object                    → unknown
//        device offers no fence                                  → unknown, old authority unsettled
//        fenced                                                  → exactly one backup command
//
// A lost heartbeat or reply never counts as exclusion of the old command.
//
// SPDX-License-Identifier: Apache-2.0

/** Maximum age of an observation that may support a decision. */
export const FRESH_OBSERVATION_MAX_AGE_MS = 30_000;

/**
 * @param {object|null} obs
 * @param {number} [now]
 * @param {number} [maxAgeMs]
 * @returns {boolean} true when the observation is current (not stale, not future-dated)
 */
export function isFreshObservation(obs, now = Date.now(), maxAgeMs = FRESH_OBSERVATION_MAX_AGE_MS) {
  if (!obs) return false;
  const t = new Date(obs.observedAt).getTime();
  if (!Number.isFinite(t)) return false;
  const age = now - t;
  return age >= -1_000 && age <= maxAgeMs;
}

/**
 * @typedef {Object} RecoveryEvidence
 * @property {string} objectId
 * @property {string} missionId
 * @property {{ location: string, observedAt: string, binChoice?: string }|null} observation
 * @property {string} sourceLocation
 * @property {{ destination: string }|null} [receipt]   local receipt from the original, when delivered
 * @property {{ ok: boolean, reason?: string, massG?: number|null, limitG?: number|null }|null} [admission]
 * @property {null|{ status: 'fenced'|'effect-already-committed'|'generation-superseded'|'unavailable',
 *                   reason?: string }} [fence]
 * @property {number} [now]
 * @property {number} [maxAgeMs]
 */

/**
 * @typedef {Object} RecoveryDecision
 * @property {'zero-dispatch'|'backup'|'needs-fence'|'refused'|'unknown'} decision
 * @property {string}   reason
 * @property {number}   backupDispatches
 * @property {string[]} [missingEvidence]
 * @property {object}   [unresolved]
 * @property {object}   [observationRequest]
 */

const zero = (decision, reason, extra = {}) => ({ decision, reason, backupDispatches: 0, ...extra });

function unknown(objectId, missionId, reason, missing) {
  const unresolved = describeUnresolved(objectId, missing);
  return zero('unknown', reason, {
    missingEvidence: missing,
    unresolved,
    observationRequest: unresolved.observationRequested ? requestObservation(objectId, missionId, reason) : undefined,
  });
}

/**
 * @param {RecoveryEvidence} ev
 * @returns {RecoveryDecision}
 */
export function decideRecovery(ev) {
  const { objectId, missionId, observation, sourceLocation, receipt = null, admission = null, fence = null,
          now = Date.now(), maxAgeMs = FRESH_OBSERVATION_MAX_AGE_MS } = ev;

  if (!observation) return unknown(objectId, missionId, 'no-observation', ['fresh-source-observation']);
  if (!isFreshObservation(observation, now, maxAgeMs)) {
    return unknown(objectId, missionId, 'stale-observation', ['fresh-source-observation']);
  }

  const seenAt = observation.location;
  const intended = observation.binChoice ?? null;

  if (intended && seenAt === intended) {
    if (receipt && receipt.destination !== seenAt) {
      return unknown(objectId, missionId, 'contradictory-evidence', ['consistent-object-status']);
    }
    return zero('zero-dispatch', 'destination-observed');
  }
  if (seenAt !== sourceLocation) {
    return unknown(objectId, missionId, 'contradictory-location', ['consistent-object-status']);
  }

  // At source from here on.
  if (receipt) return unknown(objectId, missionId, 'contradictory-evidence', ['consistent-object-status']);
  if (!admission) return unknown(objectId, missionId, 'admission-not-evaluated', ['local-admission']);
  if (!admission.ok) {
    return zero('refused', admission.reason, { admission });
  }
  if (!fence) return zero('needs-fence', 'old-authority-not-yet-excluded');

  switch (fence.status) {
    case 'effect-already-committed':
      return zero('zero-dispatch', 'effect-committed-before-fence');
    case 'generation-superseded':
      return unknown(objectId, missionId, 'generation-superseded', ['stable-ownership-state']);
    case 'unavailable':
      return unknown(objectId, missionId, 'old-authority-unsettled', ['old-authority-exclusion']);
    case 'fenced':
      return { decision: 'backup', reason: 'source-confirmed-and-old-authority-excluded', backupDispatches: 1 };
    default:
      return unknown(objectId, missionId, 'old-authority-unsettled', ['old-authority-exclusion']);
  }
}

// ── describeUnresolved ────────────────────────────────────────────────────────

const NEXT_STEP_MAP = {
  'fresh-source-observation': 'Request a new inspection of the block',
  'fresh-destination-observation': 'Request a new inspection of the destination bin',
  'consistent-object-status': 'Resolve contradictory evidence before retrying',
  'stable-ownership-state': 'Wait for ownership to stabilise before retrying',
  'old-authority-exclusion': 'Wait until the device confirms the original command can no longer take effect',
  'local-admission': 'Evaluate this robot\'s own admission before acting',
};

/**
 * Human-readable descriptor for a step left unresolved.
 * @param {string} objectId
 * @param {string[]} missingEvidence
 */
export function describeUnresolved(objectId, missingEvidence) {
  return {
    objectId,
    status: 'unresolved',
    observationRequested: missingEvidence.some(t => t.endsWith('-observation')),
    missingEvidence,
    nextSteps: missingEvidence.map(t => NEXT_STEP_MAP[t] ?? `Resolve missing evidence: ${t}`),
  };
}

/**
 * Build an observation request message. It sends nothing; the runtime records
 * and delivers it.
 * @returns {{ type: 'observe-request', objectId: string, missionId: string, reason: string, requestedAt: string }}
 */
export function requestObservation(objectId, missionId, reason) {
  return { type: 'observe-request', objectId, missionId, reason, requestedAt: new Date().toISOString() };
}
