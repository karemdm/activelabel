import test from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, messages } from '../helpers/load-app.mjs';
import { api, apiUpload, jobFailure, nameErrorParams, publishFailure, errorParams, shareRead, takeShared, readOnce } from '../../../src/activelabel/web/static/js/shell/api.js';
import { setMessages } from '../../../src/activelabel/web/static/js/shell/i18n.js';
import { isConnected } from '../../../src/activelabel/web/static/js/shell/online.js';

const en = await loadApp('en');
const pt = await loadApp('pt');

test('an error with a known code is translated by its error.<code> key, with the params filled in', () => {
  const data = { code: 'project_name_too_long', params: { max: 100 } };
  assert.equal(en.errorMessage(data, 400), en.t('error.project_name_too_long', { max: '100' }));
  assert.match(en.errorMessage(data, 400), /100/);
  assert.equal(pt.errorMessage(data, 400), messages('pt')['error.project_name_too_long'].replace('{max}', '100'));
});

test('busy_training names the job that holds the queue (its kind translated, going on: #4035) and the project', () => {
  const data = { code: 'busy_training', params: { job: 'similarity', project: 'Flores QA' } };
  assert.equal(en.errorMessage(data, 409), 'Wait for “Computing the map” in Flores QA to finish, or cancel it.');
  assert.equal(pt.errorMessage(data, 409), 'Espere “Calculando o mapa” em Flores QA terminar, ou cancele.');
});

test('numbers in params follow the language number format', () => {
  const data = { code: 'too_many_classes', params: { count: 1500, max: 1000 } };
  assert.match(en.errorMessage(data, 400), /1,500/);
  assert.match(pt.errorMessage(data, 400), /1\.500/);
});

test('a counted error picks the singular for one and the plural otherwise, in both languages (#416, #2093)', () => {
  const one = { code: 'export_images_missing', params: { count: 1, n: 1 } };
  const many = { code: 'export_images_missing', params: { count: 3, n: 3 } };
  assert.match(en.errorMessage(one, 409), /^1 image of this version is no longer/);
  assert.match(en.errorMessage(many, 409), /^3 images of this version are no longer/);
  assert.match(pt.errorMessage(one, 409), /^1 imagem /);
  assert.match(pt.errorMessage(many, 409), /^3 imagens /);
});

test('an unknown code falls back to the server text, never to the raw key', () => {
  const answer = en.errorMessage({ code: 'brand_new_code', detail: 'Server says no' }, 400);
  assert.equal(answer, 'Server says no');
  assert.ok(!answer.includes('error.'));
});

test('without a code: detail text, then a translated sentence with the status (never a bare "HTTP 500")', () => {
  assert.equal(en.errorMessage({ detail: 'plain text' }, 500), 'plain text');
  assert.equal(en.errorMessage(null, 502), en.t('error.http_status', { status: '502' }));
  assert.equal(pt.errorMessage({}, 500), messages('pt')['error.http_status'].replace('{status}', '500'));
  assert.ok(!/^HTTP \d+$/.test(en.errorMessage({}, 418)));
});

test('an unexpected server error and a FiftyOne database that did not answer are translated by their codes', () => {
  assert.equal(pt.errorMessage({ code: 'internal_error', detail: 'x', params: {} }, 500), messages('pt')['error.internal_error']);
  assert.equal(en.errorMessage({ code: 'fiftyone_unavailable', detail: 'x', params: {} }, 503), messages('en')['error.fiftyone_unavailable']);
});

test('a list in detail is a validation answer: "field: problem" in the interface language', () => {
  const data = { detail: [{ type: 'missing', loc: ['body', 'name'], msg: 'Field required' }] };
  assert.equal(en.errorMessage(data, 422), `name: ${messages('en')['error.v.missing']}`);
  assert.equal(pt.errorMessage(data, 422), `name: ${messages('pt')['error.v.missing']}`);
});

test('a validation problem with an unknown type keeps the server message', () => {
  const entry = { type: 'weird_type', loc: ['body', 'x'], msg: 'Weird problem' };
  assert.equal(en.validationText(entry), 'x: Weird problem');
});

