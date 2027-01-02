import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { versionsTable } = await import('../../../../src/activelabel/web/static/js/cv/datasets/versions_table.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const version = (n, extra = {}) => ({ version: n, created: '2026-11-28T10:00:00Z', type: 'detection', sizes: { train: 30, val: 15, test: 15 },
  options: { split: { train: 50, val: 25, test: 25 } }, stats: {}, warnings: [], ...extra });

/** A step stand-in that records what the rows ask of it, and the state the table keeps. */
function stepOf(over = {}) {
  const calls = [];
  const fm = { projectId: 1, page: {}, ctx: { panels: { training: { startWith: (v) => calls.push(['train', v]) }, images: {} } }, showTab: (x) => calls.push(['tab', x]),
    openNew: (...a) => calls.push(['new', a[1] && a[1].version]), remove: (v) => calls.push(['remove', v.version]), editNote: (v) => calls.push(['note', v.version]) };
  const env = { open: new Set(), sort: { key: 'version', dir: 'descending' }, lead: null, toggle: (n) => calls.push(['toggle', n]), onSort: (s) => calls.push(['sort', s.key]), ...over };
  return { fm, env, calls };
}

test('versionsTable: a row has the version, the date, the total of images and a button that trains with it', () => {
  const { fm, env, calls } = stepOf({ lead: 2 });
  const box = versionsTable(fm, [version(2), version(1)], env);
  assert.ok(box.querySelector('table.dt.versions-table'));
  const rows = [...box.querySelectorAll('tbody tr')];
  assert.deepEqual(rows.map((r) => r.dataset.key), ['2', '1']);
  assert.match(rows[0].querySelector('.ds-version').textContent, /v2/);
  assert.equal(rows[0].querySelector('td.num').textContent, '60');
  assert.equal(rows[0].querySelector('.ds-parts-n'), null, 'the parts are in the detail, said once (#2636)');
  assert.ok(rows[0].querySelector('.ds-train-with').classList.contains('primary'), 'the lead version has the primary');
  assert.ok(!rows[1].querySelector('.ds-train-with').classList.contains('primary'));
  assert.equal(rows[1].querySelector('.ds-train-with').getAttribute('title'), null, 'no tooltip that repeats the label');
  rows[1].querySelector('.ds-train-with').click();
  assert.deepEqual(calls, [['tab', 'training'], ['train', 1]]);
});

test('versionsTable: the train button has a short text for a narrow window and keeps its whole name (#3651)', () => {
  const { fm, env } = stepOf({ lead: 2 });
  const button = versionsTable(fm, [version(2)], env).querySelector('.ds-train-with');
  assert.ok(button.querySelector('.ds-train-long').textContent);
  assert.ok(button.querySelector('.ds-train-short').textContent);
  assert.equal(button.getAttribute('aria-label'), button.querySelector('.ds-train-long').textContent);
});

test('versionsTable: the toggle asks the step to unfold, and an unfolded version shows its details under the row', () => {
  const { fm, env, calls } = stepOf();
  env.open.add(1);
  const box = versionsTable(fm, [version(2), version(1)], env);
  assert.equal(box.querySelectorAll('tr.dt-detail').length, 1);
  assert.ok(box.querySelector('tr.dt-detail #ds-v1 .ds-bar'));
  assert.equal(box.querySelector('tr[data-key="1"] .ds-toggle').getAttribute('aria-expanded'), 'true');
  box.querySelector('tr[data-key="2"] .ds-toggle').click();
  assert.deepEqual(calls, [['toggle', 2]]);
});

test('versionsTable: the checks cell counts the warnings, says a version is incomplete and a version that cannot train is off', () => {
  const { fm, env } = stepOf();
  const warned = version(3, { warnings: [{ code: 'part_empty', part: 'val' }, { code: 'few_images', part: 'test' }] });
  const empty = version(2, { sizes: { train: 30, val: 0, test: 15 } });
  const incomplete = version(1, { incomplete: true });
  const box = versionsTable(fm, [warned, empty, incomplete], env);
  const cell = (n) => box.querySelector(`tr[data-key="${n}"] td:nth-child(5)`);
  assert.match(cell(3).querySelector('.ds-badge.warn').textContent, /\d/);
  assert.ok(cell(3).querySelector('.ds-badge.warn').title.length > 0);
  assert.ok(cell(1).querySelector('.ds-badge.bad'));
  assert.equal(box.querySelector('tr[data-key="2"] .ds-train-with').getAttribute('aria-disabled'), 'true');
  assert.ok(box.querySelector('tr[data-key="2"] .ds-train-with').title, 'the reason is its tooltip');
  assert.equal(box.querySelector('tr[data-key="1"] .ds-train-with').getAttribute('aria-disabled'), 'true');
});

