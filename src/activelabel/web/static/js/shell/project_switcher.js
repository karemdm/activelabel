// @ts-check
/* The project switcher (#1381), the first item of the project in the sidebar (#4051): a button with the initial and
 * the name of the project that opens a 320 px popover with a search, the five projects opened last and a link to all
 * of them. Choosing one opens the same step of that project (the overview when the step is unknown). Arrows move,
 * Enter opens, Esc closes. */
import { api } from './api.js';
import { el, fill, icon } from './dom.js';
import { fullName } from './explained.js';
import { t } from './i18n.js';
import { fold } from './search.js';
import { PANEL_OPEN } from './sidebar.js';
import { readJson, writeJson } from './storage.js';
import { openInView } from './in_view.js';

/** The browser's key for the ids of the projects opened last, newest first. */
export const RECENT_KEY = 'al-recent-projects';
/** How many recent projects the popover lists, and the most a search lists. */
const RECENT_LIMIT = 5;
const MATCH_LIMIT = 8;

/**
 * The ids of the projects opened last.
 * @returns {string[]} Newest first; empty when nothing is stored or the storage is blocked.
 */
export function recentIds() {
  const ids = readJson(RECENT_KEY, []);
  return Array.isArray(ids) ? ids.map(String).slice(0, RECENT_LIMIT) : [];
}

/**
 * Puts a project at the head of the recent ones.
 * @param {number|string} id The project opened.
 * @returns {void}
 */
export function rememberProject(id) {
  const ids = [String(id), ...recentIds().filter((x) => x !== String(id))].slice(0, RECENT_LIMIT);
  writeJson(RECENT_KEY, ids);
}

/**
 * The projects the popover lists: without a search the ones opened last, then the newest of the others (#4051), with
 * one the projects whose name has it, the ones that start with it first.
 * @param {Array<{id: number|string, name: string}>} projects The projects (GET /api/projects).
 * @param {string} query What was typed.
 * @param {string[]} recent The ids opened last, newest first.
 * @returns {Array<{id: number|string, name: string}>} At most RECENT_LIMIT, or MATCH_LIMIT for a search.
 */
export function switcherItems(projects, query, recent) {
  const q = fold(query);
  if (!q) {
    const known = recent.map((id) => projects.find((p) => String(p.id) === id)).filter((p) => p !== undefined);
    const newest = projects.filter((p) => !recent.includes(String(p.id))).sort((a, b) => Number(b.id) - Number(a.id));
    return [...known, ...newest].slice(0, RECENT_LIMIT);
  }
  const rank = (p) => (fold(p.name).startsWith(q) ? 0 : fold(p.name).includes(q) ? 1 : 2);
  return projects.filter((p) => rank(p) < 2).sort((a, b) => rank(a) - rank(b)).slice(0, MATCH_LIMIT);
}

/**
 * Where a project opens: the same step, or the overview when the project page has no such step.
 * @param {number|string} id The project to open.
 * @param {string | null} step The step on screen.
 * @param {string[]} steps The steps a project has.
 * @returns {string} The address.
 */
export function switchHref(id, step, steps) {
  const base = `/projects/${encodeURIComponent(String(id))}`;
  return step && steps.includes(step) ? `${base}#${step}` : base;
}

/**
 * @typedef {object} SwitcherState What the switcher keeps while the page is open.
 * @property {{projectId: number|string, name: string, step: string|null, steps: string[]}} o The project on screen.
 * @property {Array<{id: number|string, name: string, task?: string, counts?: {active?: number}}>} projects The
 *   projects read when the popover opened.
 * @property {Array<{id: number|string, name: string, task?: string, counts?: {active?: number}}>} items The projects
 *   listed now.
 * @property {number} active The option the arrows are on.
 * @property {HTMLElement} button The button that opens the popover.
 * @property {HTMLInputElement} input The search.
 * @property {HTMLElement} list The options.
 * @property {HTMLElement} empty "Nothing found".
 * @property {HTMLElement} panel The popover.
 * @property {HTMLElement} node The div with the button and the popover.
 */

