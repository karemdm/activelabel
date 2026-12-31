// @ts-check
/* The search of the top bar (#860): Ctrl K (Cmd K on a Mac) or the Buscar button opens a window that finds a
 * project by its name, #id or type, the pages of the side menu (Activity, Settings), the new and imported project, the Trash, the theme and the language, and a step, the settings, an action
 * (new training run, pre-annotate, export), an image, a task or a training run of the project on screen by its name.
 * Each result says what it is (project, step, page, command...) and the keys of a command; a line counts them.
 * The arrows move through the results, Enter opens one; Esc (with text typed or not), Close and a click outside close
 * the window and give the keyboard back (#3582, #4054). */
import { api } from './api.js';
import { el, fill, icon } from './dom.js';
import { t, tn } from './i18n.js';
import { projectHits } from './search_remote.js';
import { PANEL_OPEN } from './sidebar.js';
import { TRASH_HREF } from './trash_undo.js';

/** How long the search waits after the last key before it asks the server for tasks and runs (ms). */
export const ASK_DELAY = 200;

/** How many results the window lists at most. */
export const SEARCH_LIMIT = 8;

/**
 * A name folded for comparing: lower case, without accents or the spaces around it.
 * @param {string} text The name.
 * @returns {string} The folded name.
 */
export const fold = (text) => String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

/** @typedef {'step'|'project'|'task'|'run'|'image'|'page'|'action'} SearchKind */
/** @typedef {{kind: SearchKind, label: string, hint: string, href: string, keywords?: string, keys?: string, run?: () => void}} SearchItem */

/**
 * Opens the panel of the activities running now, as its button of the top bar does (Alt+Q).
 * @returns {void}
 */
function openQueue() {
  const button = document.getElementById('queue-toggle');
  if (button) button.click();
}

/**
 * The pages and actions the window finds besides the steps and the projects (#3582): the pages of the side menu, and,
 * for the project on screen, its settings and the places where a training run, a pre-annotation and an export start.
 * Each is also found by a few words of its own (`keywords`, the words of the language, folded when compared).
 * @param {{id: number|string, name: string}|null|undefined} here The project on screen, if any.
 * @returns {SearchItem[]} The items, in the order they are listed.
 */
function extraItems(here) {
  /** @type {SearchItem[]} */
  const pages = [
    { kind: 'page', label: t('nav.activity'), hint: t('search.page'), href: '/activity', keywords: t('search.kw_activity') },
    { kind: 'action', label: t('search.queue'), hint: '', href: '', keywords: t('search.kw_activity'), keys: 'Alt+Q', run: openQueue },
    { kind: 'page', label: t('nav.settings'), hint: t('search.page'), href: '/settings', keywords: t('search.kw_settings') },
    { kind: 'page', label: t('projects.new'), hint: t('search.page'), href: '/projects/new', keywords: t('search.kw_new_project') },
    { kind: 'page', label: t('search.import'), hint: t('search.page'), href: '/projects/import', keywords: t('search.kw_import') },
    { kind: 'page', label: t('trash.title'), hint: t('search.page'), href: TRASH_HREF, keywords: t('search.kw_trash') },
  ];
  if (!here) return pages;
  const of = t('search.step_of', { project: here.name });
  const action = (label, kw, hash) => ({ kind: /** @type {const} */ ('action'), label: t(label), hint: t('search.action_of', { project: here.name }), href: `/projects/${here.id}#${hash}`, keywords: t(kw) });
  return [
    { kind: 'step', label: t('step.settings'), hint: of, href: `/projects/${here.id}#settings`, keywords: t('search.kw_settings') },
    action('tr.new', 'search.kw_train', 'training'),
    action('pre.tab', 'search.kw_preannotate', 'annotations/preannotate'),
    action('ds.export', 'search.kw_export', 'datasets'),
    action('sim.title', 'search.kw_map', 'curation'),
    ...pages,
  ];
}

/**
 * The results for what was typed: the steps of the project on screen first, then the projects, then the pages and
 * actions (typed text only). A name that starts with the text comes before one that only has it inside; with nothing
 * typed, the steps and the projects in that order.
 * @param {Array<{id: number|string, name: string, task: string}>} projects The projects (GET /api/projects).
 * @param {string} query What was typed.
 * @param {object} [options]
 * @param {number|string} [options.projectId] The project on screen, whose steps can be found.
 * @param {string[]} [options.steps] The steps of a project, in order (their names are `step.<step>`).
 * @param {(task: string) => string} [options.taskLabel] The name of a type of task, beside each project.
 * @returns {SearchItem[]} At most SEARCH_LIMIT.
 */
