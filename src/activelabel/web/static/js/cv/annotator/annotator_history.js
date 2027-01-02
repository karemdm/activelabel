// @ts-check
/* The history of the labels of the image on screen in the Info tab of the annotator (#4245), as the Label workspace of
 * Continuous Learning (components/label/label-history.js and label-info.js): when each label was made and how, the
 * classes the image had before, the classes of the suggestions a person rejected (each with Forget, so a later
 * suggestion may offer it again) and when the image was checked. It reads the `history` the labels API gives
 * (labels/history.py); an image without one, as every image of a project made before, shows none of it. */
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { fmtDateTime, num, t } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';
import { classColour } from '../common/class_colors.js';

/**
 * When a label was made, by whom and how.
 * @typedef {{at: string, by?: string, via?: string}} Stamp
 */

/**
 * A class the image had before: its origin, when it was set and how, and who replaced it, when and how.
 * @typedef {{class: string, source?: string, at?: string, via?: string, replaced_at: string, replaced_by?: string,
 *   replaced_via?: string}} Lost
 */

/**
 * A rejection: the class, when, how many suggestions, the model that made them and when it was forgotten.
 * @typedef {{class: string, at?: string|null, count?: number, model?: string|null, forgotten_at?: string}} Rejection
 */

/**
 * The history of one image, as the API gives it (each part only when there is something).
 * @typedef {{stamps?: Array<Stamp|null>, history?: Lost[], rejected?: Rejection[], live?: Rejection[],
 *   checked_at?: string}} Told
 */

/** The ways a change can be made that have a text (`annotator.via_<via>`). */
const VIAS = ['accept', 'correct', 'batch', 'undo', 'import', 'interpolate', 'follow'];

/**
 * Says how a change was made.
 * @param {string|null|undefined} via The `via` of the change.
 * @returns {string} The words ("suggestion accepted", "in a batch"…); "by a person" when not known.
 */
export function viaText(via) {
  return t(`annotator.via_${via && VIAS.includes(via) ? via : 'unknown'}`);
}

/**
 * The stamp of the class of a classification image: the stamp of its label of that class.
 * @param {{labels: Array<{label: string, score?: number|null}>, history?: Told|null}|null|undefined} data The labels
 *   of the image and their history, as the session keeps them.
 * @param {string|null|undefined} cls The class shown.
 * @returns {Stamp|null} The stamp, or null (no class, a label with none, or labels not saved yet).
 */
export function classStamp(data, cls) {
  if (!data || !cls) return null;
  const at = data.labels.findIndex((label) => label.label === cls && label.score == null);
  return at >= 0 ? (data.history?.stamps?.[at] ?? null) : null;
}

/**
 * The newest stamp of the labels of an image (the "Last change" of an image with shapes).
 * @param {Told|null|undefined} told The history.
 * @returns {Stamp|null} The stamp, or null when no label has one.
 */
export function latestStamp(told) {
  /** @type {Stamp|null} */
  let newest = null;
  for (const stamp of told?.stamps ?? []) if (stamp && (!newest || stamp.at > newest.at)) newest = stamp;
  return newest;
}

/**
 * The class that replaced one in the history: the next class it had, or the class it has now, set at the same moment.
 * @param {Lost[]} items The history, oldest first.
 * @param {number} index The place of the item.
 * @param {Stamp|null} current The stamp of the class the image has now.
 * @param {string|null} cls The class the image has now.
 * @returns {string|null} The class, or null when nothing replaced it.
 */
function replacedBy(items, index, current, cls) {
  const item = items[index];
  const next = items[index + 1];
  if (next) return next.at === item.replaced_at ? next.class : null;
  return current && current.at === item.replaced_at ? cls : null;
}

/**
 * The lines of the history of a label (port of `historyLines`, Continuous Learning): each class replaced, by what,
 * when and how, each rejection and each rejection forgotten, newest first.
 * @param {Told|null|undefined} told The history of the image.
 * @param {string|null} cls The class the image has now (null for none or an image with shapes).
 * @param {Stamp|null} current The stamp of that class.
 * @returns {string[]} The lines; empty when nothing changed.
 */
