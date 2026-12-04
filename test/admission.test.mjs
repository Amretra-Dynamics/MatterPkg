// admission.test.mjs — mass admission and the digest binding of declared limits (task 4.5).
// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { admitPlacement } from '../src/admission.mjs';
import { loadPackage, verifyPackageArtifact } from '../src/launcher.mjs';
import { identityDigest, verifyIdentity } from '../src/native.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const placePkg = () => JSON.parse(readFileSync(path.join(root, 'packages/place/package.json'), 'utf8'));
const GRIPPER = { robotId: 'bench-gripper', maxMassG: 250, toolId: 'parallel-gripper' };
const TABLE = { robotId: 'slide-table', maxMassG: 120, toolId: 'slide-plate' };

test('100 g is admitted by both robots; 137 g is admitted by the 250 g robot and declined by the 120 g robot', () => {
  const pkg = placePkg();
  assert.equal(admitPlacement({ pkg, robot: TABLE, massG: 100 }).ok, true);
  assert.equal(admitPlacement({ pkg, robot: GRIPPER, massG: 137 }).ok, true);
  const declined = admitPlacement({ pkg, robot: TABLE, massG: 137 });
  assert.equal(declined.ok, false);
  assert.equal(declined.reason, 'mass_exceeds_robot_limit');
  assert.equal(declined.massG, 137);
  assert.equal(declined.limitG, 120);
});

test('137 g lies inside the package range, so the package is not what declines it', () => {
  const range = placePkg().admission.massRangeG;
  assert.ok(100 >= range.min && 137 <= range.max);
});

test('a load outside the package range, an unmeasured load and an unlisted tool are all declined', () => {
  const pkg = placePkg();
  assert.equal(admitPlacement({ pkg, robot: GRIPPER, massG: 400 }).reason, 'mass_outside_package_range');
  assert.equal(admitPlacement({ pkg, robot: GRIPPER, massG: null }).reason, 'mass_not_measured');
  assert.equal(admitPlacement({ pkg, robot: GRIPPER, massG: NaN }).reason, 'mass_not_measured');
  assert.equal(admitPlacement({ pkg, robot: { ...GRIPPER, toolId: 'suction-cup' }, massG: 100 }).reason, 'tool_not_admitted');
});

test('the shipped manifest binds its declared range to the pinned identity digest', () => {
  const pkg = placePkg();
  assert.equal(verifyIdentity(pkg).ok, true);
  assert.equal(identityDigest(pkg), pkg.identityDigest);
});

test('widening the declared mass range changes the digest and the launcher rejects the package', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pkg-'));
  cpSync(path.join(root, 'packages/place'), dir, { recursive: true });
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  pkg.admission.massRangeG.max = 5000;
  assert.notEqual(identityDigest(pkg), pkg.identityDigest);
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  assert.throws(() => verifyPackageArtifact(loadPackage(path.join(dir, 'package.json')), 'linux', 'x86-64', dir),
    /Identity digest mismatch/);
});
