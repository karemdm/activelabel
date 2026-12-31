import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');
const JS = '../../../../src/activelabel/web/static/js/';


const { cancelButton, pauseButton, repeatButton, replicasButton, resumeButton, resumeRun, resumeText, saveModel } = await import(JS + 'cv/training/training_actions.js');

const state = { projectId: 5, ctx: { weightless: new Set() }, modelOf: () => undefined, load: async () => {} };

test('repeatButton: the button of a run opens the new-run dialog filled with it', () => {
  const button = repeatButton(state, { number: 3 });
  assert.equal(button.dataset.act, 'again');
  assert.equal(button.textContent, 'Repeat run');
});

test('resumeButton: only a failed or cancelled single run with a checkpoint offers to go on, and its epoch is the hint', () => {
  const can = { ...state, resumable: (r) => r.status === 'failed' && !!r.checkpoint_epoch };
  assert.equal(resumeButton(can, { number: 3, status: 'done', checkpoint_epoch: 2 }, () => {}), null);
  assert.equal(resumeButton(can, { number: 3, status: 'failed' }, () => {}), null);
  const button = resumeButton(can, { number: 3, status: 'failed', checkpoint_epoch: 2 }, () => {});
  assert.equal(button.dataset.act, 'resume');
  assert.equal(button.textContent, 'Resume');
  assert.match(button.title, /epoch 2/);
});

test('replicasButton: only a finished single run offers to repeat with several seeds', () => {
  assert.equal(replicasButton(state, { number: 3, status: 'running', mode: 'single' }), null);
  assert.equal(replicasButton(state, { number: 3, status: 'done', mode: 'grid' }), null);
  assert.equal(replicasButton(state, { number: 3, status: 'done', mode: 'single', config_error: 'broken' }), null);
  const button = replicasButton(state, { number: 3, status: 'done', mode: 'single' });
  assert.equal(button.dataset.act, 'replicas');
});

/** Calls fn while fetch records the calls and answers {}. */
async function recording(fn) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { calls.push(`${init.method || 'GET'} ${url}`); return { ok: true, status: 200, text: async () => '{}' }; };
  try { await fn(); } finally { globalThis.fetch = real; }
  return calls;
}
test('#1772: Resume asks first, and Back leaves the run as it is', async () => {
  const calls = await recording(async () => {
    const pending = resumeRun(state, { number: 3, checkpoint_epoch: 7 });
    const dlg = document.querySelector('dialog[open]');
    assert.equal(dlg.querySelector('h2').textContent, 'Resume run #3?');
    assert.match(dlg.textContent, /epoch 7/);
    assert.deepEqual([...dlg.querySelectorAll('.form-actions button')].map((b) => b.textContent), ['Back', 'Resume']);
    dlg.querySelector('.form-actions button').click();
    await pending;
  });
  assert.deepEqual(calls, []);
});

test('#1772: the detail dialog cancels a run with the same question, which says the checkpoint is kept', async () => {
  let done = 0;
  const calls = await recording(async () => {
    cancelButton(state, { number: 4 }, () => { done += 1; }).click();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /checkpoint is kept/);
    assert.deepEqual([...dlg.querySelectorAll('.form-actions button')].map((b) => b.textContent), ['Back', 'Cancel run']);
    dlg.returnValue = 'ok';
    dlg.close('ok');
    for (let i = 0; i < 5; i += 1) await tick();
  });
  assert.deepEqual(calls, ['POST /api/projects/5/runs/4/cancel']);
  assert.equal(done, 1);
});

test('#1934: cancelling a grid says what happens: the finished trainings stay, the run is not resumed', async () => {
  const calls = await recording(async () => {
    cancelButton(state, { number: 6, mode: 'grid' }, () => {}).click();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /cannot be resumed/);
    assert.doesNotMatch(dlg.textContent, /checkpoint is kept/);
    dlg.querySelector('.form-actions button').click();
    for (let i = 0; i < 5; i += 1) await tick();
  });
  assert.deepEqual(calls, []);
});

test('#2106: saving a run that was deleted elsewhere closes the dialog and reads the list again', async () => {
  let loads = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => JSON.stringify({ code: 'run_not_found', params: {} }) });
  try {
    saveModel({ ...state, load: async () => { loads += 1; } }, { number: 41 });
    const dlg = document.querySelector('dialog[open]');
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    await tick();
  } finally { globalThis.fetch = real; }
  assert.equal(loads, 1);
  assert.equal(document.querySelector('dialog[open]'), null);
});

test('Resume, once confirmed, calls the resume route of that run and reads the runs again (#560)', async () => {
  let loaded = 0;
  const calls = await recording(async () => {
    const pending = resumeRun({ ...state, load: async () => { loaded += 1; } }, { number: 3, checkpoint_epoch: 7 });
    const dlg = document.querySelector('dialog[open]');
    dlg.returnValue = 'ok';
    dlg.close('ok');
    await pending;
  });
  assert.deepEqual(calls, ['POST /api/projects/5/runs/3/resume']);
  assert.equal(loaded, 1);
});

