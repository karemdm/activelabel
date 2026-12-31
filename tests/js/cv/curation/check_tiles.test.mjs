import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const { checkLimits, checkPanel, checkTile, chipHelp, chipName, tileFigure, tileFind, tileName, tileTone } = await import('../../../../src/activelabel/web/static/js/cv/curation/check_tiles.js');
const { DIST, KEPT, LABELS, LOW, SEARCH } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_tiles.js');
const { ANY } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_address.js');

test('#3650: a tile has an icon, the count, the short name and one short line; the whole text is its tooltip', () => {
  const picked = [];
  const tile = checkTile({ key: 'dark', info: false, count: 3, chosen: true, enabled: true, onPick: (k) => picked.push(k) });
  assert.equal(tile.getAttribute('role'), 'radio');
  assert.equal(tile.getAttribute('aria-checked'), 'true');
  assert.equal(tile.tabIndex, 0);
  assert.ok(tile.querySelector('.cur-tile-icon svg'));
  assert.equal(tile.querySelector('.cur-tile-count').textContent, '3');
  assert.equal(tile.querySelector('.cur-tile-label').textContent, chipName('dark', false));
  assert.equal(tile.querySelector('.cur-tile-find').textContent, tileFind('dark'));
  assert.equal(tile.title, chipHelp('dark'));
  assert.equal(tile.dataset.tone, 'warn');
  tile.click();
  assert.deepEqual(picked, ['dark']);
});

test('#3650: a check that found nothing steps back; one not measured says Not run and a dashed border', () => {
  const empty = checkTile({ key: 'blurry', info: false, count: 0, chosen: false, enabled: false, onPick: () => {} });
  assert.ok(empty.classList.contains('is-empty'));
  assert.equal(empty.dataset.tone, 'neutral');
  assert.equal(empty.getAttribute('aria-disabled'), 'true');
  assert.equal(empty.tabIndex, -1);
  const pending = checkTile({ key: 'blurry', info: false, count: null, chosen: false, enabled: false, onPick: () => {} });
  assert.ok(pending.classList.contains('is-pending') && !pending.classList.contains('is-empty'));
  assert.equal(pending.querySelector('.cur-tile-count').textContent, 'Not run');
  assert.ok(pending.title.endsWith('Run the analysis to count this check'), '#3978: the tooltip says what to do');
  assert.equal(pending.dataset.act, undefined);
});

test('#3978: no tile keeps a dash; a panel tile not run says to open it, a tool shows no figure', () => {
  assert.equal(tileFigure('dark', 1200), (1200).toLocaleString('en'));
  assert.equal(tileFigure('dark', null), 'Not run');
  assert.equal(tileFigure(SEARCH, null), null);
  assert.equal(tileFigure(DIST, null), null);
  const labels = checkTile({ key: LABELS, info: false, count: null, chosen: false, enabled: true, onPick: () => {}, panel: true });
  assert.equal(labels.querySelector('.cur-tile-count').textContent, 'Not run');
  assert.ok(labels.title.endsWith('Open the tile to run it.'));
  assert.ok(!labels.classList.contains('is-pending'), 'it still opens its panel');
  const search = checkTile({ key: SEARCH, info: false, count: null, chosen: false, enabled: true, onPick: () => {}, panel: true });
  assert.equal(search.querySelector('.cur-tile-count'), null);
  assert.ok(!search.textContent.includes('\u2013'));
});

test('#3650: the tone of the icon follows the kind of check, only when it found something', () => {
  assert.equal(tileTone('file_missing', 2), 'danger');
  assert.equal(tileTone('grayscale', 1), 'info');
  assert.equal(tileTone(KEPT, 1), 'success');
  assert.equal(tileTone('near_duplicate', 1), 'warn');
  assert.equal(tileTone('', 40), 'neutral');
  assert.equal(tileTone('dark', 0), 'neutral');
  assert.equal(tileTone('dark', null), 'neutral');
});

test('#3650: the names and lines of All, Only with issues, the exact duplicates, low uniqueness and kept', () => {
  assert.equal(chipName('', false), 'All');
  assert.equal(chipName(ANY, false), 'Only with issues');
  assert.equal(chipName(LOW, false), 'Low uniqueness');
  assert.equal(chipName(KEPT, false), 'Kept');
  assert.equal(tileName('exact_duplicate', false), 'Same image');
  assert.equal(chipName('exact_duplicate', false), 'Same image (equal hash)');
  assert.equal(tileFind(ANY), 'Any problem');
  assert.equal(tileFind(LOW), 'Much like others');
  assert.equal(tileName('dark', false), chipName('dark', false));
  assert.equal(tileFind('nothing,known'), '', 'an old address has no line');
});

test('#3650: the limits of a check, in the order of the Limits panel, only those the summary has', () => {
  const th = { dark: 40, blur_floor: 10, blur_ceiling: 150, blur_relative: 0.3, phash_distance: 6 };
  assert.deepEqual(checkLimits('dark', th), [{ key: 'dark', value: 40 }]);
  assert.deepEqual(checkLimits('blurry', th).map((l) => l.key), ['blur_floor', 'blur_ceiling', 'blur_relative']);
  assert.deepEqual(checkLimits('near_duplicate', th), [{ key: 'phash_distance', value: 6 }]);
  assert.deepEqual(checkLimits('grayscale', th), []);
  assert.deepEqual(checkLimits('dark', null), []);
});

test('#3650: the panel of the chosen check has its name, the whole text and its limits with the way to change them', () => {
  assert.equal(checkPanel({ key: '', info: false, thresholds: {}, onLimits: () => {} }), null, 'All has no panel');
  let opened = 0;
  const panel = checkPanel({ key: 'dark', info: false, thresholds: { dark: 40 }, onLimits: () => { opened += 1; } });
  assert.equal(panel.dataset.issue, 'dark');
  assert.equal(panel.querySelector('.cur-check-panel-name').textContent, chipName('dark', false));
  assert.equal(panel.querySelector('p.muted').textContent, chipHelp('dark'));
  assert.match(panel.querySelector('.cur-check-panel-limits span').textContent, /40$/);
  panel.querySelector('[data-act="open-limits"]').click();
  assert.equal(opened, 1);
  const none = checkPanel({ key: 'grayscale', info: true, thresholds: { dark: 40 }, onLimits: () => {} });
  assert.equal(none.querySelector('.cur-check-panel-limits'), null, 'a check without a limit has no limits line');
});
