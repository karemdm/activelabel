// @ts-check
/* The class picker of the annotator (#1417): a search box on top (it also makes a class that does not exist yet, #3551), the classes used last (when the project has more than
 * nine) and the list of classes, each row with its number key 1 to 9, its color chip, its name and its count. Typing
 * filters by name (accents and case ignored, names that start with the text first); the arrows move through the
 * matches, Enter picks, Esc clears the text and, with nothing typed, calls `onEscape`. The list is a `listbox` driven
 * from the search box (`aria-activedescendant`), so a screen reader hears how many classes match. The number keys
 * themselves are shortcuts of the annotator (shell/hotkeys.js `digitBindings` calling `pickByNumber`); in the search box
 * a digit typed first still picks the class with that number (the box opens focused when the review changes a class), and
 * the digits after some text are typed. The rows follow the Label side panel of Continuous Learning (#4087): the key in a
 * badge, the count in mono, the current class with a soft fill and a bar. */
import { el, fill } from '../../shell/dom.js';
import { classColour } from '../common/class_colors.js';
import { t, tn, num } from '../../shell/i18n.js';
import { fold } from '../../shell/search.js';
import { fullName } from '../../shell/explained.js';
import { readJson, writeJson } from '../../shell/storage.js';

/** How many classes have a number key (1 to 9). */
const KEYED = 9;
/** How many recent classes the picker shows. */
export const RECENT_MAX = 3;
const RECENT_KEY = 'al-recent-classes:';

let counter = 0;

/**
 * The classes used last in a project, kept in the browser.
 * @param {string} key What tells the project apart (its id).
 * @param {import('../../shell/storage.js').Store} [storage] Where it is kept (default: localStorage).
 * @returns {string[]} Class names, newest first (empty when nothing is saved or the saved text is not usable).
 */
export function readRecent(key, storage = undefined) {
  const saved = readJson(RECENT_KEY + key, [], storage);
  return Array.isArray(saved) ? saved.filter((n) => typeof n === 'string').slice(0, RECENT_MAX) : [];
}

/**
 * Puts a class first among the ones used last.
 * @param {string} key What tells the project apart (its id).
 * @param {string} name The class used.
 * @param {import('../../shell/storage.js').Store} [storage] Where it is kept (default: localStorage).
 * @returns {string[]} The new list, at most RECENT_MAX names.
 */
export function rememberClass(key, name, storage = undefined) {
  const next = [name, ...readRecent(key, storage).filter((n) => n !== name)].slice(0, RECENT_MAX);
  writeJson(RECENT_KEY + key, next, storage);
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
 * @param {Record<string, string>} [o.colors] The project's `class_colors` (the color each class was given).
 * @param {boolean} [o.dark] Colors for a dark ground.
 * @param {(name: string, how: 'click'|'key'|'number'|'recent') => void} o.onPick Called with the class chosen and how.
 * @param {() => void} [o.onEscape] Called when Esc is pressed with nothing typed.
 * @param {(name: string) => void} [o.onCreate] Called with a name that is no class yet, from the row "Create class" or Enter when nothing
 *   matches (#3551); without it a project without classes has no way to get its first one from here.
 * @returns {{
 *   element: HTMLElement,
 *   focusSearch: () => void,
 *   clearSearch: () => void,
 *   setClasses: (names: string[], colors?: Record<string, string>) => void,
 *   setCounts: (counts: Record<string, number>) => void,
 *   setRecent: (names: string[]) => void,
 *   setCurrent: (name: string|null) => void,
 *   pickByNumber: (n: number) => boolean,
 *   pickRecent: (n: number) => boolean,
 *   keyedCount: () => number,
 *   recentCount: () => number,
 *   visible: () => string[],
 * }} `element`: the panel; `pickByNumber(n)`: picks the n-th class of the project (1 to 9) and says whether there was
 *   one; `pickRecent(n)`: the same for the n-th recent one; `keyedCount()` and `recentCount()`: how many
 *   number keys (1 to 9) and Shift+number keys reach a class now; `visible()`: the names on the list now.
 */
export function createClassPicker(o) {
  counter += 1;
  const uid = `picker-${counter}`;
  const s = {
    uid, classes: [...o.classes], counts: o.counts || {}, recent: o.recent || [], current: o.current ?? null,
    colors: o.colors || {}, dark: Boolean(o.dark), onPick: o.onPick, onEscape: o.onEscape, onCreate: o.onCreate, query: '', shown: /** @type {string[]} */ ([]),
    active: /** @type {string|null} */ (null),
    input: el('input', {
      type: 'search', class: 'picker-input', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': `${uid}-list`,
      'aria-autocomplete': 'list', 'aria-label': t('picker.search'), placeholder: t('picker.search'), autocomplete: 'off', spellcheck: 'false',
    }),
    status: el('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' }),
    recentList: el('ul', { class: 'picker-recent-list', 'aria-label': t('picker.recent') }),
    recentBox: el('div', { class: 'picker-recent', hidden: true }),
    list: el('ul', { class: 'picker-list', role: 'listbox', id: `${uid}-list`, 'aria-label': t('picker.label') }),
    empty: el('p', { class: 'picker-empty muted', hidden: true }),
    element: el('div', { class: 'picker' }),
  };
  s.recentBox.append(el('p', { class: 'picker-section', 'aria-hidden': 'true' }, t('item_picker.recent')), s.recentList);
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
    setClasses: (names, colors) => { s.classes = [...names]; if (colors) s.colors = colors; render(s); },
    setCounts: (counts) => { s.counts = counts; render(s); },
    setRecent: (names) => { s.recent = names; render(s); },
    setCurrent: (name) => { if (s.current === name) return; s.current = name; render(s); },   // the shapes screens mark it at every redraw
    pickByNumber: (n) => { const name = n >= 1 && n <= KEYED ? s.classes[n - 1] : undefined; if (name !== undefined) pick(s, name, 'number'); return name !== undefined; },
    pickRecent: (n) => { const name = recentNames(s)[n - 1]; if (name !== undefined) pick(s, name, 'recent'); return name !== undefined; },
    keyedCount: () => Math.min(s.classes.length, KEYED),
    recentCount: () => recentNames(s).length,
    visible: () => [...s.shown],
  };
}

