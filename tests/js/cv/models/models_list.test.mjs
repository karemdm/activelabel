import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { MODELS_PAGE, SEARCH_FROM, busyNumbers, keepModels, listFooter, matches, modelsSearch, openAtFirst, pageOf } = await import('../../../../src/activelabel/web/static/js/cv/models/models_list.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const model = (n, extra = {}) => ({ number: n, model: 'resnet18', source: 'run', note: '', ...extra });
const arch = (m) => (m.number % 2 ? 'ResNet 18' : 'MobileNet V3 Small');

test('matches: every word typed is in the name, architecture, kind or note, without case or accents', () => {
  assert.equal(matches(model(12), '', arch), true);
  assert.equal(matches(model(12), 'M12', arch), true);
  assert.equal(matches(model(12), 'mobilenet small', arch), true);
  assert.equal(matches(model(13), 'mobilenet', arch), false);
  assert.equal(matches(model(4, { note: 'Referência' }), 'referencia', arch), true);
  assert.equal(matches(model(4, { source: 'public' }), 'public', arch), true);
});

test('pageOf: the search, then the order over every model, then the page; a page past the end shows the last', () => {
  const models = Array.from({ length: 60 }, (_, i) => model(i + 1));
  const byNumber = (rows) => [...rows].sort((a, b) => b.number - a.number);
  const first = pageOf(models, { query: '', page: 0 }, arch, byNumber);
  assert.equal(first.total, 60);
  assert.equal(first.rows.length, MODELS_PAGE);
  assert.equal(first.rows[0].number, 60);
  const last = pageOf(models, { query: '', page: 9 }, arch, byNumber);
  assert.deepEqual([last.page, last.rows.length, last.rows[0].number], [2, 10, 10]);
  const found = pageOf(models, { query: 'resnet', page: 0 }, arch, byNumber);
  assert.deepEqual([found.total, found.page], [30, 0]);
  assert.deepEqual(pageOf([], { query: 'x', page: 3 }, arch, byNumber), { rows: [], total: 0, page: 0 });
  assert.ok(SEARCH_FROM < MODELS_PAGE);
});

test('listFooter: the count of a search with a Clear button, the message when nothing matches, the pager past one page', () => {
  const calls = [];
  const onGo = (p) => calls.push(['go', p]);
  const onClear = () => calls.push(['clear']);
  assert.deepEqual(listFooter({ total: 20, all: 20, page: 0, query: '', onGo, onClear }), []);
  const [count, pages] = listFooter({ total: 40, all: 152, page: 1, query: ' m1 ', onGo, onClear });
  assert.match(count.textContent, /^40 of 152 models/);
  assert.equal(pages.id, 'md-pager');
  assert.match(pages.textContent, /26–40 of 40/);
  count.querySelector('[data-act="search-clear"]').click();
  pages.querySelector('[aria-current="page"]').previousElementSibling.click();
  assert.deepEqual(calls, [['clear'], ['go', 0]]);
  const [none] = listFooter({ total: 0, all: 152, page: 0, query: 'zzz', onGo, onClear });
  assert.match(none.textContent, /No model matches "zzz"/);
});

test('modelsSearch: hidden at first, labelled, and says what was typed once the typing stops', async () => {
  const typed = [];
  const bar = modelsSearch((q) => typed.push(q));
  assert.equal(bar.hidden, true);
  const input = bar.querySelector('input');
  assert.equal(input.getAttribute('aria-label'), 'Search models by name, architecture, source or note');
  input.value = 'm1';
  input.dispatchEvent(new Event('input'));
  input.value = 'm12';
  input.dispatchEvent(new Event('input'));
  assert.deepEqual(typed, []);
  await until(() => typed.length > 0, { message: 'the search is typed after the pause' });
  assert.deepEqual(typed, ['m12']);
});

test('only the busy models are read again, and a long list unfolds only the current and evaluated ones', () => {
  const models = Array.from({ length: 8 }, (_, i) => ({ number: i + 1, exports: {}, evaluation: {} }));
  models[1].exports = { onnx: { status: 'queued' } };
  models[4].evaluation = { status: 'running', evaluated: false };
  models[6] = { ...models[6], current: true };
  models[7].evaluation = { status: 'done', evaluated: true };
  const state = { models, rev: 0, open: new Set(), opened: false, evals: { get: () => undefined } };
  assert.deepEqual(busyNumbers(state), [2, 5]);
  keepModels(state, [{ number: 2, exports: {}, evaluation: {} }], [2, 5]);
  assert.equal(state.rev, 1, 'a model changed');
  assert.deepEqual(state.models.map((m) => m.number), [1, 2, 3, 4, 6, 7, 8], 'model 5 was deleted');
  assert.deepEqual(busyNumbers(state), []);
  openAtFirst(state);
  assert.deepEqual([...state.open], [7], 'only the current model opens unfolded (#2274)');
});
