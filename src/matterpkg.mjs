// MatterPkg's reference resolver performs declared checks and runs local fixture worlds.
// It never connects to or commands a robot. User-supplied claims are not authenticated.
const modes = new Set(['fixture', 'controller-simulated', 'hardware-observed']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const token = value => typeof value === 'string' && value.length > 0 && value.length <= 180 && value.trim() === value;
const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const own = (obj, field) => Object.hasOwn(obj, field);
const objectFrom = entries => Object.fromEntries(entries);
const sortedKeys = obj => Object.keys(obj).sort();

function dictionary(value, label) {
  if (!record(value)) throw new TypeError(`${label} must be an object.`);
  return value;
}

function identifier(value, label) {
  if (!token(value)) throw new TypeError(`${label} must be a nonempty bounded string.`);
  return value;
}

function versionParts(value) {
  if (!token(value) || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    throw new TypeError('Versions must use major.minor.patch with nonnegative integers.');
  }
  const parts = value.split('.').map(Number);
  if (!parts.every(Number.isSafeInteger)) throw new RangeError('Version component out of range.');
  return parts;
}

function compareVersion(left, right) {
  const a = versionParts(left), b = versionParts(right);
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return Math.sign(a[index] - b[index]);
  }
  return 0;
}

function stepRequirements(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 64) {
    throw new TypeError('recipe.steps must have between 1 and 64 operations.');
  }
  const needs = new Set();
  let hasReading = false;
  for (const step of steps) {
    dictionary(step, 'recipe step');
    switch (step.op) {
      case 'read':
        enforceFields(step, ['op', 'field'], 'read operation');
        identifier(step.field, 'read.field');
        if (['__proto__', 'constructor', 'prototype'].includes(step.field)) {
          throw new TypeError('Unsupported read field.');
        }
        needs.add('read-' + step.field);
        hasReading = true;
        break;
      case 'route':
        enforceFields(step, ['op', 'by'], 'route operation');
        if (!hasReading) throw new TypeError('route requires a preceding read.');
        dictionary(step.by, 'route.by');
        if (!Object.keys(step.by).length || !Object.entries(step.by).every(
          ([key, dest]) => token(key) && token(dest))) throw new TypeError('route.by needs named destinations.');
        needs.add('transfer-block');
        break;
      case 'move':
        enforceFields(step, ['op', 'to'], 'move operation');
        identifier(step.to, 'move.to');
        needs.add('transfer-block');
        break;
      case 'count':
        enforceFields(step, ['op'], 'count operation');
        if (!hasReading) throw new TypeError('count requires a preceding read.');
        break;
      default:
        throw new TypeError(`Unsupported operation: ${String(step.op)}.`);
    }
  }
  return needs;
}

function legacyFixture(pkg) {
  if (!Array.isArray(pkg.software) || !Array.isArray(pkg.capabilities)) {
    throw new TypeError('Schema 1 requires software and capabilities lists.');
  }
  const software = objectFrom(pkg.software.map(dependency => {
    dictionary(dependency, 'software dependency');
    enforceFields(dependency, ['id','min','before'], 'software dependency');
    return [identifier(dependency.id, 'software id'), {min: dependency.min, before: dependency.before}];
  }));
  if (Object.keys(software).length !== pkg.software.length) throw new TypeError('Duplicate software requirement.');
  const recipe = dictionary(pkg.simulation, 'simulation');
  enforceFields(recipe, ['scene','forEach','read','move','destinationByValue'], 'v1 simulation');
  const requires = pkg.capabilities.map(cap => {
    dictionary(cap, 'capability');
    const allowed = cap.id === 'transfer-block' ? ['id','evidence','minItemG'] : ['id','evidence'];
    enforceFields(cap, allowed, 'capability');
    return identifier(cap.id, 'capability id');
  });
  if (recipe.read !== 'read-color' || recipe.move !== 'transfer-block' ||
      !pkg.capabilities.every(cap => cap.evidence === 'fixture-tested')) {
    throw new TypeError('Unsupported schema 1 recipe or evidence policy.');
  }
  return {...pkg, software, requires, fixtureSceneId: identifier(recipe.scene, 'simulation.scene'),
    maxItemG: pkg.capabilities.find(cap => cap.id === 'transfer-block')?.minItemG,
    recipe: {from: recipe.forEach, steps: [{op: 'read', field: 'color'}, {op: 'route', by: recipe.destinationByValue}]}};
}

