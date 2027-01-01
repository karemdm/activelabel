import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { pause, until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { mountLimitCounts } = await import('../../../../src/activelabel/web/static/js/cv/curation/limit_counts.js');
const { limitField } = await import('../../../../src/activelabel/web/static/js/cv/curation/limit_field.js');

setMessages({ 'cur.limit_count_one': 'Finds {n} image', 'cur.limit_count_other': 'Finds {n} images', 'cur.limit_needs_map': 'Compute the similarity map first', 'threshold.dark': 'Dark', 'cur.slider_count_one': '{limit} {value}: {n} image', 'cur.slider_count_other': '{limit} {value}: {n} images' }, 'en');

test('#1333: a count line sits under each limit and follows the value half a second after the last change', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const dark = new URL(String(url), 'http://x').searchParams.get('dark');
    const body = { dark: Number(dark) > 50 ? 5 : 1, bright: 0, low_contrast: 2, blur_floor: 0, blur_relative: 0, blur_ceiling: 0, embedding_distance: 3 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const form = document.createElement('form');
    form.append(limitField('dark', 40), limitField('bright', 215), limitField('low_contrast', 20), limitField('embedding_distance', 0.02));
    mountLimitCounts(form, 6);
    const line = (k) => form.querySelector(`[data-limit-count="${k}"]`);
    await until(() => line('embedding_distance').textContent !== '', { message: 'the counts are read' });
    assert.equal(line('embedding_distance').parentElement, form.querySelector('#th-embedding_distance').closest('.field'), 'the line sits inside its field (#2949)');
    assert.equal(line('dark').textContent, 'Finds 1 image');
    assert.equal(line('low_contrast').textContent, 'Finds 2 images');
    assert.equal(line('embedding_distance').textContent, 'Finds 3 images', 'the near-duplicate distance of the map is counted too (#1738)');
    assert.ok(asked[0].includes('embedding_distance=0.02'));
    const input = form.querySelector('input[name="dark"]');
    for (const v of ['60', '70', '80']) { input.value = v; form.dispatchEvent(new window.Event('input')); await pause(100); }
    assert.equal(asked.length, 1, 'no request while the value is still moving');
    await until(() => asked.length === 2, { message: 'one read after the last change' });
    assert.equal(asked.length, 2);
    assert.ok(asked[1].includes('dark=80'));
    await until(() => line('dark').textContent === 'Finds 5 images', { message: 'the line follows the new read' });
    assert.equal(line('dark').textContent, 'Finds 5 images');
  } finally {
    globalThis.fetch = real;
  }
});

test('#2422: with a task chosen the counts are asked for that task only', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ dark: 1, bright: 0, low_contrast: 0, blur_floor: 0, blur_relative: 0, blur_ceiling: 0, embedding_distance: 0 }) };
  };
  try {
    const form = document.createElement('form');
    form.append(limitField('dark', 40));
    mountLimitCounts(form, 6, 4);
    await until(() => asked.length === 1, { message: 'the counts are read' });
    assert.ok(asked[0].includes('task=4'));
  } finally {
    globalThis.fetch = real;
  }
});

test('#3980: the map-based limit says it needs the map when the answer has no count for it, not "Finds 0 images"', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ dark: 1 }) });
  try {
    const form = document.createElement('form');
    form.append(limitField('dark', 40), limitField('embedding_distance', 0.02));
    mountLimitCounts(form, 6);
    const line = (k) => form.querySelector(`[data-limit-count="${k}"]`);
    await until(() => line('dark').textContent !== '', { message: 'the counts are read' });
    assert.equal(line('dark').textContent, 'Finds 1 image');
    assert.equal(line('embedding_distance').textContent, 'Compute the similarity map first');
  } finally { globalThis.fetch = real; }
});

test('#4187: a value outside its range is not asked, its line is blank and the other counts go on', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ dark: 4, bright: 0, low_contrast: 0, blur_floor: 0, blur_relative: 9, blur_ceiling: 0 }) };
  };
  try {
    const form = document.createElement('form');
    form.append(limitField('dark', 40, { min: 0, max: 255 }), limitField('blur_relative', 1.3, { min: 0, max: 1, step: 0.05 }));
    mountLimitCounts(form, 6);
    await until(() => asked.length === 1, { message: 'the counts are read' });
    assert.ok(asked[0].includes('dark=40') && !asked[0].includes('blur_relative'), 'only the valid value is sent');
    await until(() => form.querySelector('[data-limit-count="dark"]').textContent === 'Finds 4 images', { message: 'the valid line is counted' });
    assert.equal(form.querySelector('[data-limit-count="blur_relative"]').textContent, '');
    assert.equal(form.querySelector('input[name="blur_relative"]').getAttribute('aria-invalid'), 'true');
  } finally {
    globalThis.fetch = real;
  }
});

test('a failed read blanks the lines, a slider without its label or output reads as a plain count, and a form without fields asks nothing', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (asked.length === 1) return { ok: false, status: 400, text: async () => JSON.stringify({ message: 'no' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ dark: 2, width: 1 }) };
  };
  try {
    const empty = document.createElement('form');
    mountLimitCounts(empty, 6);
    const orphan = document.createElement('form');
    orphan.innerHTML = '<input name="x" value="1">';
    mountLimitCounts(orphan, 6);
    assert.equal(asked.length, 0, 'no fields, no request');
    const form = document.createElement('form');
    form.append(limitField('dark', 40));
    const bare = document.createElement('div');
    bare.className = 'field';
    bare.innerHTML = '<input name="width" type="range" value="3"><output>3</output>';
    form.append(bare);
    mountLimitCounts(form, 6);
    await until(() => asked.length === 1, { message: 'the first read fails' });
    await pause(50);
    assert.equal(form.querySelector('[data-limit-count="dark"]').textContent, '');
    form.dispatchEvent(new window.Event('input'));
    await until(() => asked.length === 2, { message: 'read again after the change' });
    await until(() => form.querySelector('[data-limit-count="width"]').textContent !== '', { message: 'counted' });
    assert.equal(form.querySelector('[data-limit-count="width"]').textContent, 'width 3: 1 image', 'no label: the name of the limit');
    assert.equal(form.querySelector('[data-limit-count="dark"]').textContent, 'Finds 2 images');
  } finally {
    globalThis.fetch = real;
  }
});
