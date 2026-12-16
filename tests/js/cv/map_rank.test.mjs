import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { ORDERS, coverageCells, orderControl, rankChoices, readOrder, rememberOrder } = await import('../../../src/activelabel/web/static/js/cv/map_rank.js');

setMessages({
  'sim.order_by': 'Order clusters by', 'sim.order.size': 'Size', 'sim.order.coverage': 'Lowest coverage',
  'sim.cov_none': 'no annotation', 'sim.cov_of_one': '{done} of {n} image annotated', 'sim.cov_of_other': '{done} of {n} images annotated',
}, 'en');

const row = (n, count, kind = 'cluster') => ({ value: kind === 'none' ? 'none' : `cluster:${n}`, count, kind });
const CHOICES = [row(0, 10), row(1, 30), row(2, 20), row(3, 0), row(null, 5, 'none')];
const stat = (group, size, labelled) => [group, { group, size, labelled, annotated: size ? labelled / size : 0 }];
const STATS = new Map([stat(0, 10, 5), stat(1, 30, 0), stat(2, 20, 20), stat(3, 0, 0), stat(-1, 5, 0)]);

test('the order is kept for each project and falls back to size', () => {
  localStorage.clear();
  assert.deepEqual(ORDERS, ['size', 'coverage']);
  assert.equal(readOrder(1), 'size');
  rememberOrder(1, 'coverage');
  assert.equal(readOrder(1), 'coverage');
  assert.equal(readOrder(2), 'size');
  localStorage.setItem('al-map-order:3', 'nonsense');
  assert.equal(readOrder(3), 'size');
});

test('by size the largest cluster is first; the empty ones and the images without a cluster stay last', () => {
  assert.deepEqual(rankChoices(CHOICES, STATS, 'size').map((c) => c.value), ['cluster:1', 'cluster:2', 'cluster:0', 'cluster:3', 'none']);
});

test('by coverage the cluster without annotation comes first, then the lowest, the largest on a tie', () => {
  assert.deepEqual(rankChoices(CHOICES, STATS, 'coverage').map((c) => c.value), ['cluster:1', 'cluster:0', 'cluster:2', 'cluster:3', 'none']);
  const tie = new Map([stat(0, 10, 0), stat(1, 30, 0), stat(2, 20, 0)]);
  assert.deepEqual(rankChoices(CHOICES.slice(0, 3), tie, 'coverage').map((c) => c.value), ['cluster:1', 'cluster:2', 'cluster:0']);
});

test('without coverage the order of coverage is the one of size and the list is not changed in place', () => {
  const copy = [...CHOICES];
  assert.deepEqual(rankChoices(CHOICES, new Map(), 'coverage').map((c) => c.value), ['cluster:1', 'cluster:2', 'cluster:0', 'cluster:3', 'none']);
  assert.deepEqual(CHOICES, copy);
});

test('a row shows the badge only for a cluster with no annotation, and the bar with the percentage', () => {
  const [badge, meter] = coverageCells(STATS.get(1));
  assert.equal(badge.textContent, 'no annotation');
  assert.equal(meter.querySelector('.sim-cov-pct').textContent, '0%');
  assert.equal(meter.querySelector('.sim-cov-fill').style.width, '0%');
  const [none, half] = coverageCells(STATS.get(0));
  assert.equal(none, null);
  assert.equal(half.querySelector('.sim-cov-pct').textContent, '50%');
  assert.equal(half.querySelector('.sim-cov-fill').style.width, '50%');
  assert.match(half.textContent, /5 of 10 images annotated/);
  assert.deepEqual(coverageCells(undefined), [null, null]);
  assert.deepEqual(coverageCells(STATS.get(3)), [null, null]);   // no images: nothing to say
});

test('the select lists the orders, picks the one in use and says which is chosen', () => {
  const chosen = [];
  const field = orderControl({ order: 'coverage', onOrder: (o) => chosen.push(o) });
  document.body.replaceChildren(field);
  const select = field.querySelector('select');
  assert.deepEqual([...select.options].map((o) => o.value), ['size', 'coverage']);
  assert.equal(select.value, 'coverage');
  assert.equal(field.querySelector('.sr-only').textContent, 'Order clusters by');
  select.value = 'size';
  select.dispatchEvent(new window.Event('change'));
  assert.deepEqual(chosen, ['size']);
});
