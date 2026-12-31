// @ts-check
/* The tag editor of Images (#4119, ported from the Continuous Learning's components/tag-editor.js): the tags of some
 * images as chips, each one renamed in the whole project by a click on its name or taken off the images by its ×, and
 * a box to add a tag that offers the tags of the project as you type. The selection bar opens it in a dialog; the
 * lightbox shows it under the picture. */
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toast } from '../../shell/toast.js';

/** Characters of a tag, as the server takes it. */
export const TAG_MAX = 50;
let editors = 0;

/** @typedef {{id: string, tags?: string[]}} TaggedImage */
/** @typedef {{kind: 'add'|'remove'|'rename', name: string, to?: string}} TagChange */
/**
 * @typedef {object} EditorState
 * @property {number} projectId The project.
 * @property {(change: TagChange) => void} onChange Told each change the server took.
 * @property {() => string[]} known The tags of the project, offered as you type.
 * @property {TaggedImage[]} images The images shown (changed in place).
 * @property {string|null} renaming The tag whose name is being changed.
 * @property {HTMLElement} list The chips.
 * @property {HTMLInputElement} input The box to add a tag.
 * @property {HTMLElement} options The tags offered in the box.
 * @property {HTMLElement} error The error of the last change.
 */

/**
 * The tags of some images, each with how many of them have it.
 * @param {TaggedImage[]} images The images.
 * @returns {{name: string, count: number}[]} The tags, sorted by name.
 */
export function countTags(images) {
  /** @type {Map<string, number>} */
  const found = new Map();
  for (const image of images) for (const tag of image.tags || []) found.set(tag, (found.get(tag) || 0) + 1);
  return [...found].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Writes a change into the images: an added tag on each one that lacks it, a removed one off each, a renamed one under
 * its new name (joined with a tag of that name).
 * @param {TaggedImage[]} images The images (changed in place).
 * @param {TagChange} change What changed.
 */
export function applyTagChange(images, change) {
  for (const image of images) {
    const tags = image.tags || [];
    if (change.kind === 'add') image.tags = tags.includes(change.name) ? tags : [...tags, change.name];
    else if (change.kind === 'remove') image.tags = tags.filter((x) => x !== change.name);
    else if (tags.includes(change.name)) image.tags = [...new Set(tags.map((x) => (x === change.name ? String(change.to) : x)))];
  }
}

/**
 * Creates the editor.
 * @param {{projectId: number, onChange: (change: TagChange) => void, known?: () => string[]}} o The project, what to
 *   do after a change and the tags of the project.
 * @returns {{node: HTMLElement, show: (images: TaggedImage[]) => void, focus: () => void}} The editor; `show` draws
 *   the tags of the images given.
 */
export function createTagEditor(o) {
  editors += 1;
  const id = `tag-editor-${editors}`;
  /** @type {EditorState} */
  const s = {
    projectId: o.projectId, onChange: o.onChange, known: o.known || (() => []), images: [], renaming: null,
    list: el('ul', { class: 'tag-list', 'aria-label': t('tags.title') }),
    input: /** @type {HTMLInputElement} */ (el('input', { type: 'text', class: 'tag-input', id: `${id}-input`, maxlength: String(TAG_MAX), autocomplete: 'off', list: `${id}-known`, placeholder: t('tags.placeholder') })),
    options: el('datalist', { id: `${id}-known` }),
    error: el('p', { class: 'field-error', role: 'alert' }),
  };
  const form = el('form', { class: 'tag-add', onsubmit: (/** @type {Event} */ e) => { e.preventDefault(); submitAdd(s); } },
    el('label', { for: s.input.id }, t('tags.add_label')),
    el('div', { class: 'tag-add-row' }, s.input, el('button', { type: 'submit', class: 'btn small' }, icon('plus', 16), t('tags.add'))),
    s.options);
  s.input.addEventListener('keydown', (e) => clearOnEscape(e, s.input));
  s.input.addEventListener('focus', () => fill(s.options, ...s.known().map((name) => el('option', { value: name }))));
  return { node: el('div', { class: 'tag-editor' }, s.list, form, s.error), show: (images) => show(s, images), focus: () => s.input.focus() };
}

/**
 * Esc empties the box while it holds text (the dialog around it stays open); an empty box lets Esc through.
 * @param {KeyboardEvent} e The key.
 * @param {HTMLInputElement} input The box.
 */
function clearOnEscape(e, input) {
  if (e.key !== 'Escape' || input.value === '') return;
  e.preventDefault();
  e.stopPropagation();
  input.value = '';
}

/**
 * Draws the tags of the images.
 * @param {EditorState} s The editor.
 * @param {TaggedImage[]} images The images.
 */
function show(s, images) {
  s.images = images;
  s.renaming = null;
  s.error.textContent = '';
  paint(s);
}

/**
 * Draws the chips (the one being renamed as a box).
 * @param {EditorState} s The editor.
 */
function paint(s) {
  const tags = countTags(s.images);
  if (!tags.length) { fill(s.list, el('li', { class: 'muted tag-none' }, t('tags.none'))); return; }
  fill(s.list, ...tags.map((tag) => (tag.name === s.renaming ? renameRow(s, tag.name) : chip(s, tag))));
}

/**
 * The chip of a tag: its name (a button that renames it), how many of the images have it, and its ×.
 * @param {EditorState} s The editor.
 * @param {{name: string, count: number}} tag The tag.
 * @returns {HTMLElement} The item.
 */
function chip(s, tag) {
  const some = s.images.length > 1 ? el('span', { class: 'tag-count' }, t('tags.count', { n: num(tag.count), total: num(s.images.length) })) : null;
  return el('li', { class: 'tag-chip' },
    el('button', { type: 'button', class: 'tag-name', title: t('tags.rename', { name: tag.name }), 'aria-label': t('tags.rename', { name: tag.name }), onclick: () => startRename(s, tag.name) },
      el('span', { class: 'tag-text', translate: 'no' }, tag.name), some),
    el('button', { type: 'button', class: 'tag-off', title: t('tags.remove', { name: tag.name }), 'aria-label': t('tags.remove', { name: tag.name }), onclick: () => submitRemove(s, tag.name) }, icon('close', 14)));
}

/**
 * The row that renames a tag: a box with its name, Rename and Cancel (Enter and Esc too).
 * @param {EditorState} s The editor.
 * @param {string} name The tag.
 * @returns {HTMLElement} The item.
 */
function renameRow(s, name) {
  const box = /** @type {HTMLInputElement} */ (el('input', { type: 'text', class: 'tag-input', value: name, maxlength: String(TAG_MAX), 'aria-label': t('tags.rename', { name }) }));
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();   // Esc leaves the rename, not the dialog around it
    e.stopPropagation();
    startRename(s, null);
  });
  setTimeout(() => box.select(), 0);
  return el('li', { class: 'tag-chip is-renaming' },
    el('form', { class: 'tag-rename', onsubmit: (/** @type {Event} */ e) => { e.preventDefault(); submitRename(s, name, box.value); } },
      box,
      el('button', { type: 'submit', class: 'btn small primary' }, t('tags.rename_save')),
      el('button', { type: 'button', class: 'btn small', onclick: () => startRename(s, null) }, t('common.cancel'))));
}

