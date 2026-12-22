import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { api, readOnce } = await import('../../../../src/activelabel/web/static/js/shell/api.js');
const L = await import('../../../../src/activelabel/web/static/js/cv/training/runs_list.js');

setMessages({
  'rs.best': 'Best {metric}', 'rs.runs': 'Runs', 'rs.time': 'Time', 'rs.running': '{n} running', 'rs.failed': '{n} failed',
  'rs.mean': '{time} each', 'run.name': '#{n}', 'rt.count_of_one': '{matched} of {n} run', 'rt.count_of_other': '{matched} of {n} runs',
  'grid.range': '{from}–{to} of {total}', 'grid.pages': 'Pages', 'grid.prev': 'Previous', 'grid.next': 'Next', 'tr.metric.accuracy': 'Accuracy',
}, 'en');

const SORT = { key: 'number', dir: 'descending' };
const FILTER = { text: '', tags: new Set(), status: '' };

/** Calls fn with the API answering each GET with `answer(url)`, and gives back the URLs asked. */
async function withApi(answer, fn) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => { asked.push(url); return { ok: true, status: 200, text: async () => JSON.stringify(answer(url)) }; };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('#1775: the query of a page carries the paging, the sort, the words, the status and every tag', () => {
  const q = new URLSearchParams(L.listQuery({ text: '  lr ', tags: new Set(['a', 'b']), status: 'failed' }, { key: 'best', dir: 'ascending' }, 2));
  assert.equal(q.get('limit'), String(L.PAGE_SIZE));
  assert.equal(q.get('offset'), String(2 * L.PAGE_SIZE));
  assert.deepEqual([q.get('sort'), q.get('desc'), q.get('q'), q.get('status')], ['best', 'false', 'lr', 'failed']);
  assert.deepEqual(q.getAll('tag'), ['a', 'b']);
  assert.equal(new URLSearchParams(L.listQuery(FILTER, SORT, 0)).has('q'), false);
  assert.equal(L.filterParams({ status: 'done' }, { key: 'name', dir: 'descending' }).toString(), 'sort=name&desc=true&status=done', 'the CSV: no page');
});

test('#1775: the summary of an answer, and of an old answer with the runs only', () => {
  assert.deepEqual(L.summaryOf({ runs: [{ number: 2, status: 'running' }, { number: 1, status: 'done' }] }),
    { total: 2, matched: 2, counts: {}, active: [2], tags: [], best: null, lead: null, time: { ms: 0, timed: 0 } });
  const s = L.summaryOf({ runs: [], total: 9, matched: 0, active: [], lead: 4 });
  assert.deepEqual([s.total, s.matched, s.lead], [9, 0, 4]);
});

test('#1775: the light read puts the fresh runs in their place and is due only between whole reads', () => {
  assert.deepEqual(L.mergeRuns([{ number: 3, epoch: 1 }, { number: 2 }], [{ number: 3, epoch: 2 }]), [{ number: 3, epoch: 2 }, { number: 2 }]);
  const info = { ...L.NO_RUNS, active: [3] };
  assert.equal(L.lightReadDue({ loaded: true, info, lightReads: 0 }), true);
  assert.equal(L.lightReadDue({ loaded: true, info, lightReads: L.FULL_EVERY }), false);
  assert.equal(L.lightReadDue({ loaded: true, info, full: true }), false);
  assert.equal(L.lightReadDue({ loaded: true, info: L.NO_RUNS }), false);
});

test('#1775: readRuns reads the page, then only the active runs, then the page again when one ended', async () => {
  const state = { projectId: 5, runs: [], info: L.NO_RUNS, pageNo: 0, full: true, loaded: false, lightReads: 0, runFilter: FILTER, runSort: SORT };
  let status = 'running';
  const answer = (url) => (url.includes('numbers=')
    ? { runs: [{ number: 2, status, epoch: 3 }] }
    : { runs: [{ number: 2, status, epoch: 1 }, { number: 1, status: 'done' }], total: 2, matched: 2, active: status === 'running' ? [2] : [] });
  const asked = await withApi(answer, async () => {
    await L.readRuns(state);
    state.loaded = true;
    await L.readRuns(state);
    assert.equal(state.runs[0].epoch, 3);
    assert.equal(state.lightReads, 1);
    status = 'done';
    await L.readRuns(state);
  });
  assert.deepEqual(asked.map((u) => (u.includes('numbers=2') ? 'light' : 'page')), ['page', 'light', 'light', 'page']);
  assert.deepEqual(state.info.active, []);
});

test('#1958: a light read whose total differs (runs created elsewhere) reads the whole page', async () => {
  const state = { projectId: 5, runs: [{ number: 2, status: 'running' }], info: { ...L.NO_RUNS, total: 2, active: [2] }, pageNo: 0, full: false, loaded: true, lightReads: 0, runFilter: FILTER, runSort: SORT };
  const answer = (url) => (url.includes('numbers=')
    ? { runs: [{ number: 2, status: 'running' }], total: 150 }
    : { runs: [{ number: 2, status: 'running' }], total: 150, matched: 150, active: [2] });
  const asked = await withApi(answer, () => L.readRuns(state));
  assert.deepEqual(asked.map((u) => (u.includes('numbers=2') ? 'light' : 'page')), ['light', 'page']);
  assert.equal(state.info.total, 150);
  assert.equal(state.lightReads, 0);
});

