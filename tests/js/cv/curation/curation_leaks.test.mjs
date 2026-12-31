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