test('versionsTable: the menu has a new version from this one, the note (#1771) and Delete after a separator; the heads sort', () => {
  const { fm, env, calls } = stepOf();
  const box = versionsTable(fm, [version(2), version(1)], env);
  document.body.appendChild(box);
  box.querySelector('tr[data-key="2"] .ds-menu').click();
  const items = [...document.querySelectorAll('.menu [role="menuitem"]')];
  assert.deepEqual(items.map((x) => x.textContent), [en['ds.new_from'], en['ds.note_edit'], en['ds.delete']]);
  assert.ok(document.querySelector('.menu [role="separator"]'));
  items[0].click();
  box.querySelector('tr[data-key="2"] .ds-menu').click();
  [...document.querySelectorAll('.menu [role="menuitem"]')][1].click();
  box.querySelector('tr[data-key="2"] .ds-menu').click();
  [...document.querySelectorAll('.menu [role="menuitem"]')][2].click();
  box.querySelector('[data-sort="images"]').click();
  assert.deepEqual(calls, [['new', 2], ['note', 2], ['remove', 2], ['sort', 'images']]);
  assert.equal(box.querySelector('th[aria-sort]').getAttribute('aria-sort'), 'descending');
  box.remove();
});

test('versionsTable: the split, the origin and the note are columns of their own, K-fold with its asked test share (#1771)', () => {
  const { fm, env } = stepOf();
  const kfold = version(3, { options: { kfold: 5, split: { train: 90, val: 0, test: 10 }, base_version: 1 }, note: 'more images' });
  const box = versionsTable(fm, [kfold, version(1)], env);
  const split = [...box.querySelectorAll('.ds-split-cell')].map((c) => c.textContent);
  assert.deepEqual(split, ['5 folds + test 10%from v1', '50/25/25%']);
  assert.equal(box.querySelector('.ds-note-cell').textContent, 'more images');
  const secondary = [...box.querySelectorAll('thead th.dt-secondary')].map((h) => h.textContent);
  assert.ok(!secondary.includes('Requested split') && !secondary.includes('Note'), 'shown on every width but a phone');
});

test('versionsTable: a regression version shows its targets, not a class balance of the target (#2234)', () => {
  const { fm, env } = stepOf();
  env.open.add(1);
  const per = { images: 30, objects: { brightness: 28 } };
  const targets = [{ target: 'brightness', edges: [0, 1], parts: {}, outliers: [] }];
  const withClasses = versionsTable(fm, [version(1, { stats: { train: per, val: per, test: per } })], env);
  assert.ok(withClasses.querySelector('#ds-v1 .ds-card-balance'), 'a detection version keeps the class balance');
  const regression = versionsTable(fm, [version(1, { type: 'regression', stats: { train: per, val: per, test: per, targets } })], env);
  const summaries = [...regression.querySelectorAll('#ds-v1 .ds-card-balance summary')].map((s) => s.textContent);
  assert.ok(!summaries.includes(en['dist.balance_title']), summaries.join('|'));
});

test('versionsTable: aria-controls names the card only while it is unfolded (#2614)', () => {
  const { fm, env } = stepOf();
  env.open.add(2);
  const box = versionsTable(fm, [version(1), version(2)], env);
  assert.equal(box.querySelector('.ds-toggle[data-n="1"]').getAttribute('aria-controls'), null);
  assert.equal(box.querySelector('.ds-toggle[data-n="2"]').getAttribute('aria-controls'), 'ds-v2');
});

test('versionsTable: a version with leaks counts them in its checks, not "no warnings" (#2818)', () => {
  const { fm, env } = stepOf();
  const leaky = version(2, { warnings: [{ code: 'split_leaks', pairs: 15, images: 18 }, { code: 'no_curation' }] });
  fm.ctx.project = { counts: { analyzed: 24 } };   // the curation ran: "not checked" no longer counts
  const box = versionsTable(fm, [leaky, version(1)], env);
  const cell = (n) => box.querySelector(`tr[data-key="${n}"] td:nth-child(5)`);
  const badge = cell(2).querySelector('.ds-badge.warn');
  assert.match(badge.textContent, /^1 \(/);
  assert.equal(badge.getAttribute('tabindex'), '0', '#3856: the keyboard reaches what the warnings are');
  assert.match(badge.querySelector('.sr-only').textContent, /leakage/i, '#3856: and a screen reader reads it');
  assert.match(badge.title, new RegExp(en['ds.warn_g_leaks'].replace('{n}', '1').replace(/[()]/g, '\\$&')));
  assert.equal(cell(1).querySelector('.ds-badge'), null);
});

test('versionsTable: while the leaks are checked again in the background the row and the card say so, not "no warnings" (#3124)', () => {
  const { fm, env } = stepOf({ open: new Set([2]) });
  const box = versionsTable(fm, [version(2, { leaks_checking: true }), version(1, { leaks_checking: false })], env);
  const cell = (n) => box.querySelector(`tr[data-key="${n}"] td:nth-child(5)`);
  assert.match(cell(2).textContent, /^… \(/);
  assert.equal(cell(2).firstChild.title, en['leaks.checking']);
  assert.equal(cell(1).firstChild.title, en['ds.checks_ok']);
  const status = box.querySelector('#ds-v2 .leak-checking');
  assert.equal(status.textContent, en['leaks.checking']);
  assert.equal(status.getAttribute('role'), 'status');
  assert.equal(status.parentElement.lastElementChild, status, '#4571: last in the column, so it moves no button above it');
  assert.ok(status.previousElementSibling.classList.contains('ds-export'));
});
