// @ts-check
/* The name, tags and note of a run in its details (#866): shown, and edited in place. The server checks the limits
   and answers with a code (run_name_too_long, run_tags_too_many…) whose text is shown under the form. */
import { el, fill, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/** The longest name and note the server takes (`MAX_NAME` and `MAX_NOTE` in `training/runs.py`). */
export const MAX_NAME = 80;
export const MAX_NOTE = 500;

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
 * The block with the name, tags and note of a run, and an *Editar* button that turns it into a form.
 *
 * @param {object} o
 * @param {object} o.run The run (`name`, `tags`, `note`).
 * @param {(fields: {name: string, tags: string[], note: string}) => Promise<object>} o.save Sends the fields and
 *   returns the run as saved; throws an error with the message to show.
 * @returns {{node: HTMLElement, update: (run: object) => void}} The block, and a way to show a newer run (ignored
 *   while the form is open, so a poll does not erase what is being typed).
 */
export function runLabels({ run, save }) {
  const fm = { run, save };
  fm.editFn = () => edit(fm);

  runLabelsStage1(fm);
  return {
    node: fm.node,
    update(r) {
      if (fm.editing || !r) return;
      const same = r.name === fm.current.name && r.note === fm.current.note && JSON.stringify(r.tags || []) === JSON.stringify(fm.current.tags || []);
      fm.current = r;
      if (!same) view(fm);
    },
  };
}

function runLabelsStage1(fm) {
  fm.current = fm.run;
  fm.editing = false;
  fm.node = el('section', { class: 'tr-section rl', 'aria-labelledby': 'trd-labels' });
  view(fm);
}

function view(fm) {
  const r = fm.current;
  const tags = Array.isArray(r.tags) ? r.tags : [];
  const editBtn = el('button', { type: 'button', class: 'btn small', 'data-act': 'edit-labels', onclick: fm.editFn }, icon('edit', 14), t('rl.edit'));
  const filled = r.name || r.note || tags.length;
  fill(fm.node,
    el('div', { class: 'rl-head' }, el('h3', { id: 'trd-labels', class: 'section-title' }, t('rl.title')), editBtn),
    filled
      ? el('dl', { class: 'tr-dl rl-dl' },
        el('div', { class: 'tr-kv' }, el('dt', null, t('rl.name')), el('dd', { 'data-testid': 'rl-name' }, r.name || '—')),
        el('div', { class: 'tr-kv' }, el('dt', null, t('rl.tags')), el('dd', { 'data-testid': 'rl-tags' },
          tags.length ? el('span', { class: 'rt-tags' }, ...tags.map((tag) => el('span', { class: 'chip static' }, tag))) : '—')),
        el('div', { class: 'tr-kv wide' }, el('dt', null, t('rl.note')), el('dd', { class: 'rl-note', 'data-testid': 'rl-note' }, r.note || '—')))
      : el('p', { class: 'muted rl-empty' }, t('rl.empty')));
}
function edit(fm) {
  fm.editing = true;
  const r = fm.current;
  const name = el('input', { type: 'text', id: 'rl-name', maxlength: String(MAX_NAME), value: r.name || '', autocomplete: 'off' });
  const tags = el('input', { type: 'text', id: 'rl-tags', value: (r.tags || []).join(', '), autocomplete: 'off', 'aria-describedby': 'rl-tags-help' });
  const note = el('textarea', { id: 'rl-note', rows: '3', maxlength: String(MAX_NOTE) });
  note.value = r.note || '';
  const error = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  const saveBtn = el('button', { type: 'submit', class: 'btn primary small', 'data-act': 'save-labels' }, t('common.save'));
  const cancel = el('button', { type: 'button', class: 'btn small', 'data-act': 'cancel-labels', onclick: () => { fm.editing = false; view(fm); focusEdit(fm); } }, t('common.cancel'));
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
      fm.current = await fm.save({ name: name.value.trim(), tags: parseTags(tags.value), note: note.value.trim() });
      fm.editing = false;
      view(fm);
      focusEdit(fm);
    } catch (err) {
      fill(error, icon('error', 16), el('span', null, err && err.message ? err.message : String(err)));
      error.hidden = false;
      saveBtn.disabled = false;
    }
  });
  fill(fm.node, el('div', { class: 'rl-head' }, el('h3', { id: 'trd-labels', class: 'section-title' }, t('rl.title'))), form);
  name.focus();
}
function focusEdit(fm) {
  const btn = fm.node.querySelector('[data-act="edit-labels"]');
  if (btn && fm.node.isConnected) btn.focus();
}