test('errorParams joins lists, skips objects and formats numbers', () => {
  const out = en.errorParams({ a: [1, 2000], b: { nested: 1 }, c: 'text', d: 12345 });
  // compared as JSON: the object comes from the jsdom window, whose Object.prototype is another one
  assert.equal(JSON.stringify(out), JSON.stringify({ a: '1, 2,000', c: 'text', d: '12,345' }));
});

test('errorParams names known ids in the interface language', () => {
  assert.equal(en.errorParams({ task: 'classification' }).task, 'classification');
  assert.equal(pt.errorParams({ task: 'classification' }).task, 'classificação');
  assert.equal(en.errorParams({ runs: 3 }).runs, '#3');   // as the screens name the runs (#1772)
});

test('an augmentation a warning names is shown by its label on the training form', () => {
  assert.equal(pt.errorParams({ technique: 'blur' }).technique, messages('pt')['tr.aug.blur']);
  assert.equal(en.errorParams({ technique: 'blur' }).technique, messages('en')['tr.aug.blur']);
});

test('#1775: an error that names only the first runs says that more are left out', () => {
  assert.equal(en.errorParams({ runs: [1, 2], count: 2 }).runs, '#1, #2');
  assert.equal(en.errorParams({ runs: [1, 2], count: 301 }).runs, '#1, #2, …');
});

/** Replaces fetch for one call of fn; returns what fn returned (or threw). */
async function withFetch(answer, fn) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([url, init]);
    if (answer instanceof Error) throw answer;
    return { ok: answer.status < 400, status: answer.status, text: async () => answer.body };
  };
  try {
    return { result: await fn(), calls };
  } catch (err) {
    return { error: err, calls };
  } finally {
    globalThis.fetch = real;
  }
}

test('api sends JSON under /api and returns the parsed answer', async () => {
  const { result, calls } = await withFetch({ status: 200, body: '{"id": 3}' }, () => api('POST', '/projects', { json: { name: 'x' } }));
  assert.deepEqual(result, { id: 3 });
  assert.equal(calls[0][0], '/api/projects');
  assert.equal(calls[0][1].method, 'POST');
  assert.equal(calls[0][1].headers['Content-Type'], 'application/json');
  assert.equal(calls[0][1].body, '{"name":"x"}');
});

test('api turns an error answer into an Error with status, code, params and the translated text', async () => {
  setMessages({ 'error.project_not_found': 'No project {id}' }, 'en');
  const body = JSON.stringify({ code: 'project_not_found', detail: 'Project 7 not found', params: { id: 7 } });
  const { error } = await withFetch({ status: 404, body }, () => api('GET', '/projects/7'));
  assert.equal(error.message, 'No project 7');
  assert.equal(error.status, 404);
  assert.equal(error.code, 'project_not_found');
  assert.deepEqual(error.params, { id: 7 });
});

test('api says "network error" when the server cannot be reached, and lets an abort through', async () => {
  setMessages({ 'common.network_error': 'No connection' }, 'en');
  const { error } = await withFetch(new TypeError('Failed to fetch'), () => api('GET', '/x'));
  assert.equal(error.message, 'No connection');
  const abort = new Error('aborted');
  abort.name = 'AbortError';
  const { error: aborted } = await withFetch(abort, () => api('GET', '/x'));
  assert.equal(aborted, abort);
});

test('jobFailure uses the error code when its text exists, else the server text', () => {
  setMessages({ 'error.disk_full': 'Disk full ({free})' }, 'en');
  assert.equal(jobFailure({ error_code: 'disk_full', error_params: { free: 2 }, error: 'raw' }), 'Disk full (2)');
  assert.equal(jobFailure({ error_code: 'other', error: 'raw' }), 'raw');
  assert.equal(jobFailure({ error: 'raw' }), 'raw');
});

test('nameErrorParams adds a way to name a param', () => {
  nameErrorParams({ shade: (s) => `<${s}>` });
  assert.deepEqual(errorParams({ shade: 'dark' }), { shade: '<dark>' });
});

