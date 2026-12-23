import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
proto.showModal = function showModal() { this.setAttribute('open', ''); };
proto.close = function close(value) { this.returnValue = value ?? ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { dismissPlans, unlinkTool } = await import('../../../src/activelabel/web/static/js/integrations/unlink.js');
setMessages({ 'annotate.tool.cvat': 'CVAT', 'sync.unlink': 'Unlink', 'sync.unlink_title': 'Unlink {tool}?', 'sync.unlink_text': 'Text {tool}', 'sync.unlinked': '{tool} unlinked', 'sync.unlinked_removed': 'Link removed' }, 'en');

const planOf = (id, created) => ({ id, kind: 'sync_plan', status: 'done', created, result: { plan_id: 'p-' + id, tool: 'cvat' } });

/** Runs `fn` with fetch answering `status` and returns the calls made. */
async function withFetch(status, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${String(url).split('/api')[1]}`);
    return { ok: status < 400, status, text: async () => JSON.stringify(status < 400 ? {} : { message: 'boom' }) };
  };
  try { await fn(); } finally { globalThis.fetch = real; document.getElementById('toasts').replaceChildren(); document.querySelectorAll('dialog').forEach((d) => d.remove()); }
  return calls;
}

/** What the card asked of the page. */
function page(extra = {}) {
  const seen = { refreshed: 0, redrawn: 0 };
  return { seen, o: { projectId: 4, tool: 'cvat', ctx: { syncDismissed: new Set(), jobs: [planOf('a', '1')] }, refreshProject: async () => { seen.refreshed += 1; }, redraw: () => { seen.redrawn += 1; }, ...extra } };
}

test('dismissPlans dismisses every comparison with the unlinked tool only (#1702)', () => {
  const ctx = { syncDismissed: new Set(), jobs: [planOf('a', '1'), planOf('b', '2'), { ...planOf('c', '3'), result: { plan_id: 'p-c', tool: 'fiftyone' } }, { id: 'x', kind: 'sync_apply', result: { plan_id: 'p-x' } }] };
  dismissPlans(ctx, 'cvat');
  assert.deepEqual([...ctx.syncDismissed], ['p-a', 'p-b']);
});

test('unlinking asks first; once confirmed it deletes the link, drops the comparisons, says so and redraws (#2351)', async () => {
  const { seen, o } = page();
  let result;
  let said = '';
  const calls = await withFetch(200, async () => {
    const pending = unlinkTool(o);
    const ask = document.querySelector('dialog[open]');
    assert.match(ask.textContent, /Unlink CVAT\?/);
    ask.close('ok');
    result = await pending;
    await settle();
    said = document.getElementById('toasts').textContent;
  });
  assert.equal(result, true);
  assert.deepEqual(calls, ['DELETE /projects/4/links/cvat']);
  assert.deepEqual([...o.ctx.syncDismissed], ['p-a']);
  assert.match(said, /CVAT unlinked/);
  assert.deepEqual(seen, { refreshed: 1, redrawn: 1 });
});

test('a cancelled question unlinks nothing', async () => {
  const { seen, o } = page();
  const calls = await withFetch(200, async () => {
    const pending = unlinkTool(o);
    document.querySelector('dialog[open]').close('cancel');
    assert.equal(await pending, false);
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(seen, { refreshed: 0, redrawn: 0 });
});

test('without the question (a failed comparison already says why) and with the removed-tool text', async () => {
  const { seen, o } = page({ ask: false, removed: true });
  const calls = await withFetch(200, async () => { assert.equal(await unlinkTool(o), true); });
  assert.deepEqual(calls, ['DELETE /projects/4/links/cvat']);
  assert.equal(seen.redrawn, 1);
});

test('a failed delete shows the error and leaves the link and the cards as they were', async () => {
  const { seen, o } = page({ ask: false });
  await withFetch(500, async () => { assert.equal(await unlinkTool(o), false); });
  assert.equal(o.ctx.syncDismissed.size, 0);
  assert.deepEqual(seen, { refreshed: 0, redrawn: 0 });
});
