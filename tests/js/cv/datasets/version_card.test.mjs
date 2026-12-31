import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { normSizes, partItems, totalOf, videoInfos, isClassification, trainBlockReason, trainButton, warnText, classReasons, classReasonList, cleanWarnings, statsList, versionDetail, videoText } = await import('../../../../src/activelabel/web/static/js/cv/datasets/version_card.js');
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

test('totalOf: the sum of the parts', () => {
  assert.equal(totalOf([{ n: 3 }, { n: 4 }]), 7);
});

test('videoInfos and isClassification: the video notes among the warnings, and the project task', () => {
  assert.deepEqual(videoInfos([{ code: 'video_split', video: 'a' }, { code: 'other' }]), [{ code: 'video_split', video: 'a' }]);
  assert.deepEqual(videoInfos(null), []);
  assert.equal(isClassification({ ctx: { project: { task: 'classification', capabilities: CAPABILITIES.classification } } }), true);
  assert.equal(isClassification({ ctx: { project: { task: 'detection', capabilities: CAPABILITIES.detection } } }), false);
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

test('warnText: a class in fewer groups than parts is unavoidable because of the groups, not the images (#1935)', () => {
  const items = [{ key: 'val', label: 'Validation', n: 5 }];
  const one = { code: 'class_missing', part: 'val', class: 'cat', available: 20, groups: 4, parts: 6, avoidable: false };
  const groupsText = en['ds.w_unavoidable_groups_other'].replace('{n}', '4').replace('{parts}', '6');
  assert.ok(warnText(one, items).endsWith(groupsText));
  assert.ok(warnText({ ...one, groups: 1, available: 1, parts: 3 }, items).endsWith(en['ds.w_unavoidable_one'].replace('{n}', '1')));
  const many = cleanWarnings([one, { ...one, class: 'dog', groups: 5 }], items);
  assert.equal(many.length, 1);
  assert.ok(warnText(many[0], items).endsWith(en['ds.w_unavoidable_all_groups']));
  const some = cleanWarnings([one, { ...one, class: 'dog', groups: 8, avoidable: true }], items);
  assert.ok(warnText(some[0], items).endsWith(en['ds.w_unavoidable_some_groups_one'].replace('{n}', '1').replace('{total}', '2')));
  const old = cleanWarnings([{ ...one, groups: undefined, available: 2 }, { ...one, class: 'dog', groups: undefined, available: 2 }], items);
  assert.ok(warnText(old[0], items).endsWith(en['ds.w_unavoidable_all']));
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

test('cleanWarnings says "few images" of several folds once, before the first fold, not between two folds', () => {
  const items = partItems({ folds: [4, 4], test: 3 }, {});
  const list = [
    { code: 'class_missing', part: 'test', class: 'a' }, { code: 'few_images', part: 'test' },
    { code: 'class_missing', fold: 0, class: 'a' }, { code: 'few_images', fold: 0 },
    { code: 'class_missing', fold: 1, class: 'b' }, { code: 'few_images', fold: 1 },
  ];
  assert.deepEqual(cleanWarnings(list, items).map((w) => [w.code, w.fold ?? w.part]),
    [['class_missing', 'test'], ['few_images', 'test'], ['few_images_folds', undefined], ['class_missing', 0], ['class_missing', 1]]);
});

test('warnText says which images of the previous version left and which new ones stay out (#975)', () => {
  const items = [{ key: 'train', label: 'Training', n: 5 }];
  const removed = { code: 'inherit_removed', version: 2, excluded: 1, unlabelled: 2, other: 0 };
  assert.equal(warnText(removed, items), '3 images of version 2 left their parts. Excluded: 1; without objects or not annotated: 2; out of the chosen tasks: 0.');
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

/** A step stand-in for a card: it records what the card asks of it. */
function stepOf() {
  const calls = [];
  return { calls, projectId: 7, ctx: { project: { id: 7, task: 'detection', capabilities: CAPABILITIES.detection }, panels: {} }, showTab: () => {}, openNew: (...a) => calls.push(['new', ...a]) };
}
const BASE = { version: 4, created: '2026-11-28T10:00:00Z', type: 'detection', sizes: { train: 30, val: 15, test: 15 }, options: { split: { train: 50, val: 25, test: 25 } }, stats: {}, warnings: [] };

test('a version whose images or labels changed afterwards says so and offers a new version made from it (#2093)', () => {
  const step = stepOf();
  const fresh = versionDetail(step, BASE);
  assert.equal(fresh.querySelector('.ds-stale'), null, 'nothing changed: no warning');
  const v = { ...BASE, stale: { changed_images: 3 } };
  const card = versionDetail(step, v);
  const stale = card.querySelector('.ds-stale');
  assert.equal(stale.getAttribute('role'), 'status');
  assert.equal(stale.querySelector('strong').textContent, en['ds.stale_other'].replace('{n}', '3'));
  assert.equal(stale.querySelector('.ds-new-from').textContent, en['ds.new_updated']);
  assert.equal(stale.querySelector('.ds-stale-see').textContent, 'See the 3 images', 'the images that changed can be seen (#4134)');
  stale.querySelector('.ds-new-from').click();
  assert.deepEqual(step.calls, [['new', null, v]], 'the new version starts from this one');
});

test('a version with parts of one video on both sides of the split flags it in an alert, and only then (#2093)', () => {
  const step = stepOf();
  assert.equal(versionDetail(step, BASE).querySelector('.ds-shared'), null);
  const card = versionDetail(step, { ...BASE, warnings: [{ code: 'video_parts_shared', video: 'a.mp4' }] });
  const alert = card.querySelector('.ds-shared');
  assert.equal(alert.getAttribute('role'), 'alert');
  assert.equal(alert.textContent, en['ds.w_video_parts_shared']);
});

test('a card says "no leakage" only when the perceptual hashes were compared, never next to "duplicates not checked" (#2522)', () => {
  const step = stepOf();
  const none = { pairs: 0, images: 0, groups: { count: 0 }, unchecked: {} };
  const exactOnly = versionDetail(step, { ...BASE, leaks: { ...none, checked: ['exact'] } });
  assert.doesNotMatch(exactOnly.textContent, /identical copies|no leakage/);
  const hashed = versionDetail(step, { ...BASE, leaks: { ...none, checked: ['exact', 'phash'] } });
  assert.match(hashed.textContent, new RegExp(en['leaks.badge_none']));
});

test('the class balance of a card puts first a class that is missing from a part with images, however many it has in all (#867)', () => {
  const stats = {
    train: { images: 30, objects: { common: 500, rare: 400, tiny: 2 } },
    val: { images: 15, objects: { common: 200, rare: 0, tiny: 1 } },
    test: { images: 15, objects: { common: 200, rare: 400, tiny: 1 } },
  };
  const card = versionDetail(stepOf(), { ...BASE, stats });
  assert.deepEqual([...card.querySelectorAll('.dist-balance-row .bar-label')].map((x) => x.textContent), ['rare', 'tiny', 'common'], 'rare has a zero in validation: it comes before tiny, which has fewer in all');
});

test('a class missing only from a part that has no images is not a reason to rank it first, a real zero still is (#867)', () => {
  const stats = {
    train: { images: 30, objects: { common: 500, rare: 400, tiny: 2, gap: 900 } },
    val: { images: 0, objects: {} },
    test: { images: 15, objects: { common: 200, rare: 400, tiny: 1 } },
  };
  const card = versionDetail(stepOf(), { ...BASE, sizes: { train: 30, val: 0, test: 15 }, stats });
  assert.deepEqual([...card.querySelectorAll('.dist-balance-row .bar-label')].map((x) => x.textContent), ['gap', 'tiny', 'common', 'rare'], 'only a zero in a part with images counts; the empty validation part is nobody\'s fault');
});

test('a video split says the gap used for that video, and nothing when none was used (#2093)', () => {
  const w = { video: 'a.mp4', name: 'a.mp4', parts: ['train', 'val'], segments: 2, gap: 1 };
  assert.match(videoText(w, [{ video: 'a.mp4', gap_seconds: 0.5 }]), /Gap used: 0\.5 s\./);
  assert.doesNotMatch(videoText(w, [{ video: 'a.mp4', gap_seconds: 0 }]), /Gap used/);
  assert.doesNotMatch(videoText(w, [{ video: 'b.mp4', gap_seconds: 0.5 }]), /Gap used/);
});

test('trainButton: off for an incomplete version or one that cannot train (the reason is its title), else it opens Training on that version', () => {
  const calls = [];
  const step = { showTab: (tab) => calls.push(tab), ctx: { panels: { training: { startWith: (n) => calls.push(n) } } } };
  const ok = trainButton(step, { version: 3, sizes: { train: 10, val: 2 } });
  assert.equal(ok.hasAttribute('aria-disabled'), false);
  ok.click();
  assert.deepEqual(calls, ['training', 3]);
  assert.equal(trainButton(step, { version: 3, sizes: { train: 10, val: 2 }, incomplete: true }).getAttribute('aria-disabled'), 'true');
  const empty = trainButton(step, { version: 4, sizes: { train: 0, val: 5 } });
  assert.equal(empty.getAttribute('aria-disabled'), 'true');
  assert.equal(empty.title, trainBlockReason({ train: 0, val: 5 }));
  assert.equal(empty.disabled, false, '#3853: it keeps the focus, so the keyboard reaches the reason');
  assert.match(empty.getAttribute('aria-label'), new RegExp(`${en['ds.train_with']}\\. ${trainBlockReason({ train: 0, val: 5 })}`));
  empty.click();
  assert.deepEqual(calls, ['training', 3], 'a click on it does nothing');
  assert.ok(trainBlockReason({ train: 0, val: 5 }));
});

test('#2294: "duplicates not checked" goes away once the curation ran', async () => {
  const { shownWarnings, curationRan } = await import('../../../../src/activelabel/web/static/js/cv/datasets/version_card.js');
  const v = { sizes: { train: 7, val: 2, test: 1 }, options: { split: { train: 70, val: 20, test: 10 } }, warnings: [{ code: 'no_curation' }] };
  assert.deepEqual(shownWarnings(v).map((w) => w.code), ['no_curation']);
  assert.deepEqual(shownWarnings(v, true), []);
  assert.equal(curationRan({ ctx: { project: { counts: { analyzed: 12 } } } }), true);
  assert.equal(curationRan({ ctx: { project: { counts: { analyzed: 0 } } } }), false);
});

test('#2294: each class missing from a part says why, one line per class', () => {
  const w = { code: 'classes_missing', part: 'test', parts: 3, classes: ['cat', 'dog', 'fox'], available: [25, 1, 16], avoidable: [true, false, false], groups: [null, null, 2] };
  const reasons = classReasons(w);
  assert.deepEqual(reasons.map(([c]) => c), ['cat', 'dog', 'fox']);
  assert.equal(reasons[0][1], en['ds.w_avoidable_other'].replace('{n}', '25'));
  assert.equal(reasons[1][1], en['ds.w_unavoidable_one'].replace('{n}', '1'));
  assert.equal(reasons[2][1], en['ds.w_unavoidable_groups_other'].replace('{n}', '2').replace('{parts}', '3'));
  const list = classReasonList(w);
  assert.deepEqual([...list.querySelectorAll('li')].map((li) => li.querySelector('strong').textContent), ['cat', 'dog', 'fox']);
  assert.deepEqual(classReasons({ code: 'classes_missing', classes: ['cat'], available: [3], avoidable: [null] }), [], 'a version made before the reasons');
  assert.equal(classReasonList({ code: 'class_missing', class: 'cat' }), null);
});

test('#2784: an old version that only has unlabelled_left_out says "without annotation or without objects"', async () => {
  const { shownWarnings, warnText } = await import('../../../../src/activelabel/web/static/js/cv/datasets/version_card.js');
  const base = { sizes: { train: 7, val: 2, test: 1 }, options: { split: { train: 70, val: 20, test: 10 } } };
  const old = shownWarnings({ ...base, warnings: [{ code: 'unlabelled_left_out', images: 3 }] });
  assert.deepEqual(old.map((w) => w.code), ['unlabelled_or_empty_left_out']);
  assert.equal(warnText(old[0], [], false), '3 images without annotation or without objects stay out.');
  assert.equal(warnText(old[0], [], true), '3 images without annotation or objects left out');
  const now = shownWarnings({ ...base, warnings: [{ code: 'unlabelled_left_out', images: 3 }, { code: 'background_left_out', images: 2 }] });
  assert.deepEqual(now.map((w) => w.code), ['unlabelled_left_out', 'background_left_out']);   // both are said apart: nothing is mixed
  const split = shownWarnings({ ...base, warnings: [{ code: 'unlabelled_left_out', images: 3, split: true }] });   // the server read the split from the project (#3476)
  assert.deepEqual(split.map((w) => w.code), ['unlabelled_left_out']);
  assert.equal(warnText(split[0], [], false), '3 images of the chosen tasks are not annotated yet and stay out.');
});
