import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { this.returnValue = value || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { computeDialog, modelFacts, modelLabel, modelNote, regroupDialog } = await import('../../../../src/activelabel/web/static/js/cv/map/map_dialogs.js');

setMessages({
  'sim.compute': 'Compute map', 'sim.compute_start': 'Compute', 'sim.advanced': 'Advanced', 'sim.model_label': 'Model', 'tr.device_label': 'Device', 'tr.device_auto': 'Automatic', 'tr.device_cpu': 'CPU',
  'sim.model_facts': '{licence} · ~{size} MB', 'sim.model_source.torchvision': 'From torchvision.', 'sim.model_source.huggingface': '{checkpoint} ({size} MB).', 'sim.model_source.huggingface_text': '{checkpoint}: text search.', 'sim.model_text': 'text search', 'sim.model_replaces': 'Replaces {old} with {new}.',
  'common.cancel': 'Cancel', 'sim.regroup.title': 'Regroup the map', 'sim.regroup.intro': 'Only the groups change.', 'sim.regroup.start': 'Regroup',
  'sim.regroup.auto': 'Automatic', 'sim.regroup.auto.help': 'the map chooses', 'sim.regroup.kmeans': 'Number of groups', 'sim.regroup.kmeans.help': 'you say how many',
  'sim.regroup.hdbscan': 'Free size', 'sim.regroup.hdbscan.help': 'some stay out', 'sim.regroup.groups': 'Groups', 'sim.regroup.min_size': 'Smallest group', 'sim.regroup.noise_hint': 'No group.',
}, 'en');

const MODELS = [
  { key: 'a', label: 'Net A', source: 'torchvision', checkpoint: '', licence: 'MIT', size_mb: 10 },
  { key: 'b', label: 'Net B', source: 'huggingface', checkpoint: 'org/b', licence: 'Apache-2.0', size_mb: 90 },
];
const tick = () => new Promise((r) => setTimeout(r, 0));
const submit = (dlg) => dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));

test('#1398: a model is told with its licence and size, and found by its key', () => {
  assert.equal(modelFacts(MODELS[1]), 'Apache-2.0 · ~90 MB');
  const clip = { key: 'clip', label: 'OpenCLIP', source: 'huggingface', checkpoint: 'laion/clip', licence: 'MIT', size_mb: 605, text: 'softmax' };
  assert.equal(modelFacts(clip), 'MIT · ~605 MB · text search');   // #1741: the models that read text say so
  assert.equal(modelNote(clip), 'laion/clip: text search.');
  assert.equal(modelNote(MODELS[1]), `${MODELS[1].checkpoint} (90 MB).`);
  assert.equal(modelLabel(MODELS, 'b'), 'Net B');
  assert.equal(modelLabel(MODELS, 'gone'), 'gone');
  assert.equal(modelLabel(undefined, 'x'), 'x');
});

test('#1398: the compute dialog is 480 px wide with the model, the device and a closed Advanced', async () => {
  const picked = [];
  const result = computeDialog({ models: MODELS, devices: ['auto', 'cpu'], model: 'a', device: 'cpu', mapModel: 'a', images: 20, onModel: (k) => picked.push(k) });
  const dlg = document.querySelector('dialog');
  assert.equal(dlg.className, 'dialog map-compute');
  assert.equal(dlg.querySelector('input[name="sim-model"]:checked').value, 'a');
  assert.equal(dlg.querySelector('#sim-device').value, 'cpu');
  assert.equal(dlg.querySelector('details').open, false);
  assert.equal(dlg.querySelector('.form-actions .primary').textContent, 'Compute');
  const radio = dlg.querySelector('input[value="b"]');
  radio.checked = true;
  radio.dispatchEvent(new window.Event('change'));
  assert.deepEqual(picked, ['b']);
  assert.match(dlg.querySelector('#sim-model-note').textContent, /org\/b \(90 MB\)\. Replaces Net A with Net B\./);
  submit(dlg);
  assert.deepEqual(await result, { model: 'b', device: 'cpu', grouping: { method: 'auto', groups: 0, min_size: 5 } });
  assert.equal(document.querySelector('dialog'), null);
});

test('#1398: without models offered the dialog still asks the device, and Cancel resolves null', async () => {
  const result = computeDialog({ models: [], devices: undefined, device: 'auto' });
  const dlg = document.querySelector('dialog');
  assert.equal(dlg.querySelector('.sim-models'), null);
  assert.deepEqual([...dlg.querySelectorAll('#sim-device option')].map((o) => o.value), ['auto', 'cpu']);
  [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
  assert.equal(await result, null);
  await tick();
});

test('#1398: the regroup dialog gives the grouping, or null when cancelled', async () => {
  const done = regroupDialog({ images: 10, current: { method: 'hdbscan', min_size: 3 } });
  const dlg = document.querySelector('dialog');
  assert.equal(dlg.querySelector('input[value=hdbscan]').checked, true);
  submit(dlg);
  assert.deepEqual(await done, { method: 'hdbscan', groups: 0, min_size: 3 });
  const cancelled = regroupDialog({ images: 10 });
  document.querySelector('dialog').close('cancel');
  assert.equal(await cancelled, null);
});
