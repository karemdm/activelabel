import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { ciNote, ciOf, ciText, withinInterval } = await import('../../../../src/activelabel/web/static/js/cv/training/metric_ci.js');
const pt = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
setMessages(pt, 'pt');

const CI = { metric: 'map50', level: 0.95, low: 0.61, high: 0.7, resamples: 200, discarded: 0, images: 30 };

test('the interval belongs to its metric; a result without one has none', () => {
  assert.equal(ciOf({ ci: CI }, 'map50'), CI);
  assert.equal(ciOf({ ci: CI }, 'map50_95'), null);
  assert.equal(ciOf({}, 'map50'), null);
  assert.equal(ciOf(null, 'map50'), null);
  assert.equal(ciOf({ ci: { metric: 'map50' } }, 'map50'), null);
});

test('the texts in Portuguese, with the decimal comma', () => {
  assert.equal(ciText(CI), 'IC 95 %: 0,610–0,700');
  assert.match(ciNote(CI), /^Intervalo de confiança por bootstrap: as 30 imagens de teste sorteadas de novo 200 vezes/);
  assert.doesNotMatch(ciNote(CI), /descartad/);
  assert.match(ciNote({ ...CI, discarded: 1 }), /1 sorteio sem alguma das classes \(ou alvos\) do teste foi descartado\.$/);
});

test('a difference is within the interval when the best column and another one overlap', () => {
  const a = { low: 0.7, high: 0.8 };
  const b = { low: 0.78, high: 0.9 };
  const c = { low: 0.5, high: 0.6 };
  assert.equal(withinInterval([0.75, 0.85], [a, b], 0.85), true);
  assert.equal(withinInterval([0.55, 0.85], [c, b], 0.85), false);
  assert.equal(withinInterval([0.75, 0.85], [a, null], 0.85), false);   // the best has no interval
  assert.equal(withinInterval([0.75, 0.85], [null, b], 0.85), false);   // no other interval
  assert.equal(withinInterval([0.75, 0.85], [a, b], null), false);      // no best
});
