import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const format = await import('../../../../src/activelabel/web/static/js/cv/training/run_format.js');
const { replicaText, paramName, choiceName, fmtVal, fmtScore, paramText, paramValueText, plain, foldCount, foldsNote, foldsDoneText, failedChildren, datasetText, durationMs, durationOf, deviceOf, phaseText, percentOf, currentEpoch } = format;

const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

test('durationMs: null before the start and while the environment is prepared; else the milliseconds from start to finish', () => {
  assert.equal(durationMs({}), null);
  assert.equal(durationMs({ started: '2026-01-01T00:00:00Z', phase: 'environment' }), null);
  assert.equal(durationMs({ started: '2026-01-01T00:00:00Z', finished: '2026-01-01T00:01:30Z' }), 90000);
  assert.equal(durationMs({ started: '2026-01-01T00:00:00Z', finished: '2026-01-01T00:01:30Z', trained_before_ms: 266000 }), 356000);   // a resumed run keeps what it trained before (#3643)
  assert.equal(durationMs({ started: '2026-01-01T00:00:00Z', status: 'queued' }), null);   // waiting to resume: no time runs
});

test('durationOf: empty before the start and while the environment is prepared; else from start to finish', () => {
  assert.equal(durationOf({}), '');
  assert.equal(durationOf({ started: '2026-01-01T00:00:00Z', phase: 'environment' }), '');
  assert.equal(durationOf({ started: '2026-01-01T00:00:00Z', finished: '2026-01-01T00:01:30Z' }), '1m 30s');
});

test('deviceOf: the GPU name, Apple GPU or CPU, nothing when unknown', () => {
  assert.equal(deviceOf({ device: { cuda: true, device_name: 'RTX' } }), 'RTX');
  assert.equal(deviceOf({ device: { cuda: true } }), 'GPU');
  assert.equal(deviceOf({ device: { mps: true } }), 'Apple GPU');
  assert.equal(deviceOf({ device: { torch: true } }), 'CPU');
  assert.equal(deviceOf({}), '');
});

test('phaseText and percentOf: queue place, epoch of a running run, a child of a grid, and the final states', () => {
  assert.equal(phaseText({ status: 'queued', queue_position: 2 }), en['queue.position'].replace('{n}', '2'));
  assert.equal(phaseText({ status: 'queued' }), en['queue.waiting']);
  assert.equal(phaseText({ status: 'done' }), en['tr.st_done']);
  assert.equal(phaseText({ status: 'failed', error_code: 'server_restarted' }), en['tr.st_interrupted'], 'closing the app is not a failure (#3574)');
  assert.equal(phaseText({ status: 'cancelled', paused: true }), en['tr.st_paused'], 'a paused run says so (#3435)');
  assert.equal(phaseText({ status: 'failed' }), en['tr.st_failed']);
  assert.equal(phaseText({ status: 'running', phase: 'preparing' }), en['tr.ph_preparing']);
  // between epochs `epoch` is the last one done: the status names the one under way, as the steps do (#4617)
  assert.equal(phaseText({ status: 'running', epoch: 3, epochs: 10 }), en['tr.ph_epoch'].replace('{e}', '4').replace('{n}', '10'));
  assert.equal(phaseText({ status: 'running', epoch: 4, epochs: 10, step: 2, steps: 8 }), en['tr.ph_epoch'].replace('{e}', '4').replace('{n}', '10'));
  const grid = { status: 'running', current: 'b', children: [{ id: 'a' }, { id: 'b' }], trainings: 2, epoch: 1, epochs: 4 };
  assert.match(phaseText(grid), / · /);
  assert.equal(percentOf({ status: 'done' }), null);
  assert.equal(percentOf({ status: 'running', phase: 'training', epoch: 2, epochs: 4, step: 5, steps: 10 }), 38);
  assert.equal(percentOf({ ...grid, phase: 'training', step: 0 }), 63);
});

