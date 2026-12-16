import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { setFeatures } = await import('../../../../src/activelabel/web/static/js/shell/features.js');
const f = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_fiftyone.js');

setMessages({
  'annotator.fo_edit': 'Edit in {tool}', 'annotator.fo_hint': 'An option.', 'annotator.fo_failed': 'Could not open.', 'annotator.fo_opened': 'Opened.',
  'features.fo_missing_short': 'FiftyOne is not installed. Install it with: {install}', 'annotate.tool.fiftyone': 'FiftyOne', 'annotate.send_started': 'Sending to {tool}…',
  'cur.fo_waiting': 'Preparing', 'cur.fo_blocked': 'Blocked',
}, 'en');

/** A stand-in server: the edit session job answers "running" once, then done. */
function serve(final) {
  const calls = [];
  let reads = 0;
  globalThis.fetch = async (url, options = {}) => {
    calls.push(`${options.method || 'GET'} ${url} ${options.body || ''}`.trim());
    const job = url.includes('/annotate') ? { id: 'j1', status: 'queued' } : (reads += 1) < 2 ? { id: 'j1', status: 'running' } : { id: 'j1', ...final };
    return { ok: true, status: 200, text: async () => JSON.stringify(job) };
  };
  return calls;
}
const tab = { closed: false, document: { body: {}, title: '' }, location: { href: '' } };
window.open = () => tab;

test('#1428: the menu item exists for boxes only, says it is an option, and sends the image now', async () => {
  setFeatures({ fiftyone: { installed: true } });
  assert.deepEqual(f.fiftyoneItems({ projectId: 5, task: 'classification', imageId: () => 'a' }), []);
  assert.deepEqual(f.fiftyoneItems({ projectId: 5, task: 'keypoints', imageId: () => 'a' }), []);
  const calls = serve({ status: 'done', result: { url: 'http://localhost:5151/?session=x' } });
  const [item] = f.fiftyoneItems({ projectId: 5, task: 'detection', imageId: () => 'b.png' });
  assert.equal(item.label, 'Edit in FiftyOne');
  assert.equal(item.disabled, false);
  assert.equal(item.reason, 'An option.');
  const done = await f.editInFiftyOne({ projectId: 5, imageId: 'b.png', wait: 1 });
  assert.equal(done, true);
  assert.equal(calls[0], 'POST /api/projects/5/annotate {"tool":"fiftyone","scope":"selected","ids":["b.png"]}');
  assert.ok(calls.some((c) => c.startsWith('GET /api/jobs/j1')));
  assert.equal(tab.location.href, 'http://localhost:5151/?session=x');
});

test('#658 #675: without FiftyOne the item is dimmed with the install command and nothing is sent', async () => {
  setFeatures({ fiftyone: { installed: false, install: 'pip install "activelabel[fiftyone]"' } });
  const calls = serve({ status: 'done' });
  const [item] = f.fiftyoneItems({ projectId: 5, task: 'detection', imageId: () => 'a' });
  assert.equal(item.disabled, true);
  assert.match(item.reason, /not installed.*pip install/);
  assert.equal(await f.editInFiftyOne({ projectId: 5, imageId: 'a', wait: 1 }), false);
  assert.deepEqual(calls, []);
});

test('a job that fails or leaves no address opens nothing', async () => {
  setFeatures({ fiftyone: { installed: true } });
  serve({ status: 'failed', error: 'boom' });
  assert.equal(await f.editInFiftyOne({ projectId: 5, imageId: 'a', wait: 1 }), false);
  assert.equal(f.appUrl({ result: { links: [{ url: 'javascript:1' }, { url: 'http://x/y' }] } }), 'http://x/y');
  assert.equal(f.appUrl({}), '');
});
