// @ts-check
/* The name, tags and note of a run in its details (#866): shown, and edited in place. The server checks the limits
   and answers with a code (run_name_too_long, run_tags_too_many…) whose text is shown under the form. */
import { el, fill, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { MAX_RUN_NAME, MAX_RUN_NOTE } from '../common/limits.js';


/**
 * The tags typed in one field, split by commas (or semicolons), trimmed, without empty ones.
 *
 * @param {string} text What was typed.
 * @returns {string[]} The tags, in their order.
 */
export function parseTags(text) {
  return String(text || '').split(/[,;]/).map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
}

/**
 * @typedef {object} LabelsState What one block of labels keeps.
 * @property {(fields: {name: string, tags: string[], note: string}) => Promise<object>} save Sends the fields.
 * @property {{name?: string, tags?: string[], note?: string}} current The run as last shown.
 * @property {boolean} editing Whether the form is open.
 * @property {HTMLElement} node The block.
 * @property {(() => void)|null} editFn Opens the form (set once the block exists).
 * @property {(() => boolean)|null} changed Whether the open form holds text that was not saved (null while closed).
 */

/**
 * The block with the name, tags and note of a run, and an *Editar* button that turns it into a form.
 *
 * @param {object} o
 * @param {object} o.run The run (`name`, `tags`, `note`).
 * @param {(fields: {name: string, tags: string[], note: string}) => Promise<object>} o.save Sends the fields and
 *   returns the run as saved; throws an error with the message to show.
 * @returns {{node: HTMLElement, update: (run: object) => void, dirty: () => boolean}} The block, a way to show a newer run
 *   (ignored while the form is open, so a poll does not erase what is being typed) and whether the form has unsaved text.
 */
export function runLabels({ run, save }) {
  /** @type {LabelsState} */
  const labels = { save, current: run, editing: false, node: el('section', { class: 'tr-section rl', 'aria-labelledby': 'trd-labels' }), editFn: null, changed: null };
  labels.editFn = () => edit(labels);
  view(labels);
  return {
    node: labels.node,
    dirty: () => !!(labels.editing && labels.changed && labels.changed()),
    update(r) {
      if (labels.editing || !r) return;
      const same = r.name === labels.current.name && r.note === labels.current.note && JSON.stringify(r.tags || []) === JSON.stringify(labels.current.tags || []);
      labels.current = r;
      if (!same) view(labels);
    },
  };
}

/**
 * Shows the labels of the run and the button that opens the form.
 *
 * @param {LabelsState} labels The block's state.
 */
function view(labels) {
  labels.changed = null;
  const r = labels.current;
  const tags = Array.isArray(r.tags) ? r.tags : [];
  const editBtn = el('button', { type: 'button', class: 'btn small', 'data-act': 'edit-labels', onclick: labels.editFn }, icon('edit', 14), t('rl.edit'));
  const filled = r.name || r.note || tags.length;
  fill(labels.node,
    el('div', { class: 'rl-head' }, el('h3', { id: 'trd-labels', class: 'section-title' }, t('rl.title')), editBtn),
    filled
      ? el('dl', { class: 'tr-dl rl-dl' },
        el('div', { class: 'tr-kv' }, el('dt', null, t('rl.name')), el('dd', { 'data-testid': 'rl-name', translate: r.name ? 'no' : null }, r.name || '—')),
        el('div', { class: 'tr-kv' }, el('dt', null, t('rl.tags')), el('dd', { 'data-testid': 'rl-tags' },
          tags.length ? el('span', { class: 'rt-tags' }, ...tags.map((tag) => el('span', { class: 'chip static', translate: 'no' }, tag))) : '—')),
        el('div', { class: 'tr-kv wide' }, el('dt', null, t('rl.note')), el('dd', { class: 'rl-note', 'data-testid': 'rl-note', translate: r.note ? 'no' : null }, r.note || '—')))
      : el('p', { class: 'muted rl-empty' }, t('rl.empty')));
}
/**
 * Turns the block into the form that edits the labels.
 *
 * @param {LabelsState} labels The block's state.
 */
function edit(labels) {
  labels.editing = true;
  const r = labels.current;
  const name = el('input', { type: 'text', id: 'rl-name', maxlength: String(MAX_RUN_NAME), value: r.name || '', autocomplete: 'off' });
  const tags = el('input', { type: 'text', id: 'rl-tags', value: (r.tags || []).join(', '), autocomplete: 'off', 'aria-describedby': 'rl-tags-help' });
  const note = el('textarea', { id: 'rl-note', rows: '3', maxlength: String(MAX_RUN_NOTE) });
  note.value = r.note || '';
  const error = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  const saveBtn = el('button', { type: 'submit', class: 'btn primary small', 'data-act': 'save-labels' }, t('common.save'));
  const cancel = el('button', { type: 'button', class: 'btn small', 'data-act': 'cancel-labels', onclick: () => { labels.editing = false; view(labels); focusEdit(labels); } }, t('common.cancel'));
  const form = el('form', { class: 'rl-form', novalidate: true },
    el('div', { class: 'field' }, el('label', { for: 'rl-name' }, t('rl.name')), name),
    el('div', { class: 'field' }, el('label', { for: 'rl-tags' }, t('rl.tags')), tags,
      el('p', { id: 'rl-tags-help', class: 'muted rl-help' }, t('rl.tags_help'))),
    el('div', { class: 'field' }, el('label', { for: 'rl-note' }, t('rl.note')), note),
    error,
    el('div', { class: 'rl-actions' }, cancel, saveBtn));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    error.hidden = true;
    saveBtn.disabled = true;
    try {
      labels.current = await labels.save({ name: name.value.trim(), tags: parseTags(tags.value), note: note.value.trim() });
      labels.editing = false;
      view(labels);
      focusEdit(labels);
    } catch (err) {
      fill(error, icon('error', 16), el('span', null, err && err.message ? err.message : String(err)));
      error.hidden = false;
      saveBtn.disabled = false;
    }
  });
  fill(labels.node, el('div', { class: 'rl-head' }, el('h3', { id: 'trd-labels', class: 'section-title' }, t('rl.title'))), form);
  labels.changed = () => name.value !== (r.name || '') || tags.value !== (r.tags || []).join(', ') || note.value !== (r.note || '');
  name.focus();
}
/**
 * Puts the focus back on the edit button once the block is shown again.
 *
 * @param {LabelsState} labels The block's state.
 */
function focusEdit(labels) {
  const btn = /** @type {HTMLElement|null} */ (labels.node.querySelector('[data-act="edit-labels"]'));
  if (btn && labels.node.isConnected) btn.focus();
}
