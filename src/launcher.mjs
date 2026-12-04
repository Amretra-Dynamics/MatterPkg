// launcher.mjs — host launcher for digest-pinned native worker processes.
//
// Each worker is modelled as a robot-local process that binds its own Unix
// socket.  The Inspect robot and the Place robot are independent: they receive
// their own socketPath, write their own state, and are never co-located on the
// same socket.
//
// No external dependencies — uses Node.js built-ins only.
//
// SPDX-License-Identifier: Apache-2.0

import { readFileSync, mkdtempSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseNativePackage, selectArtifact, verifyArtifact, verifyIdentity } from './native.mjs';

// ── loadPackage ──────────────────────────────────────────────────────────────

/**
 * Read the JSON file at packageJsonPath, parse it, validate it against the
 * NativePackage schema, and return the validated package object.
 *
 * @param {string} packageJsonPath - Absolute or relative path to the manifest
 * @returns {import('./native.mjs').NativePackage}
 */
export function loadPackage(packageJsonPath) {
  const raw = readFileSync(packageJsonPath, 'utf8');
  const json = JSON.parse(raw);
  return parseNativePackage(json);
}

// ── verifyPackageArtifact ────────────────────────────────────────────────────

/**
 * Locate and verify the binary for a given os/arch.
 *
 * @param {import('./native.mjs').NativePackage} pkg
 * @param {string} os
 * @param {string} arch
 * @param {string} packageRoot - Directory that contains artifact.path
 * @returns {{ artifact: import('./native.mjs').NativeArtifact, buffer: Buffer }}
 * @throws {Error} when no matching artifact, the binary is absent, or digest mismatches
 */
export function verifyPackageArtifact(pkg, os, arch, packageRoot) {
  const identity = verifyIdentity(pkg);
  if (!identity.ok) {
    throw new Error(
      `Identity digest mismatch for ${pkg.id}: pinned ${identity.expected}, manifest hashes to ${identity.actual}`
    );
  }
  const artifact = selectArtifact(pkg, os, arch);
  if (!artifact) {
    throw new Error(`No artifact for ${os}/${arch} in package ${pkg.id}`);
  }

  const binaryPath = path.join(packageRoot, artifact.path);
  if (!existsSync(binaryPath)) {
    throw new Error(`Binary not found: ${binaryPath}`);
  }

  const buffer = readFileSync(binaryPath);
  const result = verifyArtifact(artifact, buffer);
  if (!result.ok) {
    throw new Error(
      `Digest mismatch for ${pkg.id}: expected ${result.expected}, got ${result.actual}`
    );
  }

  return { artifact, buffer };
}

// ── WorkerHandle ─────────────────────────────────────────────────────────────

/**
 * @typedef {Object} LaunchOptions
 * @property {string} packageJsonPath
 * @property {string} packageRoot
 * @property {string} os
 * @property {string} arch
 * @property {string} socketPath    - Unique socket path for this worker
 * @property {string} workerId
 * @property {string} missionId
 * @property {Object} [env]         - Additional env vars for the child process
 */

/**
 * @typedef {Object} WorkerHandle
 * @property {number}       pid
 * @property {string}       workerId
 * @property {string}       missionId
 * @property {string}       packageId
 * @property {string}       packageVersion
 * @property {string}       artifactDigest
 * @property {string}       socketPath
 * @property {import('node:child_process').ChildProcess} process
 * @property {() => void}   kill
 * @property {() => Promise<number>} waitForExit
 */

// ── launch ───────────────────────────────────────────────────────────────────

/**
 * Load, verify, and spawn a native worker process.
 *
 * The binary is copied to a temp directory under a fresh directory under the system temp dir
 * before execution so alternate builds can be tested without touching the
 * source tree.  The socket path argument overrides the manifest's
 * ipc.socketPath so each robot-local worker has its own binding.
 *
 * @param {LaunchOptions} options
 * @returns {WorkerHandle}
 */
export function launch(options) {
  const {
    packageJsonPath,
    packageRoot,
    os,
    arch,
    socketPath,
    workerId,
    missionId,
    env = {},
  } = options;

  // 1. Load and verify — throws before any process starts on failure.
  const pkg = loadPackage(packageJsonPath);
  const { artifact, buffer } = verifyPackageArtifact(pkg, os, arch, packageRoot);

  // 2. Write binary to a private, per-launch temp directory and make it executable.
  const tmpDir = mkdtempSync(path.join(tmpdir(), `matterpkg-${workerId.replace(/[^A-Za-z0-9_.-]/g, '_')}-`));
  const binaryName = path.basename(artifact.path);
  const tmpBinaryPath = path.join(tmpDir, binaryName);
  writeFileSync(tmpBinaryPath, buffer);
  chmodSync(tmpBinaryPath, 0o755);

  // 3. Spawn the worker; socket path is passed as the first positional argument
  //    so this robot-local process binds its own socket independently.
  const child = spawn(tmpBinaryPath, [socketPath], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // Track exit state so waitForExit() resolves correctly even when called
  // after the child has already exited.
  let _exitCode = null;
  let _exited = false;
  const _waiters = [];

  child.on('close', (code) => {
    _exitCode = code ?? 0;
    _exited = true;
    for (const resolve of _waiters) resolve(_exitCode);
    _waiters.length = 0;
  });

  // 4. Build and return the WorkerHandle.
  return {
    pid: child.pid,
    workerId,
    missionId,
    packageId: pkg.id,
    packageVersion: pkg.version,
    artifactDigest: artifact.digest,
    socketPath,
    process: child,

    kill() {
      // Guard against ESRCH if the process has already exited.
      try {
        child.kill('SIGTERM');
      } catch (_) {
        // Process already gone — nothing to do.
      }
    },

    waitForExit() {
      if (_exited) return Promise.resolve(_exitCode);
      return new Promise((resolve) => _waiters.push(resolve));
    },
  };
}
