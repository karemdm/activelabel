import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { bestReading, fitRunColumns, moveSelection, runsTable, updateRunCells, withoutEmpty } = await import('../../../../src/activelabel/web/static/js/cv/training/runs_table.js');

setMessages({ 'rt.fold_val': 'val {v}', 'rt.fold_test': 'test {v}', 'rt.run': 'Run', 'rt.name': 'Name', 'tr.dataset_short': 'Split v{n}', 'rt.details_of': 'Details of {n}', 'run.name': 'run-{n}', 'tr.folds_done': '{n} of {k} folds' }, 'en');
/** What the step gives the table besides the runs. */
const PARTS = { foldNote: () => null, metricText: (r) => (r.number === 3 ? 'mIoU' : 'mAP'), saved: () => null, menu: () => document.createElement('span'), notes: () => null };
const RUNS = [
  { number: 1, name: 'baseline', tags: ['yolo', 'small'], note: 'first try', status: 'done', best: { value: 0.61 }, dataset: 2, created: '2026-01-02T10:00:00Z' },
  { number: 2, name: '', tags: ['yolo'], note: '', status: 'failed', best: null },
  { number: 3, name: 'Bigger LR', tags: [], note: 'lr 0.02', status: 'done', best: { value: 0.72 } },
];

test('#866: the runs table shows name and tags in the order the server sent them (#1775) and opens a run', () => {
  const opened = [];
  const chosen = new Set([3]);
  const table = runsTable({
    runs: RUNS, sort: { key: 'best', dir: 'descending' }, onSort: () => {}, chosen, comparable: (r) => r.status === 'done',
    onChoose: (n, on) => (on ? chosen.add(n) : chosen.delete(n)), onOpen: (n) => opened.push(n),
    status: (r) => r.status, modelText: () => 'YOLO', metricLabel: 'mAP', fmtVal: (v) => v.toFixed(2),
    durationMs: () => 60000, fmtDuration: () => '1m', bestNumber: 3, ...PARTS,
  });
  assert.deepEqual([...table.querySelectorAll('tbody tr')].map((tr) => tr.dataset.key), ['1', '2', '3']);   // the server sorted them
  assert.equal(table.querySelector('th[data-col="best"]').getAttribute('aria-sort'), 'descending');
  assert.equal(table.querySelector('tr[data-key="1"] td[data-col="version"]').textContent, 'Split v2');
  assert.equal(table.querySelector('tr[data-key="2"] td[data-col="version"]').textContent, '—');
  assert.ok(table.querySelector('tr[data-key="1"] td[data-col="created"]').textContent.includes('2026'));
  assert.ok(!table.querySelector('td[data-col="model"]').classList.contains('dt-secondary'), 'the model stays on a laptop (#1772)');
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
  assert.equal(mixed.querySelector('tr[data-key="1"] td[data-col="best"]').textContent, '0.61 mAP');   // each value says its metric (#1773)
  assert.equal(mixed.querySelector('tr[data-key="3"] td[data-col="best"]').textContent, '0.72 mIoU');
  assert.equal(table.querySelector('tr[data-key="1"] .rt-metric'), null);   // one metric: in the header only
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

test('#2246: a run not chosen keeps the place of its colour, and a name or note column nobody filled is left out', () => {
  const table = runsTable({
    runs: RUNS, sort: null, onSort: () => {}, chosen: new Set(), comparable: (r) => r.status === 'done', onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: '', fmtVal: String, durationMs: () => null, fmtDuration: String, ...PARTS,
    colorOf: () => null,
  });
  assert.ok(table.querySelector('tr[data-key="3"] .rt-cmp .tr-swatch.off'));
  const cols = [{ key: 'number' }, { key: 'name' }, { key: 'note' }];
  assert.deepEqual(withoutEmpty(RUNS, cols).map((c) => c.key), ['number', 'name', 'note']);
  assert.deepEqual(withoutEmpty([{ number: 4, name: '', tags: [], note: '' }], cols).map((c) => c.key), ['number']);
  assert.deepEqual(withoutEmpty([{ number: 4, tags: ['a'] }], cols).map((c) => c.key), ['number', 'name']);
});

test('#1772: the live cells of a run are drawn again in place; the rest of the row, and its open menu, stays', () => {
  const o = (runs) => ({
    runs, sort: null, onSort: () => {}, chosen: new Set(), comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => `epoch ${r.epoch}`, modelText: () => 'resnet', metricLabel: '', fmtVal: String, durationMs: (r) => r.ms, fmtDuration: (ms) => `${ms} ms`, ...PARTS,
  });
  const box = document.createElement('div');
  box.append(runsTable(o([{ number: 4, status: 'running', epoch: 1, ms: 10 }])));
  const menu = box.querySelector('tr[data-key="4"] td[data-col="menu"]').firstChild;
  updateRunCells(box, o([{ number: 4, status: 'running', epoch: 2, ms: 20 }, { number: 9, status: 'queued', epoch: 0, ms: null }]));
  assert.equal(box.querySelector('tr[data-key="4"] td[data-col="status"]').textContent, 'epoch 2');
  assert.equal(box.querySelector('tr[data-key="4"] td[data-col="duration"]').textContent, '20 ms');
  assert.equal(box.querySelector('tr[data-key="4"] td[data-col="menu"]').firstChild, menu);   // the same node
  assert.equal(box.querySelector('tr[data-key="9"]'), null);   // a new run waits for the whole table
});

test('#1773: a run over the folds shows the mean and sample deviation on validation, then on test', () => {
  const run = { number: 7, status: 'done', fold: 'all', best: { value: 0.8, std: 0.1118, test_value: 0.5, test_std: 0.3536 } };
  const table = runsTable({
    runs: [run], sort: null, onSort: () => {}, chosen: new Set(), comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: 'Accuracy', fmtVal: (v) => v.toFixed(3), durationMs: () => null, fmtDuration: String,
    ...PARTS, foldNote: () => 'mean over the folds',
  });
  const cell = table.querySelector('td[data-col="best"] .rt-fold');
  assert.equal(cell.getAttribute('title'), 'mean over the folds');
  assert.equal(cell.children[0].textContent, 'val 0.800 ± 0.112');
  assert.equal(cell.querySelector('.rt-fold-test').textContent, 'test 0.500 ± 0.354');
});

test('#1947: a K-fold run whose folds failed says how many folds its mean counts, without a deviation', () => {
  const run = { number: 8, status: 'done', fold: 'all', best: { value: 0.417, std: null, folds_done: 1, folds: 5 } };
  const table = runsTable({
    runs: [run], sort: null, onSort: () => {}, chosen: new Set(), comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: 'Accuracy', fmtVal: (v) => v.toFixed(3), durationMs: () => null, fmtDuration: String,
    ...PARTS, foldNote: () => 'mean over the folds',
  });
  const cell = table.querySelector('td[data-col="best"] .rt-fold');
  assert.equal(cell.children[0].textContent, 'val 0.417');
  assert.equal(cell.querySelector('[data-testid="rt-folds-done"]').textContent, '1 of 5 folds');
  run.best = { ...run.best, std: 0.01, folds_done: 5 };
  const all = runsTable({ ...PARTS, runs: [run], sort: null, onSort: () => {}, chosen: new Set(), comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: 'Accuracy', fmtVal: (v) => v.toFixed(3), durationMs: () => null, fmtDuration: String, foldNote: () => 'mean' });
  assert.equal(all.querySelector('[data-testid="rt-folds-done"]'), null);
});

test('#1934: the star marks the run the summary names best, never a failed run with a higher value', () => {
  const runs = [...RUNS, { number: 4, name: '', tags: [], note: '', status: 'failed', best: { value: 0.75 } }];
  const table = runsTable({
    runs, sort: null, onSort: () => {}, chosen: new Set(), comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: 'mAP', fmtVal: String, durationMs: () => null, fmtDuration: String,
    bestNumber: 3, ...PARTS,
  });
  assert.deepEqual([...table.querySelectorAll('.dt-best')].map((s) => s.closest('tr').dataset.key), ['3']);
  const none = runsTable({
    runs, sort: null, onSort: () => {}, chosen: new Set(), comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: 'mAP', fmtVal: String, durationMs: () => null, fmtDuration: String,
    bestNumber: null, ...PARTS,
  });
  assert.equal(none.querySelector('.dt-best'), null);   // no finished run: no star, as the figure shows none
});

test('#2579: runs that tie with the best one as the cell shows it all carry the star, a failed one never', () => {
  const runs = [...RUNS, { number: 4, name: '', tags: [], note: '', status: 'done', best: { value: 0.72 } },
    { number: 5, name: '', tags: [], note: '', status: 'failed', best: { value: 0.72 } }];
  const table = runsTable({
    runs, sort: null, onSort: () => {}, chosen: new Set(), comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: 'mAP', fmtVal: (v) => v.toFixed(2), durationMs: () => null, fmtDuration: String,
    bestNumber: 3, ...PARTS, metricText: () => 'mAP',
  });
  assert.deepEqual([...table.querySelectorAll('.dt-best')].map((s) => s.closest('tr').dataset.key), ['3', '4']);
});

test('#2201: the name, the note and the tags of a run are marked as the person\'s', () => {
  const table = runsTable({
    runs: RUNS, sort: null, onSort: () => {}, chosen: new Set(), comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: '', fmtVal: String, durationMs: () => null, fmtDuration: String, ...PARTS,
  });
  const row = table.querySelector('tr[data-key="1"]');
  assert.deepEqual([...row.querySelectorAll('[translate="no"]')].map((n) => n.textContent).sort(), ['baseline', 'first try', 'small', 'yolo']);
  assert.equal(table.querySelector('tr[data-key="2"] .rt-name .muted').hasAttribute('translate'), false, 'the dash of a run with no name');
});

test('#2730: the columns fold away, the first ones first, until the table fits the box that holds it', () => {
  const box = document.createElement('div');
  const wrap = runsTable({
    runs: RUNS, sort: null, onSort: () => {}, chosen: new Set(), comparable: () => false, onChoose: () => {}, onOpen: () => {},
    status: (r) => r.status, modelText: () => '', metricLabel: '', fmtVal: String, durationMs: () => null, fmtDuration: String, ...PARTS,
  });
  box.append(wrap);
  const table = wrap.querySelector('table');
  const fits = (room) => {   // jsdom has no layout: the table is 100 px wider for each column not folded yet
    Object.defineProperty(wrap, 'clientWidth', { value: room, configurable: true });
    Object.defineProperty(table, 'offsetWidth', { configurable: true, get: () => 500 + 100 * (5 - (table.dataset.fold ? table.dataset.fold.split(' ').length : 0)) });
    fitRunColumns(box);
    return table.dataset.fold;
  };
  assert.equal(fits(2000), undefined, 'room enough: every column stays');
  assert.equal(fits(850), 'created note', 'two columns too many: the date and the note go first');
  assert.equal(fits(400), 'created note name duration version', 'a narrow box folds them all');
  assert.equal(fits(2000), undefined, 'the box widens again: the columns come back');
});

test('#3583: a click on any cell of a run opens it, except on a control with its own action', () => {
  const opened = [];
  const chosen = new Set();
  const table = runsTable({
    runs: RUNS, sort: null, onSort: () => {}, chosen, comparable: (r) => r.status === 'done', onChoose: (n, on) => (on ? chosen.add(n) : chosen.delete(n)), onOpen: (n) => opened.push(n),
    status: (r) => r.status, modelText: () => 'YOLO', metricLabel: 'mAP', fmtVal: String, durationMs: () => null, fmtDuration: String, ...PARTS,
  });
  table.querySelector('tr[data-key="3"] td[data-col="best"]').click();
  table.querySelector('tr[data-key="1"] td[data-col="model"]').click();
  assert.deepEqual(opened, [3, 1]);
  table.querySelector('tr[data-key="3"] input[type="checkbox"]').click();   // choosing a run to compare does not open it
  assert.deepEqual(opened, [3, 1]);
});

test('#4105: moveSelection, ported from the CL, keeps the selection inside the list', () => {
  assert.equal(moveSelection(3, 0, 'ArrowDown'), 1);
  assert.equal(moveSelection(3, 0, 'ArrowUp'), 0);
  assert.equal(moveSelection(3, 2, 'ArrowDown'), 2);
  assert.equal(moveSelection(3, 1, 'Home'), 0);
  assert.equal(moveSelection(3, 0, 'End'), 2);
  assert.equal(moveSelection(3, 0, 'Enter'), null);
  assert.equal(moveSelection(0, 0, 'ArrowDown'), null);
});

test('#4102: a best result measured on too few images is marked, keeps its value and says Not enough data first', () => {
  setMessages({ 'ci.short': 'Not enough data (n {n})', 'ci.value': '{value} ({low} to {high})', 'ci.floor': 'floor {floor}', 'ci.wilson_other': 'Wilson {n}' }, 'en');
  const short = { number: 4, status: 'done', best: { value: 0.75, n: 8, low: 0.41, high: 0.93, interval: 'wilson', short: true, floor: 10 } };
  assert.equal(bestReading(short).short, true);
  assert.equal(bestReading({ best: { value: 0.7 } }), null, 'a run made before, or over the folds, has no reading');
  const table = runsTable({
    runs: [short], sort: { key: 'best', dir: 'descending' }, onSort: () => {}, chosen: new Set(), comparable: () => false,
    onChoose: () => {}, onOpen: () => {}, status: (r) => r.status, modelText: () => 'YOLO', metricLabel: 'Accuracy', fmtVal: (v) => v.toFixed(2),
    durationMs: () => null, fmtDuration: () => '', ...PARTS,
  });
  const row = table.querySelector('tr[data-key="4"]');
  assert.ok(row.classList.contains('is-short'));
  const cell = row.querySelector('td[data-col="best"]');
  assert.match(cell.textContent, /Not enough data \(n 8\)/);
  assert.match(cell.textContent, /0\.750 \(0\.410 to 0\.930\)/);
});
