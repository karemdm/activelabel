// @ts-check
/* The position of the image in the toolbar under the canvas (#1662): "4 / 20", where the number is a field that takes another one and
   Enter, to jump straight to an image of a long queue. Esc or leaving the field puts the position back. */
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/**
 * Reads a typed position.
 * @param {string} text What was typed ("12", " 3 ").
 * @param {number} total How many images the queue has.
 * @returns {number|null} The place (0 for the first image), or null when it is not a whole number from 1 to `total`.
 */
export function parsePosition(text, total) {
  const value = text.trim();
  if (!/^\d+$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= total ? n - 1 : null;
}

/**
 * A key in the field: Enter goes to the typed image, Esc gives up. The keys stay in the field (the arrows of the page
 * would otherwise change the image while a number is typed).
 * @param {object} s The state.
 * @param {KeyboardEvent} event The key press.
 */
function onKey(s, event) {
  event.stopPropagation();
  if (event.key === 'Escape') {
    s.input.value = s.shown;
    s.input.blur();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const at = parsePosition(s.input.value, s.total);
    if (at === null) { s.input.value = s.shown; s.input.select(); return; }
    s.onGo(at);
    s.input.blur();   // the keys go back to the image
  }
}

/**
 * Makes the position field.
 * @param {{onGo: (at: number) => void}} o `onGo` gets the place (0 for the first image) of a number typed and Enter.
 * @returns {{element: HTMLElement, set: (at: number, total: number) => void}} The field and its update.
 */
export function createPositionField(o) {
  const input = /** @type {HTMLInputElement} */ (el('input', { class: 'annot-pos-input', type: 'text', inputmode: 'numeric', autocomplete: 'off', spellcheck: 'false', 'aria-label': t('annotator.position_go') }));
  const of = el('span', { class: 'annot-pos-total' });
  const s = { input, onGo: o.onGo, total: 0, shown: '' };
  input.addEventListener('keydown', (event) => onKey(s, event));
  input.addEventListener('focus', () => input.select());
  input.addEventListener('blur', () => { input.value = s.shown; });
  const element = el('span', { class: 'annot-float-pos' }, input, of);
  return {
    element,
    set(at, total) {
      s.total = total;
      s.shown = total ? String(at + 1) : '';   // plain digits, as typed (no thousands mark)
      if (input.ownerDocument.activeElement !== input) input.value = s.shown;
      input.size = Math.max(1, String(total).length);
      of.textContent = total ? `/ ${num(total)}` : '';
      element.hidden = !total;
    },
  };
}
