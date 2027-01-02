import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { confusionTable, perClassTable, partResults, replicasTable, toYaml } = await import('../../../../src/activelabel/web/static/js/cv/training/run_detail_tables.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

test('toYaml: scalars, quoted words, lists, nested maps and empty maps', () => {
  const text = toYaml({ model: 'yolo', epochs: 10, ema: true, name: 'yes', note: 'a b', lr: [0.1, 'x'], aug: { flip: true, none: {} }, gone: null });
  assert.equal(text, ['model: yolo', 'epochs: 10', 'ema: true', 'name: "yes"', 'note: "a b"', 'lr: [0.1, x]', 'aug:', '  flip: true', '  none: {}', 'gone: null'].join('\n'));
});

test('confusionTable: nothing for an empty matrix, the diagonal marked, empty classes hidden with a note', () => {
  assert.equal(confusionTable([[0, 0], [0, 0]], ['a', 'b']), null);
  const block = confusionTable([[8, 0, 0], [1, 9, 0], [0, 0, 0]], ['a', 'b', 'c']);
  assert.equal(block.querySelectorAll('tbody tr').length, 2);
  assert.equal(block.querySelectorAll('td.diag').length, 2);
  assert.ok(block.querySelector('td.zero'), 'a zero cell is marked');
  assert.match(block.textContent, new RegExp(en['tr.hidden_classes_one'].replace('{n}', '1')));
});

test('confusionTable: the column names stay whole in an upright span and the css never splits a word (#3971)', () => {
  const block = confusionTable([[8, 1], [1, 9]], ['person', 'bicycle']);
  const heads = [...block.querySelectorAll('thead th.tr-conf-head')];
  assert.deepEqual(heads.map((th) => th.querySelector('.tr-conf-name').textContent), ['person', 'bicycle']);
  assert.equal(heads[1].getAttribute('title'), 'bicycle');
  const css = readFileSync(new URL('../../../../src/activelabel/web/static/css/training.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.tr-confusion thead th[^{]*\{[^}]*overflow-wrap: anywhere/);
  assert.match(css, /\.tr-conf-name \{[^}]*writing-mode: vertical-rl/);
});

test('perClassTable: nothing without classes; columns in the usual order; classes without support left out', () => {
  assert.equal(perClassTable({}), null);
  const block = perClassTable({ cat: { f1: 0.5, precision: 0.4, recall: 0.6, support: 10 }, dog: { f1: 0, precision: 0, recall: 0, support: 0 } });
  assert.deepEqual([...block.querySelectorAll('thead th')].slice(1, 4).map((th) => th.textContent.length > 0), [true, true, true]);
  assert.equal(block.querySelectorAll('tbody tr').length, 1);
  assert.equal(block.querySelector('tbody th').textContent, 'cat');
});

test('partResults: the scalar numbers of a part, then its tables', () => {
  const part = { images: 12, accuracy: 0.9, per_class: { a: { precision: 1, support: 3 } }, confusion_matrix: [[3]], classes: ['a'] };
  const node = partResults(part);
  assert.equal(node.querySelectorAll('.tr-stat').length, 2);
  assert.ok(node.querySelector('.tr-confusion'));
  assert.ok(node.querySelector('.tr-table'));
});

test('partResults: a regression of several targets shows no RMSE or MAE mean of mixed units (#2598)', () => {
  const part = { rmse: 10.8, mae: 7.8, r2: -0.2, rmse_norm: 1.1, mae_norm: 0.8 };
  const shown = (selection) => [...partResults(part, selection).querySelectorAll('dt')].map((x) => x.textContent);
  assert.deepEqual(shown('rmse_norm'), ['R²', 'Normalized RMSE', 'Normalized MAE']);
  assert.equal(shown('rmse').length, 5);   // one target: its RMSE is in its unit
});

test('partResults: the test metric with its 95 % interval and the line that explains it (#964)', () => {
  const ci = { metric: 'accuracy', level: 0.95, low: 0.75, high: 0.85, resamples: 200, discarded: 3, images: 40 };
  const node = partResults({ accuracy: 0.8, macro_f1: 0.7, images: 40, ci });
  const stats = [...node.querySelectorAll('.tr-stat')].map((s) => s.querySelector('dd').textContent);
  assert.match(stats[0], /^0\.800 \(0\.750 to 0\.850\) n 40/);   // #4102: the value, its interval and n
  assert.match(stats[1], /^0\.700 n 40/, 'a macro F1 without a recorded interval still says its n');
  assert.equal(stats[2], '40');
  const note = node.querySelector('.tr-ci-note').textContent;
  assert.match(note, /40 test images drawn again 200 times/);
  assert.match(note, /not how much it varies between trainings with other seeds/);
  assert.match(note, /3 draws without one of the classes/);
  const old = partResults({ accuracy: 0.8, images: 40 });   // a result made before the interval
  assert.match(old.querySelector('dd').textContent, /^0\.800 \(0\.\d{3} to 0\.\d{3}\) n 40/, 'an accuracy made before gets its Wilson interval');
  assert.equal(old.querySelector('.tr-ci-note'), null);
});

test('partResults: a validation macro F1 with the interval the server drew, and the line says validation images (#4235)', () => {
  const cis = { macro_f1: { metric: 'macro_f1', level: 0.95, low: 0.52, high: 0.93, resamples: 200, discarded: 10, images: 16, part: 'val' } };
  const node = partResults({ accuracy: 0.75, macro_f1: 0.756, images: 16, cis });
  const stats = [...node.querySelectorAll('.tr-stat')].map((s) => s.querySelector('dd').textContent);
  assert.match(stats[0], /^0\.750 \(0\.\d{3} to 0\.\d{3}\) n 16/);
  assert.match(stats[1], /^0\.756 \(0\.520 to 0\.930\) n 16/);
  assert.match(node.querySelector('.tr-ci-note').textContent, /16 validation images drawn again 200 times/);
  assert.match(node.querySelector('.tr-ci-note').textContent, /10 draws without one of the classes \(or targets\) of the validation part/);
  const steady = partResults({ macro_f1: 1, images: 24, cis: { macro_f1: { low: 0.86, high: 1, bound: 'wilson' } } });
  assert.equal(steady.querySelector('.tr-ci-note'), null);   // a Wilson interval says how in its tooltip
});

test('replicasTable: the mean, the 95 % interval, the deviation and the value per seed of each metric', () => {
  assert.equal(replicasTable(null), null);
  assert.equal(replicasTable({ seeds: [], val: {}, test: {} }), null);
  assert.equal(replicasTable({ seeds: [1], val: {}, test: {} }), null);
  const acc = { n: 2, mean: 0.7, sd: 0.1, low: 0.6, high: 0.8, values: [0.8, 0.6] };
  const box = replicasTable({ seeds: [1, 2], val: { accuracy: acc }, test: { accuracy: { n: 1, mean: 0.5, sd: null, low: null, high: null, values: [0.5] } } });
  assert.match(box.textContent, /1, 2/);
  const rows = [...box.querySelectorAll('tbody tr')].map((r) => [...r.children].map((c) => c.textContent));
  assert.equal(rows.length, 2);
  assert.equal(rows[0][2], '0.700');
  assert.match(rows[0][3], /0\.6.*0\.8/);
  assert.equal(rows[0][5], '0.800 · 0.600');
  assert.deepEqual(rows[1].slice(3, 5), ['—', '—']);
});

test('#4615: the seeds left out of the mean (a fold of theirs did not finish) are named under the table', () => {
  const acc = { n: 2, mean: 0.7, sd: 0.1, low: 0.6, high: 0.8, values: [0.8, 0.6] };
  assert.equal(replicasTable({ seeds: [42, 45], incomplete: [], val: { accuracy: acc } }).querySelector('[data-testid="tr-replicas-incomplete"]'), null);
  const two = replicasTable({ seeds: [42, 45], incomplete: [43, 44], val: { accuracy: acc } });
  assert.equal(two.querySelector('[data-testid="tr-replicas-incomplete"]').textContent, en['tr.replicas_incomplete_other'].replace('{seeds}', '43, 44'));
  const one = replicasTable({ seeds: [42], incomplete: [43], val: { accuracy: acc } });
  assert.equal(one.querySelector('[data-testid="tr-replicas-incomplete"]').textContent, en['tr.replicas_incomplete_one'].replace('{seeds}', '43'));
});

test('#4102: a part under the floor says Not enough data first and keeps the value; its classes are marked', () => {
  const node = partResults({ accuracy: 0, images: 8, per_class: { a: { precision: 0, recall: 0, f1: 0, support: 8 } } });
  const dd = node.querySelector('.tr-stat dd');
  assert.match(dd.textContent, /^Not enough data \(n 8\) 0\.000 \(0\.000 to 0\.3\d\d\)/);
  assert.ok(node.querySelector('tr.is-short'));
});
