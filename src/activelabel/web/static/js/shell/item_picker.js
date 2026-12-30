// @ts-check
/* A picker for a long list read from the server one page at a time (#1701): a button that shows the item chosen and
 * opens a popover with a search box, the items used last, the results ("Showing 50 of 2,600") and more of them as the
 * list scrolls. The search box drives the list (`role=combobox`, `aria-activedescendant`): the arrows move, Enter
 * picks, Esc closes and gives the focus back to the button. Typing waits a moment before asking the server, and an
 * answer to an older search is dropped. The caller says how to read a page and how to name an item. */
import { el, fill, icon } from './dom.js';
import { fullName } from './explained.js';
import { num, t } from './i18n.js';
import { onLanguage } from './language.js';
import { readItem, writeItem } from './storage.js';
import { openInView } from './in_view.js';

/** How many items the picker keeps as the ones used last. */
export const RECENT_MAX = 5;
/** How long typing waits before asking the server (ms). */
export const TYPE_DELAY = 200;
const RECENT_PREFIX = 'al.recent.';

/**
 * @typedef {object} PickerOptions
 * @property {string} id Names the parts of the picker (ids of the button, the box and the list).
 * @property {string} label What is picked ("Task"), shown before the item chosen and read by screen readers.
 * @property {string|null} [allText] The choice of every item ("All tasks"), first in the list; null for none.
 * @property {string} [emptyText] What the button shows while nothing is picked (default: `allText`).
 * @property {(query: string, offset: number) => Promise<{items: object[], total: number}>} load Reads a page.
 * @property {(item: object) => string} text The name of an item.
 * @property {(item: object) => string} key What tells an item apart.
 * @property {(item: object) => string} [meta] A short text after the name (a count).
 * @property {() => string} [allMeta] The short text after the choice of every item (its count), read when the list is drawn.
 * @property {boolean} [hover] Gives each row, and the button, the full name as a tooltip (long names are cut).
 * @property {(item: object|null) => void} onPick Called with the item picked (null: the choice of every item).
 * @property {string} [recentKey] Where the items used last are kept in the browser; none are kept without it.
 * @property {(keys: string[]) => Promise<object[]>} [fresh] Reads the items used last again (the ones gone drop out).
 * @property {string} [placeholder] The hint of the search box.
 */

/**
 * The items used last, newest first.
 * @param {string} recentKey Where they are kept.
 * @param {Storage} [store] Where (default: localStorage).
 * @returns {object[]} The items (empty when nothing usable is kept).
 */
export function readRecentItems(recentKey, store = undefined) {
  try {
    const saved = JSON.parse(readItem(RECENT_PREFIX + recentKey, '[]', store) || '[]');
    return Array.isArray(saved) ? saved.filter((x) => x && typeof x === 'object').slice(0, RECENT_MAX) : [];
  } catch { return []; }
}

/**
 * Puts an item first among the ones used last.
 * @param {string} recentKey Where they are kept.
 * @param {object} item The item picked.
 * @param {(item: object) => string} key What tells an item apart.
 * @param {Storage} [store] Where (default: localStorage).
 * @returns {object[]} The new list.
 */
export function rememberItem(recentKey, item, key, store = undefined) {
  const next = [item, ...readRecentItems(recentKey, store).filter((x) => key(x) !== key(item))].slice(0, RECENT_MAX);
  writeItem(RECENT_PREFIX + recentKey, JSON.stringify(next), store);
  return next;
}

/**
 * What the foot of the list says.
 * @param {number} shown The items listed.
 * @param {number} total The items the search finds.
 * @returns {string} "Showing 50 of 200", "200 items" or "Nothing found".
 */
export function footText(shown, total) {
  if (!total) return t('item_picker.none');
  return shown < total ? t('item_picker.showing', { shown: num(shown), total: num(total) }) : t('item_picker.count', { n: num(total) });
}

/**
 * The picker.
 * @param {PickerOptions} o What the picker lists and does.
 * @returns {{node: HTMLElement, setValue: (item: object|null) => void, open: () => void, close: () => void}} The
 *   picker, a way to show the item chosen elsewhere, and to open and close it.
 */
