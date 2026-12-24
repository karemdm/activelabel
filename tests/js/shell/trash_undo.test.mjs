import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, sessionStorage: window.sessionStorage, location: window.location })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const u = await import('../../../src/activelabel/web/static/js/shell/trash_undo.js');

setMessages(JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

/** Calls fn with the API answering by method and path; returns what was asked. */
async function withApi(answers, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url}`;
    asked.push(key);
    const answer = answers[key];
    return { ok: !(answer && answer.status), status: (answer && answer.status) || 200, text: async () => JSON.stringify((answer && answer.body) || answer || {}) };
  };
  try { await fn(); } finally { globalThis.fetch = real; document.getElementById('toasts').replaceChildren(); sessionStorage.clear(); }
  return asked;
}

test('the next page shows the deleted project once, with Undo and the link to the Trash', async () => {
  u.rememberDeleted({ trash: '4-20261223T101500000000', name: 'Birds', extra: 'x' });
  await withApi({}, async () => {
    const note = u.showDeletedToast(() => {});
    assert.match(note.textContent, /Project "Birds" moved to the Trash\.\s*Undo\s*Open Trash/);
    assert.equal(note.querySelector('a').getAttribute('href'), '/settings#trash');
    const actions = note.querySelector('.toast-actions');
    assert.ok(actions && actions.querySelector('[data-act="undo-delete"]') && actions.querySelector('a'), 'Undo and the link are buttons on their own line, apart from the sentence (#2367)');
    assert.equal(actions.parentElement.querySelector('span').textContent.includes('Undo'), false);
    assert.equal(u.showDeletedToast(), null, 'shown once');
  });
});

test('Undo restores the project and the reloaded page says it is back', async () => {
  u.rememberDeleted({ trash: '4-20261223T101500000000', name: 'Birds' });
  let reloads = 0;
  const asked = await withApi({ 'POST /api/trash/4-20261223T101500000000/restore': { id: 4, name: 'Birds' } }, async () => {
    const note = u.showDeletedToast(() => { reloads += 1; });
    note.querySelector('[data-act="undo-delete"]').click();
    await settle();
    assert.equal(reloads, 1);
    assert.match(u.showDeletedToast().textContent, /Project "Birds" restored/);
  });
  assert.deepEqual(asked, ['POST /api/trash/4-20261223T101500000000/restore']);
});

test('on the page itself, Undo says the project is back at once and reads the list in place (#2367)', async () => {
  u.rememberDeleted({ trash: '4-20261223T101500000000', name: 'Birds' });
  let reads = 0;
  await withApi({ 'POST /api/trash/4-20261223T101500000000/restore': { id: 4, name: 'Birds' } }, async () => {
    const note = u.showDeletedToast(() => { reads += 1; }, true);
    note.querySelector('[data-act="undo-delete"]').click();
    await settle();
    assert.equal(reads, 1);
    assert.equal(document.querySelector('[data-act="undo-delete"]'), null, 'the "moved to the Trash" toast goes with the Undo');
    assert.match(document.querySelector('.toast.success:last-child, .toast:last-child').textContent, /Project "Birds" restored/);
    assert.equal(u.showDeletedToast(), null, 'nothing is kept for another page');
  });
});

test('an Undo the server refuses shows why and keeps the button', async () => {
  u.rememberDeleted({ trash: '4-20261223T101500000000', name: 'Birds' });
  await withApi({ 'POST /api/trash/4-20261223T101500000000/restore': { status: 400, body: { code: 'project_name_taken', detail: 'A project named Birds already exists.' } } }, async () => {
    const note = u.showDeletedToast(() => assert.fail('no reload'));
    const undo = note.querySelector('[data-act="undo-delete"]');
    undo.click();
    await settle();
    assert.equal(undo.disabled, false);
    assert.match(document.querySelector('.toast-error').textContent, /already exists/);
  });
});

test('the link to the Trash counts its projects and stays hidden while it is empty', async () => {
  await withApi({ 'GET /api/trash?sizes=false': { projects: [{ id: 'a' }, { id: 'b' }], bytes: 0 } }, async () => {
    const link = u.trashLink();
    await settle();
    assert.equal(link.hidden, false);
    assert.equal(link.textContent, 'Trash (2)');
  });
  await withApi({ 'GET /api/trash?sizes=false': { projects: [], bytes: 0 } }, async () => {
    const link = u.trashLink();
    await settle();
    assert.equal(link.hidden, true);
  });
});

test('the link to the Trash is written again, with its number, when the language changes', async () => {
  const pt = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  await withApi({ 'GET /api/trash?sizes=false': { projects: [{ id: 'a' }, { id: 'b' }], bytes: 0 } }, async () => {
    const link = document.body.appendChild(u.trashLink());
    await settle();
    setMessages(pt, 'pt');
    document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
    assert.equal(link.textContent, 'Lixeira (2)');
    assert.equal(link.hidden, false);
    setMessages(en, 'en');
    document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'en' } }));
    assert.equal(link.textContent, 'Trash (2)');
    link.remove();
  });
});

test('after the delete the focus goes to the project next to the deleted one, once', async () => {
  const list = document.body.appendChild(document.createElement('div'));
  list.innerHTML = '<a href="/projects/3">Cats</a><a href="/projects/5">Dogs</a>';
  u.rememberDeleted({ trash: '4-20261223T101500000000', name: 'Birds', next: '/projects/5' });
  await withApi({}, async () => {
    u.showDeletedToast(() => {});
    assert.equal(u.focusNeighbour(list), true);
    assert.equal(document.activeElement.getAttribute('href'), '/projects/5');
    assert.equal(u.focusNeighbour(list), false, 'once');
  });
  u.rememberDeleted({ trash: '4-20261223T101500000000', name: 'Birds' });
  await withApi({}, async () => {
    u.showDeletedToast(() => {});
    assert.equal(u.focusNeighbour(list), false, 'without a neighbour the focus stays where it is');
  });
  list.remove();
});
