import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const o = await import('../../../../src/activelabel/web/static/js/cv/annotator/review_order.js');
setMessages({
  'annotator.order_label': 'Order', 'annotator.order_default': 'Import order', 'review.order_uncertain': 'Uncertain first',
  'annotator.order_help_default': 'Import order: as added.', 'review.order_help_uncertain': 'Uncertain first: the hesitant images first.',
  'annotator.order_info': 'What do these orders mean?', 'annotator.order_announce_default': 'Order changed: the import order.',
  'review.order_announce_uncertain': 'Order changed: uncertain first.',
}, 'en');

test('#4075: a review opens Uncertain first, as in Continuous Learning; the order kept per project and type wins over it', () => {
  localStorage.clear();
  assert.equal(o.readReviewOrder(3, 'detection'), 'uncertain', 'nothing kept: Uncertain first');
  localStorage.setItem(o.reviewOrderKey(3, 'detection'), 'default');
  assert.equal(o.readReviewOrder(3, 'detection'), 'default', 'the import order chosen is kept');
  assert.equal(o.readReviewOrder(3, 'segmentation'), 'uncertain', 'one per type');
  localStorage.setItem(o.reviewOrderKey(4, 'detection'), 'useful');
  assert.equal(o.readReviewOrder(4, 'detection'), 'uncertain', 'an order this menu does not have');
});

test('#4075: the menu offers the import order and Uncertain first, keeps the choice, says it and asks for the queue', async () => {
  localStorage.clear();
  const asked = [];
  const menu = o.createReviewOrder({ projectId: 3, task: 'detection', order: 'default', onChange: (order) => asked.push(order) });
  document.body.append(menu.element);
  const select = /** @type {HTMLSelectElement} */ (menu.element.querySelector('select'));
  assert.deepEqual([...select.options].map((x) => x.textContent), ['Import order', 'Uncertain first']);
  assert.equal(menu.element.querySelector('label')?.textContent, 'Order');
  select.value = 'uncertain';
  select.dispatchEvent(new window.Event('change'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked, ['uncertain']);
  assert.equal(localStorage.getItem(o.reviewOrderKey(3, 'detection')), 'uncertain');
  assert.equal(menu.element.querySelector('[role="status"]')?.textContent, 'Order changed: uncertain first.');
  menu.element.remove();
});

test('#4075: the "?" explains each order in words, and the batch queue hides the menu', () => {
  const menu = o.createReviewOrder({ projectId: 3, task: 'detection', order: 'uncertain', hidden: true, onChange: () => {} });
  document.body.append(menu.element);
  assert.equal(menu.element.hidden, true);
  menu.show(true);
  assert.equal(menu.element.hidden, false);
  assert.equal(/** @type {HTMLSelectElement} */ (menu.element.querySelector('select')).value, 'uncertain');
  /** @type {HTMLButtonElement} */ (menu.element.querySelector('.annot-order-info')).click();
  const help = /** @type {HTMLElement} */ (menu.element.querySelector('#review-order-help'));
  assert.deepEqual([...help.querySelectorAll('p')].map((p) => p.textContent), ['Import order: as added.', 'Uncertain first: the hesitant images first.']);
  menu.show(false);
  assert.equal(menu.element.hidden, true);
  assert.equal(help.hidden, true, 'hidden, its explanation closes too');
  menu.element.remove();
});

test('an order whose queue could not be read again is not kept: the menu shows the order of the queue on screen', async () => {
  localStorage.clear();
  const menu = o.createReviewOrder({ projectId: 3, task: 'detection', order: 'default', onChange: async () => false });
  const select = /** @type {HTMLSelectElement} */ (menu.element.querySelector('select'));
  select.value = 'uncertain';
  select.dispatchEvent(new window.Event('change'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(select.value, 'default');
  assert.equal(localStorage.getItem(o.reviewOrderKey(3, 'detection')), null);
  assert.equal(menu.element.querySelector('[role="status"]')?.textContent, '');
});