test('a save refused because the weights are gone closes the dialog, reads the runs again and remembers the run has none (#2106)', async () => {
  let loads = 0;
  const weightless = new Set();
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 409, text: async () => JSON.stringify({ code: 'run_no_weights', params: {} }) });
  try {
    saveModel({ ...state, ctx: { weightless }, load: async () => { loads += 1; } }, { number: 41 });
    const dlg = document.querySelector('dialog[open]');
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    await tick();
  } finally { globalThis.fetch = real; }
  assert.ok(weightless.has(41), 'the card offers no second save');
  assert.equal(loads, 1);
  assert.equal(document.querySelector('dialog[open]'), null);
});

test('#2350: Save as model asks before Esc or Cancel throw away the note', async () => {
  saveModel(state, { number: 41 });
  const dlg = document.querySelector('dialog[open]');
  dlg.querySelector('#md-note').value = 'my note';
  dlg.dispatchEvent(new window.Event('cancel', { cancelable: true }));
  await tick();
  assert.equal(dlg.open, true, 'Esc did not close it');
  const question = [...document.querySelectorAll('dialog[open]')].find((d) => d !== dlg);
  assert.match(question.textContent, /Discard your changes\?/);
  question.close('cancel');
  await tick();
  dlg.close();
});

test('#3435: Pause is offered on a running single run only, and asks nothing before it calls the pause route', async () => {
  assert.equal(pauseButton(state, { number: 3, status: 'queued' }, () => {}), null);
  assert.equal(pauseButton(state, { number: 3, status: 'running', fold: 'all' }, () => {}), null);
  assert.equal(pauseButton(state, { number: 3, status: 'running', paused: true }, () => {}), null, 'a Pause under way is not offered again (#4161)');
  let done = 0;
  const btn = pauseButton(state, { number: 3, status: 'running' }, () => { done += 1; });
  const calls = await recording(async () => { btn.click(); await tick(); await tick(); });
  assert.deepEqual(calls, ['POST /api/projects/5/runs/3/pause']);
  assert.equal(done, 1);
  assert.equal(document.querySelector('dialog[open]'), null);
});

test('#3435: a run paused before its first epoch ended resumes from the beginning', () => {
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  assert.equal(resumeText({ status: 'cancelled', paused: true }), en['tr.resume_start']);
  assert.notEqual(resumeText({ checkpoint_epoch: 2 }), en['tr.resume_start']);
});

test('#4161: a Pause under way says Pausing… on its button, which cannot be clicked twice, and on the row', async () => {
  const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  let drawn = 0;
  const run = { number: 3, status: 'running' };
  const btn = pauseButton({ ...state, redraw: () => { drawn += 1; } }, run, () => {});
  const calls = await recording(async () => {
    btn.click();
    assert.equal(btn.disabled, true);
    assert.equal(btn.textContent, en['tr.ph_pausing']);
    btn.click();
    await tick(); await tick();
  });
  assert.deepEqual(calls, ['POST /api/projects/5/runs/3/pause'], 'asked once');
  assert.equal(run.paused, true, 'the row reads the run as pausing until the list is read again');
  assert.equal(drawn, 1);
});

const { drawStoppedButton, isStoppedRun } = await import(JS + 'cv/training/training_actions.js');

/** A panel state with `stopped` runs, whose list read counts its calls. */
function stoppedState(stopped) {
  const s = { ...state, info: { stopped }, runs: [], lastText: new Map(), announcer: document.createElement('p'), stoppedBox: document.createElement('div'), loads: 0 };
  s.load = async () => { s.loads += 1; };
  return s;
}

test('#4106: the button under the list is off, with its reason, when no run was canceled or failed', () => {
  const s = stoppedState(0);
  drawStoppedButton(s);
  const button = s.stoppedBox.querySelector('button');
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'Delete canceled and failed runs (0)');
  assert.equal(button.title, 'No run was canceled or failed.');
});

test('#4106: the button asks with how many runs go, then deletes them all in one request and reads the list again', async () => {
  const s = stoppedState(2);
  drawStoppedButton(s);
  const button = s.stoppedBox.querySelector('button');
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Delete canceled and failed runs (2)');
  const calls = await recording(async () => {
    button.click();
    await tick();
    const dlg = document.querySelector('dialog[open]');
    assert.equal(dlg.querySelector('h2').textContent, 'Delete the 2 canceled and failed runs?');
    assert.match(dlg.textContent, /Finished and paused runs stay/);
    [...dlg.querySelectorAll('.form-actions button')].at(-1).click();
    for (let i = 0; i < 30 && !s.loads; i += 1) await tick();
  });
  assert.deepEqual(calls, ['DELETE /api/projects/5/runs/stopped']);
  assert.equal(s.loads, 1);
});

test('#4106: Back leaves every run as it is', async () => {
  const s = stoppedState(1);
  drawStoppedButton(s);
  const calls = await recording(async () => {
    s.stoppedBox.querySelector('button').click();
    await tick();
    const dlg = document.querySelector('dialog[open]');
    assert.equal(dlg.querySelector('h2').textContent, 'Delete the canceled or failed run?');
    dlg.querySelector('.form-actions button').click();
    for (let i = 0; i < 5; i += 1) await tick();
  });
  assert.deepEqual(calls, []);
  assert.equal(s.loads, 0);
});

test('#4106: a paused run is not one of the runs the button deletes', () => {
  assert.equal(isStoppedRun({ status: 'failed' }), true);
  assert.equal(isStoppedRun({ status: 'cancelled' }), true);
  assert.equal(isStoppedRun({ status: 'cancelled', paused: true }), false);
  assert.equal(isStoppedRun({ status: 'done' }), false);
});