export function searchItems(projects, query, { projectId = '', steps = [], taskLabel = (task) => task } = {}) {
  const here = projectId === '' || projectId == null ? null : projects.find((p) => String(p.id) === String(projectId));
  /** @type {SearchItem[]} */
  const stepItems = here
    ? steps.map((s) => ({ kind: 'step', label: t(`step.${s}`), hint: t('search.step_of', { project: here.name }), href: `/projects/${here.id}#${s}` }))
    : [];
  /** @type {SearchItem[]} */
  const listed = [...stepItems, ...projects.map((p) => /** @type {const} */ ({ kind: 'project', label: p.name, hint: taskLabel(p.task), href: `/projects/${p.id}` }))];
  const q = fold(query);
  if (!q) return listed.slice(0, SEARCH_LIMIT);
  const all = [...listed, ...extraItems(here)];
  /* like the search of the list: a project is also found by its #id and by its type; a page, a setting or an action also by its words */
  const rank = (item) => {
    const name = fold(item.label);
    if (name.startsWith(q)) return 0;
    if (name.includes(q)) return 1;
    const words = item.keywords ? fold(item.keywords).split(/\s+/) : [];
    const also = item.kind === 'project' ? [`#${item.href.split('/').pop()}`, fold(item.hint)] : words;
    return also.some((text) => text.startsWith(q) || (q.length > 1 && text.includes(q))) ? 1 : 2;
  };
  return all
    .map((item) => /** @type {[number, typeof item]} */ ([rank(item), item]))
    .filter(([r]) => r < 2)
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => item)
    .slice(0, SEARCH_LIMIT);
}

/**
 * Opens a result: a step of the page on screen only changes the address after #, anything else loads its page.
 * @param {string} href The address of the result.
 */
function goTo(href) {
  const [path, hash] = href.split('#');
  if (hash && path === location.pathname) location.hash = hash;
  else location.assign(href);
}

/**
 * @typedef {object} SearchState What the search window keeps while the page is open.
 * @property {object} options As for searchItems: projectId, steps and taskLabel.
 * @property {HTMLElement} button The Buscar button.
 * @property {HTMLInputElement} input The field where the name is typed.
 * @property {HTMLElement} list The list of results.
 * @property {HTMLElement} empty The line shown when nothing was found (a status, so a screen reader says it).
 * @property {HTMLElement} count The line under the results that says how many there are (a status, so a screen reader says it too).
 * @property {HTMLDialogElement} palette The window.
 * @property {Array<{id: number|string, name: string, task: string}>} projects The projects read from the server.
 * @property {SearchItem[]} items The results on screen.
 * @property {SearchItem[]} hits The tasks and runs the server found for the text typed.
 * @property {number} timer The wait before the server is asked (ms timer id).
 * @property {boolean} asking Whether the server is still looking for tasks and runs.
 * @property {number} active The index of the selected result.
 * @property {HTMLElement|null} before Where the keyboard was when the window opened.
 * @property {() => void} drawFn Draws the results.
 * @property {() => Promise<void>} openFn Opens the window.
 */

/**
 * Wires the Buscar button (#search-toggle) and Ctrl K / Cmd K to the search window. Does nothing on a page
 * without the button.
 * @param {object} [options] As for searchItems: projectId, steps and taskLabel.
 * @returns {{ open: () => Promise<void>, palette: HTMLDialogElement } | null} The window, or null.
 */
export function initSearch(options = {}) {
  const button = document.getElementById('search-toggle');
  if (!button) return null;
  const input = el('input', {
    /* a text field, not type=search: there Esc only empties the field and a second Esc was needed to close (#4054) */
    type: 'text', class: 'search-input', id: 'search-input', role: 'combobox', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'go',
    'aria-expanded': 'true', 'aria-controls': 'search-list', 'aria-autocomplete': 'list', 'aria-label': t('search.label'), placeholder: t('search.placeholder'),
  });
  const list = el('ul', { class: 'plain search-list', id: 'search-list', role: 'listbox', 'aria-label': t('search.results') });
  const empty = el('p', { class: 'muted search-empty', role: 'status', hidden: true });
  const count = el('p', { class: 'search-count', role: 'status' });
  const close = el('button', { type: 'button', class: 'btn small search-close', 'aria-keyshortcuts': 'Escape' }, t('common.close'), el('kbd', { class: 'search-esc', 'aria-hidden': 'true' }, 'Esc'));
  const palette = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'search-dialog', 'aria-label': t('search.title') },
    el('div', { class: 'search-field' }, icon('search', 18), input, close),
    list, empty, count));
  close.addEventListener('click', () => palette.close());
  document.body.appendChild(palette);
  /** @type {SearchState} */
  const state = {
    options, button, input, list, empty, count, palette,
    projects: [],
    items: [],
    hits: [],
    timer: 0,
    asking: false,
    active: 0,
    before: null, // where the keyboard was, to give it back on close
    drawFn: () => draw(state),
    openFn: () => open(state),
  };
  bindSearch(state);
  return { open: state.openFn, palette: state.palette };
}

/** Wires the input, the window and the shortcut of the search.
 *  @param {SearchState} state The search. */
