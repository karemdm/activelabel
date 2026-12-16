import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { histogram, limitsForm, limitsSig } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_limits.js');

setMessages({
  'metric.brightness': 'Brightness', 'cur.hist_count_one': 'max {n} image', 'cur.hist_count_other': 'max {n} images',
  'cur.threshold_number': '{name} needs a number', 'cur.threshold_order': '{low} must be below {high}',
  'threshold.dark': 'Dark', 'threshold.bright': 'Bright',
}, 'en');

const SUMMARY = { histograms: { brightness: { counts: [1, 3, 2, 0], edges: [0, 50, 100, 150, 200] } }, thresholds: { dark: 40, bright: 220, max_side: 4000 } };

/** The answers of the server: the counts under the limits and the thresholds saved. */
function answer(saved) {
  return async (url, init) => {
    if (init && init.method === 'PUT') saved.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify(init && init.method === 'PUT' ? { thresholds: JSON.parse(init.body) } : {}) };
  };
}

test('a histogram draws a bar per bin, a line per limit inside its range and names its range', () => {
  const figure = histogram('brightness', SUMMARY.histograms.brightness, { dark: 40, bright: 220 });
  assert.equal(figure.querySelectorAll('rect').length, 4);
  assert.equal(figure.querySelectorAll('line.hist-limit').length, 1, 'bright (220) is outside 0-200: no line');
  assert.equal(figure.querySelector('svg').getAttribute('aria-label'), 'Brightness: 0 – 200; max 3 images');
  assert.deepEqual([...figure.querySelectorAll('.hist-axis span')].map((s) => s.textContent), ['0', '100', '200']);
});

test('the form puts each limit under its histogram and the others apart; nothing to show gives no form', () => {
  assert.equal(limitsForm({ summary: null, projectId: 1, open: () => {}, saved: async () => {} }), null);
  const form = limitsForm({ summary: SUMMARY, projectId: 1, open: () => {}, saved: async () => {} });
  assert.deepEqual([...form.querySelectorAll('.hist input')].map((i) => i.name), ['dark', 'bright']);
  assert.deepEqual([...form.querySelectorAll('.th-grid input')].map((i) => i.name), ['max_side']);
  assert.equal(form.querySelector('[type="submit"]').disabled, true, 'Apply waits for a change');
  form.dispatchEvent(new window.Event('input'));
  assert.equal(form.querySelector('[type="submit"]').disabled, false);
  assert.equal(limitsSig(SUMMARY), limitsSig({ ...SUMMARY, other: 1 }), 'the signature follows the histograms and limits only');
  assert.notEqual(limitsSig(SUMMARY), limitsSig({ ...SUMMARY, thresholds: { dark: 41 } }));
});

test('Apply refuses an empty or contradictory limit next to the fields, else saves and hands the new summary', async () => {
  const saved = [];
  const handed = [];
  let opened = 0;
  const real = globalThis.fetch;
  globalThis.fetch = answer(saved);
  const form = limitsForm({ summary: SUMMARY, projectId: 1, open: () => { opened += 1; }, saved: async (s) => { handed.push(s); } });
  document.body.appendChild(form);
  const submit = () => form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
  try {
    form.querySelector('[name="dark"]').value = '';
    submit();
    await wait();
    assert.equal(form.querySelector('[role="alert"]').textContent, 'Dark needs a number');
    assert.equal(form.querySelector('[name="dark"]').getAttribute('aria-invalid'), 'true');
    form.querySelector('[name="dark"]').value = '230';
    submit();
    await wait();
    assert.equal(form.querySelector('[role="alert"]').textContent, 'Dark must be below Bright');
    assert.equal(opened, 2, 'the folded panel opens on each error');
    assert.equal(saved.length, 0);
    form.querySelector('[name="dark"]').value = '30';
    submit();
    await wait();
    assert.deepEqual(saved, [{ dark: 30, bright: 220, max_side: 4000 }]);
    assert.deepEqual(handed, [{ thresholds: { dark: 30, bright: 220, max_side: 4000 } }]);
    assert.equal(form.querySelector('[role="alert"]').hidden, true);
  } finally {
    globalThis.fetch = real;
    form.remove();
  }
});
