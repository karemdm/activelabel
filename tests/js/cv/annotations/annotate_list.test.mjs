import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/7?x=1#annotations/annotate' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const list = await import('../../../../src/activelabel/web/static/js/cv/annotations/annotate_list.js');
setMessages(JSON.parse(fs.readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

test('#2296: the search, filter and page are read from the address and written back without the defaults', () => {
  assert.deepEqual(list.readAnnotQuery('?aq=ab&aprogress=missing&apage=3'), { q: 'ab', progress: 'missing', page: 2 });
  assert.deepEqual(list.readAnnotQuery('?aprogress=nope&apage=0'), { q: '', progress: '', page: 0 }, 'unknown values fall back to the defaults');
  assert.deepEqual(list.readAnnotQuery('?apage=1.5'), { q: '', progress: '', page: 0 });
  const href = 'http://localhost/projects/7?x=1&aq=old#annotations/annotate';
  assert.equal(list.withAnnotQuery({ q: ' new ', progress: 'done', page: 1 }, href), '/projects/7?x=1&aq=new&aprogress=done&apage=2#annotations/annotate');
  assert.equal(list.withAnnotQuery({ q: '', progress: '', page: 0 }, href), '/projects/7?x=1#annotations/annotate', 'the rest of the address stays');
});

test('#2296: a page of tasks is asked without their jobs and without CVAT', () => {
  assert.equal(list.pagePath(7, { q: '', progress: '', page: 0 }), `/projects/7/tasks?remote_state=false&jobs=false&offset=0&limit=${list.ANNOT_PAGE}`);
  assert.match(list.pagePath(7, { q: ' a b ', progress: 'missing', page: 2 }), /offset=40&limit=20&q=a\+b&progress=missing$/);
});

test('#2296: the place opened last is kept per project and bad data is ignored', () => {
  localStorage.clear();
  assert.equal(list.readLast(7), null);
  list.writeLast(7, { task: 3, job: 2, name: 'Batch' });
  assert.deepEqual(list.readLast(7), { task: 3, job: 2, name: 'Batch' });
  assert.equal(list.readLast(8), null, 'another project has its own');
  list.writeLast(7, { task: 3, job: null, name: 'Batch' });
  assert.equal(list.readLast(7).job, null);
  localStorage.setItem('activelabel.annotate.last.7', '{"task":"x"}');
  assert.equal(list.readLast(7), null);
  localStorage.setItem('activelabel.annotate.last.7', 'not json');
  assert.equal(list.readLast(7), null);
  localStorage.clear();
});

test('#2296: the toolbar offers every task, what is left to annotate, and the done ones; typing waits, choosing does not', async () => {
  const changes = [];
  const bar = list.annotToolbar({ q: 'x', progress: 'done', page: 0 }, (change) => changes.push(change));
  assert.equal(bar.querySelector('#annot-search').value, 'x');
  assert.equal(bar.querySelector('#annot-progress').value, 'done');
  assert.deepEqual([...bar.querySelectorAll('option')].map((o) => o.text), ['Any progress', 'Left to annotate', 'Done']);
  bar.querySelector('#annot-progress').value = 'missing';
  bar.querySelector('#annot-progress').dispatchEvent(new window.Event('change'));
  assert.deepEqual(changes, [{ progress: 'missing' }]);
  const search = bar.querySelector('#annot-search');
  for (const text of ['a', 'ab']) { search.value = text; search.dispatchEvent(new window.Event('input')); }
  await new Promise((resolve) => setTimeout(resolve, list.SEARCH_DELAY + 80));
  assert.deepEqual(changes.slice(1), [{ q: 'ab' }], 'one read for the typing');
});
