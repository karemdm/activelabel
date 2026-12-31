import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { limitField, checkLimits } = await import('../../../../src/activelabel/web/static/js/cv/curation/limit_field.js');

setMessages({
  'cur.limit_range': 'Between {min} and {max}', 'cur.limit_whole': 'Whole number between {min} and {max}',
  'cur.threshold_order': 'Contradiction: "{low}" must not be above "{high}".',
}, 'en');

const form = (...fields) => { const f = document.createElement('form'); f.append(...fields); return f; };
const input = (f, k) => f.querySelector(`input[name="${k}"]`);
const line = (f, k) => input(f, k).closest('.field').querySelector('.th-error');

test('#4187: the field takes min, max and step from the range of the server', () => {
  const f = form(limitField('blur_relative', 0.3, { min: 0, max: 1, step: 0.05 }), limitField('min_side', 64, { min: 1, max: 100000, step: 1, whole: true }), limitField('other', 1));
  assert.deepEqual([input(f, 'blur_relative').min, input(f, 'blur_relative').max, input(f, 'blur_relative').step], ['0', '1', '0.05']);
  assert.equal(input(f, 'min_side').dataset.whole, '1');
  assert.equal(input(f, 'other').min, '', 'a field with no range takes any number');
  assert.equal(input(f, 'blur_relative').getAttribute('aria-describedby'), line(f, 'blur_relative').id);
  assert.equal(line(f, 'blur_relative').hidden, true);
});

test('#4187: a value out of range marks only its field, with the range, and is cleared when fixed', () => {
  const f = form(limitField('dark', 40, { min: 0, max: 255 }), limitField('blur_relative', 1.3, { min: 0, max: 1 }));
  const problems = checkLimits(f);
  assert.deepEqual(problems, [{ names: ['blur_relative'], message: 'Between 0 and 1' }]);
  assert.equal(input(f, 'blur_relative').getAttribute('aria-invalid'), 'true');
  assert.equal(line(f, 'blur_relative').textContent, 'Between 0 and 1');
  assert.equal(line(f, 'blur_relative').hidden, false);
  assert.equal(input(f, 'dark').getAttribute('aria-invalid'), null);
  input(f, 'blur_relative').value = '0.3';
  assert.deepEqual(checkLimits(f), []);
  assert.equal(input(f, 'blur_relative').getAttribute('aria-invalid'), null);
  assert.equal(line(f, 'blur_relative').hidden, true);
});

test('#4187: a whole-number limit refuses a fraction, and an empty field is not a range problem', () => {
  const f = form(limitField('phash_distance', 3.5, { min: 0, max: 64, whole: true }), limitField('dark', '', { min: 0, max: 255 }));
  assert.deepEqual(checkLimits(f).map((p) => p.message), ['Whole number between 0 and 64']);
});

test('#4187: a pair out of order is warned on both fields of the pair', () => {
  const f = form(limitField('dark', 200, { min: 0, max: 255 }), limitField('bright', 100, { min: 0, max: 255 }), limitField('blur_floor', 10, { min: 0, max: 1e6 }));
  const [pair] = checkLimits(f);
  assert.deepEqual(pair.names, ['dark', 'bright']);
  assert.ok(pair.message.startsWith('Contradiction'));
  assert.equal(input(f, 'dark').getAttribute('aria-invalid'), 'true');
  assert.equal(input(f, 'bright').getAttribute('aria-invalid'), 'true');
  assert.equal(line(f, 'bright').textContent, pair.message);
  assert.equal(input(f, 'blur_floor').getAttribute('aria-invalid'), null);
});