/**
 * The recent classes that exist and are worth showing: with nine classes or fewer every class is already on screen.
 * @param {*} s The state of the picker.
 * @returns {string[]} The names, the latest first.
 */
function recentNames(s) {
  if (s.classes.length <= KEYED) return [];
  return s.recent.filter((n) => s.classes.includes(n)).slice(0, RECENT_MAX);
}

/**
 * Clears the text of the search box and shows every class again.
 * @param {*} s The state of the picker.
 */
function clear(s) {
  s.query = '';
  s.input.value = '';
  s.active = null;
  render(s);
}

/**
 * Picks a class: clears the search, gives the focus back to the page (so the number keys work) and tells the caller.
 * @param {*} s The state of the picker.
 * @param {string} name The class.
 * @param {string} how `number`, `recent`, `key` or `click`.
 */
function pick(s, name, how) {
  clear(s);
  s.input.blur();
  s.onPick(name, how);
}

/**
 * The color of a class in the picker: the one the project gave it, else by its place in the list.
 * @param {*} s The state of the picker.
 * @param {string} name The class.
 * @returns {{color: string, dashed: boolean}} The color and whether it is drawn dashed.
 */
function chipColour(s, name) {
  return classColour({ classes: s.classes, class_colors: s.colors }, name, s.dark);
}

/**
 * The row of a class.
 * @param {*} s The state of the picker.
 * @param {string} name The class.
 * @returns {HTMLElement} The row.
 */
function option(s, name) {
  const index = s.classes.indexOf(name);
  const { color, dashed } = chipColour(s, name);
  const count = s.counts[name] ?? 0;
  const described = tn('picker.option', count, { name });   // "name, 3 images": the number beside the name counts images, not objects (#2111)
  const item = el('li', {
    class: `picker-option${name === s.active ? ' is-active' : ''}${name === s.current ? ' is-current' : ''}`, role: 'option',
    id: `${s.uid}-${index}`, 'data-name': name, 'aria-selected': String(name === s.current), 'aria-label': described, title: described,
  },
  el('kbd', { class: 'picker-key', 'aria-hidden': 'true' }, index < KEYED ? String(index + 1) : ''),
  el('span', { class: `picker-chip${dashed ? ' is-dashed' : ''}`, style: `--c: ${color}`, 'aria-hidden': 'true' }),
  el('span', { class: 'picker-name', translate: 'no' }, name),
  el('span', { class: 'picker-count', 'aria-hidden': 'true' }, t('picker.count', { n: num(count) })));   // "9 img", as in Continuous Learning
  fullName(/** @type {HTMLElement} */ (item.querySelector('.picker-name')), name, item);   // the option in use shows the whole name in its tip
  return item;
}

