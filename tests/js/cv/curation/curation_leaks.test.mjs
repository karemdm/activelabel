import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const { SHOWN, keptImage, leakHead, leaksBlock, shownImages } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_leaks.js');

const img = (id, part, state = 'active') => ({ id, name: `${id}.jpg`, part, state });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A block whose server answers `answer` and that records what it was asked. */
function blockWith(answer) {
  const asked = [];
  globalThis.fetch = async (url) => { asked.push(String(url)); return { ok: true, status: 200, text: async () => JSON.stringify(answer) }; };
  const calls = { select: [], count: [], split: 0 };
  const block = leaksBlock({ projectId: 1, task: () => 2, select: (ids) => calls.select.push(ids), changed: () => {}, openSplit: () => { calls.split += 1; }, count: (n) => calls.count.push(n) });
  return { block, asked, calls };
}

test('keptImage keeps the image chosen while it is active, else the first active one', () => {
  const images = [img('a', 'train', 'excluded'), img('b', 'train'), img('c', 'test')];
  assert.equal(keptImage(images), 'b');
  assert.equal(keptImage(images, 'c'), 'c');
  assert.equal(keptImage(images, 'a'), 'b');
  assert.equal(keptImage([img('a', 'train', 'excluded')]), null);
});

test('shownImages shows the first ones and puts the one kept in the last place when it is beyond them', () => {
  const images = Array.from({ length: SHOWN + 2 }, (_, k) => img(`i${k}`, 'train'));
  const shown = shownImages(images, `i${SHOWN + 1}`);
  assert.equal(shown.length, SHOWN);
  assert.equal(shown[SHOWN - 1].id, `i${SHOWN + 1}`);
});

test('leakHead names the parts the group crosses and how many images it has', () => {
  assert.equal(leakHead([img('a', 'train'), img('b', 'test'), img('c', 'test')]), 'Train × Test: 3 near-identical images');
});

test('the block lists each group with the part of each image, Select group and Exclude all but one', async () => {
  const group = { id: 'g0', images: [img('a', 'train'), img('b', 'val'), img('c', 'test', 'excluded')] };
  const { block, asked, calls } = blockWith({ version: 3, checked: true, partial: false, groups_total: 1, images_total: 3, groups: [group] });
  await block.load();
  assert.match(asked[0], /\/api\/projects\/1\/curation\/leaks\?offset=0&limit=20&task=2$/);
  assert.deepEqual(calls.count, [1]);
  const roles = [...block.node.querySelectorAll('.cur-role')].map((x) => x.textContent);
  assert.deepEqual(roles, ['Train', 'Validation', 'Test · Excluded']);
  assert.equal(block.node.querySelector('.is-kept').dataset.image, 'a');
  block.node.querySelector('[data-image="b"] button').click();
  assert.equal(block.node.querySelector('.is-kept').dataset.image, 'b');
  block.node.querySelector('[data-act="leaks-select"]').click();
  assert.deepEqual(calls.select, [['a', 'b']]);
  assert.equal(block.node.querySelector('[data-act="leaks-exclude-rest"]').disabled, false);
  assert.equal(block.node.querySelector('[data-act="leaks-exclude-rest"]').textContent, 'Exclude all but one');
});

test('a version is asked for when one is given, and a project without one offers the data split', async () => {
  const { block, asked, calls } = blockWith({ version: null, checked: false, partial: false, groups_total: 0, images_total: 0, groups: [] });
  await block.load(4);
  assert.match(asked[0], /version=4/);
  assert.deepEqual(calls.count, [null]);
  block.node.querySelector('[data-act="leaks-split"]').click();
  assert.equal(calls.split, 1);
});

test('a version without leaks says so and reads more groups only when there are more', async () => {
  const { block } = blockWith({ version: 1, checked: true, partial: false, groups_total: 0, images_total: 0, groups: [] });
  await block.load();
  assert.ok(block.node.querySelector('[data-testid="cur-leaks-none"]'));
  assert.equal(block.node.querySelector('[data-act="leaks-more"]'), null);
  await tick();
});

test('a version not checked yet says so, and a partial one says the report is partial', async () => {
  const unchecked = blockWith({ version: 2, checked: false, partial: false, groups_total: 0, images_total: 0, groups: [] });
  await unchecked.block.load();
  assert.ok(unchecked.block.node.textContent.includes('Split version 2'));
  assert.equal(unchecked.block.node.querySelector('.cur-leak-cards'), null);
  assert.ok(unchecked.block.node.textContent.includes('before the leak check'));
  assert.deepEqual(unchecked.calls.count, [null]);
  const group = { id: 'g0', images: [img('a', 'train'), img('b', 'val')] };
  const partial = blockWith({ version: 2, checked: true, partial: true, groups_total: 1, images_total: 2, groups: [group] });
  await partial.block.load();
  assert.equal(partial.block.node.querySelectorAll('.cur-leak-group').length, 1);
  assert.ok(partial.block.node.querySelectorAll('p.muted').length >= 3);
});

test('a group with more images than shown says how many are hidden, and one with nothing active cannot exclude', async () => {
  const many = Array.from({ length: SHOWN + 3 }, (_, k) => img(`i${k}`, 'train', 'excluded'));
  const { block } = blockWith({ version: 1, checked: true, partial: false, groups_total: 1, images_total: many.length, groups: [{ id: 'g0', images: many }] });
  await block.load();
  assert.ok(block.node.textContent.includes('3'));
  assert.equal(block.node.querySelector('.is-kept'), null);
  assert.equal(block.node.querySelector('[data-act="leaks-exclude-rest"]').disabled, true);
  assert.equal(block.node.querySelector('.cur-group-open'), null);
});

test('Load more reads the next page and appends its groups until none are left', async () => {
  const mk = (k) => ({ id: `g${k}`, images: [img(`a${k}`, 'train'), img(`b${k}`, 'val')] });
  const { block, asked } = blockWith({ version: 1, checked: true, partial: false, groups_total: 3, images_total: 6, groups: [mk(0), mk(1)] });
  await block.load();
  const button = block.node.querySelector('[data-act="leaks-more"]');
  assert.ok(button);
  globalThis.fetch = async (url) => { asked.push(String(url)); return { ok: true, status: 200, text: async () => JSON.stringify({ groups: [mk(2)] }) }; };
  button.click();
  await tick(); await tick();
  assert.match(asked[asked.length - 1], /offset=2/);
  assert.equal(block.node.querySelectorAll('.cur-leak-group').length, 3);
  assert.equal(block.node.querySelector('[data-act="leaks-more"]'), null);
});

test('a failed reading shows the loading line and keeps the count empty', async () => {
  const { block, calls } = blockWith({});
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => JSON.stringify({ detail: 'boom' }) });
  await block.load();
  assert.deepEqual(calls.count, [null]);
  assert.equal(block.node.querySelector('.cur-leak-cards'), null);
});
