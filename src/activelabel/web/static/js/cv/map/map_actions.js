// @ts-check
/* The actions on a scope of the similarity map (#1291): "Actions" in the summary of a cluster or drawn group and
 * "Group actions" on the scope line of the Curation step open the same menu. Each action is one the gallery runs on
 * a selection, but on every image of the scope (the server reads their ids), not only the ones on the page. */
import { scopeQuery } from './cluster_scope.js';
import { api } from '../../shell/api.js';
import { confirmDialog, menuButton, openModal } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** The longest tag, as the server takes it. */
export const TAG_MAX = 50;

/**
 * @typedef {{projectId: number, onDone: () => void, onCheck: (scope: string, name: string) => void,
 *   task?: () => number|null}} ActionsEnv
 *   The project, what runs after images were excluded (the step reads its counts again), what "Check labels"
 *   does with the scope and its name (it checks only the images of the scope, #1339) and the task whose map is
 *   shown (the actions then act only on its images, #1293).
 * @typedef {{scope: string, n: number, name: string, label: string, ids?: string[], after?: () => void, icon?: boolean}} ActionsOf
 *   The scope (a cluster, the images without one or a drawn group), its images, its name and the text of the button;
 *   for a selection made on the map (#1406) `ids` are its images (the actions then act on them, "Check labels" is not
 *   offered) and `after` runs once they are excluded; with `icon` the button is the ⋯ icon (`label` is its name).
 */

/**
 * The maker of the "Actions" buttons of a step.
 * @param {ActionsEnv} env What the actions need.
 * @returns {(o: ActionsOf) => HTMLElement} A button with its menu, for one scope.
 */
export function scopeActions(env) {
  return (o) => menuButton('more', o.label, () => actionItems(env, o), 'scope-actions',
    { text: o.icon ? '' : o.label, head: () => tn('scopeact.head', o.n, { name: o.name }) });
}

/**
 * The items of the menu; with no image in the scope, each one says so instead of running.
 * @param {ActionsEnv} env What the actions need.
 * @param {ActionsOf} o The scope.
 * @returns {object[]} The items, as `menuButton` takes them.
 */
export function actionItems(env, o) {
  const empty = o.n ? null : t('scopeact.empty');
  const item = (label, onclick) => ({ label, onclick, disabled: !!empty, reason: empty });
  return [
    item(t('scopeact.tag'), () => askTag(env, o)),
    item(t('scopeact.exclude'), () => askExclude(env, o)),
    ...(o.ids ? [] : [{ separator: true }, item(t('scopeact.check'), () => env.onCheck(o.scope, o.name))]),
  ];
}

/**
 * The body of a request on a scope.
 * @param {string} scope The scope.
 * @param {number|null} [task] The task whose images count (#1293); none: every image.
 * @param {string[]} [ids] The images of a selection made on the map (#1406); then they are the scope.
 * @returns {{group?: number|null, drawn?: string, task?: number, ids?: string[]}} The cluster or the drawn group (or
 *   the selection), and the task.
 */
export function scopeBody(scope, task = null, ids = undefined) {
  const q = scopeQuery(scope);
  const body = ids ? { ids } : { group: q.group, drawn: q.drawn || '' };
  return task == null ? body : { ...body, task };
}

/** The task of the actions (null: every image). */
const taskOf = (env) => (env.task ? env.task() : null);

/** Asks for the tag, then adds it to every image of the scope. */
async function askTag(env, o) {
  const tag = await tagDialog(o);
  if (!tag) return;
  try {
    const r = await api('POST', `/projects/${env.projectId}/curation/scope/tag`, { json: { ...scopeBody(o.scope, taskOf(env), o.ids), tag } });
    toast(tn('scopeact.tagged', r.total, { tag }), 'success', 5000);
  } catch (err) { toastError(err); }
}

/** Confirms with the count of the whole scope, then excludes its images. */
async function askExclude(env, o) {
  const ok = await confirmDialog({
    title: tn('scopeact.exclude_title', o.n), text: o.ids ? tn('scopeact.exclude_text_sel', o.n) : t('scopeact.exclude_text', { name: o.name }), confirmLabel: tn('scopeact.exclude_confirm', o.n),
  });
  if (!ok) return;
  try {
    const r = await api('POST', `/projects/${env.projectId}/curation/scope/exclude`, { json: scopeBody(o.scope, taskOf(env), o.ids) });
    toast(tn('cur.excluded_n', r.changed), 'success', 8000);
    o.after?.();
    env.onDone();
  } catch (err) { toastError(err); }
}

/**
 * The dialog that asks for a tag.
 * @param {ActionsOf} o The scope.
 * @returns {Promise<string>} The tag typed, or '' when cancelled.
 */
export function tagDialog(o) {
  return new Promise((resolve) => {
    const input = /** @type {HTMLInputElement} */ (el('input', { type: 'text', id: 'scope-tag', maxlength: String(TAG_MAX), autocomplete: 'off', required: true }));
    const title = o.ids ? t('scopeact.tag_title_sel') : t('scopeact.tag_title', { name: o.name });
    const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog', 'aria-label': title },
      el('form', { method: 'dialog', class: 'dialog-body' },
        el('h2', null, title),
        el('p', null, tn(o.ids ? 'scopeact.tag_text_sel' : 'scopeact.tag_text', o.n)),
        el('div', { class: 'field' }, el('label', { for: 'scope-tag' }, t('scopeact.tag_label')), input),
        el('div', { class: 'form-actions' },
          el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel')),
          el('button', { type: 'submit', value: 'ok', class: 'btn primary' }, t('scopeact.tag_apply'))))));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(dlg.returnValue === 'ok' ? input.value.trim() : ''); });
    document.body.appendChild(dlg);
    openModal(dlg);
    input.focus();
  });
}
