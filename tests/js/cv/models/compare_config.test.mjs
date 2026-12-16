import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { MISSING, configDiff, configFields, configTable, dataVerdict, verdictTexts } = await import('../../../../src/activelabel/web/static/js/cv/models/compare_config.js');

setMessages({
  'tr.model': 'Model', 'tr.variant': 'Variant', 'tr.start': 'Start', 'tr.select_metric': 'Metric', 'tr.start_transfer': 'Transfer', 'tr.start_scratch': 'Scratch',
  'tr.metric.accuracy': 'Accuracy', 'tr.metric.f1': 'F1', 'tr.p.lr': 'Learning rate', 'tr.p.epochs': 'Epochs', 'tr.p.augmentation': 'Augmentation', 'tr.p.tile_size': 'Tile size',
  'tr.opt.light': 'Light', 'tr.opt.custom': 'Custom', 'tr.aug.rotation': 'Rotation', 'tr.aug.hflip': 'Horizontal flip', 'cmp.augmentations': 'Techniques', 'cmp.none': 'none',
  'cmp.mixed_splits': 'Versions {versions}', 'cmp.mixed_folds': 'Folds {folds}', 'cmp.same_data': 'Same data ({version})', 'ds.fold': 'fold {n}', 'tr.fold_all': 'all folds', 'cmp.no_fold': 'no folds',
  'cmp.stale_version_one': '{version}: {n} image changed', 'cmp.stale_version_other': '{version}: {n} images changed',
  'cmp.config': 'Configuration', 'cmp.field': 'Field', 'cmp.config_differs_one': '{n} field differs', 'cmp.config_differs_other': '{n} fields differ', 'cmp.config_same': 'Same configuration',
  'cmp.config_all_one': 'Show the {n} equal field', 'cmp.config_all_other': 'Show the {n} equal fields',
}, 'en');

const CATALOG = {
  r18: { id: 'r18', arch: 'ResNet', variant: '18', default_metric: 'accuracy', params: [{ name: 'lr', default: 0.001 }, { name: 'epochs', default: 30 }, { name: 'augmentation', default: 'light' }] },
  r50: { id: 'r50', arch: 'ResNet', variant: '50', default_metric: 'accuracy', params: [{ name: 'lr', default: 0.001 }, { name: 'epochs', default: 30 }, { name: 'augmentation', default: 'light' }] },
  vit: { id: 'vit', arch: 'ViT', default_metric: 'f1', params: [{ name: 'lr', default: 0.0001 }] },
};
const modelOf = (id) => CATALOG[id];
const values = (fields) => Object.fromEntries([...fields].map(([k, f]) => [k, f.value]));

test('the fields of a run: model, variant, start, metric and every hyperparameter with its catalogue default', () => {
  const fields = configFields({ model: 'r18', start: 'transfer', metric: '', params: { epochs: 10 }, grid: {} }, modelOf);
  assert.deepEqual(values(fields), { model: 'ResNet', variant: '18', start: 'Transfer', metric: 'Accuracy', 'p.lr': '0.001', 'p.epochs': '10', 'p.augmentation': 'Light' });
  assert.equal(fields.get('p.lr').label, 'Learning rate');
});

test('a grid shows the values it varies; several models list their architectures and variants', () => {
  const fields = values(configFields({ model: 'r18', models: ['r18', 'vit'], params: {}, grid: { lr: [0.01, 0.001] } }, modelOf));
  assert.equal(fields.model, 'ResNet, ViT');
  assert.equal(fields.variant, `18, ${MISSING}`);
  assert.equal(fields['p.lr'], '[0.01, 0.001]');
});

test('custom augmentation techniques with their settings; a tile size set explicitly; an unknown model keeps its id', () => {
  const fields = values(configFields({ model: 'gone', params: { augmentation: 'custom', tile_size: 640 }, augmentations: [{ name: 'rotation', params: { degrees: 15 } }, { name: 'hflip' }] }, modelOf));
  assert.equal(fields.model, 'gone');
  assert.equal(fields.augmentations, 'Rotation (degrees 15), Horizontal flip');
  assert.equal(fields['p.tile_size'], '640');
  assert.equal(fields.variant, undefined);
  assert.equal(values(configFields({ model: 'r18', augmentations: [] }, modelOf)).augmentations, 'none');
});