/**
 * Opens (or closes, with null) the rename row of a tag.
 * @param {EditorState} s The editor.
 * @param {string|null} name The tag.
 */
function startRename(s, name) {
  s.renaming = name;
  s.error.textContent = '';
  paint(s);
  if (name === null) s.input.focus();
}

/**
 * Sends a change, then writes it into the images, draws it and tells the page; a refusal is said under the editor.
 * @param {EditorState} s The editor.
 * @param {() => Promise<TagChange|null>} request Sends it; the change, or null when nothing changed.
 */
async function send(s, request) {
  s.error.textContent = '';
  let change;
  try { change = await request(); } catch (err) { s.error.textContent = String(err && err.message ? err.message : err); return; }
  s.renaming = null;
  if (change) { applyTagChange(s.images, change); s.onChange(change); }
  paint(s);
}

/**
 * Adds the tag typed in the box to every image of the editor.
 * @param {EditorState} s The editor.
 */
async function submitAdd(s) {
  const name = s.input.value.trim().replace(/\s+/g, ' ');
  if (!name) { s.error.textContent = t('tags.empty'); return; }
  await send(s, async () => {
    await api('POST', `/projects/${s.projectId}/curation/scope/tag`, { json: { ids: s.images.map((i) => i.id), tag: name } });
    s.input.value = '';
    toast(tn('tags.added', s.images.length, { name }), 'success', 5000);
    return { kind: 'add', name };
  });
  s.input.focus();
}

/**
 * Takes a tag off every image of the editor.
 * @param {EditorState} s The editor.
 * @param {string} name The tag.
 */
async function submitRemove(s, name) {
  await send(s, async () => {
    await api('POST', `/projects/${s.projectId}/curation/scope/untag`, { json: { ids: s.images.map((i) => i.id), tag: name } });
    toast(tn('tags.removed', s.images.length, { name }), 'success', 5000);
    return { kind: 'remove', name };
  });
  s.input.focus();
}

/**
 * Renames a tag on every image of the project.
 * @param {EditorState} s The editor.
 * @param {string} name The tag.
 * @param {string} typed The new name.
 */
async function submitRename(s, name, typed) {
  let to = name;
  await send(s, async () => {
    const r = await api('PATCH', `/projects/${s.projectId}/images/tags`, { json: { tag: name, to: typed } });
    to = r.name;
    toast(tn('tags.renamed', r.images, { name: r.name }), 'success', 5000);
    return r.name === name ? null : { kind: 'rename', name, to: r.name };
  });
  const renamed = [...s.list.querySelectorAll('.tag-name')].find((b) => b.querySelector('.tag-text')?.textContent === to);
  /** @type {HTMLElement} */ (s.list.querySelector('.tag-rename input') || renamed || s.input).focus();   // a refused name keeps its box
}
