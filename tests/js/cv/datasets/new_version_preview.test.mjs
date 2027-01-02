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
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const { blockedParts, drawReport } = await import('../../../../src/activelabel/web/static/js/cv/datasets/new_version_preview.js');

test('blockedParts keeps only the training and validation parts that are empty', () => {
  assert.deepEqual(blockedParts({ empty_parts: ['test', 'val', 'train'] }), ['val', 'train']);
  assert.deepEqual(blockedParts({}), []);
});

test('drawReport fills the preview box with the table and the sizes', () => {
  const previewBox = document.createElement('div');
  const host = { step: { projectId: 1, ctx: { project: { task: 'detection', capabilities: CAPABILITIES.detection } } }, cls: false, previewBox, allowBox: document.createElement('input') };
  const sizes = { train: 7, val: 2, test: 1 };
  const d = { options: {}, stats: {}, warnings: [], leaks: null };
  drawReport(host, d, sizes, [{ key: 'train', label: 'Train', n: 7, cls: 'train' }, { key: 'val', label: 'Validation', n: 2, cls: 'val' }]);
  assert.ok(previewBox.querySelector('table.ds-table'));
  assert.ok(previewBox.querySelector('.ds-ok'));
});

test('#4569: "no warnings" is not shown under the real shares, a cut video or the alert of shared videos', () => {
  const draw = (d, driftSaid) => {
    const previewBox = document.createElement('div');
    const host = { step: { projectId: 1, ctx: { project: { task: 'detection', capabilities: CAPABILITIES.detection } } }, cls: false, previewBox, allowBox: document.createElement('input') };
    drawReport(host, { options: {}, stats: {}, warnings: [], leaks: null, ...d }, { train: 7, val: 2, test: 1 }, [{ key: 'train', label: 'Train', n: 7, cls: 'train' }, { key: 'val', label: 'Validation', n: 2, cls: 'val' }], driftSaid);
    return previewBox;
  };
  assert.equal(draw({}, true).querySelector('.ds-ok'), null, 'the line under the fields already warns');
  const video = [{ code: 'video_split', video: 'v1', name: 'clip.mp4', segments: 10, parts: ['val'], gap: 4 }, { code: 'video_parts_shared', videos: 1 }];
  const cut = draw({ warnings: video }, false);
  assert.equal(cut.querySelector('.ds-ok'), null);
  assert.ok(cut.querySelector('.ds-shared'));
});

const ITEMS = [{ key: 'train', label: 'Train', n: 30, cls: 'train' }, { key: 'val', label: 'Validation', n: 15, cls: 'val' }, { key: 'test', label: 'Test', n: 15, cls: 'test' }];

/** Draws the preview of a split with these class counts and warnings, and returns the box. */
function previewOf(stats, warnings = [], items = ITEMS, leaks = null) {
  const previewBox = document.createElement('div');
  const host = { step: { projectId: 1, ctx: { project: { task: 'detection', capabilities: CAPABILITIES.detection } } }, cls: false, previewBox, allowBox: document.createElement('input') };
  drawReport(host, { options: {}, stats, warnings, leaks }, { train: 30, val: 15, test: 15 }, items);
  return previewBox;
}
test('the preview says how many images of the tasks stay out, next to the count (#2522)', () => {
  const box = previewOf({}, [{ code: 'unlabelled_left_out', images: 19 }]);
  assert.match(box.querySelector('h3 + p').textContent, /19 images of the chosen tasks stay out/);
  assert.equal(previewOf({}, []).querySelector('h3 + p'), null);
});

test('each fact is said once: the left-out images above the table, the unchecked duplicates by the leak report (#2578)', () => {
  const box = previewOf({}, [{ code: 'unlabelled_left_out', images: 19 }, { code: 'unreviewed_left_out', images: 2 }, { code: 'no_curation' }], ITEMS, { pairs: 0, checked: ['exact'] });
  assert.equal(box.querySelectorAll('.ds-warns li').length, 0);
  assert.match(box.querySelector('h3 + p').textContent, /21 images of the chosen tasks stay out/);
});

test('#4174: the images accepted in a batch have a line of their own, with the link to the review that shows them', () => {
  const box = previewOf({}, [{ code: 'unreviewed_left_out', images: 2 }, { code: 'batch_left_out', images: 3 }]);
  assert.match(box.querySelector('h3 + p').textContent, /^2 images of the chosen tasks stay out/);
  const line = box.querySelector('.ds-batch-out');
  assert.match(line.textContent, /^3 images accepted in a batch stay out until they are checked\. Check in the review$/);
  assert.equal(line.querySelector('a').getAttribute('href'), '/projects/1/annotate?mode=review&filter=batch');
  assert.equal(box.querySelectorAll('.ds-warns li').length, 0, 'said once');
  assert.equal(previewOf({}, []).querySelector('.ds-batch-out'), null);
});

test('the class table header says what its percentages are a share of (#2522)', () => {
  const box = previewOf({ train: { images: 3, objects: { a: 2 } }, val: { images: 1, objects: { a: 2 } } });
  assert.match(box.querySelector('tr.sub th').textContent, /% = share of the class in each part/);
});

test('the shares of a class in the parts add up to 100, not 101 by rounding (#3574)', () => {
  const box = previewOf({ train: { images: 30, objects: { a: 30 } }, val: { images: 15, objects: { a: 5 } }, test: { images: 15, objects: { a: 5 } } });
  const shares = [...box.querySelectorAll('td .ds-share')].map((x) => parseInt(x.textContent, 10));
  assert.equal(shares.reduce((a, n) => a + n, 0), 100, '75/12.5/12.5 shows 75/13/12, not 75/13/13');
});

