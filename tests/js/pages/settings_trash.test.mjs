import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html lang="en"><body><div id="toasts"></div></body></html>', { url: 'http://localhost/settings' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, Event: window.Event, location: window.location, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const s = await import('../../../src/activelabel/web/static/js/pages/settings_trash.js');

setMessages(JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const CATS = { id: '1-20261223T101500000000', project_id: 1, name: 'Cats', task: 'detection', deleted_at: '2026-12-23T10:15:00Z', bytes: 2048 };
const DOGS = { id: '2-20261223T101600000000', project_id: 2, name: 'Dogs', task: '', deleted_at: '2026-12-23T10:16:00Z', bytes: 1024 };

/** Answers each request with the next answer of its list (or its only answer); returns what was asked. */
async function withApi(answers, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url}`;
    asked.push(`${key} ${init.body || ''}`.trim());
    const list = answers[key];
    const answer = Array.isArray(list) ? list.shift() : list;
    const failed = answer && answer.status;
    return { ok: !failed, status: failed ? answer.status : 200, text: async () => JSON.stringify(failed ? answer.body : answer ?? {}) };
  };
  try { await fn(); } finally {
    globalThis.fetch = real;
    document.getElementById('toasts').replaceChildren();
    document.querySelectorAll('dialog, section').forEach((d) => d.remove());
  }
  return asked;
}

const submit = (dlg) => dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));

test('a free name for a restored project skips the names in use, in any case', () => {
  assert.equal(s.freeName('Cats', ['cats', 'CATS (2)']), 'Cats (3)');
  assert.equal(s.freeName('Cats', []), 'Cats (2)');
  assert.equal(s.shortName('Cats'), 'Cats');
  assert.equal(s.shortName('x'.repeat(98)).length, 40, 'a long name is cut in the titles (#2367)');
});

test('the section lists the deleted projects with type, date and size, or says it is empty', async () => {
  await withApi({ 'GET /api/trash': [{ projects: [DOGS, CATS], bytes: 3072 }, { projects: [], bytes: 0 }] }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    assert.equal(section.id, 'trash');
    const rows = [...section.querySelectorAll('[data-trash]')];
    assert.deepEqual(rows.map((r) => r.querySelector('strong').textContent), ['Dogs', 'Cats']);
    assert.match(rows[1].textContent, /Detection · Moved to the Trash on .* · 2\.0 kB/);
    assert.match(section.querySelector('[role="status"]').textContent, /2 projects · 3\.1 kB/);
    await s.drawTrash(section.querySelector('.trash-body'));
    assert.match(section.textContent, /The Trash is empty/);
  });
});

test('Restore puts the project back, says so with a link to it, and reads the list again', async () => {
  const asked = await withApi({ 'GET /api/trash': [{ projects: [CATS], bytes: 2048 }, { projects: [], bytes: 0 }], [`POST /api/trash/${CATS.id}/restore`]: { id: 1, name: 'Cats' } }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    section.querySelector('[data-act="restore"]').click();
    await settle();
    const note = document.querySelector('.toast');
    assert.match(note.textContent, /Project "Cats" restored/);
    assert.equal(note.querySelector('a').getAttribute('href'), '/projects/1');
    assert.match(section.textContent, /The Trash is empty/);
    assert.equal(document.activeElement, section.querySelector('h2'), 'the keyboard stays in the section');
  });
  assert.deepEqual(asked, ['GET /api/trash', `POST /api/trash/${CATS.id}/restore`, 'GET /api/trash']);
});

test('a name another project took is asked again, proposing a free one', async () => {
  const taken = { status: 409, body: { code: 'project_name_taken', detail: 'A project named Cats already exists.' } };
  const asked = await withApi({
    [`POST /api/trash/${CATS.id}/restore`]: [taken, { id: 1, name: 'Cats (2)' }],
    'GET /api/projects': [{ id: 5, name: 'cats' }],
  }, async () => {
    const back = s.restoreProject(CATS);
    await settle();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /Another project is now called "Cats"/);
    assert.equal(dlg.querySelector('input').value, 'Cats (2)');
    submit(dlg);
    assert.deepEqual(await back, { id: 1, name: 'Cats (2)' });
  });
  assert.deepEqual(asked.slice(-1), [`POST /api/trash/${CATS.id}/restore {"name":"Cats (2)"}`]);
});

test('a second refusal is said inside the dialog and keeps the name typed, with no toast (#2367)', async () => {
  const taken = { status: 409, body: { code: 'project_name_taken', detail: 'A project named Cats already exists.' } };
  await withApi({
    [`POST /api/trash/${CATS.id}/restore`]: [taken, taken, { id: 1, name: 'Dogs' }],
    'GET /api/projects': [{ id: 5, name: 'cats' }],
  }, async () => {
    const back = s.restoreProject(CATS);
    await settle();
    let dlg = document.querySelector('dialog[open]');
    dlg.querySelector('input').value = 'Cats';
    submit(dlg);
    await settle();
    dlg = document.querySelector('dialog[open]');
    assert.ok(dlg.querySelector('[data-trash-error]'), 'the reason is in the dialog');
    assert.equal(dlg.querySelector('input').value, 'Cats', 'the name typed stays');
    assert.equal(document.querySelector('.toast'), null);
    dlg.querySelector('input').value = 'Dogs';
    submit(dlg);
    assert.deepEqual(await back, { id: 1, name: 'Dogs' });
  });
});

test('Delete for good asks first, then deletes and reads the list again', async () => {
  const asked = await withApi({ 'GET /api/trash': [{ projects: [CATS, DOGS], bytes: 3072 }, { projects: [DOGS], bytes: 1024 }], [`DELETE /api/trash/${CATS.id}`]: { deleted: 1 } }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    section.querySelector('[data-act="delete-for-good"]').click();
    await settle();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /Delete "Cats" for good\?.*\(2\.0 kB\).*cannot be undone/s);
    const ok = [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'Delete for good');
    assert.equal(ok.disabled, true, 'the name is typed to delete for good (#2367)');
    const input = dlg.querySelector('input');
    input.value = 'Cats';
    input.dispatchEvent(new window.Event('input'));
    assert.equal(ok.disabled, false);
    submit(dlg);
    await settle();
    assert.match(document.querySelector('.toast').textContent, /Project "Cats" deleted for good/);
    assert.deepEqual([...section.querySelectorAll('[data-trash] strong')].map((n) => n.textContent), ['Dogs']);
    assert.equal(document.activeElement, section.querySelector('[data-act="restore"]'), 'the focus goes to the next row');
  });
  assert.ok(asked.includes(`DELETE /api/trash/${CATS.id} {"confirm":true}`));
});

test('Empty the Trash asks with the count and the size, and Cancel deletes nothing', async () => {
  const asked = await withApi({ 'GET /api/trash': { projects: [CATS, DOGS], bytes: 3072 } }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    section.querySelector('[data-act="empty-trash"]').click();
    await settle();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /2 projects and all their files \(3\.1 kB\)/);
    dlg.querySelector('.form-actions button').click();
    await settle();
  });
  assert.deepEqual(asked, ['GET /api/trash']);
});

test('the rows are drawn again in the new language: their date and the type join texts the swap cannot match', async () => {
  const pt = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/pt.json', import.meta.url), 'utf8'));
  const en = JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
  await withApi({ 'GET /api/trash': { projects: [CATS], bytes: 2048 } }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    assert.match(section.querySelector('.trash-row').textContent, /Moved to the Trash on /);
    setMessages(pt, 'pt');
    document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
    await settle();
    assert.match(section.querySelector('.trash-row').textContent, /Movido para a Lixeira em /);
    assert.match(section.querySelector('[role="status"]').textContent, /1 projeto/);
    setMessages(en, 'en');
  });
});

test('#2201: the name of a deleted project is marked as the person\'s', async () => {
  await withApi({ 'GET /api/trash': [{ projects: [DOGS], bytes: 1024 }] }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    assert.equal(section.querySelector('[data-trash] strong').getAttribute('translate'), 'no');
    section.remove();
  });
});

const many = (n) => Array.from({ length: n }, (_, i) => ({ ...CATS, id: `${i + 1}-x`, project_id: i + 1, name: `${i % 2 ? 'Cats' : 'Dogs'} ${i + 1}` }));

test('a long Trash has a search, pages and a select box on each row (#2367)', async () => {
  await withApi({ 'GET /api/trash': { projects: many(45), bytes: 45000 } }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    assert.equal(section.querySelectorAll('[data-trash]').length, 20, 'one page');
    assert.ok(section.querySelector('#trash-pager'));
    assert.ok(section.querySelector('#trash-pick-all'));
    const search = section.querySelector('#trash-search');
    search.value = 'cats 1';
    search.dispatchEvent(new window.Event('input'));
    assert.deepEqual([...section.querySelectorAll('[data-trash] strong')].map((n) => n.textContent), ['Cats 10', 'Cats 12', 'Cats 14', 'Cats 16', 'Cats 18']);
    search.value = 'zebra';
    search.dispatchEvent(new window.Event('input'));
    assert.match(section.querySelector('[data-trash-none]').textContent, /No project in the Trash matches "zebra"/);
    section.querySelector('[data-act="search-clear"]').click();
    assert.equal(section.querySelectorAll('[data-trash]').length, 20);
  });
});

test('a short Trash has no search; the selection restores or deletes the chosen ones together (#2367)', async () => {
  const [a, b, c, d] = many(4);
  const asked = await withApi({
    'GET /api/trash': [{ projects: [a, b, c, d], bytes: 4000 }, { projects: [c, d], bytes: 2000 }, { projects: [], bytes: 0 }],
    [`POST /api/trash/${a.id}/restore`]: { id: 1, name: a.name }, [`POST /api/trash/${b.id}/restore`]: { id: 2, name: b.name },
    [`DELETE /api/trash/${c.id}`]: { deleted: 3 }, [`DELETE /api/trash/${d.id}`]: { deleted: 4 },
  }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    assert.equal(section.querySelector('#trash-search'), null);
    for (const row of [...section.querySelectorAll('[data-trash]')].slice(0, 2)) {
      const box = row.querySelector('.trash-pick');
      box.checked = true;
      box.dispatchEvent(new window.Event('change'));
    }
    assert.match(section.querySelector('[data-testid="trash-selected"]').textContent, /2 selected/);
    section.querySelector('[data-act="restore-selected"]').click();
    await settle();
    assert.match(document.querySelector('.toast').textContent, /2 projects restored/);
    assert.deepEqual([...section.querySelectorAll('[data-trash] strong')].map((n) => n.textContent), [c.name, d.name]);
    section.querySelector('#trash-pick-all').checked = true;
    section.querySelector('#trash-pick-all').dispatchEvent(new window.Event('change'));
    section.querySelector('[data-act="delete-selected"]').click();
    await settle();
    const dlg = document.querySelector('dialog[open]');
    const ok = [...dlg.querySelectorAll('button')].find((x) => x.textContent === 'Delete selected for good');
    assert.equal(ok.disabled, true, 'the number of projects is typed');
    dlg.querySelector('input').value = '2';
    dlg.querySelector('input').dispatchEvent(new window.Event('input'));
    assert.equal(ok.disabled, false);
    submit(dlg);
    await settle();
    assert.match(section.textContent, /The Trash is empty/);
  });
  assert.ok(asked.includes(`DELETE /api/trash/${c.id} {"confirm":true}`));
  assert.ok(asked.includes(`DELETE /api/trash/${d.id} {"confirm":true}`));
});

test('ticking a checkbox keeps the keyboard on it after the list is drawn again', async () => {
  const [a, b] = many(2);
  await withApi({ 'GET /api/trash': { projects: [a, b], bytes: 2000 } }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    const row = section.querySelector('[data-trash] .trash-pick');
    row.focus();
    row.checked = true;
    row.dispatchEvent(new window.Event('change'));
    assert.notEqual(document.activeElement, row, 'the list was drawn again');
    assert.ok(document.activeElement.classList.contains('trash-pick'), 'the row box keeps the focus');
    assert.equal(document.activeElement.closest('[data-trash]').dataset.trash, row.closest('[data-trash]').dataset.trash);
    const all = section.querySelector('#trash-pick-all');
    all.focus();
    all.dispatchEvent(new window.Event('change'));
    assert.notEqual(document.activeElement, all);
    assert.equal(document.activeElement.id, 'trash-pick-all');
  });
});

test('selecting takes the line of the count, so the list does not move, and a Trash of one has nothing to select', async () => {
  const [a, b] = many(2);
  await withApi({ 'GET /api/trash': [{ projects: [a, b], bytes: 2000 }, { projects: [a], bytes: 1000 }] }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    const bars = () => section.querySelectorAll('.trash-bar');
    assert.equal(section.querySelector('#trash-pick-all').parentElement.textContent, 'Select all 2 shown');
    const box = section.querySelector('[data-trash] .trash-pick');
    box.checked = true;
    box.dispatchEvent(new window.Event('change'));
    assert.equal(bars().length, 1, 'one line on top, in place of the count');
    assert.equal(section.querySelector('[data-act="empty-trash"]'), null);
    assert.match(bars()[0].textContent, /1 selected/);
    section.querySelector('[data-act="clear-selection"]').click();
    assert.equal(section.querySelector('[data-testid="trash-selected"]'), null);
    assert.ok(section.querySelector('[data-act="empty-trash"]'));
    assert.equal(document.activeElement.id, 'trash-pick-all', 'the keyboard stays in the list');
    await s.drawTrash(section.querySelector('.trash-body'));
    assert.equal(section.querySelector('.trash-pick'), null);
    assert.equal(section.querySelector('#trash-pick-all'), null);
  });
});

test('the pager takes the long Trash to another page and a Trash that cannot be read can be tried again', async () => {
  await withApi({ 'GET /api/trash': { projects: many(45), bytes: 45000 } }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    const first = section.querySelector('[data-trash] strong').textContent;
    [...section.querySelectorAll('#trash-pager button')].find((b) => b.textContent === '2').click();
    await settle();
    assert.notEqual(section.querySelector('[data-trash] strong').textContent, first);
    assert.equal(section.querySelectorAll('[data-trash]').length, 20);
  });
  await withApi({ 'GET /api/trash': [{ status: 500, body: { detail: 'x', code: 'x' } }, { projects: [], bytes: 0 }] }, async () => {
    const section = document.body.appendChild(s.trashSection());
    await settle();
    assert.ok(section.querySelector('[role="alert"]'));
    [...section.querySelectorAll('button')].find((b) => b.textContent === 'Try again').click();
    await settle();
    assert.match(section.textContent, /The Trash is empty/);
  });
});
