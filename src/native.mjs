// native.mjs — schema, validation and digest verification for compiled native packages.
// No side effects in module scope; pure functions only.
import { createHash } from 'node:crypto';

/**
 * @typedef {Object} NativeArtifact
 * @property {string} os      - Target operating system, e.g. "linux"
 * @property {string} arch    - CPU architecture, e.g. "x86-64"
 * @property {string} path    - Path to the binary relative to the package root
 * @property {string} digest  - "sha256:<64 lowercase hex chars>"
 */

/**
 * @typedef {Object} NativeIpc
 * @property {string} transport        - "unix-socket"
 * @property {string} socketPath       - Abstract or file socket path
 * @property {string} protocolVersion  - Semver string
 */

/**
 * @typedef {Object} NativePackage
 * @property {string}          id        - Package identifier
 * @property {string}          version   - Semver string
 * @property {string}          role      - "inspect" | "place" | "supervisor"
 * @property {NativeArtifact[]} artifacts - One entry per supported platform
 * @property {NativeIpc}       ipc       - IPC transport configuration
 * @property {Object}          [manifest] - Optional author-declared metadata
 */

const ROLES = new Set(['inspect', 'place', 'supervisor']);
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const token = value =>
  typeof value === 'string' && value.length > 0 && value.length <= 180 && value.trim() === value;

const record = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function require_token(value, label) {
  if (!token(value)) throw new TypeError(`${label} must be a nonempty bounded string.`);
  return value;
}

function require_semver(value, label) {
  if (!token(value) || !VERSION_RE.test(value)) {
    throw new TypeError(`${label} must be a semver string (major.minor.patch).`);
  }
  return value;
}

function require_record(value, label) {
  if (!record(value)) throw new TypeError(`${label} must be an object.`);
  return value;
}

function parseArtifact(value, index) {
  const label = `artifacts[${index}]`;
  require_record(value, label);
  require_token(value.os, `${label}.os`);
  require_token(value.arch, `${label}.arch`);
  require_token(value.path, `${label}.path`);
  if (!token(value.digest) || !DIGEST_RE.test(value.digest)) {
    throw new TypeError(`${label}.digest must be "sha256:" followed by 64 lowercase hex characters.`);
  }
  return value;
}

function parseIpc(value) {
  require_record(value, 'ipc');
  if (value.transport !== 'unix-socket') {
    throw new TypeError('ipc.transport must be "unix-socket".');
  }
  require_token(value.socketPath, 'ipc.socketPath');
  require_semver(value.protocolVersion, 'ipc.protocolVersion');
  return value;
}

function parseAdmission(value) {
  require_record(value, 'admission');
  const range = require_record(value.massRangeG, 'admission.massRangeG');
  const { min, max } = range;
  if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) {
    throw new TypeError('admission.massRangeG must have finite 0 <= min <= max.');
  }
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools) || value.tools.length === 0 || !value.tools.every(token)) {
      throw new TypeError('admission.tools must be a nonempty array of tool identifiers.');
    }
  }
  return value;
}

/** Deterministic JSON with sorted object keys. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Digest that binds a package's identity, artifact digests and declared
 * admission limits. Changing the mass range or the tool list changes it.
 *
 * @param {NativePackage} pkg
 * @returns {string} "sha256:<hex>"
 */
export function identityDigest(pkg) {
  const subject = {
    id: pkg.id,
    version: pkg.version,
    role: pkg.role,
    artifacts: pkg.artifacts.map(a => ({ os: a.os, arch: a.arch, path: a.path, digest: a.digest })),
    admission: pkg.admission ?? null,
  };
  return 'sha256:' + createHash('sha256').update(canonicalJson(subject)).digest('hex');
}

/**
 * Check the pinned identityDigest against the manifest contents.
 * Packages without an identityDigest pass (nothing is bound).
 *
 * @param {NativePackage} pkg
 * @returns {{ ok: true } | { ok: false, expected: string, actual: string }}
 */
export function verifyIdentity(pkg) {
  if (pkg.identityDigest === undefined) return { ok: true };
  const actual = identityDigest(pkg);
  return actual === pkg.identityDigest ? { ok: true } : { ok: false, expected: pkg.identityDigest, actual };
}

/**
 * Validate a parsed JSON object against the NativePackage schema.
 * Throws TypeError with a descriptive message on any violation.
 * Returns the validated object (identity, not a copy).
 *
 * @param {unknown} json - Parsed JSON object (not a string)
 * @returns {NativePackage}
 */
export function parseNativePackage(json) {
  require_record(json, 'NativePackage');
  require_token(json.id, 'id');
  require_semver(json.version, 'version');
  if (!ROLES.has(json.role)) {
    throw new TypeError('role must be "inspect", "place", or "supervisor".');
  }
  if (!Array.isArray(json.artifacts) || json.artifacts.length === 0) {
    throw new TypeError('artifacts must be a nonempty array.');
  }
  for (let i = 0; i < json.artifacts.length; i++) {
    parseArtifact(json.artifacts[i], i);
  }
  parseIpc(json.ipc);
  if (json.admission !== undefined) {
    parseAdmission(json.admission);
    if (!token(json.identityDigest) || !DIGEST_RE.test(json.identityDigest)) {
      throw new TypeError('identityDigest is required when admission is declared.');
    }
  } else if (json.identityDigest !== undefined &&
             (!token(json.identityDigest) || !DIGEST_RE.test(json.identityDigest))) {
    throw new TypeError('identityDigest must be "sha256:" followed by 64 lowercase hex characters.');
  }
  if (json.manifest !== undefined) {
    require_record(json.manifest, 'manifest');
  }
  return json;
}

/**
 * Verify a binary buffer against an artifact's declared digest.
 *
 * @param {NativeArtifact} artifact
 * @param {Buffer|Uint8Array} binaryBuffer
 * @returns {{ ok: true } | { ok: false, expected: string, actual: string }}
 */
export function verifyArtifact(artifact, binaryBuffer) {
  const hex = createHash('sha256').update(binaryBuffer).digest('hex');
  const actual = 'sha256:' + hex;
  if (actual === artifact.digest) {
    return { ok: true };
  }
  return { ok: false, expected: artifact.digest, actual };
}

/**
 * Return the first artifact matching both os and arch, or null if none match.
 *
 * @param {NativePackage} nativePackage
 * @param {string} os
 * @param {string} arch
 * @returns {NativeArtifact|null}
 */
export function selectArtifact(nativePackage, os, arch) {
  for (const artifact of nativePackage.artifacts) {
    if (artifact.os === os && artifact.arch === arch) return artifact;
  }
  return null;
}
