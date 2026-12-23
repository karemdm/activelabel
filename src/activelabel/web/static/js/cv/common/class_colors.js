// @ts-check
/* The colour of a class (#1391, #1503): the one it was given in the project settings (a slot of the palette of 12 or a
 * custom #rrggbb, kept in the project's `class_colors`) or the palette colour of its place in the list, the same on
 * every screen; and the small popover that picks one (the 12 slots and a custom colour). */
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { openInView } from '../../shell/in_view.js';

/** The palette has this many colours (--cat-1..12); the next class repeats the first one with a round chip. */
export const PALETTE = 12;
const HEX = /^#[0-9a-f]{6}$/i;
const NEUTRAL = 'var(--cls-none)';   // a class the project does not list

/**
 * The CSS colour of a class on every screen (#1503): the one it was given in the settings, else the palette colour of
 * its place in the class list.
 * @param {{classes?: string[], class_colors?: Record<string, string>} | null | undefined} project The project (its
 *   class list and `class_colors`; both may be missing).
 * @param {string} name The class.
 * @param {boolean} [dark] The variant for a dark ground (the annotation canvas and the shapes over a photo), in both themes.
 * @returns {{color: string, dashed: boolean}} A CSS colour; `dashed` only for a class from the 13th on that has no
 *   colour of its own, so two classes never look identical in a legend. A class not in the list is neutral.
 */
export function classColour(project, name, dark = false) {
  const own = ((project && project.class_colors) || {})[name];
  if (own && HEX.test(own)) return { color: own, dashed: false };
  const slot = own && /^cat-(\d+)$/.exec(own);
  if (slot && +slot[1] >= 1 && +slot[1] <= PALETTE) return { color: `var(--cat-${slot[1]}${dark ? '-dark' : ''})`, dashed: false };
  const index = ((project && project.classes) || []).indexOf(name);
  if (index < 0) return { color: NEUTRAL, dashed: false };
  return { color: `var(--cat-${(index % PALETTE) + 1}${dark ? '-dark' : ''})`, dashed: index >= PALETTE };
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
    openInView(pop, /** @type {HTMLElement} */ (pop.querySelector('button')));   // inside the window, the page stays (#2245)
  });
  return wrap;
}
