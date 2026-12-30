import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { borderChip, borderText, classPairsBlock, pctText, shareText } = await import('../../../../src/activelabel/web/static/js/cv/explore/class_pairs.js');

setMessages({
  'cpair.title': 'Classes that get confused',
  'cpair.intro': 'Intro',
  'cpair.summary': '{images} images of {classes} classes',
  'cpair.share': '{pct} of {from} ({n} of {total}) near {to}',
  'cpair.pair': '{a} x {b}',
  'cpair.show': 'Show border',
  'cpair.border_of': 'Border between {a} and {b}: {n} images',
  'cpair.col.pair': 'Pair', 'cpair.col.neighbours': 'Nearest', 'cpair.col.share': 'Overall', 'cpair.col.centroid': 'Centres', 'cpair.col.border': 'Border',
  'cpair.share_short': '{from} → {to}: {pct} ({n} of {total})', 'cpair.no_confusion': 'No pair confused',
  'cpair.border_scope': 'Border {a} × {b}', 'gal.remove': 'Remove the filter {name}',
  'cpair.none': 'Needs two classes ({images})',
  'cpair.failed': 'Could not read',
  'sim.compute': 'Compute map',
}, 'en');

const PAIR = { a: 'cat', b: 'lynx', size_a: 3, size_b: 4, count_ab: 2, count_ba: 1, share_ab: 0.6667, share_ba: 0.25, share: 0.4286, centroid: 0.9512, border: ['c1', 'l1'] };

async function withAnswer(answer, fn, status = 200) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: status === 200, status, text: async () => JSON.stringify(answer) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('the texts of a pair: both directions, the overall share and the border line', () => {
  assert.equal(pctText(0.4286), '42.9%');
  assert.equal(pctText(undefined), '0%');
  assert.equal(shareText(PAIR, 'a'), '66.7% of cat (2 of 3) near lynx');
  assert.equal(shareText(PAIR, 'b'), '25% of lynx (1 of 4) near cat');
  assert.equal(borderText(PAIR), 'Border between cat and lynx: 2 images');
});

test('#1740: without the embeddings the block is hidden: the map block says so and has the one compute button', async () => {
  const block = classPairsBlock({ projectId: 3, onPair: () => {} });
  assert.equal(block.node.hidden, true, 'hidden before the first read');
  const asked = await withAnswer({ ready: false }, () => block.load());
  assert.deepEqual(asked, ['/api/projects/3/curation/similarity/class-pairs']);
  assert.equal(block.node.hidden, true);
  assert.equal(block.node.querySelectorAll('button').length, 0);
  await withAnswer({ ready: true, images: 7, classes: 2, pairs: [] }, () => block.load());
  assert.equal(block.node.hidden, false);
  assert.match(block.node.textContent, /No pair confused/);
  assert.equal(block.node.querySelector('table'), null);
});

test('#1740: the table cells are short, with the whole sentence in the tooltip; the border chip clears with its ✕', async () => {
  const block = classPairsBlock({ projectId: 3, onPair: () => {} });
  await withAnswer({ ready: true, images: 7, classes: 2, pairs: [PAIR] }, () => block.load());
  const cell = block.node.querySelector('.cpair-shares div');
  assert.match(cell.textContent, /^cat → lynx: 66\.7% \(2 of 3\)/);
  assert.equal(cell.title, '66.7% of cat (2 of 3) near lynx');
  assert.equal(block.node.querySelector('.tr-table-wrap'), null, 'no sideways scroll');
  let cleared = 0;
  const chip = borderChip(PAIR, () => { cleared += 1; });
  assert.equal(chip.firstChild.textContent, 'Border cat × lynx');
  chip.querySelector('.chip-x').click();
  chip.querySelector('.chip-x').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete' }));
  assert.equal(cleared, 2);
  assert.equal(chip.querySelector('.chip-x').getAttribute('aria-label'), 'Remove the filter Border cat × lynx');
});

test('a pair opens its border images, and a pair without border cannot', async () => {
  const opened = [];
  const block = classPairsBlock({ projectId: 3, onPair: (p) => opened.push(p) });
  const empty = { ...PAIR, a: 'car', b: 'dog', border: [] };
  await withAnswer({ ready: true, images: 7, classes: 2, pairs: [PAIR, empty] }, () => block.load());
  assert.match(block.node.textContent, /7 images of 2 classes/);
  const rows = block.node.querySelectorAll('tbody tr');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].querySelector('th').textContent, 'cat x lynx');
  assert.match(rows[0].textContent, /42\.9%/);
  assert.match(rows[0].textContent, /95\.1%/);
  rows[0].querySelector('button').click();
  assert.deepEqual(opened, [PAIR]);
  assert.equal(rows[1].querySelector('button').disabled, true);
});

test('fewer than two classes, and a failed read, say so', async () => {
  const block = classPairsBlock({ projectId: 3, onPair: () => {} });
  await withAnswer({ ready: true, images: 4, classes: 1, pairs: [] }, () => block.load());
  assert.match(block.node.textContent, /Needs two classes \(4\)/);
  await withAnswer({ code: 'x', detail: 'boom' }, () => block.load(), 404);
  await tick();
  assert.match(block.node.textContent, /Could not read/);
});

test('#3226: a read that fails while the map is computed is not reported, and the block stays hidden', async () => {
  let busy = true;
  const block = classPairsBlock({ projectId: 3, onPair: () => {}, busy: () => busy });
  await withAnswer({ code: 'x', detail: 'boom' }, () => block.load(), 500);
  await tick();
  assert.equal(block.node.hidden, true);
  assert.doesNotMatch(block.node.textContent, /Could not read/);
  busy = false;   // the same failure with no computation is a real one
  await withAnswer({ code: 'x', detail: 'boom' }, () => block.load(), 500);
  await tick();
  assert.equal(block.node.hidden, false);
  assert.match(block.node.textContent, /Could not read/);
});
