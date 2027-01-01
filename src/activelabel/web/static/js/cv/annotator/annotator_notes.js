// @ts-check
/* The notes of the annotator (#4078), as in Continuous Learning (components/label/label-notes.js): a reason to come
 * back to the image on screen, written while annotating. The Notes tab lists the open notes of the image (each with
 * Resolve), the resolved ones under "Resolved (N)" with Reopen, a box to write a new one (Enter adds it, Esc gives
 * the keys back to the image), and the open notes of the other images of the queue, each opening its image. The
 * Note button on the line of the name (with the count of open notes) and Shift + T open the tab with the focus in
 * the box. A note never changes a label nor what a model learns or measures. */
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fmtDateTime, num, t, tn } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/** Characters of a note, as the server keeps it (labels/notes.py TEXT_MAX). */
export const NOTE_MAX = 500;

/**
 * A note, as the server gives it.
 * @typedef {{id: number, image: string, text: string, author: string, created: string, resolved: string|null, name?: string}} Note
 */

/**
 * What the screen gives the notes.
 * @typedef {object} NotesScreen
 * @property {number} projectId The project.
 * @property {() => {id: string}|null} current The image on screen.
 * @property {(id: string) => {id: string}|null} inQueue The image of the queue with this id, or null.
 * @property {() => void} openTab Shows the Notes tab.
 * @property {(id: string) => void} openImage Opens an image of the queue.
 * @property {() => void} onCount Draws the count of the tab again.
 * @property {() => void} [leave] Gives the keys back to the image (Esc in the box, or a note added).
 */

/**
 * Who wrote a note and when.
 * @param {Note} note The note.
 * @returns {string} For example "You, 31 Dec 2026, 10:12".
 */
export function noteMeta(note) {
  const author = note.author === 'you' ? t('annotator.notes_you') : note.author;
  const said = t('annotator.notes_meta', { author, when: fmtDateTime(note.created) });
  return note.resolved ? `${said} · ${t('annotator.notes_resolved_at', { when: fmtDateTime(note.resolved) })}` : said;
}

/**
 * Makes the Notes tab, the Note button and Shift + T.
 * @param {NotesScreen} o What the screen gives.
 * @returns {{element: HTMLElement, button: HTMLElement, show: (meta: HTMLElement|null) => void, open: () => void,
 *   count: () => number, bindings: import('../../shell/hotkeys.js').Binding[]}} The panel of the tab, the button (put
 *   on the line of the name by `show`), `show` (reads the notes of a new image on screen), `open` (the tab with the
 *   focus in the box), the open notes of the image and the key.
 */
export function createNotes(o) {
  const n = /** @type {any} */ ({ o, image: null, notes: [], others: [], saving: false, reads: 0 });
  n.title = el('h3', { class: 'annot-notes-title', id: 'annot-notes-title' });
  n.list = el('ul', { class: 'annot-notes-list', role: 'list' });
  n.empty = el('p', { class: 'muted annot-notes-empty' });
  n.label = el('label', { class: 'annot-notes-label', for: 'annot-note-text' });
  n.input = el('input', { type: 'text', class: 'input small annot-notes-input', id: 'annot-note-text', maxlength: String(NOTE_MAX), autocomplete: 'off', onkeydown: (/** @type {KeyboardEvent} */ e) => onKey(n, e) });
  n.addText = el('span');
  n.add = el('button', { type: 'button', class: 'btn small annot-notes-add', onclick: () => add(n) }, icon('plus', 16), n.addText);
  n.form = el('div', { class: 'annot-notes-form' }, n.label, el('div', { class: 'annot-notes-row' }, n.input, n.add));
  n.doneSummary = el('summary');
  n.doneList = el('ul', { class: 'annot-notes-list', role: 'list' });
  n.done = el('details', { class: 'annot-notes-done' }, n.doneSummary, n.doneList);
  n.otherTitle = el('h3', { class: 'annot-notes-title' });
  n.otherList = el('ul', { class: 'annot-notes-list', role: 'list' });
  n.other = el('section', { class: 'annot-notes-others' }, n.otherTitle, n.otherList);
  n.element = el('section', { class: 'annot-notes', 'aria-labelledby': 'annot-notes-title' }, n.title, n.list, n.empty, n.form, n.done, n.other);
  n.buttonText = el('span');
  n.buttonCount = el('span', { class: 'annot-notes-count num' });
  n.button = el('button', { type: 'button', class: 'btn ghost small annot-note-button', 'aria-keyshortcuts': 'Shift+T', onclick: () => open(n) }, icon('note', 16), n.buttonText, n.buttonCount);
  paint(n);
  const binding = { id: 'annotator.note', codes: ['KeyT'], shift: true, label: 'Shift + T', description: () => t('annotator.key_note'), handler: () => open(n) };
  return { element: n.element, button: n.button, show: (meta) => show(n, meta), open: () => open(n), count: () => openOnes(n).length, bindings: [binding] };
}

