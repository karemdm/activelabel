import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { allTags, filterRuns, runStats, runsTable } = await import('../../../../src/activelabel/web/static/js/cv/training/runs_table.js');

setMessages({ 'rt.run': 'Run', 'rt.name': 'Name', 'rt.details_of': 'Details of {n}', 'run.name': 'run-{n}' }, 'en');
/** What the step gives the table besides the runs. */
const PARTS = { foldNote: () => null, saved: () => null, menu: () => document.createElement('span'), notes: () => null };
const RUNS = [
  { number: 1, name: 'baseline', tags: ['yolo', 'small'], note: 'first try', status: 'done', best: { value: 0.61 } },
  { number: 2, name: '', tags: ['yolo'], note: '', status: 'failed', best: null },
  { number: 3, name: 'Bigger LR', tags: [], note: 'lr 0.02', status: 'done', best: { value: 0.72 } },
];

test('#866: the tag filter offers each tag once, and the filter keeps runs by text and by every chosen tag', () => {
  assert.deepEqual(allTags(RUNS), ['small', 'yolo']);
  assert.deepEqual(filterRuns(RUNS, { text: 'lr' }).map((r) => r.number), [3]);
  assert.deepEqual(filterRuns(RUNS, { text: 'FIRST' }).map((r) => r.number), [1]);
  assert.deepEqual(filterRuns(RUNS, { text: '#2' }).map((r) => r.number), [2]);
  assert.deepEqual(filterRuns(RUNS, { tags: ['yolo'] }).map((r) => r.number), [1, 2]);
  assert.deepEqual(filterRuns(RUNS, { tags: ['yolo', 'small'] }).map((r) => r.number), [1]);
  assert.deepEqual(filterRuns(RUNS, {}).map((r) => r.number), [1, 2, 3]);
});

test('#866: the runs table shows name and tags, sorts by the best result and opens a run', () => {
  const opened = [];
  const chosen = new Set([3]);
  const table = runsTable({
    runs: RUNS, sort: { key: 'best', dir: 'descending' }, onSort: () => {}, chosen, comparable: (r) => r.status === 'done',
    onChoose: (n, on) => (on ? chosen.add(n) : chosen.delete(n)), onOpen: (n) => opened.push(n),
    status: (r) => r.status, modelText: () => 'YOLO', metricLabel: 'mAP', fmtVal: (v) => v.toFixed(2),
    durationMs: () => 60000, fmtDuration: () => '1m', ...PARTS,
  });
  assert.deepEqual([...table.querySelectorAll('tbody tr')].map((tr) => tr.dataset.key), ['3', '1', '2']);
  assert.ok(table.querySelector('tr[data-key="3"]').classList.contains('is-chosen'));
  assert.ok(table.querySelector('tr[data-key="3"] .dt-best'));
  assert.deepEqual([...table.querySelectorAll('tr[data-key="1"] .chip')].map((c) => c.textContent), ['yolo', 'small']);
  assert.equal(table.querySelector('tr[data-key="2"] input[type="checkbox"]'), null);   // a failed run is not compared
  table.querySelector('tr[data-key="3"] [data-act="detail"]').click();
  assert.deepEqual(opened, [3]);
  const mixed = runsTable({
    runs: RUNS, sort: null, onSort: () => {}, chosen, comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: '', fmtVal: String, durationMs: () => null, fmtDuration: String, ...PARTS,
  });
  assert.equal(mixed.querySelector('.dt-best'), null);   // different metrics do not rank
});

test('#866: the stats strip counts the runs, the time trained and the best result when one metric ranks them', () => {
  const runs = [
    { number: 1, status: 'done', best: { value: 0.5 }, ms: 60000 },
    { number: 2, status: 'failed', best: null, ms: null },
    { number: 3, status: 'running', best: { value: 0.7 }, ms: 30000 },
  ];
  const st = runStats(runs, (r) => r.ms, true);
  assert.equal(st.best.number, 3);
  assert.deepEqual([st.total, st.running, st.failed, st.totalMs, st.timed], [3, 1, 1, 90000, 2]);
  assert.equal(runStats(runs, (r) => r.ms, false).best, null);   // different metrics do not rank
});

test('#866: a compared run shows the colour of its curves beside its checkbox', () => {
  const table = runsTable({
    runs: RUNS, sort: null, onSort: () => {}, chosen: new Set([3, 1]), comparable: (r) => r.status === 'done', onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: '', fmtVal: String, durationMs: () => null, fmtDuration: String, ...PARTS,
    colorOf: (n) => ({ 3: 'r1', 1: 'r2' }[n] || null),
  });
  assert.ok(table.querySelector('tr[data-key="3"] .rt-cmp .tr-swatch.r1'));
  assert.ok(table.querySelector('tr[data-key="1"] .rt-cmp .tr-swatch.r2'));
});
