// @ts-check
/* The weights cache card of the settings page (#891): the choice to keep the pretrained weights the workers download
 * (off by default: every job then downloads and deletes its own), its size and the button that clears it. */
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, icon } from '../shell/dom.js';
import { fmtBytes, t } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';

/**
 * Draws the state of the cache in the card.
 * @param {Record<string, any>} box The state of the weights cache card: the last state read from the server and the elements of the card.
 * @param {{enabled?: boolean, bytes?: number, offline?: boolean}} state The state of the cache the server gave.
 */
function draw(box, state) {
  box.state = state;
  box.toggle.checked = !!state.enabled;
  const known = Number.isFinite(state.bytes);
  box.size.textContent = known ? t('weights.size', { size: fmtBytes(state.bytes || 0) }) : t('weights.size_unknown');
  box.clear.disabled = !state.bytes;
  box.offline.hidden = !state.offline;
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
    text: t('weights.clear_text', { size: fmtBytes(box.state.bytes || 0) }),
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
  };
  box.toggle.addEventListener('change', () => change(box));
  box.clear.addEventListener('click', () => clearCache(box));
  api('GET', '/training/weights-cache').then((state) => draw(box, state)).catch(toastError);
  return el('section', { class: 'card feature-card', 'aria-labelledby': 'weights-title' },
    el('div', { class: 'feature-head' }, el('h3', { id: 'weights-title' }, icon('download', 20), t('weights.title'))),
    el('p', { class: 'muted' }, t('weights.help')),
    el('label', { class: 'check', for: 'weights-cache-on' }, box.toggle, t('weights.keep')),
    box.size,
    box.offline,
    el('div', { class: 'form-actions' }, box.clear));
}