/**
 * The open notes of the image on screen.
 * @param {any} n The state of the notes.
 * @returns {Note[]} Its notes not resolved.
 */
const openOnes = (n) => n.notes.filter((/** @type {Note} */ note) => note.resolved === null);

/**
 * Puts the button on the line of the name and, for another image, reads its notes and the open ones of the others.
 * @param {any} n The state of the notes.
 * @param {HTMLElement|null} meta The line of the name, redrawn with each image.
 */
function show(n, meta) {
  const image = n.o.current();
  meta?.append(n.button);
  if ((image?.id ?? null) === n.image) return;
  n.image = image?.id ?? null;
  n.notes = [];
  paint(n);
  if (n.image) void read(n);
}

/**
 * Reads the notes of the image on screen and the open notes of the project, then draws them (an answer for an image
 * no longer on screen is dropped).
 * @param {any} n The state of the notes.
 * @returns {Promise<void>} Resolves when drawn.
 */
async function read(n) {
  const image = n.image;
  const reads = ++n.reads;
  try {
    const [mine, every] = await Promise.all([
      api('GET', `/projects/${n.o.projectId}/notes?image=${encodeURIComponent(image)}`),
      api('GET', `/projects/${n.o.projectId}/notes`),
    ]);
    if (reads !== n.reads) return;
    n.notes = mine.notes ?? [];
    n.others = (every.notes ?? []).filter((/** @type {Note} */ note) => note.image !== image && n.o.inQueue(note.image));
  } catch (err) {
    toastError(err);
  }
  paint(n);
}

/**
 * Draws the tab and the button for what was read.
 * @param {any} n The state of the notes.
 */
function paint(n) {
  const mine = openOnes(n);
  const done = n.notes.filter((/** @type {Note} */ note) => note.resolved !== null);
  n.title.textContent = t('annotator.notes_this_image');
  n.label.textContent = t('annotator.notes_new');
  n.input.placeholder = t('annotator.notes_placeholder');
  n.addText.textContent = t('annotator.notes_add');
  n.add.disabled = n.saving;
  n.form.hidden = !n.image;
  fill(n.list, ...mine.map((/** @type {Note} */ note) => noteItem(n, note)));
  n.empty.hidden = !n.image || mine.length > 0;
  n.empty.textContent = t('annotator.notes_none');
  n.done.hidden = done.length === 0;
  n.doneSummary.textContent = t('annotator.notes_show_resolved', { count: num(done.length) });
  fill(n.doneList, ...done.map((/** @type {Note} */ note) => noteItem(n, note)));
  n.other.hidden = n.others.length === 0;
  n.otherTitle.textContent = t('annotator.notes_elsewhere', { count: num(n.others.length) });
  fill(n.otherList, ...n.others.map((/** @type {Note} */ note) => otherItem(n, note)));
  n.button.hidden = !n.image;
  n.button.title = t('annotator.notes_button_title');
  n.button.setAttribute('aria-label', mine.length ? `${t('annotator.notes_button_title')}. ${tn('annotator.notes_open_count', mine.length)}` : t('annotator.notes_button_title'));
  n.buttonText.textContent = t('annotator.notes_button');
  n.buttonCount.hidden = mine.length === 0;
  n.buttonCount.textContent = num(mine.length);
  n.o.onCount();
}

