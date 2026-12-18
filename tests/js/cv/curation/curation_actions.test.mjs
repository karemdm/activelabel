import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const { exclude, restore } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_actions.js');

/** Runs `fn` with fetch answering `answer`, and returns the calls it made as `[url, body]`. */
async function withFetch(answer, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([String(url), init && init.body ? JSON.parse(init.body) : null]);
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return calls;
}

test('exclude sends the selected images with the problem as the reason, then reads the step again', async () => {
  let after = 0;
  const state = { projectId: 4, issue: 'blur', grid: { selected: new Set(['a', 'b']) }, after: async () => { after += 1; }, panel: { showExcluded() {} } };
  const calls = await withFetch({ changed: 2 }, () => exclude(state));
  assert.deepEqual(calls.map((c) => c[0].split('/api')[1]), ['/projects/4/images/exclude']);
  assert.deepEqual(calls[0][1], { ids: ['a', 'b'], reason: 'blur' });
  assert.equal(after, 1);
});

test('restore sends the selected images of the Excluded tab', async () => {
  let after = 0;
  const state = { projectId: 4, issue: '', grid: { selected: new Set(['c']) }, after: async () => { after += 1; } };
  const calls = await withFetch({ changed: 1 }, () => restore(state));
  assert.deepEqual(calls[0][1], { ids: ['c'] });
  assert.equal(after, 1);
});
