// @ts-check
/* The color of a class (#1391, #1503): the one it was given in the project settings (a slot of the palette of 12 or a
 * custom #rrggbb, kept in the project's `class_colors`), else the palette slot its name says ("red", "verde", #3592),
 * else the palette color of its place in the list, the same on every screen; and the small popover that picks one
 * (the 12 slots and a custom color). */
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { openInView } from '../../shell/in_view.js';

/** The palette has this many colors (--cat-1..12); the next class repeats the first one with a round chip. */
const PALETTE = 12;
const HEX = /^#[0-9a-f]{6}$/i;
const NEUTRAL = 'var(--cls-none)';   // a class the project does not list

/** The palette slot nearest each color word (en, pt; accents and case ignored): a class named after a color shows it (#3592). */
const NAMED_SLOTS = {
  blue: 1, azul: 1, navy: 1,
  orange: 2, laranja: 2,
  teal: 3, turquoise: 3, turquesa: 3,
  yellow: 4, amarelo: 4, amber: 4, gold: 4, dourado: 4,
  pink: 5, rosa: 5,
  green: 6, verde: 6,
  purple: 7, violet: 7, roxo: 7, violeta: 7, lilac: 7, lilas: 7,
  red: 8, vermelho: 8,
  cyan: 9, ciano: 9,
  brown: 10, marrom: 10, castanho: 10,
  magenta: 11,
  olive: 12, lime: 12, oliva: 12, lima: 12,
};

/** The default slot of each class of a list, worked out once per list. @type {WeakMap<string[], Map<string, {slot: number, dashed: boolean}>>} */
const DEFAULTS = new WeakMap();

/**
 * The palette slot a class name says, if it is a color word.
 * @param {string} name The class.
 * @returns {number} The slot (1 to 12), or 0 when the name is not a color.
 */
function namedSlot(name) {
  const word = String(name).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return Object.hasOwn(NAMED_SLOTS, word) ? NAMED_SLOTS[word] : 0;
}

/**
 * The slot each class of a list shows when it was given none (#3592): a class named after a color takes that color
 * (the first one only, when two names say the same color); the other classes take, in order, the first slot nobody
 * took, as Continuous Learning gives the next class the first palette color not used, then the palette in turn
 * (dashed). Without a color name this is the slot of the place in the list, as before.
 * @param {string[]} classes The classes in order.
 * @returns {Map<string, {slot: number, dashed: boolean}>} The slot of each class.
 */
function defaultSlots(classes) {
  const kept = DEFAULTS.get(classes);
  if (kept) return kept;
  const out = new Map();
  const taken = new Set();
  for (const name of classes) {
    const slot = namedSlot(name);
    if (slot && !taken.has(slot)) { out.set(name, { slot, dashed: false }); taken.add(slot); }
  }
  const free = Array.from({ length: PALETTE }, (_, i) => i + 1).filter((n) => !taken.has(n));
  let next = 0;
  classes.forEach((name, index) => {
    if (out.has(name)) return;
    if (next < free.length) out.set(name, { slot: free[next++], dashed: false });
    else out.set(name, { slot: (index % PALETTE) + 1, dashed: true });
  });
  DEFAULTS.set(classes, out);
  return out;
}

/**
 * The CSS color of a class on every screen (#1503): the one it was given in the settings, else the slot of
 * :func:`defaultSlots` (the color its name says, else the palette color of its place in the class list).
 * @param {{classes?: string[], class_colors?: Record<string, string>} | null | undefined} project The project (its
 *   class list and `class_colors`; both may be missing).
 * @param {string} name The class.
 * @param {boolean} [dark] The variant for a dark ground (the annotation canvas and the shapes over a photo), in both themes.
 * @returns {{color: string, dashed: boolean}} A CSS color; `dashed` only for a class past the 12 slots that has no
 *   color of its own, so two classes never look identical in a legend. A class not in the list is neutral.
 */
export function classColour(project, name, dark = false) {
  const own = ((project && project.class_colors) || {})[name];
  if (own && HEX.test(own)) return { color: own, dashed: false };
  const slot = own && /^cat-(\d+)$/.exec(own);
  if (slot && +slot[1] >= 1 && +slot[1] <= PALETTE) return { color: `var(--cat-${slot[1]}${dark ? '-dark' : ''})`, dashed: false };
  const found = defaultSlots((project && project.classes) || []).get(name);
  if (!found) return { color: NEUTRAL, dashed: false };
  return { color: `var(--cat-${found.slot}${dark ? '-dark' : ''})`, dashed: found.dashed };
}

/**
 * Every class with the color it shows now, as a value to store: reordering then keeps each color.
 * @param {string[]} classes The classes in order.
 * @param {Record<string, string>} colors The colors already chosen.
 * @returns {Record<string, string>} A color for every class (its palette slot when it had none).
 */
export function materialised(classes, colors) {
  const slots = defaultSlots(classes);
  return Object.fromEntries(classes.map((name) => [name, (colors || {})[name] || `cat-${slots.get(name)?.slot || 1}`]));
}

/**
 * The button of the color square (22 px) that opens the palette of 12 and a custom color.
 * @param {object} o
 * @param {string} o.name The class, for the accessible name.
 * @param {{color: string, dashed: boolean}} o.current The color shown now.
 * @param {string | undefined} o.value The stored color of the class ('' when it has none).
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