export function itemPicker(o) {
  const p = /** @type {any} */ ({ o, items: [], total: 0, query: '', gen: 0, active: -1, timer: 0, loading: false, recent: [] });
  p.empty = o.emptyText ?? o.allText ?? '';
  p.value = el('span', { class: 'ipk-value' }, p.empty);
  p.button = el('button', { type: 'button', class: 'ipk-btn tip-row', id: `${o.id}-btn`, 'aria-haspopup': 'listbox', 'aria-expanded': 'false', onclick: () => (p.pop.hidden ? open(p) : close(p, true)) },
    el('span', { class: 'ipk-label' }, o.label), p.value, icon('chevron', 16));
  p.input = el('input', { type: 'search', class: 'ipk-search', id: `${o.id}-search`, role: 'combobox', autocomplete: 'off', 'aria-autocomplete': 'list',
    'aria-expanded': 'true', 'aria-controls': `${o.id}-list`, 'aria-label': t('item_picker.search', { what: o.label.toLowerCase() }), placeholder: o.placeholder || t('item_picker.search', { what: o.label.toLowerCase() }) });
  p.list = el('ul', { class: 'ipk-list', id: `${o.id}-list`, role: 'listbox', 'aria-label': o.label });
  p.more = el('button', { type: 'button', class: 'btn small ipk-more', hidden: true, onclick: () => loadMore(p) }, t('item_picker.more'));
  p.foot = el('p', { class: 'ipk-foot muted small', 'aria-live': 'polite' });
  p.pop = el('div', { class: 'ipk-pop', hidden: true }, p.input, p.list, el('div', { class: 'ipk-footer' }, p.foot, p.more));
  p.node = el('div', { class: 'ipk', id: o.id }, p.button, p.pop);
  p.input.addEventListener('input', () => { clearTimeout(p.timer); p.pending = true; p.pickNext = false; p.timer = setTimeout(() => search(p, p.input.value), TYPE_DELAY); });
  p.input.addEventListener('keydown', (e) => onKey(p, e));
  p.list.addEventListener('scroll', () => { if (p.list.scrollTop + p.list.clientHeight >= p.list.scrollHeight - 40) loadMore(p); });
  p.outside = (e) => { if (!p.node.contains(e.target)) close(p, false); };
  onLanguage(p.node, () => {   // "Search tasks" joins the name of what is picked, which is a text of its own
    const what = (p.button.querySelector('.ipk-label')?.textContent || '').toLowerCase();
    p.input.setAttribute('aria-label', t('item_picker.search', { what }));
    if (!o.placeholder) p.input.setAttribute('placeholder', t('item_picker.search', { what }));
  });
  return {
    node: p.node,
    setValue: (item) => show(p, item),
    open: () => open(p),
    close: () => close(p, false),
  };
}

/**
 * Opens the popover, reads the first page and the items used last again.
 * @param {any} p The state of the picker.
 */
function open(p) {
  p.pop.hidden = false;
  p.button.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', p.outside);
  p.input.value = p.query;
  const room = p.node.getBoundingClientRect();
  p.pop.classList.toggle('ipk-up', window.innerHeight - room.bottom < 380 && room.top > window.innerHeight - room.bottom);   // no room below: open upwards
  openInView(p.pop, p.input);   // on top of the page, inside the window: nothing shifts (#2245)
  p.recent = p.o.recentKey ? readRecentItems(p.o.recentKey) : [];
  draw(p);
  search(p, p.query);
  if (p.o.fresh && p.recent.length) {
    p.o.fresh(p.recent.map(p.o.key)).then((items) => { p.recent = items; draw(p); }).catch(() => {});
  }
}

/**
 * Closes the popover; `focus` gives the focus back to the button.
 * @param {any} p The state of the picker.
 * @param {boolean} focus Give the focus back to the button.
 */
function close(p, focus) {
  p.pop.hidden = true;
  p.button.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', p.outside);
  if (focus) p.button.focus();
}

/**
 * Reads the first page of a search; an answer to an older search is dropped.
 * @param {any} p The state of the picker.
 * @param {string} query What was typed.
 * @returns {Promise<void>} Resolves when the list is drawn.
 */
async function search(p, query) {
  p.query = query;
  const gen = ++p.gen;
  p.pending = false;
  p.searching = true;
  p.loading = true;
  p.foot.textContent = t('item_picker.loading');
  try {
    const page = await p.o.load(query, 0);
    if (gen !== p.gen) return;
    p.items = page.items;
    p.total = page.total;
    p.active = -1;
  } catch {
    if (gen !== p.gen) return;
    p.items = [];
    p.total = 0;
    p.active = -1;
    p.loading = false;
    p.searching = false;
    p.pickNext = false;
    draw(p);   // the list of the search before no longer stands: Enter must not choose from it
    p.foot.textContent = t('item_picker.failed');
    return;
  }
  p.loading = false;
  p.searching = false;
  draw(p);
  if (p.pickNext) {   // Enter came before the answer: it picks the first match of what was typed (#3060)
    p.pickNext = false;
    const first = (p.rows || []).find((c) => c.group === 'found');
    if (first) pick(p, first.item);
  }
}

/**
 * Reads the next page of the search and adds it under the list.
 * @param {any} p The state of the picker.
 * @returns {Promise<void>} Resolves when the page is added.
 */
async function loadMore(p) {
  if (p.loading || p.items.length >= p.total) return;
  const gen = p.gen;
  p.loading = true;
  try {
    const page = await p.o.load(p.query, p.items.length);
    if (gen === p.gen) p.items = [...p.items, ...page.items];
  } catch { /* the button stays: a later scroll or click tries again */ }
  if (gen !== p.gen) return;   // a newer search is under way: its loading state is not ours to end
  p.loading = false;
  draw(p);
}

