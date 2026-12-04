import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolvePackage } from '../src/matterpkg.mjs';

const labels = ['eligible', 'incompatible', 'unknown'];
const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));

export async function loadInputs() {
  const [catalog, cases] = await Promise.all([
    readJson('../fixtures/catalog.json'),
    readJson('../fixtures/compatibility-cases.json'),
  ]);
  return { catalog, cases };
}

function compareVersion(left, right) {
  const release = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  if (!release.test(left) || !release.test(right)) {
    throw new Error('The comparison fixture requires three-component numeric release versions.');
  }
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

// Baseline reads the same profile and counts the installed tool's mass. Its scope
// is static declarations, so it cannot decide whether evidence applies to a tool.
function declaredCompatibility(pkg, profile) {
  for (const [name, range] of Object.entries(pkg.software)) {
    const installed = profile.software[name];
    if (!installed || compareVersion(installed, range.min) < 0 ||
        compareVersion(installed, range.before) >= 0) return 'incompatible';
  }
  if (pkg.requires.some((name) => !profile.providers[name])) return 'incompatible';
  if (pkg.maxItemG === undefined) return 'eligible';
  const ceiling = profile.limit?.maxTotalG;
  const mass = profile.tool?.massG;
  if (![mass, ceiling].every((value) => Number.isFinite(value) && value >= 0)) return 'unknown';
  return pkg.maxItemG + mass > ceiling ? 'incompatible' : 'eligible';
}

function changeProfile(profile, edits = []) {
  const candidate = structuredClone(profile);
  for (const edit of edits) {
    const { path } = edit;
    if (path.length !== 2 ||
        !['software', 'providers', 'tool', 'limit'].includes(path[0]) ||
        !Object.hasOwn(candidate[path[0]], path[1])) throw new Error('Unknown comparison fixture path');
    if (edit.delete === true) delete candidate[path[0]][path[1]];
    else candidate[path[0]][path[1]] = edit.value;
  }
  return candidate;
}

function verdict(result) {
  if (result.status === 'ready') return 'eligible';
  if (result.checks.some(({ status }) => status === 'missing' || status === 'incompatible')) {
    return 'incompatible';
  }
  if (result.checks.some(({ status }) => status === 'unverified')) return 'unknown';
  throw new Error('Resolver returned an unexpected blocked result');
}

function summarize(rows, method) {
  const matrix = Object.fromEntries(labels.map((label) => [
    label, Object.fromEntries(labels.map((prediction) => [prediction, 0])),
  ]));
  for (const row of rows) matrix[row.expected][row[method]] += 1;
  const correct = labels.reduce((sum, label) => sum + matrix[label][label], 0);
  return {
    correct, total: rows.length, matrix,
    falseApprovalsOnKnownIncompatible: matrix.incompatible.eligible,
    falseRefusalsOnKnownEligible: matrix.eligible.incompatible,
    approvalsOnUnknown: matrix.unknown.eligible,
    unknownOnKnown: matrix.eligible.unknown + matrix.incompatible.unknown,
  };
}

export function evaluate({ catalog, cases }) {
  const rows = cases.map((scenario) => {
    const pkg = catalog.packages.find(({ id }) => id === scenario.packageId);
    const base = catalog.profiles.find(({ id }) => id === scenario.profileId);
    if (!base || !pkg || !labels.includes(scenario.expected)) throw new Error('Invalid comparison fixture');
    const profile = changeProfile(base, scenario.profileEdits);
    const resolution = resolvePackage(pkg, profile);
    return {
      id: scenario.id,
      expected: scenario.expected,
      baseline: declaredCompatibility(pkg, profile),
      resolver: verdict(resolution),
      diagnostics: resolution.checks.filter(({ status }) => status !== 'pass').map(({ id, status }) => ({ id, status })),
    };
  });
  return {
    scope: 'Internally authored synthetic regression fixtures; no hardware, independent lab or held-out benchmark.',
    baselineDefinition: 'Numeric software range, required provider presence, and combined declared tool/workpiece mass versus ceiling; missing numerical values return unknown. Evidence origin and installed-tool binding are unchecked.',
    baseline: summarize(rows, 'baseline'),
    resolver: summarize(rows, 'resolver'),
    cases: rows,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(JSON.stringify(evaluate(await loadInputs()), null, 2) + '\n');
}