test('a K-fold run whose folds failed: done with failures, and the folds its mean counts (#1947)', () => {
  const kids = [1, 2, 3, 4, 5].map((i) => ({ id: `c${i}`, fold: i - 1, values: {}, status: i === 2 ? 'done' : 'failed' }));
  const run = { status: 'done', children: kids };
  assert.equal(failedChildren(run), 4);
  assert.equal(phaseText(run), en['tr.st_done_failed_folds'].replace('{ok}', '1').replace('{n}', '5'));
  const grid = { status: 'done', children: [{ id: 'c1', values: { lr: 0.1 }, status: 'failed' }, { id: 'c2', values: { lr: 0.01 }, status: 'done' }] };
  assert.equal(phaseText(grid), en['tr.st_done_failed'].replace('{ok}', '1').replace('{n}', '2'));
  assert.equal(phaseText({ status: 'done', children: kids.map((c) => ({ ...c, status: 'done' })) }), en['tr.st_done']);
  assert.equal(failedChildren({ status: 'done' }), 0);
  assert.equal(foldsDoneText(1, 5), en['tr.folds_done'].replace('{n}', '1').replace('{k}', '5'));
  assert.equal(foldsDoneText(5, 5), '');
  assert.equal(foldsDoneText(undefined, 5), '');
});

test('names and values: parameters, choices, numbers, folds and datasets', () => {
  assert.equal(paramName('weight_decay'), en['tr.p.weight_decay'] || 'weight decay');
  assert.equal(choiceName('zzz'), 'zzz');
  assert.equal(fmtVal('adam'), 'adam');
  assert.equal(fmtScore('n/a'), 'n/a');
  assert.equal(fmtScore(0.5), '0.500');
  assert.equal(plain('0.0001'), '0.0001');
  assert.equal(paramText(true), choiceName('on'));
  assert.equal(foldCount({ options: { kfold: 5 } }), 5);
  assert.equal(foldCount({ folds: [1, 2, 3] }), 3);
  assert.equal(foldCount({ sizes: { folds: [1, 2] } }), 2);
  assert.equal(foldCount({}), 0);
  assert.equal(datasetText({}), '');
  assert.equal(datasetText({ dataset: 3, fold: 1 }), `${en['tr.dataset_short'].replace('{n}', '3')} · ${en['ds.fold'].replace('{n}', '2')}`);
  assert.equal(datasetText({ dataset: 3, fold: 'all' }).endsWith(en['tr.fold_all']), true);
});

test('changedPackages: only the recorded packages installed now at another version', () => {
  const { changedPackages } = format;
  assert.deepEqual(changedPackages({ torch: '2.1', ultralytics: '8.3' }, { Torch: '2.2', Ultralytics: '8.3', numpy: '2' }), [['torch', '2.1', '2.2']]);
  assert.deepEqual(changedPackages({ torch: '2.1' }, {}), []);
  assert.deepEqual(changedPackages(undefined, { torch: '2.1' }), []);
  assert.deepEqual(changedPackages({ torch: '2.1' }, null), []);
});

test('replicaText: the mean over the seeds with the half width of its interval, nothing without one', () => {
  const rep = { val: { accuracy: { n: 5, mean: 0.7, low: 0.68, high: 0.72 }, loss: { n: 1, mean: 0.3, low: null, high: null } } };
  assert.match(replicaText(rep, 'accuracy'), /5 seeds 0\.700 ± 0\.020/);
  assert.equal(replicaText(rep, 'loss'), '');
  assert.equal(replicaText(rep, 'f1'), '');
  assert.equal(replicaText(undefined, 'accuracy'), '');
});

test('foldsNote: the mean over the folds is optimistic, and the test value went through no choice (#980)', () => {
  assert.equal(foldsNote(), en['tr.folds_optimistic']);
  assert.equal(foldsNote(true), `${en['tr.folds_optimistic']} ${en['tr.folds_test_plain']}`);
  assert.equal(foldsNote(true, true), en['tr.folds_last']);   // each fold kept its last epoch: nothing was chosen
});

