import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until, wait } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { LIMITED } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_tiles.js');
const { checkLimitNames, checkLimitsForm, checkLimitsSig, histogram, sliderSpan, sliderText } = await import('../../../../src/activelabel/web/static/js/cv/curation/check_limits.js');

setMessages({
  'metric.brightness': 'Brightness', 'metric.sharpness': 'Sharpness', 'metric.phash': 'Pairs by hash difference',
  'cur.hist_count_one': 'max {n} image', 'cur.hist_count_other': 'max {n} images', 'cur.hist_pairs_one': 'max {n} pair', 'cur.hist_pairs_other': 'max {n} pairs',
  'cur.threshold_number': '{name} needs a number', 'cur.threshold_order': '{low} must be below {high}',
  'cur.limit_range': 'Between {min} and {max}', 'cur.limits_save': 'Save limits', 'cur.limits_advanced': 'Advanced',
  'cur.slider_count_one': '{limit} {value}: {n} image', 'cur.slider_count_other': '{limit} {value}: {n} images',
  'cur.limit_count_one': 'Finds {n} image', 'cur.limit_count_other': 'Finds {n} images',
  'threshold.dark': 'Dark', 'threshold.bright': 'Bright', 'threshold.blur_floor': 'Always blurry', 'threshold.blur_ceiling': 'Blurry only below',
  'limit.dark': 'Brightness below', 'limit.blur_floor': 'Sharpness below',
}, 'en');

const RANGES = {
  dark: { min: 0, max: 255, step: 1 }, bright: { min: 0, max: 255, step: 1 }, blur_floor: { min: 0, max: 1e6, step: 1 },
  blur_ceiling: { min: 0, max: 1e6, step: 1 }, blur_relative: { min: 0, max: 1, step: 0.05 },
  phash_distance: { min: 0, max: 64, step: 1, whole: true }, embedding_distance: { min: 0, max: 0.1, step: 0.01 },
};
const SUMMARY = {
  histograms: { brightness: { counts: [1, 3, 2, 0], edges: [0, 50, 100, 150, 200] }, sharpness: { counts: [4, 1], edges: [0, 100, 200] } },
  thresholds: { dark: 40, bright: 220, blur_floor: 10, blur_ceiling: 150, blur_relative: 0.3, phash_distance: 6, embedding_distance: 0.02, min_side: 64 },
  limit_ranges: RANGES,
};

/**
 * The answers of the server: the counts under the limits, the charts of the pairs and the limits saved.
 * @param {object[]} saved Where each saved body goes.
 * @param {string[]} asked Where each address asked goes.
 * @returns {Function} The fetch.
 */