/**
 * The switcher: a button and its popover, at the head of the project in the sidebar.
 * @param {{ projectId: number|string, name: string, step: string | null, steps: string[] }} o The project on
 *   screen, its name once read (empty while loading), the step on screen and the steps a project has. The step is
 *   read when a project is chosen, so the caller may change it while the switcher is on the page.
 * @returns {HTMLElement} A div with the button and the popover.
 */
export function projectSwitcher(o) {
  /** @type {SwitcherState} */
  const switcher = /** @type {*} */ ({ o, projects: [], items: [], active: 0 });
  switcher.button = el('button', {
    type: 'button', class: 'side-switch-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-controls': 'proj-switch-panel',
    /* the name starts with the project name the button shows (WCAG 2.5.3), then says what the button does; the second part is
       text of its own, so the swap of language in place translates it */
    'aria-labelledby': o.name ? 'side-switch-name side-switch-act' : 'side-switch-act', title: o.name || t('switcher.label'), translate: o.name ? 'no' : null,
    onclick: () => (switcher.panel.hidden ? open(switcher) : close(switcher, true)),
  },
  el('span', { class: 'side-switch-dot', 'aria-hidden': 'true' }, o.name ? [...o.name][0].toUpperCase() : ''),
  o.name ? el('span', { class: 'side-switch-name', id: 'side-switch-name' }, o.name) : el('span', { class: 'skeleton side-switch-skeleton', 'aria-busy': 'true' }),
  el('span', { class: 'side-switch-chevron', 'aria-hidden': 'true' }, icon('chevron', 14)));
  switcher.input = el('input', {
    type: 'search', class: 'switch-input', role: 'combobox', autocomplete: 'off', spellcheck: 'false', 'aria-expanded': 'true',
    'aria-controls': 'proj-switch-list', 'aria-autocomplete': 'list', 'aria-label': t('switcher.search'), placeholder: t('switcher.search'),
  });
  switcher.list = el('ul', { class: 'plain switch-list', id: 'proj-switch-list', role: 'listbox', 'aria-label': t('switcher.recent') });
  switcher.empty = el('p', { class: 'muted switch-empty', hidden: true }, t('search.none'));
  switcher.panel = el('div', { class: 'switch-panel card', id: 'proj-switch-panel', hidden: true },
    switcher.input, switcher.list, switcher.empty, el('a', { class: 'switch-all', href: '/' }, t('switcher.all')));
  switcher.input.addEventListener('input', () => draw(switcher));
  switcher.input.addEventListener('keydown', (e) => keys(switcher, e));
  switcher.node = el('div', { class: 'side-switch' }, switcher.button, el('span', { class: 'sr-only', id: 'side-switch-act' }, t('switcher.label')), switcher.panel);
  switcher.node.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !switcher.panel.hidden) { e.stopPropagation(); close(switcher, true); } });
  watch(switcher);
  return switcher.node;
}

/** The switchers on the page: the sidebar is drawn again often, so the two listeners of the document are shared. */
const LIVE = /** @type {Set<SwitcherState>} */ (new Set());
let wired = /** @type {Document|null} */ (null);
/** Drops the switchers whose header was drawn again and left the page. @param {SwitcherState} [keep] A switcher not on the page yet. */
function prune(keep) {
  for (const old of LIVE) if (old !== keep && !old.node.isConnected) LIVE.delete(old);
}
/** A click outside a switcher closes it. @param {MouseEvent} e The click. */
function onDocumentClick(e) {
  prune();
  for (const s of LIVE) if (!s.panel.hidden && !s.node.contains(/** @type {Node} */ (e.target))) close(s, false);
}
/** Another popover opening closes the switchers. @param {Event} e The shell:panel-open event. */
function onOtherPanel(e) {
  prune();
  if (/** @type {CustomEvent} */ (e).detail.panel !== 'switcher') for (const s of LIVE) close(s, false);
}
/** @param {SwitcherState} switcher The one made now. */
function watch(switcher) {
  prune(switcher);
  LIVE.add(switcher);
  if (wired === document) return;
  wired = document;
  document.addEventListener('click', onDocumentClick);
  document.addEventListener(PANEL_OPEN, onOtherPanel);
}