function enforceFields(object, allowed, name) {
  const unknown = sortedKeys(object).filter(key => !allowed.includes(key));
  if (unknown.length) throw new TypeError(`Unsupported ${name} field: ${unknown.join(', ')}.`);
}

function normalizedPackage(input) {
  dictionary(input, 'package');
  if (input.schema !== undefined && ![1, 2].includes(input.schema)) throw new TypeError('Unsupported package schema.');
  const header = ['schema','id','version','name','description','environment','resources','software','metadata'];
  const fields = input.schema === 1 ? ['capabilities','simulation'] : ['requires','maxItemG','recipe'];
  enforceFields(input, [...header, ...fields], 'package');
  const pkg = input.schema === 1 ? legacyFixture(input) : input;
  identifier(pkg.id, 'package.id');
  versionParts(pkg.version);
  dictionary(pkg.software, 'package.software');
  if (!Array.isArray(pkg.requires) || !pkg.requires.every(token) ||
      new Set(pkg.requires).size !== pkg.requires.length) throw new TypeError('requires must contain unique capability names.');
  dictionary(pkg.recipe, 'recipe');
  enforceFields(pkg.recipe, ['from', 'steps'], 'recipe');
  identifier(pkg.recipe.from, 'recipe.from');
  const operations = stepRequirements(pkg.recipe.steps);
  for (const capability of operations) {
    if (!pkg.requires.includes(capability)) throw new TypeError(`The recipe needs an explicit ${capability} requirement.`);
  }
  if (pkg.requires.includes('transfer-block') && !nonnegative(pkg.maxItemG)) {
    throw new TypeError('Transfer requires a finite, nonnegative maxItemG.');
  }
  if (pkg.environment !== undefined) {
    dictionary(pkg.environment, 'environment');
    if (sortedKeys(pkg.environment).some(key => key !== 'surface') ||
        !token(pkg.environment.surface)) throw new TypeError('Unsupported environment constraint.');
  }
  if (pkg.resources !== undefined) {
    dictionary(pkg.resources, 'resources');
    if (sortedKeys(pkg.resources).some(key => key !== 'minFreeMiB') ||
        !nonnegative(pkg.resources.minFreeMiB)) throw new TypeError('Unsupported resources constraint.');
  }
  return pkg;
}

function check(id, status, reason, evidence) {
  return {id, status, reason, evidence};
}

function softwareCheck(id, range, installed) {
  identifier(id, 'software id');
  dictionary(range, 'software range');
  if (range.min === undefined && range.before === undefined) throw new TypeError(`Missing version bounds for ${id}.`);
  if (sortedKeys(range).some(key => !['min', 'before'].includes(key))) throw new TypeError(`Unknown version constraint for ${id}.`);
  if (range.min !== undefined) versionParts(range.min);
  if (range.before !== undefined) versionParts(range.before);
  if (range.min !== undefined && range.before !== undefined && compareVersion(range.min, range.before) >= 0) {
    throw new TypeError(`Empty version interval for ${id}.`);
  }
  const evidence = {installed: installed ?? null, min: range.min ?? null, before: range.before ?? null};
  let status = 'pass', reason = `${id} ${installed} satisfies the requested version interval.`;
  if (installed === undefined) {
    status = 'missing'; reason = `${id} is absent from the installed software inventory.`;
  } else {
    versionParts(installed);
    if ((range.min !== undefined && compareVersion(installed, range.min) < 0) ||
        (range.before !== undefined && compareVersion(installed, range.before) >= 0)) {
      status = 'incompatible'; reason = `${id} ${installed} falls outside the requested version interval.`;
    }
  }
  return check('software:' + id, status, reason, evidence);
}

