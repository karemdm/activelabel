import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, FormData: window.FormData, File: window.File,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const own = await import('../../../../src/activelabel/web/static/js/cv/models/own_model.js');

setMessages({
  'md.own_check_done_one': 'Checked on {n} image; labels found: {objects}', 'md.own_check_done_other': 'Checked on {n} images; labels found: {objects}', 'md.own_check_needs': 'Choose {list}',
  'md.own_need_model': 'the architecture', 'md.own_need_categories': 'the categories', 'md.own_check_failed': 'Failed: {error}',
  'md.own_check_running': 'Checking', 'md.own_check_pending': 'Not checked', 'md.own_blocker_settings': 'Settings first',
  'md.own_blocker_mapping': 'Link a category', 'md.own_need_licence': 'Licence?', 'md.own_added': 'Sent as m{n}',
}, 'en');

/** Replace fetch for one test: records [method, url, body] and answers with `reply(url, init)`. */
function stubFetch(reply) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push([init.method || 'GET', String(url), init.body]);
    return { ok: true, status: 200, text: async () => JSON.stringify(reply(String(url), init)) };
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}


test('three numbers and the categories are read from what is typed', () => {
  assert.deepEqual(own.parseTriple('0.485, 0.456 0.406'), [0.485, 0.456, 0.406]);
  assert.equal(own.parseTriple('1, 2'), null);
  assert.equal(own.parseTriple('a, b, c'), null);
  assert.deepEqual(own.parseCategories(' cat \n\ndog\r\n'), ['cat', 'dog']);
});

test('the check line says what the check found, needs or why it failed', () => {
  const done = own.checkLine({ check: { status: 'done', images: 4, objects: 7, found: { cat: 5, dog: 2 } } });
  assert.match(done.textContent, /Checked on 4 images; labels found: 7 · cat 5, dog 2/);
  assert.match(own.checkLine({ check: { status: 'needs', needs: ['model', 'categories'] } }).textContent, /Choose the architecture, the categories/);
  assert.match(own.checkLine({ check: { status: 'failed', error: 'bad weights' } }).textContent, /Failed: bad weights/);
  assert.equal(own.checkLine({ check: { status: 'running' } }).dataset.status, 'running');
  assert.match(own.checkLine({ check: {}, blocker: 'settings' }).textContent, /Settings first/);
  assert.equal(own.checking({ source: 'own', check: { status: 'queued' } }), true);
  assert.equal(own.checking({ source: 'run' }), false);
  assert.equal(own.blockerText({ blocker: 'check' }), null);
  assert.equal(own.blockerText({ blocker: 'mapping' }), 'Link a category');
});

test('a Hub id is sent with its licence; without a licence nothing is sent', async () => {
  const stub = stubFetch(() => ({ number: 3 }));
  let added = null;
  try {
    const dlg = own.ownUploadDialog({ projectId: 5, onAdded: (m) => { added = m; } });
    dlg.querySelector('#md-own-way-hub').checked = true;
    dlg.querySelector('#md-own-way-hub').dispatchEvent(new window.Event('change'));
    assert.equal(dlg.querySelector('#md-own-hub').closest('.field').hidden, false);
    dlg.querySelector('#md-own-hub').value = 'org/model';
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    assert.equal(stub.calls.length, 0);
    assert.equal(dlg.querySelector('[role="alert"]').textContent, 'Licence?');
    dlg.querySelector('#md-own-licence').value = 'MIT';
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    const [method, url, body] = stub.calls[0];
    assert.equal(method, 'POST');
    assert.equal(url, '/api/projects/5/models/own');
    assert.equal(body.get('hub'), 'org/model');
    assert.equal(body.get('licence'), 'MIT');
    assert.equal(added.number, 3);
  } finally { stub.restore(); }
});

test('the settings send the kind, architecture, categories, input and mapping (#728)', async () => {
  const stub = stubFetch(() => ({}));
  let saved = false;
  const model = {
    number: 2, format: 'checkpoint', licence: 'MIT', origin: '', kinds: ['classification'], mapping: {}, suggested: { cat: 'gato' },
    detected: { outputs: 2 }, settings: { task_kind: 'classification', model: '', categories: ['cat', 'dog'], input: { mean: [0.5, 0.5, 0.5], std: [0.2, 0.2, 0.2], resize: 'stretch' } },
  };
  const catalog = [
    { id: 'resnet18', family: 'torchvision', task_kind: 'classification' },
    { id: 'yolo11n-cls', family: 'ultralytics', task_kind: 'classification' },
  ];
  try {
    const dlg = own.ownSettingsDialog({ projectId: 5, model, catalog, projectClasses: ['gato', 'cão'], archName: (x) => x.id, onSaved: () => { saved = true; } });
    assert.deepEqual([...dlg.querySelector('#md-own-arch').options].map((o) => o.value), ['', 'resnet18'], 'only architectures a checkpoint can name');
    dlg.querySelector('#md-own-arch').value = 'resnet18';
    dlg.querySelector('#md-own-size').value = '128';
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick();
    const [method, url, body] = stub.calls[0];
    assert.equal(method, 'PATCH');
    assert.equal(url, '/api/projects/5/models/2/own');
    assert.deepEqual(JSON.parse(body), {
      task_kind: 'classification', categories: ['cat', 'dog'], mapping: { cat: 'gato' }, licence: 'MIT', origin: '',
      model: 'resnet18', input: { mean: [0.5, 0.5, 0.5], std: [0.2, 0.2, 0.2], resize: 'stretch', size: 128 },
    });
    assert.equal(saved, true);
  } finally { stub.restore(); }
});

test('the own-model dialog opens with the focus on the visible file button, not on the native input', () => {
  const dlg = own.ownUploadDialog({ projectId: 5, onAdded: () => {} });
  assert.equal(document.activeElement.id, 'md-own-file');
  assert.equal(document.activeElement.type, 'button');
  dlg.close();
});
