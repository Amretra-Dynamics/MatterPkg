#!/usr/bin/env node
// pin-package.mjs — recompute artifact digests and the identity digest of native packages.
// Usage: node scripts/pin-package.mjs packages/place [packages/inspect ...]
// SPDX-License-Identifier: Apache-2.0
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { identityDigest } from '../src/native.mjs';

for (const dir of process.argv.slice(2)) {
  const file = path.join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  for (const a of pkg.artifacts) {
    a.digest = 'sha256:' + createHash('sha256').update(readFileSync(path.join(dir, a.path))).digest('hex');
  }
  if (pkg.admission) pkg.identityDigest = identityDigest(pkg);
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
  console.log(`${pkg.id}: ${pkg.artifacts.map(a => a.digest).join(' ')}${pkg.identityDigest ? ` identity ${pkg.identityDigest}` : ''}`);
}