/**
 * The choices in list order: every item, the ones used last (with nothing typed) and the results.
 * @param {any} p The state of the picker.
 * @returns {{item: object|null, group: string}[]} The choices, each with the group it is listed in.
 */
function choices(p) {
  const all = p.o.allText && !p.query ? [{ item: null, group: 'all' }] : [];
  const recentKeys = new Set();
  const recent = p.query ? [] : p.recent.map((item) => { recentKeys.add(p.o.key(item)); return { item, group: 'recent' }; });
  return [...all, ...recent, ...p.items.filter((item) => !recentKeys.has(p.o.key(item))).map((item) => ({ item, group: 'found' }))];
}

/**
 * Draws the list, the foot and the More button.
 * @param {any} p The state of the picker.
 */
function draw(p) {
  p.rows = choices(p);
  const rows = [];
  p.rows.forEach((c, i) => {
    if (c.group === 'recent' && (i === 0 || p.rows[i - 1].group !== 'recent')) rows.push(el('li', { class: 'ipk-group', role: 'presentation' }, t('item_picker.recent')));
    if (c.group === 'found' && i > 0 && p.rows[i - 1].group === 'recent') rows.push(el('li', { class: 'ipk-group', role: 'presentation' }, t('item_picker.results')));
    const meta = c.item ? (p.o.meta ? p.o.meta(c.item) : '') : (p.o.allMeta?.() ?? '');
    rows.push(el('li', { role: 'option', id: `${p.o.id}-opt-${i}`, class: 'ipk-option tip-row', title: p.o.hover && c.item ? `${p.o.text(c.item)}${meta ? ` (${meta})` : ''}` : null, 'aria-selected': String(i === p.active), onclick: () => pick(p, c.item) },
      fullName(el('span', { class: 'ipk-name', translate: c.item ? 'no' : null }, c.item ? p.o.text(c.item) : p.o.allText), c.item ? p.o.text(c.item) : p.o.allText, null),
      meta ? el('span', { class: 'ipk-meta muted' }, meta) : null));
  });
  fill(p.list, ...rows);
  if (!p.loading) p.foot.textContent = footText(p.items.length, p.total);
  p.more.hidden = p.items.length >= p.total;
  if (p.active >= 0) p.input.setAttribute('aria-activedescendant', `${p.o.id}-opt-${p.active}`); else p.input.removeAttribute('aria-activedescendant');
}

/**
 * Shows the item chosen (or the empty text) on the button; with `hover`, its full name is the tooltip.
 * @param {any} p The state of the picker.
 * @param {object|null} item The item chosen (null for the empty choice).
 */
function show(p, item) {
  p.value.textContent = item ? p.o.text(item) : p.empty;
  if (item) p.value.setAttribute('translate', 'no'); else p.value.removeAttribute('translate');   // the name of what is picked is the person's
  if (p.o.hover && item) p.value.title = p.o.text(item); else p.value.removeAttribute('title');
  if (item) fullName(p.value, p.o.text(item), null);   // the button has the stop: its tip shows the name cut short
  else { p.value.removeAttribute('data-tip'); p.value.classList.remove('is-cut'); }
}

/**
 * Picks an item: remembers it, shows it on the button and closes.
 * @param {any} p The state of the picker.
 * @param {object|null} item The item chosen (null for every item).
 */
function pick(p, item) {
  if (item && p.o.recentKey) rememberItem(p.o.recentKey, item, p.o.key);
  show(p, item);
  close(p, true);
  p.o.onPick(item);
}

/**
 * The keys of the search box: arrows, Home and End move; Enter picks; Esc closes.
 * @param {any} p The state of the picker.
 * @param {KeyboardEvent} e The key event.
 */
function onKey(p, e) {
  const last = (p.rows || []).length - 1;
  const moves = { ArrowDown: Math.min(last, p.active + 1), ArrowUp: Math.max(0, p.active - 1), PageDown: Math.min(last, p.active + 10), PageUp: Math.max(0, p.active - 10) };
  if ((p.pending || p.searching) && (e.key === 'Enter' || e.key in moves)) {   // the list is of the words before: wait for the one of what was typed (#3060)
    e.preventDefault();
    if (e.key === 'Enter') {
      p.pickNext = true;
      if (p.pending) { clearTimeout(p.timer); search(p, p.input.value); }
    }
    return;
  }
  if (e.key in moves) {
    e.preventDefault();
    p.active = moves[e.key];
    draw(p);
    const row = document.getElementById(`${p.o.id}-opt-${p.active}`);
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
    if (p.active >= last - 2) loadMore(p);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const at = p.active >= 0 ? p.active : (p.rows || []).findIndex((c) => c.group === 'found');
    if (at >= 0 && p.rows[at]) pick(p, p.rows[at].item);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    close(p, true);
  } else if (e.key === 'Tab') {
    close(p, false);
  }
}
