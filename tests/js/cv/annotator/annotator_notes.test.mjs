import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createNotes } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_notes.js');
setMessages({
  'annotator.notes_none': 'No open notes on this image.', 'annotator.notes_resolve': 'Resolve', 'annotator.notes_reopen': 'Reopen',
  'annotator.notes_show_resolved': 'Resolved ({count})', 'annotator.notes_elsewhere': 'Open notes on other images ({count})',
  'annotator.notes_button': 'Note', 'annotator.notes_go': 'Open', 'annotator.notes_go_named': 'Open {name}',
  'annotator.notes_open_count_one': '{n} open note', 'annotator.notes_open_count_other': '{n} open notes',
}, 'en');

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const AT = '2026-12-31T10:00:00+00:00';

/**
 * A screen with two images of the queue, notes on the server and the calls sent to it.
 * @param {object[]} notes The notes on the server.
 * @returns {object} The screen.
 */
function screen(notes) {
  const s = { image: { id: 'a', name: 'a.jpg' }, queue: ['a', 'b'], calls: [], opened: [], tabs: 0, left: 0, notes };
  s.meta = document.createElement('div');
  s.o = {
    projectId: 4, current: () => s.image, inQueue: (id) => (s.queue.includes(id) ? { id } : null),
    openTab: () => { s.tabs += 1; }, openImage: (id) => { s.opened.push(id); }, onCount: () => {}, leave: () => { s.left += 1; },
  };
  globalThis.fetch = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    s.calls.push([init?.method ?? 'GET', url, body]);
    let answer;
    if (url.includes('/resolve')) {
      const id = Number(url.split('/').at(-2));
      s.notes = s.notes.map((n) => (n.id === id ? { ...n, resolved: body.resolved ? AT : null } : n));
      answer = { note: s.notes.find((n) => n.id === id) };
    } else if (body) {
      const note = { id: s.notes.length + 1, image: body.image, text: body.text, author: 'you', created: AT, resolved: null };
      s.notes = [...s.notes, note];
      answer = { note };
    } else {
      const image = new URL(url, 'http://localhost/').searchParams.get('image');
      answer = { notes: image ? s.notes.filter((n) => n.image === image) : s.notes.filter((n) => n.resolved === null).map((n) => ({ ...n, name: `${n.image}.jpg` })) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  return s;
}

test('#4078: the image on screen shows its open notes, the resolved ones folded and the open notes of the queue', async () => {
  const s = screen([
    { id: 1, image: 'a', text: 'check the tail', author: 'you', created: AT, resolved: null },
    { id: 2, image: 'a', text: 'old', author: 'you', created: AT, resolved: AT },
    { id: 3, image: 'b', text: 'on b', author: 'you', created: AT, resolved: null },
    { id: 4, image: 'z', text: 'not in the queue', author: 'you', created: AT, resolved: null },
  ]);
  const notes = createNotes(s.o);
  notes.show(s.meta);
  await tick();
  assert.equal(s.meta.contains(notes.button), true);
  assert.equal(notes.count(), 1);
  assert.equal(notes.button.querySelector('.annot-notes-count').textContent, '1');
  assert.match(notes.button.getAttribute('aria-label'), /1 open note$/);
  const open = notes.element.querySelectorAll('.annot-notes-list')[0];
  assert.deepEqual([...open.querySelectorAll('.annot-note-text')].map((p) => p.textContent), ['check the tail']);
  assert.equal(notes.element.querySelector('.annot-notes-done summary').textContent, 'Resolved (1)');
  const others = notes.element.querySelector('.annot-notes-others');
  assert.deepEqual([...others.querySelectorAll('.annot-note-text')].map((p) => p.textContent), ['on b']);
  others.querySelector('.annot-note-go').click();
  assert.deepEqual(s.opened, ['b']);
  notes.show(s.meta);
  assert.equal(s.calls.length, 2, 'the same image is not read again');
});

test('#4078: Shift+T opens the tab in the box, Enter adds the note and gives the keys back', async () => {
  const s = screen([]);
  const notes = createNotes(s.o);
  notes.show(s.meta);
  await tick();
  assert.equal(notes.element.querySelector('.annot-notes-empty').hidden, false);
  assert.deepEqual(notes.bindings.map((b) => [b.id, b.codes, b.shift]), [['annotator.note', ['KeyT'], true]]);
  notes.bindings[0].handler();
  assert.equal(s.tabs, 1);
  const input = notes.element.querySelector('.annot-notes-input');
  input.value = '  look again  ';
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  await tick();
  await tick();
  assert.deepEqual(s.calls.find((c) => c[0] === 'POST'), ['POST', '/api/projects/4/notes', { image: 'a', text: 'look again' }]);
  assert.equal(input.value, '');
  assert.equal(s.left, 1);
  assert.equal(notes.count(), 1);
  assert.equal(notes.element.querySelector('.annot-notes-empty').hidden, true);
});

test('#4078: Resolve moves the note to the resolved ones and Reopen brings it back', async () => {
  const s = screen([{ id: 1, image: 'a', text: 'fix', author: 'you', created: AT, resolved: null }]);
  const notes = createNotes(s.o);
  notes.show(s.meta);
  await tick();
  notes.element.querySelector('.annot-note-resolve').click();
  await tick();
  await tick();
  assert.deepEqual(s.calls.at(-1), ['POST', '/api/projects/4/notes/1/resolve', { resolved: true }]);
  assert.equal(notes.count(), 0);
  assert.equal(notes.button.querySelector('.annot-notes-count').hidden, true);
  const reopen = notes.element.querySelector('.annot-notes-done .annot-note-resolve');
  assert.equal(reopen.textContent, 'Reopen');
  reopen.click();
  await tick();
  await tick();
  assert.equal(notes.count(), 1);
});

test('#4431: a note added on an image left before the answer stays on its image and the box of the next one is kept', async () => {
  const s = screen([]);
  const served = globalThis.fetch;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST') await held;
    return served(url, init);
  };
  const notes = createNotes(s.o);
  notes.show(s.meta);
  await tick();
  const input = notes.element.querySelector('.annot-notes-input');
  input.value = 'on a';
  notes.element.querySelector('.annot-notes-add').click();
  await tick();
  s.image = { id: 'b', name: 'b.jpg' };
  notes.show(s.meta);
  await tick();
  input.value = 'typing on b';
  release();
  await tick();
  await tick();
  await tick();
  assert.deepEqual(s.calls.find((c) => c[0] === 'POST'), ['POST', '/api/projects/4/notes', { image: 'a', text: 'on a' }]);
  assert.equal(notes.count(), 0, 'the note of a is not listed on b');
  assert.equal(notes.button.querySelector('.annot-notes-count').hidden, true);
  assert.equal(input.value, 'typing on b');
  const others = notes.element.querySelector('.annot-notes-others');
  assert.deepEqual([...others.querySelectorAll('.annot-note-text')].map((p) => p.textContent), ['on a'], 'read again: listed under the other images');
});

test('#4431: after a note is added the notes of the image are read again from the server', async () => {
  const s = screen([]);
  const notes = createNotes(s.o);
  notes.show(s.meta);
  await tick();
  const input = notes.element.querySelector('.annot-notes-input');
  input.value = 'again';
  notes.element.querySelector('.annot-notes-add').click();
  await tick();
  await tick();
  await tick();
  const after = s.calls.slice(s.calls.findIndex((c) => c[0] === 'POST') + 1);
  assert.ok(after.some((c) => c[0] === 'GET' && c[1].endsWith('notes?image=a')), 'notes of the image read again');
  assert.equal(notes.count(), 1);
});
