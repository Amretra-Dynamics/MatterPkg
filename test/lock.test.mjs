import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolvePackage } from '../src/matterpkg.mjs';
import { createFixtureLock, verifyFixtureLock } from '../src/lock.mjs';

const catalog = JSON.parse(await readFile(new URL('../fixtures/catalog.json', import.meta.url), 'utf8'));
const [pkg] = catalog.packages;
const [profile] = catalog.profiles;
async function makeLock(workcell = profile, scene = catalog.scene) {
  return createFixtureLock(pkg, workcell, scene, resolvePackage(pkg,workcell));
}
test('fixture lock survives key reordering and detects changed scene or bindings', async () => {
  const expected = await makeLock();
  const reordered = Object.fromEntries(Object.entries(profile).reverse());
  assert.deepEqual(await makeLock(reordered),expected);
  assert.equal(verifyFixtureLock(JSON.parse(JSON.stringify(expected)),expected),true);
  const changed = structuredClone(catalog.scene);
  changed.objects[0].color = 'blue';
  assert.equal(verifyFixtureLock(await makeLock(profile,changed),expected),false);
  assert.equal(verifyFixtureLock({...expected, bindings: {}},expected),false);
});
test('cannot produce an executable fixture lock for a blocked configuration', async () => {
  const unknown = structuredClone(profile);
  unknown.limit.verified = false;
  await assert.rejects(makeLock(unknown),/eligible fixture/);
});