test('#868: a call that reaches no server, or a gateway with no code of ours, marks the page offline; an answer, online', async () => {
  setMessages({ 'common.network_error': 'No connection' }, 'en');
  const { error } = await withFetch(new TypeError('Failed to fetch'), () => api('GET', '/x'));
  assert.equal(error.offline, true);
  assert.equal(isConnected(), false);
  await withFetch({ status: 200, body: '{}' }, () => api('GET', '/x'));
  assert.equal(isConnected(), true);
  const { error: gateway } = await withFetch({ status: 502, body: '' }, () => api('GET', '/x'));
  assert.equal(gateway.offline, true);
  assert.equal(isConnected(), false);
  /* a 503 with a code of ours is an answer of the server (FiftyOne did not answer), not a lost connection */
  const { error: ours } = await withFetch({ status: 503, body: '{"code": "fiftyone_unavailable"}' }, () => api('GET', '/x'));
  assert.equal(ours.offline, false);
  assert.equal(isConnected(), true);
});

test('#2112: a read kept for the next one is given once while fresh, and a failed or old one is not', async () => {
  const held = shareRead(Promise.resolve({ total: 3 }), 1000);
  assert.deepEqual(await takeShared(held, 1000 + 4999), { total: 3 });
  assert.equal(takeShared(held, 1000 + 5001), null, 'too old: ask the server again');
  assert.equal(takeShared(null), null);
  assert.equal(await takeShared(shareRead(Promise.reject(new Error('down')), 1000), 1001), null, 'a failed read is asked again');
});

test('#2112: readOnce lets the second asker take the first one\'s answer, and asks again after a failure or when not shareable', async () => {
  let asks = 0;
  const ask = () => { asks += 1; return Promise.resolve({ n: asks }); };
  const holder = {};
  assert.deepEqual(await readOnce(holder, true, ask), { n: 1 });
  assert.deepEqual(await readOnce(holder, true, ask), { n: 1 }, 'taken, not asked');
  assert.deepEqual(await readOnce(holder, true, ask), { n: 2 }, 'the kept read is used once');
  const failing = {};
  await readOnce(failing, true, () => Promise.reject(new Error('down'))).catch(() => null);
  assert.deepEqual(await readOnce(failing, true, ask), { n: 3 }, 'a failed read is asked again');
  assert.deepEqual(await readOnce({}, false, ask), { n: 4 });
});

/** A stand-in for XMLHttpRequest: sends `steps` progress events, then answers `status` with `body`. */
const fakeUpload = (status, body, steps) => class {
  constructor() { this.listeners = {}; this.upload = { addEventListener: (name, fn) => { this.listeners[`up-${name}`] = fn; } }; this.status = 0; this.responseText = ''; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  open(method, url) { this.url = `${method} ${url}`; }
  setRequestHeader() {}
  abort() { this.listeners.abort(); }
  send() {
    queueMicrotask(() => {
      steps.forEach((loaded) => this.listeners['up-progress']({ lengthComputable: true, loaded, total: 100 }));
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.listeners.load();
    });
  }
};

test('#2291: apiUpload says the bytes sent, answers the JSON and turns a refusal into the same error as api', async () => {
  const real = globalThis.XMLHttpRequest;
  try {
    globalThis.XMLHttpRequest = fakeUpload(200, { task: { id: 3 } }, [40, 100]);
    const seen = [];
    const answer = await apiUpload('/projects/1/tasks', /** @type {any} */ ({}), { onProgress: (loaded, total) => seen.push(`${loaded}/${total}`) });
    assert.deepEqual(answer, { task: { id: 3 } });
    assert.deepEqual(seen, ['40/100', '100/100']);
    globalThis.XMLHttpRequest = fakeUpload(409, { code: 'task_name_taken', params: { name: 'a' } }, []);
    await assert.rejects(apiUpload('/projects/1/tasks', /** @type {any} */ ({})), (err) => err.status === 409 && err.code === 'task_name_taken');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(apiUpload('/projects/1/tasks', /** @type {any} */ ({}), { signal: controller.signal }), (err) => err.name === 'AbortError');
  } finally {
    globalThis.XMLHttpRequest = real;
  }
});

test('publishFailure says a database that did not answer in a short sentence of its own (#3453)', () => {
  setMessages({ 'sim.fo_down': 'Down.', 'sim.fo_failed': 'Failed: {error}' });
  assert.equal(publishFailure('sim', 'fiftyone_unavailable'), 'Down.');
  assert.equal(publishFailure('sim', 'bad field'), 'Failed: bad field');
});
