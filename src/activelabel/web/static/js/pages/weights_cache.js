// @ts-check
/* The weights cache card of the settings page (#891): the choice to keep the pretrained weights the workers download
 * (off by default: every job then downloads and deletes its own), its size, the models whose weights it holds (by
 * name, the id beside), Copy path and the button that clears it, off while a job uses the weights (#4059). */
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { copyText } from '../shell/features.js';
import { fmtBytes, t, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { SHOWN_EVENT } from './settings_sections.js';

/**
 * The models whose weights the cache holds, one line each: the name, and the id beside it.
 * @param {Array<{id: string, name: string}>} models The models.
 * @returns {HTMLElement[]} The lines.
 */
export function modelLines(models) {
  return models.map((m) => el('li', { class: 'cache-row', 'data-model': m.id },
    el('span', { class: 'cache-name' }, m.name),
    m.name !== m.id ? el('code', { class: 'cache-detail' }, m.id) : null));
}

/**
 * The note that a job uses the weights, naming it, or nothing.
 * @param {{job: string, project: string}|null|undefined} busy The job.
 * @returns {string} The note; empty when no job uses them.
 */
export function busyText(busy) {
  if (!busy) return '';
  return t('weights.busy', { job: tr(`job.kind.${busy.job}.running`, tr(`job.kind.${busy.job}`, busy.job)), project: busy.project });
}

/**
 * Draws the state of the cache in the card.
 * @param {Record<string, any>} box The state of the weights cache card: the last state read from the server and the elements of the card.
 * @param {{enabled?: boolean, bytes?: number, offline?: boolean, busy?: {job: string, project: string} | null, models?: {id: string, name: string}[], path?: string}} state The state of the cache the server gave.
 */
function draw(box, state) {
  box.state = state;
  box.toggle.checked = !!state.enabled;
  const known = Number.isFinite(state.bytes);
  box.size.textContent = known ? t('weights.size', { size: fmtBytes(state.bytes || 0) }) : t('weights.size_unknown');
  box.clear.disabled = !state.bytes || !!state.busy;
  box.offline.hidden = !state.offline;
  box.busy.textContent = busyText(state.busy);
  box.busy.hidden = !state.busy;
  fill(box.models, ...modelLines(state.models || []));
  box.path.hidden = !state.path;
  box.path.title = state.path || '';
}

/**
 * Turns the cache on or off; the switch goes back when the server refuses.
 * @param {Record<string, any>} box The state of the weights cache card: the last state read from the server and the elements of the card.
 */
async function change(box) {
  const wanted = box.toggle.checked;
  try {
    draw(box, await api('PUT', '/training/weights-cache', { json: { enabled: wanted } }));
  } catch (err) {
    box.toggle.checked = !wanted;
    toastError(err);
  }
}

/**
 * Asks first, then deletes the cached weights.
 * @param {Record<string, any>} box The state of the weights cache card: the last state read from the server and the elements of the card.
 */
async function clearCache(box) {
  const ok = await confirmDialog({
    title: t('weights.clear_title'),
    text: t('weights.clear_text'),
    confirmLabel: t('weights.clear'),
  });
  if (!ok) return;
  try {
    const after = await api('DELETE', '/training/weights-cache', { json: { confirm: true } });
    draw(box, after);
    toast(t('weights.cleared', { size: fmtBytes(after.freed || 0) }), 'success', 5000);
  } catch (err) {
    toastError(err);
  }
}

/**
 * The card of the weights cache; it reads its state when it is made.
 * @returns {HTMLElement} The card.
 */
export function weightsCacheCard() {
  const box = {
    state: { enabled: false, bytes: 0, offline: false },
    toggle: el('input', { type: 'checkbox', role: 'switch', class: 'switch', id: 'weights-cache-on' }),
    size: el('span', { class: 'muted', role: 'status' }),
    clear: el('button', { type: 'button', class: 'btn danger-outline', id: 'weights-cache-clear', disabled: true }, icon('trash', 16), t('weights.clear')),
    offline: el('p', { class: 'hint', hidden: true }, t('weights.offline')),
    busy: el('p', { class: 'hint', 'data-weights': 'busy', hidden: true }),
    models: el('ul', { class: 'plain cache-list', 'aria-label': t('weights.models') }),
    path: el('button', { type: 'button', class: 'btn small cache-path', 'data-storage-path': '', hidden: true, 'aria-label': t('caches.copy_path_of', { name: t('weights.title') }) }, icon('copy', 14), t('caches.copy_path')),
  };
  box.toggle.addEventListener('change', () => change(box));
  box.clear.addEventListener('click', () => clearCache(box));
  box.path.addEventListener('click', async () => toast(t((await copyText(box.state.path || '')) ? 'caches.copied' : 'features.copy_failed'), 'info', 2500));
  const read = () => api('GET', '/training/weights-cache').then((state) => draw(box, state)).catch(toastError);
  read();
  const card = el('section', { class: 'card feature-card', 'aria-labelledby': 'weights-title' },
    el('div', { class: 'feature-head' }, el('h3', { id: 'weights-title' }, icon('download', 20), t('weights.title'))),
    el('p', { class: 'muted' }, t('weights.help')),
    el('label', { class: 'check', for: 'weights-cache-on' }, box.toggle, t('weights.keep')),
    box.size,
    box.models,
    box.offline,
    box.busy,
    el('div', { class: 'form-actions' }, box.clear, box.path));
  card.addEventListener(SHOWN_EVENT, read);   // the section shown again: a job may have added or used weights
  return card;
}
