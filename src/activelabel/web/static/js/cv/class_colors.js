// @ts-check
/* The colour of a class in the project settings (#1391): the one it was given (a slot of the palette of 12 or a custom
 * #rrggbb, kept in the project's `class_colors`) or the palette colour of its place in the list; and the small
 * popover that picks one (the 12 slots and a custom colour). */
import { PALETTE, classColor } from './class_picker.js';
import { el } from '../shell/dom.js';
import { t } from '../shell/i18n.js';

const HEX = /^#[0-9a-f]{6}$/i;

/**
 * The CSS colour of a class.
 * @param {Record<string, string>} colors The project's `class_colors` (may be empty or missing).
 * @param {string} name The class.
 * @param {number} index Its place in the project's class list.
 * @returns {{color: string, dashed: boolean}} A CSS colour; `dashed` only for a class from the 13th on that has no colour of its own.
 */
export function colorOfClass(colors, name, index) {
  const own = (colors || {})[name];
  if (own && HEX.test(own)) return { color: own, dashed: false };
  const slot = own && /^cat-(\d+)$/.exec(own);
  if (slot && +slot[1] >= 1 && +slot[1] <= PALETTE) return { color: `var(--cat-${slot[1]})`, dashed: false };
  return classColor(index);
}

/**
 * Every class with the colour it shows now, as a value to store: reordering then keeps each colour.
 * @param {string[]} classes The classes in order.
 * @param {Record<string, string>} colors The colours already chosen.
 * @returns {Record<string, string>} A colour for every class (its palette slot when it had none).
 */
export function materialised(classes, colors) {
  return Object.fromEntries(classes.map((name, i) => [name, (colors || {})[name] || `cat-${(i % PALETTE) + 1}`]));
}

/**
 * The button of the colour square (22 px) that opens the palette of 12 and a custom colour.
 * @param {object} o
 * @param {string} o.name The class, for the accessible name.
 * @param {{color: string, dashed: boolean}} o.current The colour shown now.
 * @param {string | undefined} o.value The stored colour of the class ('' when it has none).
 * @param {(value: string) => void} o.onPick Called with `cat-N` or `#rrggbb`.
 * @returns {HTMLElement} The button with its popover.
 */
export function colorPicker({ name, current, value, onPick }) {
  const square = el('button', {
    type: 'button', class: `ps-swatch${current.dashed ? ' is-dashed' : ''}`, style: `--c:${current.color}`, 'aria-haspopup': 'true', 'aria-expanded': 'false',
    'aria-label': t('ps.color_of', { name }), title: t('ps.color_of', { name }),
  });
  const pop = el('div', { class: 'ps-palette', role: 'group', 'aria-label': t('ps.palette'), hidden: true });
  const wrap = el('span', { class: 'ps-color' }, square, pop);
  const close = () => { pop.hidden = true; square.setAttribute('aria-expanded', 'false'); document.removeEventListener('pointerdown', outside, true); };
  const outside = (e) => { if (!wrap.contains(e.target)) close(); };
  const pick = (v) => { close(); square.focus(); onPick(v); };
  for (let n = 1; n <= PALETTE; n += 1) {
    const id = `cat-${n}`;
    pop.append(el('button', { type: 'button', class: 'ps-swatch', style: `--c:var(--cat-${n})`, 'aria-label': t('ps.color_n', { n }), 'aria-pressed': String(value === id), onclick: () => pick(id) }));
  }
  const custom = el('input', { type: 'color', class: 'ps-custom', 'aria-label': t('ps.custom_color'), title: t('ps.custom_color') });
  if (HEX.test(value || '')) /** @type {HTMLInputElement} */ (custom).value = /** @type {string} */ (value);
  custom.addEventListener('change', () => pick(/** @type {HTMLInputElement} */ (custom).value.toLowerCase()));
  pop.append(custom);
  wrap.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { e.stopPropagation(); close(); square.focus(); } });
  square.addEventListener('click', () => {
    if (!pop.hidden) { close(); return; }
    pop.hidden = false;
    square.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    /** @type {HTMLElement} */ (pop.querySelector('button')).focus();
  });
  return wrap;
}