test('an old run without a configuration, or a model card with few fields, gives what it has', () => {
  assert.equal(configFields(null, modelOf).size, 0);
  assert.deepEqual(values(configFields({ model: 'vit', start: 'scratch' }, modelOf)), { model: 'ViT', start: 'Scratch', metric: 'F1' });
  assert.deepEqual(values(configFields({ model: 'vit', params: {} }, modelOf)), { model: 'ViT', metric: 'F1', 'p.lr': '0.0001' });
});

test('the diff keeps every field, marks the equal ones, and a field a column lacks differs', () => {
  const cols = [
    { model: 'r18', start: 'transfer', params: { lr: 0.001 } },   // the default written explicitly
    { model: 'r50', start: 'transfer', params: {} },
    { model: 'r50', start: 'transfer', params: {}, augmentations: [{ name: 'hflip' }] },
  ];
  const rows = configDiff(cols, (c) => configFields(c, modelOf));
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  assert.equal(by.model.same, true);
  assert.equal(by['p.lr'].same, true);
  assert.deepEqual(by.variant.values, ['18', '50', '50']);
  assert.equal(by.variant.same, false);
  assert.deepEqual(by.augmentations.values, [MISSING, MISSING, 'Horizontal flip']);
  assert.equal(by.augmentations.same, false);
});

test('the data verdict: versions, folds of one version and versions changed after they were made', () => {
  const v = { versionOf: (c) => c.dataset, foldOf: (c) => c.fold };
  assert.deepEqual(dataVerdict([{ dataset: 3 }, { dataset: 2 }, { dataset: 2 }], v), { versions: [2, 3], folds: [], stale: [] });
  assert.deepEqual(dataVerdict([{ dataset: 2, fold: 0 }, { dataset: 2, fold: 'all' }], v).folds, [0, 'all']);
  assert.deepEqual(dataVerdict([{ dataset: 2 }, { dataset: 2, fold: null }], v).folds, []);
  assert.deepEqual(dataVerdict([{ dataset: 2 }, {}], v), { versions: [], folds: [], stale: [] });
  assert.deepEqual(dataVerdict([{ dataset: 2 }, { dataset: 3 }], { ...v, staleOf: (n) => (n === 3 ? 4 : 0) }).stale, [{ version: 3, n: 4 }]);
});

test('the verdict texts: warnings, or the same-data line', () => {
  assert.deepEqual(verdictTexts({ versions: [], folds: [], stale: [] }, 2), { warnings: [], same: 'Same data (v2)' });
  assert.deepEqual(verdictTexts({ versions: [], folds: [], stale: [] }, null), { warnings: [], same: '' });
  const { warnings, same } = verdictTexts({ versions: [1, 2], folds: [null, 'all', 1], stale: [{ version: 2, n: 1 }] }, 1);
  assert.deepEqual(warnings, ['Versions v1, v2', 'Folds no folds, all folds, fold 2', 'v2: 1 image changed']);
  assert.equal(same, '');
});

test('the configuration table hides the equal fields until "show all" is ticked', () => {
  const cols = [{ model: 'r18', start: 'transfer', params: {} }, { model: 'r50', start: 'transfer', params: {} }];
  const node = configTable({ id: 'cc', cols, head: (c) => [c.model], fieldsOf: (c) => configFields(c, modelOf) });
  const hidden = () => [...node.querySelectorAll('tbody tr')].filter((r) => r.hidden).length;
  assert.equal(node.querySelector('[role="status"]').textContent, '1 field differs');
  assert.equal(hidden(), 6);
  const box = node.querySelector('[data-act="config-all"]');
  box.checked = true;
  box.dispatchEvent(new window.Event('change'));
  assert.equal(hidden(), 0);
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.equal(hidden(), 6);
  assert.deepEqual([...node.querySelectorAll('thead th')].map((th) => th.textContent), ['Field', 'r18', 'r50']);
});

test('the table says when every field is equal and has nothing to show without fields', () => {
  const same = configTable({ id: 'cs', cols: [{ model: 'vit' }, { model: 'vit' }], head: () => ['c'], fieldsOf: (c) => configFields(c, modelOf) });
  assert.equal(same.querySelector('[role="status"]').textContent, 'Same configuration');
  assert.equal(configTable({ id: 'ce', cols: [{}, {}], head: () => ['c'], fieldsOf: (c) => configFields(c, modelOf) }), null);
});
