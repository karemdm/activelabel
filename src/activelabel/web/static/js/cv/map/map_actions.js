// @ts-check
/* The actions on a scope of the similarity map (#1291): "Actions" in the bar of Curation (#3974), the one menu of a
 * cluster, a drawn group or the images selected (#2998). Each action is one the
 * gallery runs on a selection, but on every image of the scope (the server reads their ids), not only the ones on
 * the page. */
import { scopeQuery } from './cluster_scope.js';
import { PREVIEW, askExclusion, excludeIds, excludeWithUndo } from '../images/bulk_exclude.js';
import { api } from '../../shell/api.js';
import { menuButton, openModal } from '../../shell/dialogs.js';
import { el } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** The longest tag, as the server takes it. */
const TAG_MAX = 50;

/**
 * @typedef {{projectId: number, onDone: () => void, onCheck: (scope: string, name: string) => void,
 *   task?: () => number|null}} ActionsEnv
 *   The project, what runs after images were excluded (the step reads its counts again), what "Check labels"
 *   does with the scope and its name (it checks only the images of the scope, #1339) and the task whose map is
 *   shown (the actions then act only on its images, #1293).
 * @typedef {{scope: string, n: number, name: string, label: string, ids?: string[], after?: () => void,
 *   save?: () => void, saveCheck?: () => void, head?: () => string, open?: () => void}} ActionsOf
 *   The scope (a cluster, the images without one or a drawn group), its images, its name and the text of the button;
 *   for a selection (#1406) `ids` are its images (the actions then act on them; `saveCheck` saves them as a group and
 *   checks its labels in one click, #3962) and `after` runs once they are excluded; `save` keeps a selection drawn on the map as a group;
 *   `head` is the title of the menu when the images were not picked on the map (#4115); `open` shows the images in
 *   the Images step (#3977).
 */

/**
 * The maker of the "Actions" buttons of a step.
 * @param {ActionsEnv} env What the actions need.
 * @param {boolean} [withExclude] Whether the menu offers Exclude (not when the bar has its own button, #3974).
 * @returns {(o: ActionsOf) => HTMLElement} A button with its menu, for one scope.
 */
export function scopeActions(env, withExclude = true) {
  return (o) => menuButton('more', o.label, () => actionItems(env, o, withExclude), 'scope-actions',
    { text: `${o.label} ▾`, head: o.head || (() => tn('scopeact.head', o.n, { name: o.name })) });
}

/**
 * The items of the menu; with no image in the scope, each one says so instead of running.
 * @param {ActionsEnv} env What the actions need.
 * @param {ActionsOf} o The scope.
 * @param {boolean} [withExclude] Whether Exclude is one of them.
 * @returns {object[]} The items, as `menuButton` takes them.
 */
export function actionItems(env, o, withExclude = true) {
  const empty = o.n ? null : t('scopeact.empty');
  const item = (label, onclick) => ({ label, onclick, disabled: !!empty, reason: empty });
  return [
    o.save ? item(t('sel.save'), o.save) : null,
    o.open ? item(t('sel.open_images'), o.open) : null,
    item(t('scopeact.tag'), () => askTag(env, o)),
    item(t('scopeact.untag'), () => askTag(env, o, true)),
    withExclude ? item(t('scopeact.exclude', { name: o.name }), () => excludeScope(env, o)) : null,
    { separator: true },
    o.ids ? checkSelection(o, empty) : item(t('scopeact.check'), () => env.onCheck(o.scope, o.name)),
  ].filter(Boolean);
}

/**
 * "Check the labels" of a selection (#3962): the labels are checked on a group, so the item saves the selection as
 * one and checks it in the same click; without a way to save it, it says why it waits.
 * @param {ActionsOf} o The selection.
 * @param {string|null} empty Why nothing can run (no image), or null.
 * @returns {object} The item, as `menuButton` takes it.
 */