const STATS = {
  train: { images: 30, objects: { common: 500, rare: 400, tiny: 2 } },
  val: { images: 15, objects: { common: 200, rare: 0, tiny: 1 } },
  test: { images: 15, objects: { common: 200, rare: 400, tiny: 1 } },
};

test('the preview ranks the classes with a part that lacks them first and marks that 0 with an icon and a hidden text (#867)', () => {
  const box = previewOf(STATS);
  const rows = [...box.querySelectorAll('tr')].filter((r) => r.querySelector('th[scope=row]') && ['common', 'rare', 'tiny'].includes(r.querySelector('th').textContent));
  assert.deepEqual(rows.map((r) => r.querySelector('th').textContent), ['rare', 'tiny', 'common'], 'rare is missing from validation: it leads although tiny has fewer in all');
  const zero = rows[0].querySelector('td.ds-zero');
  assert.ok(zero, 'the cell of the missing class is marked');
  assert.equal(zero.querySelector('strong').textContent, '0');
  assert.ok(zero.querySelector('svg'), 'with an icon, not by colour alone');
  assert.equal(zero.querySelector('.sr-only').textContent.trim(), en['ds.zero_sr']);
  assert.equal(zero.title, en['ds.zero_help'].replace('{class}', 'rare').replace('{part}', 'Validation'));
  assert.equal(rows[0].classList.contains('ds-rare'), true);
  assert.equal(rows[2].querySelectorAll('td.ds-zero').length, 0);
});

test('a preview where parts of one video would be on both sides of the split shows the optimistic-scores alert (#2093)', () => {
  assert.equal(previewOf(STATS).querySelector('.ds-shared'), null);
  const alert = previewOf(STATS, [{ code: 'video_parts_shared', video: 'a.mp4' }]).querySelector('.ds-shared');
  assert.equal(alert.getAttribute('role'), 'alert');
  assert.equal(alert.textContent, en['ds.w_video_parts_shared']);
});

test('a 0 in a part that has no images is not marked: nobody lacks a class there (#867)', () => {
  const empty = ITEMS.map((x) => (x.key === 'val' ? { ...x, n: 0 } : x));
  const stats = { ...STATS, val: { images: 0, objects: {} } };
  const box = previewOf(stats, [], empty);
  assert.equal(box.querySelectorAll('td.ds-zero').length, 0);
  assert.deepEqual([...box.querySelectorAll('tr.ds-rare')].map((r) => r.querySelector('th').textContent), []);
});

test('the preview of a regression version has no objects-per-class rows (#2234)', () => {
  const previewBox = document.createElement('div');
  const host = { step: { projectId: 1, ctx: { project: { task: 'regression', capabilities: CAPABILITIES.regression } } }, cls: false, previewBox, allowBox: document.createElement('input') };
  const stats = { train: { images: 30, objects: { brightness: 28 } }, val: { images: 15, objects: { brightness: 14 } } };
  drawReport(host, { options: {}, stats, warnings: [], leaks: null }, { train: 30, val: 15 }, ITEMS.slice(0, 2));
  assert.equal(previewBox.querySelector('tr.sub'), null);
  assert.ok(!previewBox.textContent.includes('brightness'));
  assert.ok(previewBox.querySelector('table.ds-table'));
});

test('#2294: the preview lists why each class is missing from the test part', () => {
  const missing = (cls, available, avoidable) => ({ code: 'class_missing', part: 'test', class: cls, available, avoidable, groups: null, parts: 3 });
  const box = previewOf(STATS, [missing('rare', 25, true), missing('tiny', 2, false)]);
  const list = box.querySelector('.ds-warn .ds-class-reasons');
  assert.ok(list, 'the reasons are listed under the warning');
  assert.deepEqual([...list.querySelectorAll('li')].map((li) => li.textContent), [
    `rare: ${en['ds.w_avoidable_other'].replace('{n}', '25')}`,
    `tiny: ${en['ds.w_unavoidable_other'].replace('{n}', '2')}`,
  ]);
  const line = list.closest('.ds-warn').textContent;
  assert.ok(!line.includes(en['ds.w_unavoidable_some_one'].replace('{n} of {total} ', '')), 'the line does not sum the reasons up as well');
});

test('a class with 1 or 2 images in a part is flagged in the table and listed in a warning box (#4108)', () => {
  const box = previewOf({ train: { images: 30, objects: { a: 20, b: 2 } }, val: { images: 15, objects: { a: 8, b: 1 } }, test: { images: 15, objects: { a: 2, b: 12 } } });
  assert.equal(box.querySelectorAll('td.ds-few').length, 3);
  const warn = box.querySelector('details.ds-few-box');
  assert.match(warn.querySelector('summary').textContent, /fewer than 3 images in a part/);
  assert.equal(warn.querySelectorAll('li').length, 2);
  assert.match(warn.textContent, /b: 2 in train, 1 in validation/);
  assert.match(warn.textContent, /a: 2 in test/);
});

test('no warning box when every class has 3 or more images, or none, in each part (#4108)', () => {
  const box = previewOf({ train: { images: 30, objects: { a: 20, b: 3 } }, val: { images: 15, objects: { a: 8 } }, test: { images: 15, objects: { a: 5, b: 0 } } });
  assert.equal(box.querySelector('.ds-few-box'), null);
  assert.equal(box.querySelectorAll('td.ds-few').length, 0);
});

test('the warning box folds the classes past the fourth (#4108)', () => {
  const objects = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((k) => [k, 1]));
  const box = previewOf({ train: { images: 30, objects }, val: { images: 15, objects: {} }, test: { images: 15, objects: {} } });
  assert.equal(box.querySelectorAll('.ds-few-box > ul > li').length, 4);
  assert.match(box.querySelector('.ds-few-more summary').textContent, /2 more classes/);
});
