import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { leakPartName, kindText, checkedText, uncheckedNotes, openLeakPairs, leakPanel, groupLeakLine } = await import('../../../../src/activelabel/web/static/js/cv/datasets/leaks.js');

const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const full = { checked: ['exact', 'phash', 'map'], unchecked: {} };

test('leakPartName names the parts and counts folds from 1', () => {
  assert.equal(leakPartName('train'), en['ds.part_train']);
  assert.equal(leakPartName('val'), en['ds.part_val']);
  assert.equal(leakPartName('test'), en['ds.part_test']);
  assert.equal(leakPartName('fold0'), 'Fold 1');
  assert.equal(leakPartName('fold3'), 'Fold 4');
});

test('kindText says how a pair was found, with its distance when it means something', () => {
  assert.equal(kindText({ kind: 'exact' }), 'same content');
  assert.equal(kindText({ kind: 'phash', distance: 1 }), 'similar appearance · 1 bit apart');
  assert.equal(kindText({ kind: 'phash', distance: 3 }), 'similar appearance · 3 bits apart');
  assert.equal(kindText({ kind: 'map', distance: 0.5 }), 'similarity map · distance 0.5');
});

test('checkedText joins the ways of comparing that ran', () => {
  assert.equal(checkedText(full), 'same content, similar appearance, similarity map');
  assert.equal(checkedText({}), '');
});

test('uncheckedNotes advises what is missing, counts what was left out, or says nothing', () => {
  assert.deepEqual(uncheckedNotes({ checked: ['exact'], unchecked: {} }), [en['leaks.no_phash'], en['leaks.no_map']]);
  assert.deepEqual(uncheckedNotes({ checked: ['exact', 'phash', 'map'], unchecked: { phash: 1, map: 4 } }),
    ['1 image was not measured by Curation.', '4 images are not on the similarity map.']);
  assert.deepEqual(uncheckedNotes({ checked: ['exact', 'phash', 'map'], unchecked: { phash: 0, map: 0 } }), []);
  assert.deepEqual(uncheckedNotes(full), []);
});

test('leakPanel is null for a version made before the check existed', () => {
  assert.equal(leakPanel(undefined, 1), null);
  assert.equal(leakPanel(null, 1), null);
  assert.equal(leakPanel('old', 1), null);
});

test('leakPanel says none were found and what was compared; compact leaves it out', () => {
  const none = leakPanel({ ...full, pairs: 0, images: 0 }, 1);
  assert.ok(none.classList.contains('leak-none'));
  assert.match(none.textContent, /No near-identical images in different parts/);
  assert.match(none.textContent, /Compared by: same content, similar appearance, similarity map\./);
  assert.equal(none.querySelector('[role="alert"]'), null);
  assert.equal(leakPanel({ ...full, pairs: 0, images: 0 }, 1, true), null);
});

test('leakPanel does not say "none found" when only identical copies were compared (#2522)', () => {
  const none = leakPanel({ checked: ['exact'], unchecked: { phash: 3, map: 3 }, pairs: 0, images: 0 }, 1);
  assert.ok(none.classList.contains('ds-info'));
  assert.ok(!none.classList.contains('ds-ok'));
  assert.doesNotMatch(none.textContent, /No near-identical images/);
  assert.match(none.textContent, /near-identical images were not checked/);
});

test('leakPanel alerts with the pairs, the pairs per part and a button to see them', () => {
  const report = {
    ...full, pairs: 5, images: 8, by_kind: { exact: 1, phash: 4, map: 0 },
    by_parts: [{ parts: ['train', 'val'], pairs: 3 }, { parts: ['train', 'fold1'], pairs: 2 }],
    examples: [{ a: 1, b: 2, parts: ['train', 'val'], kind: 'exact', distance: 0 }],
  };
  const panel = leakPanel(report, 7);
  assert.equal(panel.getAttribute('role'), 'alert');
  assert.match(panel.textContent, /5 pairs of near-identical images in different parts \(8 images\)/);
  const lines = [...panel.querySelectorAll('.leak-between li')].map((li) => li.textContent);
  assert.deepEqual(lines, [`${en['ds.part_train']} × ${en['ds.part_val']}: 3`, `${en['ds.part_train']} × Fold 2: 2`]);
  assert.match(panel.textContent, /Compared by/);
  assert.doesNotMatch(leakPanel(report, 7, true).textContent, /Compared by/);
  const one = leakPanel({ ...report, pairs: 1, images: 2 }, 7);
  assert.match(one.textContent, /1 pair of near-identical images/);
  assert.equal(document.querySelector('dialog'), null);
  panel.querySelector('button.leak-see').click();
  assert.ok(document.querySelector('dialog.leak-dialog[open]'));
  document.querySelector('dialog.leak-dialog').close();
});

