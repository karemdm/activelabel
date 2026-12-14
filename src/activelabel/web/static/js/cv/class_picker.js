// @ts-check
/* The class picker of the annotator (#1417): a search box on top, the classes used last (when the project has more than
 * nine) and the list of classes, each row with its number key 1 to 9, its colour chip, its name and its count. Typing
 * filters by name (accents and case ignored, names that start with the text first); the arrows move through the
 * matches, Enter picks, Esc clears the text and, with nothing typed, calls `onEscape`. The list is a `listbox` driven
 * from the search box (`aria-activedescendant`), so a screen reader hears how many classes match. The number keys
 * themselves are shortcuts of the annotator (shell/hotkeys.js `digitBindings` calling `pickByNumber`): while the search
 * box has the focus the digits are typed. */
import { el, fill } from '../shell/dom.js';
import { t, tn, num } from '../shell/i18n.js';
import { fold } from '../shell/search.js';

/** How many classes have a number key (1 to 9). */
export const KEYED = 9;
/** How many recent classes the picker shows. */
export const RECENT_MAX = 3;
/** The palette has this many colours; the next class repeats the first one with a dashed chip. */
export const PALETTE = 12;

const RECENT_KEY = 'al-recent-classes:';

let counter = 0;

/**
 * The colour of a class, by its place in the project.
 * @param {number} index The place of the class (0 for the first).
 * @param {boolean} [dark] The variant for a dark ground (the annotation canvas), in both themes.
 * @returns {{color: string, dashed: boolean}} A CSS colour (`var(--cat-N)`), and whether the chip is dashed (from the
 *   13th class on, so two classes are never identical in a legend).
 */
export function classColor(index, dark = false) {
  return { color: `var(--cat-${(index % PALETTE) + 1}${dark ? '-dark' : ''})`, dashed: index >= PALETTE };
}

/**
 * The classes used last in a project, kept in the browser.
 * @param {string} key What tells the project apart (its id).
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 * @returns {string[]} Class names, newest first (empty when nothing is saved or the saved text is not usable).
 */