function bindSearch(state) {
  state.input.addEventListener('input', () => { ask(state); state.drawFn(); });   // ask first: "nothing found" must not flash while the server answers (#2303)
  state.input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!state.items.length) return;
      state.active = (state.active + (e.key === 'ArrowDown' ? 1 : state.items.length - 1)) % state.items.length;
      mark(state);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(state, state.active);
    } else if (e.key === 'Escape') {
      e.preventDefault();   // one Esc closes, whatever is typed (#4054)
      state.palette.close();
    }
  });
  /* a click on the backdrop (outside the box) closes it, like Esc */
  state.palette.addEventListener('click', (e) => { if (e.target === state.palette) state.palette.close(); });
  state.palette.addEventListener('close', () => {
    const back = state.before && state.before.isConnected && state.before !== document.body ? state.before : state.button;
    back.focus();
  });
  state.button.addEventListener('click', state.openFn);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      if (state.palette.open) state.palette.close();
      else open(state);
    }
  });
}

/** Marks the selected result and tells it to the field.
 *  @param {SearchState} state The search. */
function mark(state) {
  [...state.list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === state.active)));
  const current = state.list.children[state.active];
  if (current) {
    state.input.setAttribute('aria-activedescendant', current.id);
    if (current.scrollIntoView) current.scrollIntoView({ block: 'nearest' });
  } else state.input.removeAttribute('aria-activedescendant');
}
/** Lists the results of what is typed.
 *  @param {SearchState} state The search. */
function draw(state) {
  const found = state.input.value.trim() === '' ? [] : state.hits;
  state.items = [...searchItems(state.projects, state.input.value, state.options), ...found];
  state.active = 0;
  fill(state.list, ...state.items.map((item, i) => el('li', {
    id: `search-opt-${i}`, role: 'option', class: `search-opt is-${item.kind}`, 'aria-selected': 'false',
    onclick: () => choose(state, i), onmousemove: () => { if (state.active !== i) { state.active = i; mark(state); } },
  }, ...optionParts(item))));
  state.empty.hidden = state.items.length > 0 || state.asking;
  state.empty.textContent = state.items.length ? '' : t('search.none');
  state.count.textContent = state.items.length && state.input.value.trim() ? tn('search.count', state.items.length) : '';
  mark(state);
}
/**
 * What a result shows: its name, written whole on up to two lines (no tip that would cover the next result, #4054),
 * what tells it apart (unless it only repeats what it is), what it is and the keys of a command.
 * @param {SearchItem} item The result.
 * @returns {HTMLElement[]} The parts of its row.
 */
function optionParts(item) {
  const kind = t(`search.kind_${item.kind}`);
  const hint = item.hint && item.hint !== kind ? item.hint : '';
  return [
    el('span', { class: 'search-opt-main' },
      el('span', { class: 'search-opt-label', translate: ['project', 'task', 'image'].includes(item.kind) ? 'no' : null }, item.label),
      hint ? el('span', { class: 'search-opt-hint' }, hint) : null),
    el('span', { class: 'search-opt-kind' }, kind),
    item.keys ? el('kbd', { class: 'search-opt-keys' }, item.keys) : null,
  ];
}

/** Asks the server, after a short wait for the next key, for the tasks and runs of the project that answer what is
 *  typed; an answer for text that is no longer in the field is ignored.
 *  @param {SearchState} state The search. */
function ask(state) {
  window.clearTimeout(state.timer);
  state.hits = [];
  const text = state.input.value.trim();
  const { projectId } = state.options;
  state.asking = !!text && projectId != null && projectId !== '';
  if (!state.asking) return;
  state.timer = window.setTimeout(async () => {
    const hits = await projectHits(projectId, text);
    if (state.input.value.trim() !== text) return;
    state.hits = hits;
    state.asking = false;
    draw(state);
  }, ASK_DELAY);
}
/** Opens the i-th result.
 *  @param {SearchState} state The search.
 *  @param {number} i The index of the result. */
function choose(state, i) {
  const item = state.items[i];
  if (!item) return;
  state.palette.close();
  if (item.run) item.run();
  else goTo(item.href);
}
/** Opens the window and reads the projects.
 *  @param {SearchState} state The search.
 *  @returns {Promise<void>} Settles when the projects are read. */
async function open(state) {
  if (state.palette.open || document.querySelector('dialog[open]')) return;
  state.before = /** @type {HTMLElement|null} */ (document.activeElement);
  document.dispatchEvent(new CustomEvent(PANEL_OPEN, { detail: { panel: 'search' } }));
  state.input.value = '';
  ask(state);
  draw(state);
  state.palette.showModal();
  state.input.focus();
  try {
    state.projects = await api('GET', '/projects?brief=true');   // names and types only: nothing is counted
  } catch (err) {
    state.projects = [];   // the steps of the page on screen can still be found
  }
  if (state.palette.open) draw(state);
}