function loadCheck(pkg, profile) {
  const tool = profile.tool ?? {}, limit = profile.limit ?? {};
  dictionary(tool, 'tool'); dictionary(limit, 'limit');
  const evidence = {objectG: pkg.maxItemG, toolId: tool.id ?? null, toolG: tool.massG ?? null,
    profileMode: profile.mode, limitG: limit.maxTotalG ?? null, appliesTo: limit.toolId ?? null,
    source: limit.source ?? null, verified: limit.verified === true, sourceMode: limit.mode ?? profile.mode,
    transferProvider: profile.providers['transfer-block'] ?? null,
    mechanism: adapterKind(profile, profile.providers['transfer-block'])};
  const result = (status, reason) => check('load', status, reason, evidence);
  if (!token(tool.id) || !nonnegative(tool.massG)) return result('unverified', 'The installed tool identity or mass is unknown.');
  if (limit.verified !== true || !token(limit.source) || !nonnegative(limit.maxTotalG)) {
    return result('unverified', 'A confirmed, sourced gross load limit is required.');
  }
  if (limit.toolId !== tool.id || evidence.sourceMode !== profile.mode) {
    return result('unverified', 'The load evidence belongs to a different tool or execution environment.');
  }
  const gross = pkg.maxItemG + tool.massG;
  if (!Number.isFinite(gross) || gross > limit.maxTotalG) {
    return result('incompatible', `Tool plus workpiece (${gross} g) exceeds the confirmed limit (${limit.maxTotalG} g).`);
  }
  if (profile.mode !== 'fixture') {
    return result('unverified', 'A nominal mass limit alone cannot establish the physical tool and center-of-gravity envelope.');
  }
  return result('pass', `Tool plus workpiece (${gross} g) fits the fixture limit (${limit.maxTotalG} g).`);
}

function adapterKind(profile, provider) {
  if (!profile.adapters || !own(profile.adapters, provider)) return 'logical';
  const adapter = dictionary(profile.adapters[provider], 'adapter');
  return identifier(adapter.kind, 'adapter.kind');
}

export function resolvePackage(input, profile) {
  const checks = [];
  try {
    const pkg = normalizedPackage(input);
    dictionary(profile, 'profile');
    identifier(profile.id, 'profile.id');
    if (!modes.has(profile.mode)) throw new TypeError('Unsupported execution environment.');
    if (profile.adapters !== undefined) dictionary(profile.adapters, 'profile.adapters');
    if (pkg.schema === 1 && profile.mode !== 'fixture') throw new TypeError('Schema 1 is fixture-scoped.');
    dictionary(profile.software, 'profile.software'); dictionary(profile.providers, 'profile.providers');
    for (const id of sortedKeys(pkg.software)) {
      checks.push(softwareCheck(id, pkg.software[id], own(profile.software, id) ? profile.software[id] : undefined));
    }
    const bindings = [];
    for (const id of [...pkg.requires].sort()) {
      const provider = own(profile.providers, id) ? profile.providers[id] : undefined;
      const present = token(provider);
      const mechanism = present ? adapterKind(profile, provider) : null;
      const allowed = id === 'transfer-block' ? ['logical','pick-place','slide'] : ['logical','observe'];
      const supported = allowed.includes(mechanism);
      const status = !present ? 'missing' : supported ? 'pass' : 'incompatible';
      const reason = !present ? `No installed provider offers ${id}.` : supported ?
        `${id} is offered by ${provider}.` : `${provider} has an unsupported mechanism for ${id}.`;
      checks.push(check('capability:' + id, status, reason, {provider: present ? provider : null, mode: profile.mode, mechanism}));
      if (present) bindings.push([id, provider]);
    }
    if (pkg.requires.includes('transfer-block')) checks.push(loadCheck(pkg, profile));
    if (pkg.environment) {
      const observed = profile.environment?.surface;
      checks.push(check('environment:surface', !token(observed) ? 'unverified' :
        observed === pkg.environment.surface ? 'pass' : 'incompatible', 'Compare the required and reported surface.',
        {required: pkg.environment.surface, observed: observed ?? null}));
    }
    if (pkg.resources) {
      const observed = profile.resources?.freeMiB;
      checks.push(check('resource:memory', !nonnegative(observed) ? 'unverified' :
        observed >= pkg.resources.minFreeMiB ? 'pass' : 'incompatible', 'Compare required and reported free memory.',
        {requiredMiB: pkg.resources.minFreeMiB, observedMiB: observed ?? null}));
    }
    const ready = checks.every(item => item.status === 'pass');
    return {status: ready ? 'ready' : 'blocked', checks, bindings: ready ? objectFrom(bindings) : {}};
  } catch (error) {
    return {status: 'blocked', checks: [...checks, check('input', 'incompatible', error.message, {})], bindings: {}};
  }
}