export function readRecent(key, storage = localStorage) {
  try {
    const saved = JSON.parse(storage.getItem(RECENT_KEY + key) || '[]');
    return Array.isArray(saved) ? saved.filter((n) => typeof n === 'string').slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

/**
 * Puts a class first among the ones used last.
 * @param {string} key What tells the project apart (its id).
 * @param {string} name The class used.
 * @param {Storage} [storage] Where it is kept (default: localStorage).
 * @returns {string[]} The new list, at most RECENT_MAX names.
 */
export function rememberClass(key, name, storage = localStorage) {
  const next = [name, ...readRecent(key, storage).filter((n) => n !== name)].slice(0, RECENT_MAX);
  storage.setItem(RECENT_KEY + key, JSON.stringify(next));
  return next;
}

/**
 * The classes that match what was typed.
 * @param {string[]} classes The names, in project order.
 * @param {string} query What was typed.
 * @returns {string[]} The names that have the text in them; the ones that start with it first, each group in project
 *   order. With nothing typed, all of them.
 */
export function filterClasses(classes, query) {
  const q = fold(query);
  if (!q) return [...classes];
  const found = classes.filter((name) => fold(name).includes(q));
  return [...found.filter((n) => fold(n).startsWith(q)), ...found.filter((n) => !fold(n).startsWith(q))];
}

/**
 * Makes a picker.
 * @param {object} o How it works.
 * @param {string[]} o.classes The class names, in project order (the first nine have the keys 1 to 9).
 * @param {Record<string, number>} [o.counts] The images or objects per class name, shown on each row.
 * @param {string[]} [o.recent] The classes used last, newest first (shown when there are more than nine classes).
 * @param {string|null} [o.current] The class now (marked as selected).
 * @param {boolean} [o.dark] Colours for a dark ground.
 * @param {(name: string, how: 'click'|'key'|'number'|'recent') => void} o.onPick Called with the class chosen and how.
 * @param {() => void} [o.onEscape] Called when Esc is pressed with nothing typed.
 * @returns {{
 *   element: HTMLElement,
 *   focusSearch: () => void,
 *   clearSearch: () => void,
 *   setClasses: (names: string[]) => void,
 *   setCounts: (counts: Record<string, number>) => void,
 *   setRecent: (names: string[]) => void,
 *   setCurrent: (name: string|null) => void,
 *   pickByNumber: (n: number) => boolean,
 *   pickRecent: (n: number) => boolean,
 *   visible: () => string[],
 * }} `element`: the panel; `pickByNumber(n)`: picks the n-th class of the project (1 to 9) and says whether there was
 *   one; `pickRecent(n)`: the same for the n-th recent one; `visible()`: the names on the list now.
 */
export function createClassPicker(o) {
  counter += 1;
  const uid = `picker-${counter}`;
  const s = {
    uid, classes: [...o.classes], counts: o.counts || {}, recent: o.recent || [], current: o.current ?? null,
    dark: Boolean(o.dark), onPick: o.onPick, onEscape: o.onEscape, query: '', shown: /** @type {string[]} */ ([]),
    active: /** @type {string|null} */ (null),
    input: el('input', {
      type: 'search', class: 'picker-input', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': `${uid}-list`,
      'aria-autocomplete': 'list', 'aria-label': t('picker.search'), placeholder: t('picker.search'), autocomplete: 'off', spellcheck: 'false',
    }),
    status: el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' }),
    recentBox: el('ul', { class: 'picker-recent', 'aria-label': t('picker.recent') }),
    list: el('ul', { class: 'picker-list', role: 'listbox', id: `${uid}-list`, 'aria-label': t('picker.label') }),
    empty: el('p', { class: 'picker-empty muted', hidden: true }, t('picker.none')),
    element: el('div', { class: 'picker' }),
  };
  s.element.append(el('div', { class: 'picker-search' }, s.input, s.status), el('div', { class: 'picker-scroll' }, s.recentBox, s.list, s.empty));
  s.input.addEventListener('input', () => { s.query = s.input.value; s.active = null; render(s); });
  s.input.addEventListener('keydown', (e) => onKey(s, e));
  s.list.addEventListener('click', (e) => onClick(s, e));
  s.list.addEventListener('mousedown', (e) => e.preventDefault()); // the focus stays in the search box while typing
  render(s);
  return {
    element: s.element,
    focusSearch: () => s.input.focus(),
    clearSearch: () => clear(s),
    setClasses: (names) => { s.classes = [...names]; render(s); },
    setCounts: (counts) => { s.counts = counts; render(s); },
    setRecent: (names) => { s.recent = names; render(s); },
    setCurrent: (name) => { s.current = name; render(s); },
    pickByNumber: (n) => { const name = n >= 1 && n <= KEYED ? s.classes[n - 1] : undefined; if (name !== undefined) pick(s, name, 'number'); return name !== undefined; },
    pickRecent: (n) => { const name = recentNames(s)[n - 1]; if (name !== undefined) pick(s, name, 'recent'); return name !== undefined; },
    visible: () => [...s.shown],
  };
}

/** The recent classes that exist and are worth showing: with nine classes or fewer every class is already on screen. */
function recentNames(s) {
  if (s.classes.length <= KEYED) return [];
  return s.recent.filter((n) => s.classes.includes(n)).slice(0, RECENT_MAX);
}

/** Clears the text of the search box and shows every class again. */
function clear(s) {
  s.query = '';
  s.input.value = '';
  s.active = null;
  render(s);
}

/** Picks a class: clears the search, gives the focus back to the page (so the number keys work) and tells the caller. */
function pick(s, name, how) {
  clear(s);
  s.input.blur();
  s.onPick(name, how);
}

/** The row of a class. */
function option(s, name) {
  const index = s.classes.indexOf(name);
  const { color, dashed } = classColor(index, s.dark);
  const count = s.counts[name] ?? 0;
  return el('li', {
    class: `picker-option${name === s.active ? ' is-active' : ''}${name === s.current ? ' is-current' : ''}`, role: 'option',
    id: `${s.uid}-${index}`, 'data-name': name, 'aria-selected': String(name === s.current), 'aria-label': tn('picker.option', count, { name }), title: name,
  },
  el('kbd', { class: 'picker-key', 'aria-hidden': 'true' }, index < KEYED ? String(index + 1) : ''),
  el('span', { class: `picker-chip${dashed ? ' is-dashed' : ''}`, style: `--c: ${color}`, 'aria-hidden': 'true' }),
  el('span', { class: 'picker-name' }, name),
  el('span', { class: 'picker-count', 'aria-hidden': 'true' }, num(count)));
}

/** Draws the recent row, the list, the empty message and the sentence for screen readers. */
function render(s) {
  s.shown = filterClasses(s.classes, s.query);
  const recent = s.query ? [] : recentNames(s);
  fill(s.recentBox, ...recent.map((name, i) => {
    const { color, dashed } = classColor(s.classes.indexOf(name), s.dark);
    return el('li', {}, el('button', { type: 'button', class: 'picker-recent-item', 'data-name': name, title: name, onclick: () => pick(s, name, 'recent') },
      el('kbd', { class: 'picker-key', 'aria-hidden': 'true' }, `⇧${i + 1}`), el('span', { class: `picker-chip${dashed ? ' is-dashed' : ''}`, style: `--c: ${color}`, 'aria-hidden': 'true' }), name));
  }));
  s.recentBox.hidden = recent.length === 0;
  fill(s.list, ...s.shown.map((name) => option(s, name)));
  s.empty.hidden = s.shown.length > 0;
  s.status.textContent = s.query ? tn('picker.matches', s.shown.length) : '';
  const at = s.active === null ? -1 : s.shown.indexOf(s.active);
  if (at >= 0) s.input.setAttribute('aria-activedescendant', `${s.uid}-${s.classes.indexOf(s.active)}`);
  else s.input.removeAttribute('aria-activedescendant');
}

/** The keys of the search box: arrows move through the matches, Enter picks, Esc clears. */
function onKey(s, e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!s.shown.length) return;
    e.preventDefault();
    const at = s.active === null ? -1 : s.shown.indexOf(s.active);
    const step = e.key === 'ArrowDown' ? 1 : -1;
    s.active = s.shown[(at + step + s.shown.length) % s.shown.length];
    render(s);
    s.list.querySelector('.is-active')?.scrollIntoView?.({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const name = s.active ?? s.shown[0];
    if (name !== undefined) pick(s, name, 'key');
  } else if (e.key === 'Escape') {
    e.preventDefault();
    if (s.query) clear(s);
    else s.onEscape?.();
  }
}

/** A click on a row picks its class. */
function onClick(s, e) {
  const row = e.target instanceof Element ? e.target.closest('.picker-option') : null;
  const name = row?.getAttribute('data-name');
  if (name) pick(s, name, 'click');
}
