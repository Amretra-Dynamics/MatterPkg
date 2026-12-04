import {resolvePackage, runFixture, compareResolutions, verifyTaskOutcome} from './matterpkg.mjs';
import {createFixtureLock, verifyFixtureLock} from './lock.mjs';

const byId = id => document.getElementById(id);
const label = value => String(value).replaceAll('-', ' ');
const pretty = value => JSON.stringify(value, null, 2);
function node(tag, content, className) {
  const element = document.createElement(tag);
  element.textContent = content;
  if (className) element.className = className;
  return element;
}
const state = {catalog: null, current: null, resolution: null, lock: null, installed: false, revision: 0};
function showScene(scene) {
  const panel = byId('scene');
  panel.replaceChildren();
  for (const bin of scene.bins) {
    const box = node('div', '', 'bin');
    box.append(node('strong', label(bin), 'bin-name'));
    const objects = scene.objects.filter(item => item.location === bin);
    if (!objects.length) box.append(node('span', 'Empty', 'empty'));
    for (const item of objects) {
      const chip = node('span', [item.id, item.color, item.massG === undefined ? '' : item.massG + ' g'].filter(Boolean).join(' · '), 'piece');
      if (['red','blue'].includes(item.color)) chip.classList.add(item.color);
      box.append(chip);
    }
    panel.append(box);
  }
}
function validateEditor(data) {
  if (!data || !data.pkg || !data.profile || !Array.isArray(data.scene?.bins) || !data.scene.bins.every(b => typeof b === 'string')
    || !Array.isArray(data.scene.objects) || !data.scene.objects.every(o => o && typeof o.id === 'string' && data.scene.bins.includes(o.location)))
    throw new Error('Provide pkg, profile and a scene with named bins and located objects.');
  const resolution = resolvePackage(data.pkg, data.profile);
  const error = resolution.checks.find(c => c.id === 'input');
  if (error) throw new Error(error.reason);
}
function updateComparison() {
  const target = state.catalog.profiles.find(p => p.id === byId('compare').value);
  if (!target || !state.current) return;
  const other = resolvePackage(state.current.pkg, target);
  const {changed, unchanged} = compareResolutions(state.resolution, other);
  byId('comparison').textContent = 'Changed checks: ' + (changed.join(', ') || 'none') +
    '. Unchanged: ' + (unchanged.join(', ') || 'none') + '.';
}
async function selectInputs(data) {
  validateEditor(data);
  const revision = ++state.revision;
  state.current = data;
  state.lock = null;
  state.installed = false;
  state.resolution = resolvePackage(data.pkg, data.profile);
  const ready = state.resolution.status === 'ready';
  const runnable = ready && data.profile.mode === 'fixture';
  byId('verdict').textContent = ready ? 'Eligible' : 'Blocked';
  byId('verdict').className = 'tag' + (ready ? '' : ' blocked');
  byId('install').disabled = byId('run').disabled = byId('export').disabled = true;
  byId('reset').disabled = false;
  byId('checks').replaceChildren(...state.resolution.checks.map(check => {
    const line = node('div', '', 'check');
    const flag = node('span', check.status, 'flag' + (check.status === 'pass' ? '' : ' attention'));
    line.append(flag, node('b', check.id), node('p', check.reason));
    const evidence = node('details', '');
    evidence.append(node('summary', 'Evidence for ' + check.id), node('pre', pretty(check.evidence)));
    line.append(evidence);
    return line;
  }));
  byId('status').textContent = runnable ? 'Preparing a lock for these inputs.' : ready ? 'This runner supports local fixture execution only.' : 'Execution is blocked for this configuration.';
  byId('phase').textContent = 'Initial state';
  byId('outcome').textContent = byId('lock-status').textContent = '';
  byId('trace').textContent = 'Run a compatible fixture to capture its result.';
  byId('inputs').value = pretty(data);
  showScene(data.scene);
  updateComparison();
  if (!runnable) return;
  const lock = await createFixtureLock(data.pkg, data.profile, data.scene, state.resolution);
  if (revision !== state.revision) return;
  state.lock = lock;
  byId('install').disabled = byId('export').disabled = false;
  byId('status').textContent = 'Eligible for local fixture installation.';
}
function refreshCatalogInputs() {
  const pkg = state.catalog.packages.find(p => p.id === byId('package').value) ?? state.current?.pkg;
  const profile = state.catalog.profiles.find(p => p.id === byId('profile').value) ?? state.current?.profile;
  byId('edit-status').textContent = '';
  return selectInputs({pkg,profile,scene:byId('package').value ? state.catalog.scenes?.[pkg.id] ?? state.catalog.scene : state.current.scene});
}
function safe(action, location = 'status') {
  return async () => {
    try { await action(); }
    catch (error) { byId(location).textContent = error.message; }
  };
}
byId('install').onclick = () => {
  if (!state.lock) return;
  state.installed = true;
  byId('run').disabled = false;
  byId('status').textContent = 'Installed for this workcell. Run fixture starts one local execution.';
};
byId('run').onclick = safe(() => {
  if (!state.installed || !state.lock) return;
  const {pkg, profile, scene} = state.current;
  const result = runFixture(pkg,profile,scene);
  byId('phase').textContent = result.status === 'completed' ? 'Final state' : 'Initial state';
  byId('outcome').textContent = result.status + ' · ' + result.reason +
    (Object.keys(result.counts).length ? ' Counts: ' + JSON.stringify(result.counts) : '');
  byId('trace').textContent = pretty({mode:'fixture', package:pkg.id, workcell:profile.id,
    bindings:state.resolution.bindings, result});
  showScene(result.finalScene);
});
byId('reset').onclick = safe(() => selectInputs(state.current));
byId('export').onclick = safe(() => {
  if (!state.lock) return;
  const a = document.createElement('a');
  const url = URL.createObjectURL(new Blob([pretty(state.lock) + '\n'], {type:'application/json'}));
  a.href = url; a.download = 'matterpkg.fixture-lock.json'; a.click();
  setTimeout(() => URL.revokeObjectURL(url),1000);
});
byId('verify').onchange = safe(async () => {
  const field = byId('verify'), file = field.files[0];
  if (!file) return;
  const revision = state.revision;
  try {
    if (file.size > 1048576) throw new Error('The selected lock is too large.');
    const candidate = JSON.parse(await file.text());
    if (revision !== state.revision) return;
    byId('lock-status').textContent = verifyFixtureLock(candidate,state.lock)
      ? 'Verified against the current inputs and bindings.' : 'Mismatch: resolve the matching package, workcell and scene.';
  } finally { field.value = ''; }
},'lock-status');
byId('apply').onclick = safe(async () => {
  const inputs = byId('inputs').value;
  if (inputs.length > 524288) throw new Error('Input JSON exceeds the editor limit.');
  const data = JSON.parse(inputs);
  await selectInputs(data);
  for (const [id, record] of [['package', data.pkg], ['profile', data.profile]]) {
    const selector = byId(id);
    const local = Array.from(selector.options).find(option => option.dataset.local);
    if (local) local.remove();
    const edited = new Option('Edited · ' + record.id, '');
    edited.dataset.local = 'true';
    selector.add(edited);
    selector.value = '';
  }
  byId('edit-status').textContent = 'Applied local inputs for ' + data.pkg.id + ' on ' + data.profile.id + '.';
},'edit-status');
byId('compare').onchange = updateComparison;
function fillOptions(target, entries) {
  byId(target).replaceChildren(...entries.map(entry => new Option(label(entry.id),entry.id)));
}
async function start() {
  const embedded = byId('fixture-catalog');
  if (embedded) state.catalog = JSON.parse(embedded.textContent);
  else {
    const response = await fetch('./fixtures/catalog.json');
    if (!response.ok) throw new Error('Could not load the reference catalog.');
    state.catalog = await response.json();
  }
  fillOptions('package',state.catalog.packages);
  for (const id of ['profile','compare']) fillOptions(id,state.catalog.profiles);
  byId('compare').selectedIndex = Math.min(1,state.catalog.profiles.length-1);
  byId('package').onchange = byId('profile').onchange = safe(refreshCatalogInputs);
  await refreshCatalogInputs();
}
safe(start)();

const observationGoal = {runId:'run-1',objectId:'B1',frame:'table',destination:'blue-bin',
  startedAtMs:1000,nowMs:1200,maxAgeMs:400,clock:'fixture-monotonic',mode:'fixture'};
const sample = {runId:'run-1',objectId:'B1',frame:'table',location:'blue-bin',
  observedAtMs:1100,clock:'fixture-monotonic',mode:'fixture',source:'fixture-scene-reader'};
function checkObservation() {
  const scenario = byId('observation').value;
  const observation = scenario === 'absent' ? null : {...sample};
  if (scenario === 'wrong') observation.location = 'red-bin';
  if (scenario === 'early') observation.observedAtMs = 950;
  const result = verifyTaskOutcome(observationGoal,{status:'succeeded'},observation);
  byId('observation-outcome').textContent = 'Controller: ' + result.motion + '. Task: ' + result.task + '. ' + result.reason;
}
byId('observation').onchange = checkObservation;
checkObservation();
