import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
proto.showModal = function showModal() { this.setAttribute('open', ''); };
proto.close = function close(value) { this.returnValue = value ?? ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');
const { EVERY_DEFAULT, applyKeepOneIn, countText, everyOf, mayHoldFrames, openKeepOneIn, recount } = await import('../../../../src/activelabel/web/static/js/cv/images/keep_one_in.js');

/** Runs `fn` with a fake server: keep-one-in leaves out 2 frames with N = 2 and 1 otherwise; returns the calls. */
async function withServer(fn, refuse = false) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push([String(url).split('/api')[1], body]);
    if (refuse) return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'busy', detail: 'A job is running' }) };
    let answer = {};
    if (String(url).endsWith('/keep-one-in')) {
      const left = body.every === 2 ? 2 : 1;
      answer = { videos: 1, frames: 4, kept: 4 - left, left_out: left, changed: body.apply ? left : 0, ids: body.apply ? ['i2', 'i4'].slice(0, left) : [] };
    } else if (String(url).endsWith('/restore')) answer = { changed: body.ids.length };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return calls;
}

test('the action shows for a selected frame of a video or a selection not read yet', () => {
  assert.equal(mayHoldFrames(['a'], [{ id: 'a', video: '' }]), false);
  assert.equal(mayHoldFrames(['a', 'b'], [{ id: 'a', video: '' }, { id: 'b', video: 'v' }]), true);
  assert.equal(mayHoldFrames(['a', 'z'], [{ id: 'a' }]), true);
  assert.equal(mayHoldFrames([], []), false);
});

test('N must be a whole number from 2 to 100, and the count says what it does', () => {
  const input = document.createElement('input');
  for (const [value, expected] of [['3', 3], ['100', 100], ['1', null], ['101', null], ['2.5', null], ['', null]]) {
    input.value = value;
    assert.equal(everyOf(input), expected, value);
    assert.equal(input.getAttribute('aria-invalid'), expected === null ? 'true' : null);
  }
  assert.equal(countText({ videos: 0, frames: 0, kept: 0, left_out: 0 }), 'None of the selected images is a frame of a video.');
  assert.equal(countText({ videos: 2, frames: 100, kept: 20, left_out: 80 }), 'Selected frames: 100 · Videos: 2 · Stay: 20 · Excluded: 80');
});

test('the dialog counts first, then excludes, and Undo restores', async () => {
  let done = 0;
  const calls = await withServer(async () => {
    const view = openKeepOneIn({ projectId: 3, ids: ['i1', 'i2', 'i3', 'i4'], done: () => { done += 1; } });
    await settle();
    assert.equal(view.input.value, String(EVERY_DEFAULT));
    assert.equal(view.status.textContent, 'Selected frames: 4 · Videos: 1 · Stay: 3 · Excluded: 1');
    assert.equal(view.confirm.textContent, 'Exclude 1 frame');
    view.input.value = '2';
    await recount(view);
    assert.equal(view.confirm.textContent, 'Exclude 2 frames');
    assert.equal(view.confirm.disabled, false);
    document.querySelector('dialog').close('ok');
    await settle();
    assert.equal(document.querySelector('dialog'), null);
    document.querySelector('[data-act="undo-exclude"]').click();
    await settle();
  });
  assert.deepEqual(calls[0], ['/projects/3/images/keep-one-in', { ids: ['i1', 'i2', 'i3', 'i4'], every: 3 }]);
  assert.deepEqual(calls.find(([, b]) => b && b.apply), ['/projects/3/images/keep-one-in', { ids: ['i1', 'i2', 'i3', 'i4'], every: 2, apply: true }]);
  assert.deepEqual(calls.at(-1), ['/projects/3/images/restore', { ids: ['i2', 'i4'] }]);
  assert.equal(done, 2, 'after the exclusion and after the undo');
});

test('a wrong N asks nothing and turns the button off; a refusal is said in the dialog', async () => {
  const calls = await withServer(async () => {
    const view = openKeepOneIn({ projectId: 3, ids: ['i1'], done: () => {} });
    await settle();
    assert.ok(view.failure.textContent.length > 0, 'the refusal of the count is said');
    const before = view.token;
    view.input.value = '1';
    await recount(view);
    assert.equal(view.token, before, 'no request');
    assert.equal(view.status.textContent, 'Type a whole number from 2 to 100.');
    assert.equal(view.confirm.disabled, true);
    assert.equal(view.confirm.textContent, 'Exclude frames');
    assert.equal(await applyKeepOneIn(view, () => {}), false);
    view.input.value = '3';
    document.querySelector('dialog').close('cancel');
  }, true);
  assert.equal(calls.length, 1, 'only the first count, refused');
});

test('#4386: changing N turns Confirm off at once and Confirm applies the N of the count shown', async () => {
  const calls = await withServer(async () => {
    const view = openKeepOneIn({ projectId: 3, ids: ['i1', 'i2', 'i3', 'i4'], done: () => {} });
    await settle();
    assert.equal(view.confirm.disabled, false);
    view.input.value = '2';
    view.input.dispatchEvent(new window.Event('input'));
    assert.equal(view.confirm.disabled, true, 'the count of N = 3 no longer describes the field');
    assert.equal(await applyKeepOneIn(view, () => {}), false, 'nothing is applied before the new count');
    await recount(view);
    assert.equal(view.confirm.disabled, false);
    document.querySelector('dialog').close('ok');
    await settle();
  });
  assert.equal(calls.filter(([, b]) => b && b.apply).length, 1);
  assert.equal(calls.find(([, b]) => b && b.apply)[1].every, 2);
});