export function compareResolutions(before, after) {
  const oldChecks = new Map(before.checks.map(item => [item.id, item]));
  const newChecks = new Map(after.checks.map(item => [item.id, item]));
  const changed = [], unchanged = [];
  for (const id of [...new Set([...oldChecks.keys(), ...newChecks.keys()])].sort()) {
    // Resolver emits evidence keys in stable order. Provider, limits and tool identity
    // are inputs to a binding even when the resulting pass/fail label stays the same.
    const prev = oldChecks.get(id), next = newChecks.get(id);
    const same = prev && next && prev.status === next.status &&
      JSON.stringify(prev.evidence) === JSON.stringify(next.evidence);
    (same ? unchanged : changed).push(id);
  }
  return {changed, unchanged};
}

function validateScene(scene, pkg) {
  dictionary(scene, 'scene');
  if (!Array.isArray(scene.bins) || !scene.bins.every(token) || scene.bins.length > 2048 ||
      new Set(scene.bins).size !== scene.bins.length || !scene.bins.includes(pkg.recipe.from)) {
    throw new TypeError('Scene bins must be unique and include the recipe source.');
  }
  if (pkg.fixtureSceneId && pkg.fixtureSceneId !== scene.id) throw new TypeError('The v1 fixture scene identity does not match.');
  const bins = new Set(scene.bins);
  for (const step of pkg.recipe.steps) {
    const targets = step.op === 'route' ? Object.values(step.by) : step.op === 'move' ? [step.to] : [];
    if (!targets.every(dest => bins.has(dest))) throw new TypeError('Recipe references an unknown destination bin.');
  }
  if (!Array.isArray(scene.objects) || scene.objects.length > 2048) throw new TypeError('A fixture can contain at most 2048 objects.');
  const seen = new Set();
  for (const item of scene.objects) {
    dictionary(item, 'scene object'); identifier(item.id, 'object.id');
    if (seen.has(item.id) || !bins.has(item.location)) throw new TypeError('Duplicate object ID or unknown initial location.');
    seen.add(item.id);
    if (item.location === pkg.recipe.from && pkg.requires.includes('transfer-block') &&
        (!nonnegative(item.massG) || item.massG > pkg.maxItemG)) throw new TypeError('Workpiece mass is missing or exceeds the package bound.');
  }
}

function transferFixture(item, destination, mechanism, event) {
  const start = item.location;
  if (mechanism === 'pick-place') {
    // While the fixture gripper holds the item it occupies neither bin.
    item.location = null;
    event('lift', {from: start, held: true});
    event('carry', {to: destination, held: true});
    item.location = destination;
    event('place', {to: destination, held: false});
  } else {
    item.location = destination;
    event(mechanism === 'slide' ? 'slide' : 'relocate', {from: start, to: destination, held: false});
  }
}