/**
 * What was typed when it can become a new class: some text that is no class yet (accents and case ignored), and a way to create it.
 * @param {*} s The state of the picker.
 * @returns {string} The name to create, '' when there is none.
 */
function newName(s) {
  const name = s.query.trim();
  return s.onCreate && name && !s.classes.some((c) => fold(c) === fold(name)) ? name : '';
}

/**
 * The row that creates the class typed (#3551).
 * @param {string} name The name to create.
 * @returns {HTMLElement} The row.
 */
function createRow(name) {
  return el('li', { class: 'picker-option picker-create', role: 'option', 'aria-selected': 'false', 'data-create': name, title: t('picker.create', { name }) },
    el('kbd', { class: 'picker-key', 'aria-hidden': 'true' }, '+'), el('span'),
    el('span', { class: 'picker-name', translate: 'no' }, t('picker.create', { name })), el('span'));
}

/**
 * Asks the page to create the class typed and clears the search.
 * @param {*} s The state of the picker.
 * @param {string} name The new class.
 */
function create(s, name) {
  clear(s);
  s.input.blur();
  s.onCreate(name);
}

/**
 * Draws the recent row, the list, the empty message and the sentence for screen readers.
 * @param {*} s The state of the picker.
 */
function render(s) {
  s.shown = filterClasses(s.classes, s.query);
  const recent = s.query ? [] : recentNames(s);
  fill(s.recentList, ...recent.map((name, i) => {
    const { color, dashed } = chipColour(s, name);
    return el('li', {}, el('button', { type: 'button', class: 'picker-recent-item', 'data-name': name, onclick: () => pick(s, name, 'recent') },
      el('kbd', { class: 'picker-key picker-key-shift', 'aria-hidden': 'true' }, `⇧${i + 1}`), el('span', { class: `picker-chip${dashed ? ' is-dashed' : ''}`, style: `--c: ${color}`, 'aria-hidden': 'true' }), name));
  }));
  s.recentBox.hidden = recent.length === 0; // only once a class was used: no empty band before that (#3495), as in Continuous Learning
  const creating = newName(s);
  fill(s.list, ...s.shown.map((name) => option(s, name)), creating ? createRow(creating) : null);
  s.empty.textContent = s.onCreate && !s.classes.length ? t('picker.none_first') : t('picker.none');   // no class at all: say how to make the first (#3551)
  s.empty.hidden = s.shown.length > 0 || creating !== '';
  s.status.textContent = s.query ? tn('picker.matches', s.shown.length) : '';
  const at = s.active === null ? -1 : s.shown.indexOf(s.active);
  if (at >= 0) s.input.setAttribute('aria-activedescendant', `${s.uid}-${s.classes.indexOf(s.active)}`);
  else s.input.removeAttribute('aria-activedescendant');
}

/**
 * The keys of the search box: a digit with nothing typed picks that class, arrows move through the matches, Enter picks, Esc clears.
 * @param {*} s The state of the picker.
 * @param {KeyboardEvent} e The key.
 */
function onKey(s, e) {
  const number = /^[1-9]$/.test(e.key) && !s.input.value && !e.ctrlKey && !e.altKey && !e.metaKey ? Number(e.key) : 0;
  if (number && number <= Math.min(s.classes.length, KEYED)) {
    e.preventDefault();
    pick(s, s.classes[number - 1], 'number');
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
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
    else if (newName(s)) create(s, newName(s));   // nothing matches: Enter makes the class (#3551)
  } else if (e.key === 'Escape') {
    e.preventDefault();
    if (s.query) clear(s);
    else s.onEscape?.();
  }
}

/**
 * A click on a row picks its class.
 * @param {*} s The state of the picker.
 * @param {MouseEvent} e The click.
 */
function onClick(s, e) {
  const row = e.target instanceof Element ? e.target.closest('.picker-option') : null;
  const made = row?.getAttribute('data-create');
  if (made) { create(s, made); return; }
  const name = row?.getAttribute('data-name');
  if (name) pick(s, name, 'click');
}