export function historyLines(told, cls, current) {
  const none = t('annotator.history_none');
  const items = told?.history ?? [];
  /** @type {Array<{at: string, text: string}>} */
  const dated = items.map((item, index) => ({
    at: item.replaced_at,
    text: t('annotator.history_item', { from: item.class, to: replacedBy(items, index, current, cls) ?? none, when: fmtDateTime(item.replaced_at), how: viaText(item.replaced_via) }),
  }));
  for (const item of told?.rejected ?? []) {
    if (item.at) dated.push({ at: item.at, text: t('annotator.history_rejected', { name: item.class, when: fmtDateTime(item.at) }) });
    if (item.forgotten_at) dated.push({ at: item.forgotten_at, text: t('annotator.history_forgot', { name: item.class, when: fmtDateTime(item.forgotten_at) }) });
  }
  return dated.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).map((line) => line.text).reverse();
}

/**
 * The line of one rejected class, with Forget.
 * @param {Rejection} item The rejection.
 * @param {{classes?: string[], class_colors?: Record<string, string>}} project The classes and their colors.
 * @param {(name: string) => void} onForget What Forget does.
 * @returns {HTMLElement} The line.
 */
function rejectedRow(item, project, onForget) {
  const count = item.count ?? 1;
  const name = count > 1 ? t('annotator.rejected_count', { name: item.class, n: num(count) }) : item.class;
  const when = [item.model, item.at ? fmtDateTime(item.at) : null].filter(Boolean).join(' · ');
  const swatch = el('span', { class: 'picker-chip', style: `--c: ${classColour(project, item.class).color}`, 'aria-hidden': 'true' });
  return el('li', { class: 'annot-rejected-row' },
    el('span', { class: 'annot-rejected-class' }, swatch, el('span', { translate: 'no' }, name)),
    el('span', { class: 'annot-rejected-when' }, when),
    el('button', { type: 'button', class: 'btn small annot-forget', 'data-class': item.class, 'aria-label': t('annotator.rejected_forget_label', { name: item.class }), title: t('annotator.rejected_forget_title'), onclick: () => onForget(item.class) }, t('annotator.rejected_forget')));
}

/**
 * The sections of the Info tab under its rows: Rejected (with Forget) and History, each only when there is something.
 * @param {Told|null|undefined} told The history of the image.
 * @param {{cls: string|null, current: Stamp|null, project: {classes?: string[], class_colors?: Record<string, string>},
 *   onForget: (name: string) => void}} o The class of the image now and its stamp, the project, what Forget does.
 * @returns {HTMLElement[]} The sections.
 */
export function historySections(told, o) {
  const parts = [];
  const live = told?.live ?? [];
  if (live.length) {
    parts.push(el('section', { class: 'annot-rejected' },
      el('h3', { class: 'annot-info-title', tabindex: '-1' }, t('annotator.rejected_title')),
      el('ul', { class: 'annot-rejected-list' }, ...live.map((item) => rejectedRow(item, o.project, o.onForget)))));
  }
  const lines = historyLines(told, o.cls, o.current);
  if (lines.length) {
    parts.push(el('section', { class: 'annot-history' },
      el('h3', { class: 'annot-info-title' }, t('annotator.history_title')),
      el('ol', { class: 'annot-history-list' }, ...lines.map((line) => el('li', {}, line)))));
  }
  return parts;
}

/**
 * Forget pressed: takes back the rejections of a class on an image.
 * @param {number|string} projectId The project.
 * @param {string} imageId The image.
 * @param {string} name The class.
 * @param {typeof api} [call] How the API is called (a stand-in in tests).
 * @returns {Promise<{forgotten: boolean, history: Told|null}>} Whether one was taken back, and the history now.
 */
export function forgetRejection(projectId, imageId, name, call = api) {
  return call('POST', `/projects/${projectId}/images/${encodeURIComponent(imageId)}/rejected/forget`, { json: { label: name } });
}

/**
 * Forget pressed in the Info tab: takes the rejection back, keeps the new history of the image, draws the tab again,
 * says it and puts the focus on the next Forget (else on the panel).
 * @param {any} a The state of the screen (its project, session, panel and line for screen readers).
 * @param {{id: string}|null} item The image on screen.
 * @param {string} name The class.
 * @param {() => void} redraw Draws the Info tab again.
 * @param {typeof api} [call] How the API is called (a stand-in in tests).
 * @returns {Promise<void>} Once done (an error is shown as a toast).
 */
export async function forgetShown(a, item, name, redraw, call = api) {
  if (!item) return;
  try {
    const answer = await forgetRejection(a.project.id, item.id, name, call);
    const data = a.session.cached(item.id);
    if (data) data.history = answer.history;
    redraw();
    a.announce.textContent = t('annotator.rejected_forgotten');
    /** @type {HTMLElement|null} */ (a.panel?.element.querySelector('.annot-forget, .annot-info-title') ?? null)?.focus();
  } catch (err) {
    toastError(err);
  }
}