export function runFixture(input, profile, scene) {
  const resolution = resolvePackage(input, profile);
  const failure = (status, reason) => ({resolution, status, reason, finalScene: structuredClone(scene), trace: [], counts: {}});
  if (resolution.status !== 'ready') return failure('blocked', 'Resolve all package requirements before execution.');
  if (profile.mode !== 'fixture') return failure('blocked', 'Only synthetic fixture runs are available in this runner.');
  try {
    const pkg = normalizedPackage(input);
    validateScene(scene, pkg);
    const world = structuredClone(scene), counts = new Map(), trace = [];
    for (const item of world.objects.filter(item => item.location === pkg.recipe.from)) {
      let value;
      for (const step of pkg.recipe.steps) {
        let provider;
        const event = (phase, attributes = {}) => trace.push({sequence: trace.length + 1, op: step.op,
          phase, objectId: item.id, location: item.location, value: value ?? null,
          provider: provider ?? null, mode: 'fixture', ...attributes});
        switch (step.op) {
          case 'read':
            value = own(item, step.field) ? item[step.field] : undefined;
            if (!token(value)) throw new TypeError(`Object ${item.id} has no readable string field ${step.field}.`);
            provider = resolution.bindings['read-' + step.field];
            event('observe');
            break;
          case 'route':
            if (!own(step.by, value)) throw new TypeError(`No destination is defined for ${value}.`);
            provider = resolution.bindings['transfer-block'];
            transferFixture(item, step.by[value], adapterKind(profile, provider), event);
            break;
          case 'move':
            provider = resolution.bindings['transfer-block'];
            transferFixture(item, step.to, adapterKind(profile, provider), event);
            break;
          case 'count':
            counts.set(value, (counts.get(value) ?? 0) + 1);
            event('count');
            break;
        }
      }
    }
    return {resolution, status: 'completed', finalScene: world, trace, counts: objectFrom(counts),
      reason: 'The fixture interpreter completed the requested operations.'};
  } catch (error) {
    return failure('failed', error.message);
  }
}

export function verifyTaskOutcome(goal, controller, observation) {
  const motion = token(controller?.status) ? controller.status : 'unknown';
  const answer = (task, reason) => ({motion, task, reason});
  if (!record(goal) || !['runId','objectId','frame','destination','clock'].every(key => token(goal[key])) ||
      !modes.has(goal.mode) || !nonnegative(goal.nowMs) || !nonnegative(goal.maxAgeMs) ||
      (goal.startedAtMs !== undefined && (!nonnegative(goal.startedAtMs) || goal.startedAtMs > goal.nowMs))) {
    return answer('unknown', 'The goal lacks valid identity, execution mode or clock bounds.');
  }
  if (goal.mode === 'hardware-observed' && !nonnegative(goal.startedAtMs)) {
    return answer('unknown', 'A physical task observation requires an attributable operation start time.');
  }
  if (!record(observation) || !token(observation.source) || !token(observation.location)) {
    return answer('unknown', 'An independent observation of the object location is required.');
  }
  if ((goal.observerSource !== undefined && goal.observerSource !== observation.source) ||
      (token(controller?.source) && controller.source === observation.source)) {
    return answer('unknown', 'The requested independent observation source could not be established.');
  }
  if (!['runId', 'objectId', 'frame', 'clock', 'mode'].every(key => observation[key] === goal[key])) {
    return answer('unknown', 'Observation came from a different run, object, frame, clock or execution environment.');
  }
  const time = observation.observedAtMs;
  const uncertainty = observation.uncertaintyMs === undefined ? 0 : observation.uncertaintyMs;
  if (!nonnegative(time) || !nonnegative(uncertainty) || time + uncertainty > goal.nowMs ||
      goal.nowMs - (time - uncertainty) > goal.maxAgeMs ||
      (goal.startedAtMs !== undefined && time - uncertainty < goal.startedAtMs)) {
    return answer('unknown', 'Observation age or operation-time bounds could not be verified.');
  }
  return observation.location === goal.destination
    ? answer('completed', 'The observation places the identified object at its requested destination.')
    : answer('failed', 'The observation places the identified object at a different destination.');
}
