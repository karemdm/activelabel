import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { projectMenu, projectMenuItems, renameProject, exportProject, EXPORT_POLL_MS } = await import('../../../src/activelabel/web/static/js/pages/project_actions.js');

setMessages({
  'projects.rename': 'Rename', 'projects.edit_description': 'Edit description', 'projects.export': 'Export', 'templates.save': 'Save as template',
  'projects.open': 'Open project', 'projects.delete': 'Delete', 'projects.actions': 'Actions of {name}', 'projects.rename_title': 'Rename the project',
  'field.name': 'Name', 'common.save': 'Save', 'common.cancel': 'Cancel', 'project.saved': 'Project saved.', 'error.project_name_empty': 'Name it.', 'bulk.undo': 'Undo', 'project.edit_undone': 'Change undone.',
  'projects.export_failed': 'Export of {name} did not finish.', 'projects.export_activity': 'See the Activity', 'projects.export_running': 'Exporting', 'package.started': 'Started', 'common.close': 'Close',
}, 'en');

// jsdom has no <dialog> methods
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };

Object.defineProperty(document, 'hidden', { value: false, configurable: true });   // jsdom reports a hidden page, where poll waits

const P = { id: 7, name: 'Cats', description: 'old' };

test('#4062: the menu has Open project, rename, description, export and, after a separator, delete in the danger style, as in Continuous Learning', () => {
  const items = projectMenuItems(P, { onChange: () => {}, onDelete: () => {} });
  assert.deepEqual(items.map((i) => i.label || '|'), ['Open project', 'Rename', 'Edit description', 'Export', 'Save as template', '|', 'Delete']);
  assert.equal(items[6].danger, true);
});

test('#1571: the button opens the menu, which the keyboard reaches (ArrowDown) and Escape closes', () => {
  const wrap = projectMenu(P, 'pt-menu', { onChange: () => {}, onDelete: () => {} });
  document.body.appendChild(wrap);
  const button = wrap.querySelector('button');
  assert.equal(button.getAttribute('aria-label'), 'Actions of Cats');
  button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(wrap.querySelectorAll('[role="menuitem"]').length, 6);
  assert.equal(wrap.querySelector('.menu-item.is-danger').textContent, 'Delete');
  wrap.querySelector('.menu').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(wrap.querySelector('.menu'), null);
  wrap.remove();
});

test('#1571: Rename saves through PATCH and gives the new name to the page without a reload', async () => {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push([init.method, String(url), init.body]);
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ id: 7, name: 'Dogs', description: 'old' }), text: async () => JSON.stringify({ id: 7, name: 'Dogs', description: 'old' }) };
  };
  try {
    const changed = [];
    const done = renameProject(P, (p) => changed.push(p.name));
    const field = document.getElementById('pa-field');
    assert.equal(field.value, 'Cats');
    field.value = '  Dogs ';
    field.form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(await done, true);
    assert.deepEqual(calls.map((c) => [c[0], c[1]]), [['PATCH', '/api/projects/7']]);
    assert.deepEqual(JSON.parse(calls[0][2]), { name: 'Dogs' });
    assert.deepEqual(changed, ['Dogs']);
    assert.equal(P.name, 'Dogs');
    assert.equal(document.querySelector('dialog'), null);
  } finally { globalThis.fetch = real; }
});

test('#2759: Rename with an empty name ties the error to the field and focuses it', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('nothing may be sent'); };
  try {
    const done = renameProject(P, () => {});
    const field = document.getElementById('pa-field');
    field.value = '   ';
    field.form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    const note = document.getElementById('pa-field-error');
    assert.equal(note.hidden, false);
    assert.equal(note.getAttribute('role'), 'alert');
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    assert.equal(field.getAttribute('aria-describedby'), 'pa-field-error');
    field.dispatchEvent(new window.Event('input'));
    assert.equal(field.hasAttribute('aria-invalid'), false);
    document.querySelector('dialog').close();
    assert.equal(await done, false);
  } finally { globalThis.fetch = real; }
});

/** Runs `exportProject` against a fake server whose job reads follow `states`; returns what happened. */
async function runExport(states, project) {
  const real = globalThis.fetch;
  const calls = [];
  const clicks = [];
  let reads = 0;
  window.HTMLAnchorElement.prototype.click = function click() { clicks.push(this.getAttribute('href')); };
  document.body.innerHTML = '<div id="toasts"></div>';
  const reply = (body) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) });
  globalThis.fetch = async (url, init = {}) => {
    calls.push(`${init.method || 'GET'} ${url}`);
    if (init.method === 'POST') return reply({ id: 5, status: 'queued' });
    reads += 1;
    return reply({ id: 5, status: states(reads) });
  };
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let over = false;
    const first = exportProject(project).then(() => { over = true; });
    const second = exportProject(project);   // a second click while the first one runs
    for (let i = 0; i < 2000 && !over; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(EXPORT_POLL_MS);
    }
    await Promise.all([first, second]);
    return { calls, clicks, reads, toasts: document.getElementById('toasts').textContent };
  } finally { mock.timers.reset(); globalThis.fetch = real; }
}