function checkSelection(o, empty) {
  if (o.saveCheck && !empty) return { label: t('scopeact.save_check'), onclick: o.saveCheck };
  return { label: t('scopeact.check'), onclick: () => {}, disabled: true, reason: empty || t('scopeact.check_save') };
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

/**
 * Asks for the tag, then adds it to every image of the scope (or takes it off them); also "Create tag" of a drawn
 * group (#3989).
 * @param {{projectId: number, task?: () => number|null}} env The project and the task whose images count.
 * @param {ActionsOf} o The scope.
 * @param {boolean} [remove] Take the tag off instead of adding it.
 */
export async function askTag(env, o, remove = false) {
  const tag = await tagDialog(o, remove);
  if (!tag) return;
  try {
    const r = await api('POST', `/projects/${env.projectId}/curation/scope/${remove ? 'untag' : 'tag'}`, { json: { ...scopeBody(o.scope, taskOf(env), o.ids), tag } });
    if (!remove) toast(tn('scopeact.tagged', r.total, { tag }), 'success', 5000);
    else toast(r.changed ? tn('scopeact.untagged', r.changed, { tag }) : t('scopeact.untagged_none', { tag }), r.changed ? 'success' : 'info', 5000);
  } catch (err) { toastError(err); }
}

/**
 * The active images of a scope as the confirmation shows them: how many, and the first ones.
 * @param {ActionsEnv} env What the actions need.
 * @param {ActionsOf} o The scope (a cluster or a drawn group).
 * @returns {Promise<{n: number, ids: string[]}>} The count and the first `PREVIEW` ids.
 */
async function scopePreview(env, o) {
  const body = scopeBody(o.scope, taskOf(env));
  const params = new URLSearchParams({ status: 'active', limit: String(PREVIEW) });
  for (const [k, v] of Object.entries(body)) if (v != null && v !== '') params.set(k, String(v));
  const data = await api('GET', `/projects/${env.projectId}/images?${params}`);
  return { n: data.total || 0, ids: (data.items || []).map((x) => x.id) };
}

/**
 * Confirms with the count and a preview of the scope, then excludes its images, with an undo (#1735); a cluster or a
 * drawn group is excluded by the server with its name as the reason (#1742).
 * @param {ActionsEnv} env What the actions need.
 * @param {ActionsOf} o The scope.
 * @returns {Promise<void>}
 */
export async function excludeScope(env, o) {
  const done = () => { o.after?.(); env.onDone(); };
  if (o.ids) { await excludeIds({ projectId: env.projectId, ids: o.ids, reason: 'manual', done, text: 'cur.excluded_n' }); return; }
  let shown;
  try { shown = await scopePreview(env, o); } catch (err) { toastError(err); return; }
  const kinds = [{ key: 'scope', label: o.name, ...shown }];
  if (!(await askExclusion({ projectId: env.projectId, title: tn('scopeact.exclude_title', shown.n), kinds }))) return;
  await excludeWithUndo({
    projectId: env.projectId, done, text: 'cur.excluded_n',
    send: () => api('POST', `/projects/${env.projectId}/curation/scope/exclude`, { json: { ...scopeBody(o.scope, taskOf(env)), name: o.name } }),   // the name is the reason shown in the Excluded tab (#1742)
  });
}

/**
 * The dialog that asks for a tag.
 * @param {ActionsOf} o The scope.
 * @param {boolean} [remove] The tag is to be taken off the images, not applied.
 * @returns {Promise<string>} The tag typed, or '' when canceled.
 */
export function tagDialog(o, remove = false) {
  const key = remove ? 'untag' : 'tag';
  return new Promise((resolve) => {
    const input = /** @type {HTMLInputElement} */ (el('input', { type: 'text', id: 'scope-tag', maxlength: String(TAG_MAX), autocomplete: 'off', required: true }));
    const title = o.ids ? t(`scopeact.${key}_title_sel`) : t(`scopeact.${key}_title`, { name: o.name });
    const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog', 'aria-label': title },
      el('form', { method: 'dialog', class: 'dialog-body' },
        el('h2', null, title),
        el('p', null, tn(o.ids ? `scopeact.${key}_text_sel` : `scopeact.${key}_text`, o.n)),
        el('div', { class: 'field' }, el('label', { for: 'scope-tag' }, t('scopeact.tag_label')), input),
        remove ? null : el('p', { class: 'hint' }, t('scopeact.tag_where')),
        el('div', { class: 'form-actions' },
          el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel')),
          el('button', { type: 'submit', value: 'ok', class: 'btn primary' }, t(`scopeact.${key}_apply`))))));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(dlg.returnValue === 'ok' ? input.value.trim() : ''); });
    document.body.appendChild(dlg);
    openModal(dlg);
    input.focus();
  });
}
