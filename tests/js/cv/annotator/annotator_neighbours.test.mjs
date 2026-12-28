import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const n = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_neighbours.js');

setMessages({
  'annotator.nb_suggest': 'Suggest by neighbours', 'annotator.nb_hint': 'Hint', 'annotator.nb_done_one': '{n} suggestion', 'annotator.nb_done_other': '{n} suggestions',
  'annotator.nb_none': 'None', 'annotator.nb_go_map': 'Open the map', 'error.neighbours_no_embeddings': 'No embeddings.',
  'annotator.nb_no_todo': 'Nothing left', 'annotator.nb_no_map': 'No map',
}, 'en');

function serve(status, body) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push(`${options.method} ${url} ${options.body}`);
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  return calls;
}
const texts = () => [...document.querySelectorAll('.toast')].map((x) => x.textContent);

test('#1427: the item is for classification only and asks for the queue now', async () => {
  assert.deepEqual(n.neighbourItems({ projectId: 3, task: 'detection', scope: () => ({}), onDone: () => {} }), []);
  assert.deepEqual(n.neighbourItems({ projectId: 3, task: 'classification', scope: () => ({ ids: ['a'] }), onDone: () => {} }), [], 'the server reads a task, job or round, not a list of images (#1678)');
  const calls = serve(200, { images: 2 });
  let done = 0;
  const [item] = n.neighbourItems({ projectId: 3, task: 'classification', scope: () => ({ task: 2, job: null, round: 4 }), onDone: () => { done += 1; } });
  assert.equal(item.label, 'Suggest by neighbours');
  await item.onclick();
  assert.equal(calls[0], 'POST /api/projects/3/suggest/neighbours {"task":2,"round":4}');
  assert.equal(done, 1);
  assert.ok(texts().some((x) => x.includes('2 suggestions')));
});

test('#1427: without embeddings the message offers the map, and nothing is refreshed', async () => {
  serve(400, { code: 'neighbours_no_embeddings', detail: 'x', params: {} });
  const done = await n.suggestByNeighbours({ projectId: 3, scope: { task: null, job: null } });
  assert.equal(done, null);
  const link = document.querySelector('.toast a');
  assert.equal(link.getAttribute('href'), '/projects/3#explore/map');
  assert.equal(link.closest('.toast').dataset.kind, 'info');   // a step to do, not an error that stays (#2936)
});

test('#3422: the item is off, with the reason as its hint, when nothing is left to annotate or there is no map', () => {
  const item = (waiting, mapped) => n.neighbourItems({ projectId: 3, task: 'classification', scope: () => ({ task: null, job: null }), onDone: () => {}, waiting: () => waiting, mapped: () => mapped })[0];
  assert.deepEqual([item(4, true).disabled, item(4, true).reason], [false, 'Hint']);
  assert.deepEqual([item(0, true).disabled, item(0, true).reason], [true, 'Nothing left']);
  assert.deepEqual([item(4, false).disabled, item(4, false).reason], [true, 'No map']);
  assert.equal(item(null, null).disabled, false, 'unknown while it is read: the server says what is missing');
  assert.equal(n.neighbourItems({ projectId: 3, task: 'classification', scope: () => ({ task: null, job: null }), onDone: () => {} })[0].disabled, false);
});
