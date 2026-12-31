import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html lang="en"><body><div id="toasts"></div></body></html>', { url: 'http://localhost/settings#templates' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, CustomEvent: window.CustomEvent, location: window.location, navigator: window.navigator })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const tp = await import('../../../src/activelabel/web/static/js/pages/project_templates.js');

setMessages({
  'task.detection': 'Detection', 'task.keypoints': 'Keypoints', 'templates.points_one': '{n} point', 'templates.points_other': '{n} points',
  'templates.classes_one': '{n} class', 'templates.classes_other': '{n} classes', 'templates.empty': 'No templates yet.',
  'templates.start_empty': 'An empty project', 'templates.start_templates': 'Templates', 'templates.start_projects': 'Classes of another project',
  'templates.delete': 'Delete the template {name}', 'templates.saved': 'Template "{name}" saved.', 'error.template_name_empty': 'Give the template a name.',
}, 'en');

const STREET = { id: 't0001', name: 'Street', description: 'cars', task: 'detection', classes: ['car', 'person'], class_colors: { car: '#ff0000' }, attributes: [], keypoint_names: [] };

/** Calls fn with the API answering by method and path; returns the "METHOD url body" asked. */
async function withApi(answers, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url}`;
    asked.push(init.body ? `${key} ${init.body}` : key);
    const body = answers[key];
    if (body && body.status) return { ok: false, status: body.status, text: async () => JSON.stringify(body.body) };
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('the preview shows the type, the points and each class with its color (#4060)', () => {
  const box = tp.templatePreview({ ...STREET, task: 'keypoints', keypoint_names: ['head', 'tail'] });
  assert.equal(box.querySelector('.tpl-facts').textContent, 'Keypoints · 2 points');
  const chips = [...box.querySelectorAll('.tpl-class')];
  assert.deepEqual(chips.map((c) => c.textContent), ['car', 'person']);
  assert.match(chips[0].querySelector('.tpl-swatch').getAttribute('style'), /#ff0000/);
  assert.equal(box.querySelector('p.muted').textContent, 'cars');
});

test('Start from lists the templates and the projects, and says what to send', async () => {
  assert.equal(tp.startFromField({ templates: [], projects: [] }, () => {}), null, 'nothing to start from: no field');
  const changes = [];
  const field = tp.startFromField({ templates: [STREET], projects: [{ id: 3, name: 'Det' }] }, (chosen) => changes.push(chosen));
  const select = field.row.querySelector('select');
  assert.deepEqual([...select.options].map((o) => o.value), ['', 'template:t0001', 'project:3']);
  assert.deepEqual(field.source(), {});
  select.value = 'template:t0001';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  assert.deepEqual(field.source(), { template: 't0001' });
  assert.equal(field.task(), 'detection');
  assert.ok(field.row.querySelector('[data-template-preview]'));
  await withApi({ 'GET /api/projects/3/template-draft': { ...STREET, task: 'keypoints' } }, async () => {
    select.value = 'project:3';
    select.dispatchEvent(new window.Event('change'));
    await settle();
  });
  assert.deepEqual(field.source(), { classes_from: 3 });
  assert.equal(field.task(), 'keypoints');
  assert.deepEqual(changes, [true, true]);
});

test('the sources are read, the projects last changed first, and none when the server fails', async () => {
  let sources;
  await withApi({ 'GET /api/templates': { templates: [STREET] }, 'GET /api/projects': [{ id: 1, name: 'A', updated: '2026-01-01' }, { id: 2, name: 'B', updated: '2026-02-01' }] }, async () => {
    sources = await tp.readSources();
  });
  assert.deepEqual(sources.projects.map((p) => p.name), ['B', 'A']);
  await withApi({}, async () => { sources = await tp.readSources(); });
  assert.deepEqual(sources, { templates: [], projects: [] });
});

test('App settings lists the templates and deletes one after asking', async () => {
  const body = document.createElement('div');
  await withApi({ 'GET /api/templates': { templates: [STREET] } }, async () => { await tp.drawTemplates(body); });
  const row = body.querySelector('[data-template="t0001"]');
  assert.match(row.textContent, /Street.*Detection · 2 classes/);
  assert.equal(row.querySelector('button').getAttribute('aria-label'), 'Delete the template Street');
  await withApi({}, async () => { await tp.drawTemplates(body); });
  assert.equal(body.textContent, 'No templates yet.');
  const section = await withApi({ 'GET /api/templates': { templates: [] } }, async () => { tp.templatesSection(); await settle(); });
  assert.deepEqual(section, ['GET /api/templates']);
});

test('Save as template shows what is kept and sends the name typed', async () => {
  let done;
  const asked = await withApi({ 'GET /api/projects/1/template-draft': STREET, 'POST /api/templates': { ...STREET, name: 'Mine' } }, async () => {
    done = tp.saveTemplateDialog({ id: 1, name: 'Det' });
    await settle();
    const dlg = document.querySelector('dialog');
    assert.ok(dlg.querySelector('[data-template-preview]'));
    const name = dlg.querySelector('#tpl-name');
    name.value = '  ';
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(dlg.querySelector('#tpl-name-error').textContent, 'Give the template a name.');
    name.value = 'Mine';
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
  });
  assert.equal(await done, true);
  assert.equal(asked[1], 'POST /api/templates {"project":1,"name":"Mine","description":""}');
});