function answer(saved, asked) {
  return async (url, init) => {
    asked.push(String(url));
    if (init && init.method === 'PUT') saved.push(JSON.parse(init.body));
    let body = {};
    if (init && init.method === 'PUT') body = { thresholds: JSON.parse(init.body) };
    else if (String(url).includes('pair-histograms')) body = { phash: { counts: [2, 0, 1], edges: [-0.5, 0.5, 1.5, 2.5] }, embedding: { counts: [], edges: [] } };
    else if (String(url).includes('limit-counts')) body = { dark: 3, blur_floor: 1, blur_ceiling: 2, blur_relative: 2, phash_distance: 4 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
}

test('#4124: a histogram draws a bar per bin, a line at the limit inside its range and names its range', () => {
  const figure = histogram('brightness', SUMMARY.histograms.brightness, { dark: 40 });
  assert.equal(figure.querySelectorAll('rect').length, 4);
  assert.equal(figure.querySelectorAll('line.hist-limit[data-limit="dark"]').length, 1);
  assert.equal(figure.querySelector('svg').getAttribute('aria-label'), 'Brightness: 0 – 200; max 3 images');
  assert.equal(histogram('brightness', SUMMARY.histograms.brightness, { bright: 220 }).querySelectorAll('line').length, 0, '220 is outside 0-200: no line');
  assert.equal(histogram('phash', { counts: [1], edges: [-0.5, 0.5] }, {}).querySelector('figcaption .muted').textContent, 'max 1 pair', 'a chart of pairs counts pairs');
});

test('#4124: the slider spans from the least value to the end of its chart, widened to its value and inside the range', () => {
  assert.deepEqual(sliderSpan(40, [12.3, 200], RANGES.dark), { min: 0, max: 200, step: 1 }, 'a value below the chart, as the default, can be set back');
  assert.deepEqual(sliderSpan(230, [12, 200], RANGES.dark), { min: 0, max: 230, step: 1 });
  assert.deepEqual(sliderSpan(6, [-0.5, 10.5], RANGES.phash_distance), { min: 0, max: 10, step: 1 });
  assert.deepEqual(sliderSpan(5, [-5, 300], { min: 0, max: 255, step: 1 }), { min: 0, max: 255, step: 1 });
  assert.equal(sliderText(0.025, 0.01), '0.03');
  assert.equal(sliderText(40, 1), '40');
});

test('#4124: every limit has a place in the panel of its check', () => {
  const names = LIMITED.flatMap(checkLimitNames);   // the tiles that always open their panel once analyzed
  assert.deepEqual(names.sort(), ['blur_ceiling', 'blur_floor', 'blur_relative', 'bright', 'dark', 'embedding_distance', 'low_contrast', 'max_aspect', 'min_side', 'phash_distance'].sort());
  assert.deepEqual(checkLimitNames('grayscale'), []);
});

test('#4124: a check without limits, or before the analysis, has no form', () => {
  assert.equal(checkLimitsForm({ key: 'grayscale', summary: SUMMARY, projectId: 1, saved: () => {} }), null);
  assert.equal(checkLimitsForm({ key: 'dark', summary: null, projectId: 1, saved: () => {} }), null);
});

test('#4124: Blurry shows one slider with its chart and count, the two other limits under Advanced', async () => {
  const saved = [];
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = answer(saved, asked);
  try {
    const form = checkLimitsForm({ key: 'blurry', summary: SUMMARY, projectId: 1, saved: () => {} });
    assert.deepEqual([...form.querySelectorAll('input[type="range"]')].map((i) => i.name), ['blur_floor']);
    assert.ok(form.querySelector('.cur-limit figure.hist line.hist-limit[data-limit="blur_floor"]'), 'the chart marks the limit');
    const advanced = form.querySelector('details.cur-limits-advanced');
    assert.equal(advanced.querySelector('summary').textContent, 'Advanced');
    assert.deepEqual([...advanced.querySelectorAll('input[type="number"]')].map((i) => i.name), ['blur_relative', 'blur_ceiling']);
    await until(() => form.querySelector('[data-limit-count="blur_floor"]').textContent !== '', { message: 'the counts are read' });
    assert.equal(form.querySelector('[data-limit-count="blur_floor"]').textContent, 'Sharpness below 10: 1 image');
    assert.equal(form.querySelector('[data-limit-count="blur_ceiling"]').textContent, 'Finds 2 images');
    const query = new URL(asked.find((u) => u.includes('limit-counts')), 'http://x').searchParams;
    assert.deepEqual([...query.keys()].sort(), ['blur_ceiling', 'blur_floor', 'blur_relative'], 'the panel asks only for its own limits');
    const slider = form.querySelector('input[name="blur_floor"]');
    slider.value = '100';
    slider.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(form.querySelector('output').textContent, '100');
    assert.equal(form.querySelector('line.hist-limit').getAttribute('x1'), '100.0', 'the line follows the slider');
    assert.equal(form.querySelector('[type="submit"]').disabled, false, 'Save limits waits for a change');
  } finally {
    globalThis.fetch = real;
  }
});

test('#4124: Save limits refuses an empty or contradictory value next to the field, opening Advanced, else saves', async () => {
  const saved = [];
  const handed = [];
  const real = globalThis.fetch;
  globalThis.fetch = answer(saved, []);
  const form = checkLimitsForm({ key: 'blurry', summary: SUMMARY, projectId: 1, saved: async (s) => { handed.push(s); } });
  document.body.appendChild(form);
  const submit = () => form.dispatchEvent(new window.Event('submit', { cancelable: true }));
  try {
    const ceiling = form.querySelector('[name="blur_ceiling"]');
    ceiling.value = '';
    submit();
    await wait();
    assert.equal(form.querySelector('[role="alert"]').textContent, 'Blurry only below needs a number');
    assert.equal(form.querySelector('details').open, true, 'Advanced opens on its field');
    ceiling.value = '5';
    submit();
    await wait();
    assert.equal(form.querySelector('[role="alert"]').textContent, 'Always blurry must be below Blurry only below');
    assert.equal(saved.length, 0);
    ceiling.value = '150';
    submit();
    await wait();
    assert.deepEqual(saved, [{ blur_floor: 10, blur_relative: 0.3, blur_ceiling: 150 }], 'only the limits of the check are saved');
    assert.deepEqual(handed, [{ thresholds: { blur_floor: 10, blur_relative: 0.3, blur_ceiling: 150 } }]);
  } finally {
    globalThis.fetch = real;
    form.remove();
  }
});

test('#4124: Dark stops at Bright, and the near duplicates read the charts of their pairs', async () => {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = answer([], asked);
  try {
    const dark = checkLimitsForm({ key: 'dark', summary: SUMMARY, projectId: 1, saved: () => {} });
    assert.equal(dark.querySelector('input[name="dark"]').max, '200', 'the chart ends at 200, below Bright');
    const bright = checkLimitsForm({ key: 'bright', summary: { ...SUMMARY, histograms: { brightness: { counts: [1], edges: [0, 255] } } }, projectId: 1, saved: () => {} });
    assert.equal(bright.querySelector('input[name="bright"]').min, '40', 'Bright starts at Dark');
    const near = checkLimitsForm({ key: 'near_duplicate', summary: SUMMARY, projectId: 1, task: 3, saved: () => {} });
    assert.deepEqual([...near.querySelectorAll('input[type="range"]')].map((i) => [i.name, i.min, i.max]), [['phash_distance', '0', '10'], ['embedding_distance', '0', '0.1']]);
    await until(() => near.querySelector('figure[data-chart="phash"]'), { message: 'the chart of the hash pairs is read' });
    assert.ok(asked.some((u) => u.endsWith('/projects/1/curation/pair-histograms?task=3')));
    assert.equal(near.querySelector('figure[data-chart="embedding"]'), null, 'no map: no chart, the slider stays');
  } finally {
    globalThis.fetch = real;
  }
});

test('#4124: the form is drawn again only when its check, charts, limits or task change', () => {
  assert.equal(checkLimitsSig('dark', SUMMARY), checkLimitsSig('dark', { ...SUMMARY, other: 1 }));
  assert.notEqual(checkLimitsSig('dark', SUMMARY), checkLimitsSig('bright', SUMMARY));
  assert.notEqual(checkLimitsSig('dark', SUMMARY), checkLimitsSig('dark', { ...SUMMARY, thresholds: { dark: 41 } }));
  assert.notEqual(checkLimitsSig('dark', SUMMARY, 1), checkLimitsSig('dark', SUMMARY, 2));
});
