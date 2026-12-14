import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const v = await import('../../../src/activelabel/web/static/js/cv/review_view.js');

setMessages({
  'review.above_one': '{n} above', 'review.above_other': '{n} above', 'review.accept_all': 'Accept all above {score} ({n})', 'review.accepted': 'accepted',
  'review.reject': 'Reject', 'review.accept': 'Accept', 'review.change': 'Change class', 'review.none': 'No labels', 'review.threshold': 'Threshold',
}, 'en');

test('#1422: the review bar shows the count and the batch button, which is off with nothing above', () => {
  const seen = [];
  const bar = v.reviewBar({ models: ['m1'], classes: ['cat'], threshold: 0.8, modeHref: '/x', onModel: (m) => seen.push(['model', m]), onClass: () => {}, onThreshold: (n) => seen.push(['t', n]), onAcceptAll: () => seen.push('all') });
  bar.setCounts(132);
  const all = bar.element.querySelector('.review-all');
  assert.equal(all.textContent, 'Accept all above 0.8 (132)');
  assert.match(bar.element.querySelector('.review-above').textContent, /132 above/);
  all.click();
  const slider = bar.element.querySelector('.review-slider');
  slider.value = '0.5';
  slider.dispatchEvent(new window.Event('input'));
  assert.deepEqual(seen, ['all', ['t', 0.5]]);
  bar.setThreshold(0.5);
  bar.setCounts(0);
  assert.equal(all.disabled, true);
  assert.equal(bar.element.querySelector('.review-value').textContent, '0.5');
});

test('#1422: the decision bar has the three decisions, and they go off when nothing waits', () => {
  const seen = [];
  const bar = v.decisionBar({ onReject: () => seen.push('reject'), onChange: () => seen.push('change'), onAccept: () => seen.push('accept') });
  for (const b of bar.element.querySelectorAll('button')) b.click();
  assert.deepEqual(seen, ['reject', 'change', 'accept']);
  assert.ok(bar.element.querySelector('.primary').textContent.startsWith('Accept'));
  bar.setEnabled(false);
  assert.ok([...bar.element.querySelectorAll('button')].every((b) => b.disabled));
});

test('#1422: the list marks a prediction under the threshold, the accepted one and the selected one, and its buttons decide it', () => {
  const seen = [];
  const panel = v.predictionsPanel({ picker: document.createElement('div'), onSelect: (p) => seen.push(['select', p]), onAccept: (p) => seen.push(['accept', p]), onReject: (p) => seen.push(['reject', p]) });
  const labels = [{ label: 'cat', score: 0.91, model: 'm1' }, { label: 'dog', score: 0.3, model: 'm1' }, { label: 'cow' }];
  panel.render(labels, ['cat', 'dog', 'cow'], 0.8, 1);
  const rows = panel.element.querySelectorAll('.review-row');
  assert.deepEqual([...rows].map((r) => r.className.replace('review-row', '').trim()), ['', 'is-selected is-low', 'is-accepted']);
  assert.match(rows[0].textContent, /0\.91/);
  assert.match(rows[2].textContent, /accepted/);
  assert.equal(rows[2].querySelectorAll('.icon-btn').length, 0);
  const [reject, accept] = rows[1].querySelectorAll('.icon-btn');
  reject.click();
  accept.click();
  rows[0].querySelector('.review-row-main').click();
  assert.deepEqual(seen, [['reject', 1], ['accept', 1], ['select', 0]]);
  panel.setChanging(true);
  assert.equal(panel.element.querySelector('.review-picker').hidden, false);
  panel.render([], [], 0.8, null);
  assert.equal(panel.element.querySelector('.review-empty').hidden, false);
});

test('#1422: predictions are boxes in the suggestions layer (dashed, dimmed under the threshold), confirmed labels in the labels layer', () => {
  const layers = { suggestions: document.createElement('div'), labels: document.createElement('div') };
  const canvas = { layer: (name) => layers[name] };
  const labels = [{ label: 'cat', bbox: [0.1, 0.2, 0.3, 0.4], score: 0.9, model: 'm1' }, { label: 'dog', bbox: [0, 0, 0.5, 0.5], score: 0.2, model: 'm1' }, { label: 'cow', bbox: [0, 0, 1, 1] }, { label: 'x' }];
  v.drawBoxes(canvas, labels, ['cat', 'dog', 'cow'], 0.8, 0);
  const boxes = layers.suggestions.querySelectorAll('.review-box');
  assert.equal(boxes.length, 2);
  assert.ok(boxes[0].classList.contains('is-prediction') && boxes[0].classList.contains('is-selected') && !boxes[0].classList.contains('is-low'));
  assert.ok(boxes[1].classList.contains('is-low'));
  assert.equal(boxes[0].style.left, '10%');
  assert.equal(layers.labels.querySelectorAll('.review-box').length, 1);
  assert.ok(!layers.labels.querySelector('.review-box').classList.contains('is-prediction'));
});