/**
 * Moves through the projects with the arrow keys and opens the active one with Enter.
 * @param {SwitcherState} switcher The switcher.
 * @param {KeyboardEvent} e The key.
 */
function keys(switcher, e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!switcher.items.length) return;
    switcher.active = (switcher.active + (e.key === 'ArrowDown' ? 1 : switcher.items.length - 1)) % switcher.items.length;
    mark(switcher);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    choose(switcher, switcher.active);
  }
}
/** @param {SwitcherState} switcher */
function mark(switcher) {
  [...switcher.list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === switcher.active)));
  const current = switcher.list.children[switcher.active];
  if (current) switcher.input.setAttribute('aria-activedescendant', current.id);
  else switcher.input.removeAttribute('aria-activedescendant');
}
/** @param {SwitcherState} switcher */
function draw(switcher) {
  switcher.items = switcherItems(switcher.projects, switcher.input.value, recentIds());
  switcher.active = Math.max(0, switcher.items.findIndex((p) => String(p.id) === String(switcher.o.projectId)));
  fill(switcher.list, ...switcher.items.map((p, i) => el('li', {
    id: `proj-switch-opt-${i}`, role: 'option', class: 'switch-opt tip-row', 'aria-selected': 'false', translate: 'no',
    onclick: () => choose(switcher, i), onmousemove: () => { if (switcher.active !== i) { switcher.active = i; mark(switcher); } },
  }, icon(p.task || 'images', 14), fullName(el('span', { class: 'switch-opt-name' }, p.name), p.name, null),
  el('span', { class: 'switch-opt-count' }, String(((p.counts || {}).active) || 0)))));
  switcher.empty.hidden = switcher.items.length > 0;
  /* a name that fits needs no tip: under the option in use it would cover the next one (#4051) */
  for (const n of switcher.list.querySelectorAll('.switch-opt-name.is-cut')) if (n.scrollWidth <= n.clientWidth) n.classList.remove('is-cut');
  mark(switcher);
}
/**
 * Goes to the project at a place of the list (nothing when it is the open one).
 * @param {SwitcherState} switcher The switcher.
 * @param {number} i The place in the list.
 */
function choose(switcher, i) {
  const p = switcher.items[i];
  if (!p) return;
  close(switcher, false);
  if (String(p.id) !== String(switcher.o.projectId)) location.assign(switchHref(p.id, switcher.o.step, switcher.o.steps));
}
/** @param {SwitcherState} switcher */
async function open(switcher) {
  switcher.panel.hidden = false;
  switcher.button.setAttribute('aria-expanded', 'true');
  document.dispatchEvent(new CustomEvent(PANEL_OPEN, { detail: { panel: 'switcher' } }));
  switcher.input.value = '';
  draw(switcher);
  /* beside the folded sidebar the popover is fixed at its right: it starts at the height of the button */
  const fixed = window.getComputedStyle(switcher.panel).position === 'fixed';
  switcher.panel.style.top = fixed ? `${switcher.button.getBoundingClientRect().bottom + 4}px` : '';
  openInView(switcher.panel, switcher.input);   // inside the window, without scrolling the page (#2245)
  try {
    switcher.projects = await api('GET', '/projects');
  } catch (err) {
    switcher.projects = [];
  }
  if (!switcher.panel.hidden) draw(switcher);
}
/**
 * Closes the panel.
 * @param {SwitcherState} switcher The switcher.
 * @param {boolean} [focusButton] Whether the button gets the keyboard back.
 */
function close(switcher, focusButton) {
  if (switcher.panel.hidden) return;
  switcher.panel.hidden = true;
  switcher.button.setAttribute('aria-expanded', 'false');
  if (focusButton) switcher.button.focus();
}