test('leakPanel of a saved version opens its groups in the Leaks tile of Curation; a preview has no such button', () => {
  const report = { ...full, pairs: 2, images: 3, by_parts: [], examples: [] };
  assert.equal(leakPanel(report, 7).querySelector('[data-act="leaks-curation"]'), null);
  let opened = 0;
  const button = leakPanel(report, 7, true, () => { opened += 1; }).querySelector('[data-act="leaks-curation"]');
  assert.equal(button.textContent, en['leaks.open_curation']);
  button.click();
  assert.equal(opened, 1);
});

test('openLeakPairs shows each pair side by side with thumbnails and removes itself on close', () => {
  const report = {
    ...full, pairs: 2, images: 3,
    examples: [
      { a: 11, b: 12, parts: ['train', 'fold1'], kind: 'phash', distance: 3, video: true },
      { a: 13, b: 14, parts: ['val', 'test'], kind: 'exact', distance: 0 },
    ],
  };
  const dlg = openLeakPairs(report, 9);
  assert.ok(document.body.contains(dlg));
  const rows = dlg.querySelectorAll('li.leak-pair');
  assert.equal(rows.length, 2);
  const srcs = [...rows[0].querySelectorAll('img')].map((i) => i.getAttribute('src'));
  assert.deepEqual(srcs, ['/api/projects/9/images/11/thumb', '/api/projects/9/images/12/thumb']);
  assert.equal(rows[0].querySelectorAll('figcaption')[1].textContent, 'Fold 2 · 12');
  assert.match(rows[0].querySelector('.leak-kind').textContent, /similar appearance · 3 bits apart · frames of the same video/);
  assert.doesNotMatch(rows[1].querySelector('.leak-kind').textContent, /same video/);
  assert.doesNotMatch(dlg.textContent, /Showing/);
  dlg.close();
  assert.equal(document.body.contains(dlg), false);
});

test('openLeakPairs says how many of the pairs are shown when there are more', () => {
  const dlg = openLeakPairs({ ...full, pairs: 40, images: 70, examples: [{ a: 1, b: 2, parts: ['train', 'val'], kind: 'exact', distance: 0 }] }, 1);
  assert.match(dlg.textContent, /Showing 1 of 40 pairs\./);
  dlg.close();
});

test('a group in more than one part is an alert, with or without near-identical pairs (#976)', () => {
  const groups = { count: 1, examples: [{ group: 'site-3', parts: ['train', 'fold1'] }] };
  assert.equal(groupLeakLine({ ...full, pairs: 0 }), null);
  assert.equal(groupLeakLine({ ...full, pairs: 0, groups: { count: 0, examples: [] } }), null);
  const line = groupLeakLine({ ...full, groups });
  assert.ok(line.textContent.includes('1 group is in more than one part:'));
  assert.ok(line.textContent.includes(`site-3 (${en['ds.part_train']} × Fold 2)`));
  const alone = leakPanel({ ...full, pairs: 0, groups }, 1, true);
  assert.equal(alone.getAttribute('role'), 'alert');
  assert.ok(alone.querySelector('.leak-groups'));
  const both = leakPanel({ ...full, pairs: 1, images: 2, by_parts: [], groups }, 1);
  assert.ok(both.querySelector('.leak-groups') && both.querySelector('.leak-see'));
});

test('leakPanel: a saved version checked again after the curation says the leaks were found later (#2818)', () => {
  const report = { ...full, pairs: 15, images: 18, by_parts: [{ parts: ['train', 'val'], pairs: 9 }], examples: [], rechecked: true };
  const panel = leakPanel(report, 1, true);
  assert.equal(panel.querySelector('.leak-rechecked').textContent, en['leaks.rechecked']);
  assert.equal(leakPanel({ ...report, rechecked: undefined }, 1, true).querySelector('.leak-rechecked'), null);
});

test('the Close button of the pairs dialog closes and removes it', () => {
  const dlg = openLeakPairs({ ...full, pairs: 1, images: 2, examples: [{ a: 1, b: 2, parts: ['train', 'val'], kind: 'exact', distance: 0 }] }, 1);
  const close = [...dlg.querySelectorAll('button')].find((b) => b.textContent === en['common.close']);
  close.click();
  assert.equal(document.body.contains(dlg), false);
});

test('leakPanel with pairs lists what could not be compared, after what was compared', () => {
  const report = { checked: ['exact'], unchecked: {}, pairs: 1, images: 2, by_parts: [], examples: [] };
  const text = leakPanel(report, 1).querySelector('.ds-help').textContent;
  assert.match(text, /Compared by: same content\./);
  assert.ok(text.includes(en['leaks.no_phash']));
  assert.ok(text.includes(en['leaks.no_map']));
});