test('#1775: a page past the last one (runs deleted) reads the last page with runs', async () => {
  const state = { projectId: 5, runs: [], info: L.NO_RUNS, pageNo: 3, full: true, runFilter: FILTER, runSort: SORT };
  const asked = await withApi(() => ({ runs: [], total: 60, matched: 60, active: [] }), () => L.readRuns(state));
  assert.equal(state.pageNo, 1);
  assert.match(asked.at(-1), new RegExp(`offset=${L.PAGE_SIZE}`));
});

test('#1775: the filter, the default view and the time trained', () => {
  assert.equal(L.filtering(FILTER), false);
  assert.equal(L.filtering({ ...FILTER, status: 'done' }), true);
  assert.equal(L.filtering({ ...FILTER, tags: new Set(['a']) }), true);
  assert.equal(L.defaultView({ pageNo: 0, runFilter: FILTER, runSort: SORT }), true);
  assert.equal(L.defaultView({ pageNo: 1, runFilter: FILTER, runSort: SORT }), false);
  assert.deepEqual(L.trainedTime({ ...L.NO_RUNS, time: { ms: 1000, timed: 1 } }, [{ ms: 500 }, { ms: null }], (r) => r.ms), { ms: 1500, timed: 2 });
  assert.equal(L.inSentence('Accuracy'), 'accuracy');
  assert.equal(L.inSentence('mAP50'), 'mAP50');
});

test('#1772: the best-result figure names the model only when the catalog knows it', () => {
  const best = { number: 3, name: '', model: 'resnet18', metric: 'accuracy', best: { value: 0.9 } };
  const state = {
    info: { ...L.NO_RUNS, total: 4, counts: { running: 1, failed: 2 }, best }, live: [], statsBox: document.createElement('div'),
    catalog: null, durationMs: () => null, runMetric: (r) => r.metric, modelOf: () => undefined, modelText: (r) => r.model,
  };
  L.drawStats(state);
  const text = (key) => state.statsBox.querySelector(`[data-stat="${key}"]`).textContent;
  assert.match(text('best'), /Best accuracy/);
  assert.doesNotMatch(text('best'), /resnet18/);
  assert.match(text('runs'), /4.*1 running · 2 failed/);
  state.catalog = { models: [] };
  state.modelOf = () => ({ id: 'resnet18' });
  state.modelText = () => 'ResNet-18';
  L.drawStats(state);
  assert.match(text('best'), /#3 · ResNet-18/);
});

test('#1775: the count says how many runs the filter keeps, and the pager shows past one page', () => {
  const state = { info: { ...L.NO_RUNS, total: 302, matched: 120 }, pageNo: 0, runFilter: { ...FILTER, status: 'done' }, countText: document.createElement('span'), pagerBox: document.createElement('div') };
  const went = [];
  L.drawCount(state, (p) => went.push(p));
  assert.equal(state.countText.textContent, '120 of 302 runs');
  assert.match(state.pagerBox.textContent, /1–50 of 120/);
  state.pagerBox.querySelector('[aria-label="Next"]').click();
  assert.deepEqual(went, [1]);
  state.info = { ...state.info, matched: 12 };
  state.runFilter = FILTER;
  L.drawCount(state, () => {});
  assert.equal(state.countText.textContent, '');
  assert.equal(state.pagerBox.children.length, 0);
});

test('#1775: the tag chips come from every run and a chosen tag stays', () => {
  const state = { info: { ...L.NO_RUNS, tags: ['a', 'b'] }, runFilter: { ...FILTER, tags: new Set(['gone']) }, tagBox: document.createElement('div') };
  let changed = 0;
  L.drawTagFilter(state, () => { changed += 1; });
  assert.deepEqual([...state.tagBox.children].map((b) => b.dataset.tag), ['a', 'b', 'gone']);
  state.tagBox.querySelector('[data-tag="a"]').click();
  assert.equal(changed, 1);
  assert.ok(state.runFilter.tags.has('a'));
});

test('#2112: the first read of the table shares the page the status line asked for, in either order, and a later read asks again', async () => {
  const answer = () => ({ runs: [{ number: 1, status: 'done' }], total: 1, matched: 1, active: [] });
  const fresh = () => ({ projectId: 5, runs: [], info: L.NO_RUNS, pageNo: 0, full: true, loaded: false, lightReads: 0, runFilter: FILTER, runSort: SORT });
  const ask = (state) => () => api('GET', `/projects/5/runs?${L.listQuery(state.runFilter, state.runSort, 0)}`);
  const lineFirst = fresh();
  const asked = await withApi(answer, async () => {
    await readOnce(lineFirst, !lineFirst.loaded, ask(lineFirst));   // the status line
    await L.readRuns(lineFirst);                                    // the table
    assert.deepEqual(lineFirst.runs.map((r) => r.number), [1]);
    lineFirst.loaded = true;
    lineFirst.full = true;
    await L.readRuns(lineFirst);
  });
  assert.equal(asked.length, 2, 'one read shared by the line and the table, then one more for the later read');
  const tableFirst = fresh();
  const other = await withApi(answer, async () => {
    const reading = L.readRuns(tableFirst);
    await readOnce(tableFirst, !tableFirst.loaded, ask(tableFirst));
    await reading;
  });
  assert.equal(other.length, 1, 'the line takes the read the table already sent');
});