test('appliedParams: the value of a loss the run does not use is left out', () => {
  assert.deepEqual(format.appliedParams({ loss: 'cross_entropy', focal_gamma: 2, lr: 0.01 }), [['loss', 'cross_entropy'], ['lr', 0.01]]);
  assert.deepEqual(format.appliedParams({ loss: 'focal', focal_gamma: 2 }), [['loss', 'focal'], ['focal_gamma', 2]]);
  assert.deepEqual(format.appliedParams({ loss: 'mse', huber_delta: 1 }), [['loss', 'mse']]);
  assert.deepEqual(format.appliedParams({ loss: 'huber', huber_delta: 1 }), [['loss', 'huber'], ['huber_delta', 1]]);
  assert.deepEqual(format.appliedParams(undefined), []);
});

test('paramValueText: 0 is Off for a setting that 0 switches off, a number for the others', () => {
  assert.equal(paramValueText('grad_clip', 0), 'Off');
  assert.equal(paramValueText('tile_size', 0), 'Off');
  assert.equal(paramValueText('grad_clip', 1.5), '1.5');
  assert.equal(paramValueText('weight_decay', 0), '0');
});

test('#1934: a composite run is never resumed, and one stopped after some trainings finished can be saved', () => {
  assert.ok(format.isComposite({ mode: 'grid' }) && format.isComposite({ mode: 'single', fold: 'all' }));
  assert.ok(!format.isComposite({ mode: 'single', fold: 0 }));
  assert.ok(format.savable({ status: 'done' }));
  assert.ok(format.savable({ status: 'cancelled', best_child: 'c1' }) && format.savable({ status: 'failed', best_child: 'c2' }));
  assert.ok(!format.savable({ status: 'cancelled' }) && !format.savable({ status: 'running', best_child: 'c1' }));
});

test('#4161: a running run being paused says Pausing…', () => {
  assert.equal(format.phaseText({ status: 'running', paused: true, epoch: 2, epochs: 10 }), en['tr.ph_pausing']);
  assert.notEqual(format.phaseText({ status: 'running', epoch: 2, epochs: 10 }), en['tr.ph_pausing']);
});

test('#4161: a run that went on from its checkpoint says the epochs it kept, and never that it started again once it ended', () => {
  const fill = (key, done, total) => en[key].replace('{done}', done).replace('{total}', total);
  assert.equal(format.resumedNote({ status: 'done' }), '', 'never went on: nothing');
  assert.equal(format.resumedNote({ status: 'running', epochs: 10, resumes: [{ from_epoch: 3 }] }), fill('tr.resumed_epochs_other', 3, 10));
  assert.equal(format.resumedNote({ status: 'cancelled', paused: true, epochs: 10, resumes: [{ from_epoch: 1 }, { from_epoch: 3 }] }), fill('tr.resumed_epochs_ended_other', 3, 10), 'paused again: the last resume');
  assert.equal(format.resumedNote({ status: 'failed', config: { params: { epochs: 1 } }, resumes: [{ from_epoch: 1 }] }), fill('tr.resumed_epochs_ended_one', 1, 1));
  assert.equal(format.resumedNote({ status: 'queued', resumes: [{ from_epoch: null }] }), en['tr.restarted_note']);
  assert.equal(format.resumedNote({ status: 'done', resumes: [{ from_epoch: 0 }] }), en['tr.restarted_ended']);
});

test('currentEpoch: the epoch under way, from 1 to the epochs asked (#4617)', () => {
  assert.equal(currentEpoch({ epoch: 0, epochs: 40 }), 1);
  assert.equal(currentEpoch({ epoch: 5, epochs: 40 }), 6);
  assert.equal(currentEpoch({ epoch: 6, epochs: 40, step: 3 }), 6);
  assert.equal(currentEpoch({ epoch: 40, epochs: 40 }), 40);
});