/**
 * One note of the image: its text, who and when, and Resolve (or Reopen).
 * @param {any} n The state of the notes.
 * @param {Note} note The note.
 * @returns {HTMLElement} The item.
 */
function noteItem(n, note) {
  const opened = note.resolved === null;
  return el('li', { class: `annot-note${opened ? '' : ' is-resolved'}`, 'data-note': String(note.id) },
    el('p', { class: 'annot-note-text' }, note.text),
    el('p', { class: 'muted annot-note-meta' }, noteMeta(note)),
    el('button', { type: 'button', class: `btn small${opened ? '' : ' ghost'} annot-note-resolve`, onclick: () => resolve(n, note, opened) }, t(opened ? 'annotator.notes_resolve' : 'annotator.notes_reopen')));
}

/**
 * An open note of another image of the queue, with the button that opens its image.
 * @param {any} n The state of the notes.
 * @param {Note} note The note.
 * @returns {HTMLElement} The item.
 */
function otherItem(n, note) {
  const name = note.name ?? note.image;
  return el('li', { class: 'annot-note annot-note-other' },
    el('p', { class: 'annot-note-text' }, note.text),
    el('p', { class: 'muted annot-note-meta', translate: 'no' }, name),
    el('button', { type: 'button', class: 'btn ghost small annot-note-go', 'aria-label': t('annotator.notes_go_named', { name }), onclick: () => n.o.openImage(note.image) }, t('annotator.notes_go')));
}

/**
 * The keys of the box: Enter adds the note and gives the keys back to the image, Esc gives them back.
 * @param {any} n The state of the notes.
 * @param {KeyboardEvent} event The key.
 */
function onKey(n, event) {
  if (event.key === 'Enter') {
    event.preventDefault();
    void add(n, true);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    n.o.leave?.();
  }
}

/**
 * Opens the Notes tab with the focus in the box.
 * @param {any} n The state of the notes.
 */
function open(n) {
  if (!n.image) return;
  n.o.openTab();
  n.input.focus();
}

/**
 * Writes the note of the box on the image on screen, then reads the notes again, as Continuous Learning does
 * (label-notes.js `add`): a note sent from an image left before the answer stays on its image and lands among the
 * notes of the other images, and the box of the image now on screen keeps what was typed there (#4431).
 * @param {any} n The state of the notes.
 * @param {boolean} [leave] Whether the keys go back to the image after (Enter).
 * @returns {Promise<void>} Resolves when saved and read again.
 */
async function add(n, leave = false) {
  const text = n.input.value.trim();
  const image = n.image;
  if (!text || !image || n.saving) return;
  n.saving = true;
  paint(n);
  let saved = false;
  try {
    await api('POST', `/projects/${n.o.projectId}/notes`, { json: { image, text } });
    saved = true;
  } catch (err) {
    toastError(err);
  } finally {
    n.saving = false;
    paint(n);
  }
  if (!saved || !n.image) return;
  const same = n.image === image;
  if (same) n.input.value = '';
  await read(n);
  if (same && leave) n.o.leave?.();
}

/**
 * Resolves a note, or opens it again.
 * @param {any} n The state of the notes.
 * @param {Note} note The note.
 * @param {boolean} resolved True to resolve it.
 * @returns {Promise<void>} Resolves when saved.
 */
async function resolve(n, note, resolved) {
  try {
    const answer = await api('POST', `/projects/${n.o.projectId}/notes/${note.id}/resolve`, { json: { resolved } });
    n.notes = n.notes.map((/** @type {Note} */ x) => (x.id === note.id ? answer.note : x));
  } catch (err) {
    toastError(err);
  }
  paint(n);
}