test('#1599: a second Export of the same project does not start a second job', async () => {
  const out = await runExport((n) => (n < 3 ? 'running' : 'done'), { id: 31, name: 'Cats' });
  assert.equal(out.calls.filter((c) => c.startsWith('POST')).length, 1);
  assert.deepEqual(out.clicks, ['/api/projects/31/package/5']);
});

test('#1599: the menu item is disabled while the export runs and comes back after', async () => {
  const P2 = { id: 32, name: 'Dogs' };
  const pending = runExport((n) => (n < 3 ? 'running' : 'done'), P2);
  await new Promise((resolve) => setImmediate(resolve));
  const during = projectMenuItems(P2, { onChange: () => {}, onDelete: () => {} }).find((i) => i.label === 'Export');
  assert.equal(during.disabled, true);
  await pending;
  assert.equal(projectMenuItems(P2, { onChange: () => {}, onDelete: () => {} }).find((i) => i.label === 'Export').disabled, undefined);
});

test('#1599: a job that runs for a long time is not reported as failed, and the zip downloads when it is done', async () => {
  const out = await runExport((n) => (n < 450 ? 'running' : 'done'), { id: 33, name: 'Birds' });
  assert.ok(out.reads >= 450);
  assert.equal(out.toasts.includes('did not finish'), false);
  assert.equal(out.toasts.includes('Started'), false, '#1690: the "exporting" toast closes when the job ends');
  assert.deepEqual(out.clicks, ['/api/projects/33/package/5']);
});

test('#1599: a failed job says so, with a link to its Activity, and downloads nothing', async () => {
  const out = await runExport((n) => (n < 2 ? 'running' : 'failed'), { id: 34, name: 'Fish' });
  assert.ok(out.toasts.includes('Export of Fish did not finish.'));
  assert.ok(document.querySelector('#toasts a').getAttribute('href').includes('project=34'));
  assert.deepEqual(out.clicks, []);
});

test('each entry of the menu goes where it says: Open to the project, delete to the page, the dialogs for the texts', async () => {
  const went = [];
  const real = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: { assign: (url) => went.push(url) }, configurable: true, writable: true });
  const deleted = [];
  const calls = [];
  const fetchReal = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push([init.method, String(url), init.body]);
    const body = JSON.stringify({ id: 7, name: 'Cats', description: 'new' });
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => JSON.parse(body), text: async () => body };
  };
  try {
    const p = { id: 7, name: 'Cats', description: 'old' };
    const items = projectMenuItems(p, { onChange: () => {}, onDelete: (x) => deleted.push(x.id) });
    const byLabel = (label) => items.find((i) => i.label === label);
    byLabel('Open project').onclick();
    byLabel('Delete').onclick();
    assert.deepEqual(went, ['/projects/7']);
    assert.deepEqual(deleted, [7]);
    byLabel('Rename').onclick();
    document.querySelector('dialog').close();
    const saved = byLabel('Edit description').onclick();
    const field = document.getElementById('pa-field');
    assert.equal(field.value, 'old');
    field.value = 'new';
    field.form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(await saved, true);
    assert.deepEqual(calls.map((c) => [c[0], c[1], c[2]]), [['PATCH', '/api/projects/7', JSON.stringify({ description: 'new' })]]);
    const same = byLabel('Edit description').onclick();
    document.getElementById('pa-field').form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(await same, true);
    assert.equal(calls.length, 1, 'an unchanged description is not sent');
  } finally {
    globalThis.fetch = fetchReal;
    Object.defineProperty(globalThis, 'location', real);
  }
});

test('#4062: the toast of a rename has Undo, which puts the old name back and tells the page', async () => {
  const real = globalThis.fetch;
  const calls = [];
  document.querySelectorAll('[data-act="undo-edit"]').forEach((b) => b.closest('.toast')?.remove());   // the toasts of the tests before
  globalThis.fetch = async (url, init = {}) => {
    calls.push(JSON.parse(init.body));
    const body = JSON.stringify({ id: 9, name: JSON.parse(init.body).name, description: '' });
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => JSON.parse(body), text: async () => body };
  };
  try {
    const p = { id: 9, name: 'Before', description: '' };
    const changed = [];
    const done = renameProject(p, (x) => changed.push(x.name));
    const field = document.getElementById('pa-field');
    field.value = 'After';
    field.form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(await done, true);
    const undo = document.querySelector('[data-act="undo-edit"]');
    assert.equal(undo.textContent, 'Undo');
    undo.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls, [{ name: 'After' }, { name: 'Before' }]);
    assert.deepEqual(changed, ['After', 'Before']);
    assert.equal(p.name, 'Before');
    assert.equal(document.querySelector('[data-act="undo-edit"]'), null, 'its toast closes: the Undo is spent');
    assert.ok(document.body.textContent.includes('Change undone.'));
  } finally { globalThis.fetch = real; }
});
