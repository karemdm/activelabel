import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { normSizes, partItems, totalOf, pctOf, videoInfos, isClassification, trainBlockReason, warnText, cleanWarnings, statsList } = await import('../../../../src/activelabel/web/static/js/cv/datasets/version_card.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

test('normSizes: the sizes of a version, or the counts of a preview that sends ids or numbers', () => {
  assert.deepEqual(normSizes({ sizes: { train: 7 } }), { train: 7 });
  assert.deepEqual(normSizes({ parts: { train: ['a', 'b'], val: 1 }, folds: [3, ['x']] }), { train: 2, val: 1, folds: [3, 1] });
  assert.deepEqual(normSizes({ test: 4 }), { test: 4 });
});

test('partItems: one entry per part to draw; folds take the series colours in turn; an empty part asked for is kept', () => {
  const items = partItems({ train: 70, val: 0, test: 30 }, { split: { val: 10 } });
  assert.deepEqual(items.map((x) => [x.key, x.n, x.cls]), [['train', 70, 'train'], ['val', 0, 'val'], ['test', 30, 'test']]);
  assert.deepEqual(partItems({ train: 5, val: 0 }, {}).map((x) => x.key), ['train']);
  const folds = partItems({ folds: [1, 2, 3, 4, 5, 6, 7], test: 2 }, {});
  assert.equal(folds.length, 8);
  assert.equal(folds[6].cls, 'fold-0', 'the seventh fold starts the colours again');
  assert.equal(folds[7].part, 'test');
});

test('totalOf and pctOf: the sum of the parts and a whole percentage (0 for an empty whole)', () => {
  assert.equal(totalOf([{ n: 3 }, { n: 4 }]), 7);
  assert.equal(pctOf(1, 3), 33);
  assert.equal(pctOf(5, 0), 0);
});

test('videoInfos and isClassification: the video notes among the warnings, and the project task', () => {
  assert.deepEqual(videoInfos([{ code: 'video_split', video: 'a' }, { code: 'other' }]), [{ code: 'video_split', video: 'a' }]);
  assert.deepEqual(videoInfos(null), []);
  assert.equal(isClassification({ ctx: { project: { task: 'classification' } } }), true);
  assert.equal(isClassification({ ctx: { project: { task: 'detection' } } }), false);
});

test('trainBlockReason: no reason for a usable split or k folds; says which part is missing', () => {
  assert.equal(trainBlockReason({ train: 10, val: 2 }), null);
  assert.equal(trainBlockReason({ folds: [1, 2] }), null);
  assert.equal(trainBlockReason({ train: 0, val: 2 }), en['ds.cannot_train_train']);
  assert.equal(trainBlockReason({ train: 4, val: 0 }), en['ds.cannot_train_val']);
});

test('warnText: a warning in its long form, in its short form for the bar, and per class', () => {
  const items = [{ key: 'val', label: 'Validation', n: 0 }];
  assert.equal(warnText({ code: 'part_empty', part: 'val' }, items), en['ds.w_part_empty'].replace('{part}', en['ds.part_val']));
  assert.equal(warnText({ code: 'part_empty', part: 'val' }, items, true), en['ds.b_part_empty'].replace('{part}', en['ds.part_val']));
  assert.match(warnText({ code: 'classes_missing', part: 'test', classes: ['cat', 'dog'] }, items), /cat, dog/);
});

test('warnText: the images without a group and the unknown names of a CSV, not as a drift (#976)', () => {
  const items = [{ key: 'train', label: 'Training', n: 5 }];
  assert.equal(warnText({ code: 'group_csv_missing', images: 2 }, items), '2 images are not in the CSV: they have no group.');
  assert.equal(warnText({ code: 'group_folder_missing', images: 1 }, items, true), '1 image without a folder');
  const unknown = { code: 'group_csv_unknown', count: 8, examples: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] };
  assert.equal(warnText(unknown, items), '8 names of the CSV match no image of the project: a, b, c, d, e, f (+2).');
  assert.equal(warnText(unknown, items, true), '8 unknown names in the CSV');
});

test('cleanWarnings keeps the grouping warnings apart from a drift (#976)', () => {
  const items = [{ key: 'train', part: 'train', label: 'Training', n: 5 }];
  const list = [{ code: 'group_csv_missing', images: 2 }, { code: 'group_too_big', cause: 'csv' }, { code: 'ratio_drift', part: 'train' }];
  assert.deepEqual(cleanWarnings(list, items).map((w) => w.code), ['group_csv_missing', 'drift']);
});

test('warnText says which images of the previous version left and which new ones stay out (#975)', () => {
  const items = [{ key: 'train', label: 'Training', n: 5 }];
  const removed = { code: 'inherit_removed', version: 2, excluded: 1, unlabelled: 2, other: 0 };
  assert.equal(warnText(removed, items), '3 images of version 2 left their parts: 1 excluded, 2 without labels, 0 out of the chosen tasks.');
  assert.equal(warnText(removed, items, true), '3 images of version 2 removed');
  assert.equal(warnText({ code: 'inherit_left_out', version: 4, images: 1 }, items, true), '1 new image left out');
  const kept = cleanWarnings([removed, { code: 'inherit_left_out', version: 4, images: 1 }], items).map((w) => w.code);
  assert.deepEqual(kept, ['inherit_removed', 'inherit_left_out']);
});

test('warnText says which values are off the training range, one warning per target (#961)', () => {
  const items = [{ key: 'val', part: 'val', label: 'Validation', n: 5 }];
  const w = { code: 'target_out_of_range', target: 'age', count: 2, part: 'val' };
  assert.equal(warnText(w, items, true), 'age: 2 values off the training range');
  assert.equal(cleanWarnings([w, { ...w, target: 'height' }], items).length, 2);
});

test('warnText suggests a weighted loss when the background holds nearly every pixel (#978)', () => {
  const w = { code: 'background_heavy', share: 0.975 };
  assert.equal(warnText(w, [], true), 'Background 97.5% of the pixels');
  const long = warnText(w, []);
  assert.ok(long.includes('Class weights') && long.includes('Inverse frequency') && long.includes('Cross-entropy + Dice'));
});

test('statsList: the parts only, not the reports about the whole split (#978)', () => {
  const stats = { train: { background: 2 }, test: { background: 1 }, pixels: { background: 0.97 }, targets: { targets: [] } };
  assert.deepEqual(statsList(stats), [{ background: 2 }, { background: 1 }]);
  assert.deepEqual(statsList({ folds: [{ n: 1 }], test: { n: 2 }, pixels: {} }), [{ n: 1 }, { n: 2 }]);
});
