// @ts-check
/* The project switcher of the breadcrumb (#1381): a button with the name of the project that opens a 320 px
 * popover with a search, the five projects opened last and a link to all of them. Choosing one opens the same
 * step of that project (the overview when the step is unknown). Arrows move, Enter opens, Esc closes. */
import { api } from './api.js';
import { el, fill, icon } from './dom.js';
import { t } from './i18n.js';
import { fold } from './search.js';
import { PANEL_OPEN } from './sidebar.js';

/** The browser's key for the ids of the projects opened last, newest first. */
export const RECENT_KEY = 'al-recent-projects';
/** How many recent projects the popover lists, and the most a search lists. */
export const RECENT_LIMIT = 5;
export const MATCH_LIMIT = 8;

/**
 * The ids of the projects opened last.
 * @returns {string[]} Newest first; empty when nothing is stored or the storage is blocked.
 */
export function recentIds() {
  try {
    const ids = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(ids) ? ids.map(String).slice(0, RECENT_LIMIT) : [];
  } catch (err) {
    return [];
  }
}

/**
 * Puts a project at the head of the recent ones.
 * @param {number|string} id The project opened.
 * @returns {void}
 */
export function rememberProject(id) {
  const ids = [String(id), ...recentIds().filter((x) => x !== String(id))].slice(0, RECENT_LIMIT);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(ids)); } catch (err) { /* not remembered */ }
}

/**
 * The projects the popover lists: without a search the recent ones (the first of the list when none is stored yet),
 * with one the projects whose name has it, the ones that start with it first.
 * @param {Array<{id: number|string, name: string}>} projects The projects (GET /api/projects).
 * @param {string} query What was typed.
 * @param {string[]} recent The ids opened last, newest first.
 * @returns {Array<{id: number|string, name: string}>} At most RECENT_LIMIT, or MATCH_LIMIT for a search.
 */
export function switcherItems(projects, query, recent) {
  const q = fold(query);
  if (!q) {
    const known = recent.map((id) => projects.find((p) => String(p.id) === id)).filter((p) => p !== undefined);
    return (known.length ? known : projects).slice(0, RECENT_LIMIT);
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
 * The switcher: a button and its popover, for the crumb of the project.
 * @param {{ projectId: number|string, name: string, step: string | null, steps: string[] }} o The project on
 *   screen, its name once read (empty while loading), the step on screen and the steps a project has.
 * @returns {HTMLElement} A span with the button and the popover.
 */
export function projectSwitcher(o) {
  const fm = { o, projects: /** @type {Array<{id: number|string, name: string, task?: string, counts?: {active?: number}}>} */ ([]), items: [], active: 0 };
  fm.button = el('button', {
    type: 'button', class: 'crumb-switch-btn', 'aria-haspopup': 'listbox', 'aria-expanded': 'false', 'aria-controls': 'proj-switch-panel',
    'aria-label': t('switcher.label'), title: t('switcher.label'), onclick: () => (fm.panel.hidden ? open(fm) : close(fm, true)),
  }, o.name ? el('span', { class: 'crumb-switch-name' }, o.name) : el('span', { class: 'skeleton crumb-skeleton', 'aria-busy': 'true' }), icon('chevron', 14));
  fm.input = el('input', {
    type: 'search', class: 'switch-input', role: 'combobox', autocomplete: 'off', spellcheck: 'false', 'aria-expanded': 'true',
    'aria-controls': 'proj-switch-list', 'aria-autocomplete': 'list', 'aria-label': t('switcher.search'), placeholder: t('switcher.search'),
  });
  fm.list = el('ul', { class: 'plain switch-list', id: 'proj-switch-list', role: 'listbox', 'aria-label': t('switcher.recent') });
  fm.empty = el('p', { class: 'muted switch-empty', hidden: true }, t('search.none'));
  fm.panel = el('div', { class: 'switch-panel card', id: 'proj-switch-panel', hidden: true },
    fm.input, fm.list, fm.empty, el('a', { class: 'switch-all', href: '/' }, t('switcher.all')));
  fm.input.addEventListener('input', () => draw(fm));
  fm.input.addEventListener('keydown', (e) => keys(fm, e));
  fm.node = el('span', { class: 'proj-switch' }, fm.button, fm.panel);
  fm.node.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !fm.panel.hidden) { e.stopPropagation(); close(fm, true); } });
  document.addEventListener('click', (e) => { if (!fm.panel.hidden && !fm.node.contains(/** @type {Node} */ (e.target))) close(fm, false); });
  document.addEventListener(PANEL_OPEN, (e) => { if (/** @type {CustomEvent} */ (e).detail.panel !== 'switcher') close(fm, false); });
  return fm.node;
}

function keys(fm, e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!fm.items.length) return;
    fm.active = (fm.active + (e.key === 'ArrowDown' ? 1 : fm.items.length - 1)) % fm.items.length;
    mark(fm);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    choose(fm, fm.active);
  }
}
function mark(fm) {
  [...fm.list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === fm.active)));
  const current = fm.list.children[fm.active];
  if (current) fm.input.setAttribute('aria-activedescendant', current.id);
  else fm.input.removeAttribute('aria-activedescendant');
}
function draw(fm) {
  fm.items = switcherItems(fm.projects, fm.input.value, recentIds());
  fm.active = Math.max(0, fm.items.findIndex((p) => String(p.id) === String(fm.o.projectId)));
  fill(fm.list, ...fm.items.map((p, i) => el('li', {
    id: `proj-switch-opt-${i}`, role: 'option', class: 'switch-opt', 'aria-selected': 'false',
    onclick: () => choose(fm, i), onmousemove: () => { if (fm.active !== i) { fm.active = i; mark(fm); } },
  }, icon(p.task || 'images', 14), el('span', { class: 'switch-opt-name' }, p.name),
  el('span', { class: 'switch-opt-count' }, String(((p.counts || {}).active) || 0)))));
  fm.empty.hidden = fm.items.length > 0;
  mark(fm);
}
function choose(fm, i) {
  const p = fm.items[i];
  if (!p) return;
  close(fm, false);
  if (String(p.id) !== String(fm.o.projectId)) location.assign(switchHref(p.id, fm.o.step, fm.o.steps));
}
async function open(fm) {
  fm.panel.hidden = false;
  fm.button.setAttribute('aria-expanded', 'true');
  document.dispatchEvent(new CustomEvent(PANEL_OPEN, { detail: { panel: 'switcher' } }));
  fm.input.value = '';
  draw(fm);
  fm.input.focus();
  try {
    fm.projects = await api('GET', '/projects');
  } catch (err) {
    fm.projects = [];
  }
  if (!fm.panel.hidden) draw(fm);
}
function close(fm, focusButton) {
  if (fm.panel.hidden) return;
  fm.panel.hidden = true;
  fm.button.setAttribute('aria-expanded', 'false');
  if (focusButton) fm.button.focus();
}
