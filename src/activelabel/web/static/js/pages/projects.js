// @ts-check
/* The home page: the list of projects (#862). Its List mode is a table (projects_table.js, #1383); its Blocks mode a
 * grid of cards with a cover of three of its images, its type, its numbers, how far its steps are and the next one.
 * The list comes from GET /projects; the model and steps 4-6 of a row or card are read later, a few at a time, so
 * they never hold the page back. Only the mode on screen reads (the rows in List, the cards in view in Blocks), and
 * each project is read once: both modes share the result (#1600). */
import { TASKS, taskBadge, taskName } from '../cv/common/names.js';
import { segModeOf } from '../cv/common/seg_mode.js';
import { PROGRESS_STEPS, stepState } from '../cv/project/stepper.js';
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { fmtDate, fmtMetric, num, t, tr } from '../shell/i18n.js';
import { fold } from '../shell/search.js';
import { projectMenu } from './project_actions.js';
import { projectsTable, refreshRow } from './projects_table.js';
import { toastError } from '../shell/toast.js';
import { newProjectMenu, openExample } from './new_project_menu.js';
import { emptyState, errorState } from '../shell/widgets.js';
import { readItem, writeItem } from '../shell/storage.js';

/** How many cards read their details at the same time. */
const DETAIL_READS = 3;

export async function initProjects() {
  const root = document.getElementById('projects-root');
  const head = document.getElementById('new-project-slot');
  if (head) fill(head, newProjectMenu());
  let list;
  try {
    list = await api('GET', '/projects');
  } catch (err) {
    fill(root, errorState(t('common.load_failed')));
    toastError(err);
    return;
  }
  const projects = Array.isArray(list) ? list : (list && list.items) || [];
  if (!projects.length) {
    /* one primary on the page: the empty state's (the header's New project hides) */
    if (head) head.hidden = true;
    fill(root,
      emptyState('images', { title: t('projects.empty_title'), text: t('projects.empty_text'), card: true },
        newProjectMenu(), el('button', { type: 'button', class: 'link-btn', onclick: () => openExample() }, t('projects.open_example'))));
    return;
  }
  const actions = { onChange: (p) => redraw(p), onDelete: deleteProject };
  const cards = projects.map((p) => [p, projectCard(p, actions)]);
  const items = new Map(cards.map(([p, card]) => [p, el('li', null, card)]));
  const grid = el('ul', { class: 'project-grid' });
  const status = el('p', { class: 'pl-status', role: 'status' });
  const none = el('div', { class: 'pl-none', hidden: true });
  const tableBox = el('div', { class: 'pt-panel' });
  const cache = detailsCache();
  const state = { query: '', task: '', sort: remembered(SORT_KEY, SORTS), view: remembered(VIEW_KEY, VIEWS, localStorage), tsort: DEFAULT_TABLE_SORT };
  const detailsOf = (p) => {
    const read = cache.known.get(p.id);
    const steps = projectSteps(p, read && read.details);
    return { steps, next: nextStep(steps), model: (read && read.model) || '' };
  };
  const rowsWatcher = once(() => watchRows(projects, cache, (p) => refreshRow(tableBox, p, detailsOf(p))));
  const cardsWatcher = once(() => watchCards(cards, cache));
  const apply = () => {
    const list = state.view === 'list' || isPhone();
    const filtered = filterProjects(projects, state);
    grid.hidden = list;
    tableBox.hidden = !list;
    if (list) {
      rowsWatcher.start();
      fill(tableBox, projectsTable({
        projects: filtered, sort: state.tsort, detailsOf, onSort: (s) => { state.tsort = s; apply(); }, actions,
      }));
    } else {
      fill(grid, ...sortProjects(filtered, state.sort).map((p) => items.get(p)));
      cardsWatcher.start();
    }
    toolbar.node.classList.toggle('is-list', list);
    status.textContent = t('projects.shown', { n: num(filtered.length), total: num(projects.length) });
    none.hidden = filtered.length > 0;
  };
  /* a rename or a new description: the card is drawn again with the new text, the table by `apply` */
  const redraw = (p) => {
    const card = projectCard(p, actions);
    fill(items.get(p), card);
    loadCardDetails(p, card, cache).catch(() => {});
    apply();
  };
  const toolbar = projectToolbar(projects, state, apply);
  if (typeof matchMedia === 'function') matchMedia(PHONE_QUERY).addEventListener('change', apply);
  fill(none, el('p', { class: 'muted' }, t('projects.none_found')),
    el('button', { type: 'button', class: 'btn', onclick: () => { toolbar.reset(); apply(); } }, t('projects.clear_filters')));
  /* the rows are drawn again on each filter: the live region of the loading text would read them all */
  root.removeAttribute('aria-live');
  fill(root, toolbar.node, status, none, tableBox, grid);
  apply();
}

/** A function that runs its work the first time `start` is called, and never again. */
function once(work) {
  let started = false;
  return { start: () => { if (!started) { started = true; work(); } } };
}

/** Asks for the name of the project again and deletes it with all its files. */
async function deleteProject(p) {
  try {
    /* the dialog stays open, buttons off, until the project is gone; then the page is built again: nothing of the project stays in its reads */
    const ok = await confirmDialog({
      title: t('delete.title'), text: t('delete.text', { name: p.name }), confirmLabel: t('delete.confirm'), requireText: p.name,
      work: () => api('DELETE', `/projects/${p.id}`, { json: { confirm_name: p.name } }),
    });
    if (ok) location.reload();
  } catch (err) {
    toastError(err);
  }
}

/** Where the order (for the session) and the view (for the browser) of the list are kept. */
export const SORT_KEY = 'al-projects-sort';
export const VIEW_KEY = 'al-projects-view';
/** The orders of the list (the first is the default) and its two views. */
export const SORTS = ['updated', 'name', 'images', 'created'];
const VIEWS = ['list', 'grid'];
/** Up to this width the page is always the List: the toggle is hidden (#1384). */
const PHONE_QUERY = '(max-width: 767px)';
const isPhone = () => typeof matchMedia === 'function' && matchMedia(PHONE_QUERY).matches;
/** The order of the table at first: last updated on top. */
const DEFAULT_TABLE_SORT = /** @type {{key: string, dir: 'ascending'|'descending'}} */ ({ key: 'updated', dir: 'descending' });

/** A choice kept in `store` (the session by default), or the first of `allowed` when none (or an unknown one) is kept. */
function remembered(key, allowed, store = sessionStorage) {
  const value = readItem(key, null, store);
  return allowed.includes(value) ? value : allowed[0];
}

/** Keeps a choice in `store` (the session by default); without storage it lasts as long as the page. */
function remember(key, value, store = sessionStorage) {
  writeItem(key, value, store);
}

/**
 * The projects that match the search text (name, description, type, "#id"; accents and case do not matter)
 * and the chosen type.
 * @param {object[]} projects The projects.
 * @param {{query?: string, task?: string}} filters The search text and the type ('' for every type).
 * @returns {object[]} The matching projects, in the same order.
 */
export function filterProjects(projects, { query = '', task = '' } = {}) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  return projects.filter((p) => {
    if (task && p.task !== task) return false;
    const text = fold(`${p.name} ${p.description || ''} ${taskName(p.task)} #${p.id}`);
    return words.every((w) => text.includes(w));
  });
}

/**
 * The projects in the chosen order: last updated, name, most images or last created first.
 * @param {object[]} projects The projects.
 * @param {string} sort One of SORTS.
 * @returns {object[]} A new, sorted list (ties by id).
 */
export function sortProjects(projects, sort) {
  const when = (p) => String(p.updated || p.created || '');
  const by = {
    updated: (a, b) => when(b).localeCompare(when(a)),
    created: (a, b) => String(b.created || '').localeCompare(String(a.created || '')),
    name: (a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base', numeric: true }),
    images: (a, b) => ((b.counts || {}).active || 0) - ((a.counts || {}).active || 0),
  }[sort] || (() => 0);
  return [...projects].sort((a, b) => by(a, b) || a.id - b.id);
}

/**
 * The search, the type chips (with how many projects each), the order and the view. Each change updates
 * `state` and calls `apply`.
 * @param {object[]} projects The projects.
 * @param {{query: string, task: string, sort: string, view: string}} state What is chosen.
 * @param {() => void} apply Draws the list again.
 * @returns {{node: HTMLElement, reset: () => void}} The toolbar, and a way to clear the search and the type.
 */
function projectToolbar(projects, state, apply) {
  const search = el('input', { type: 'search', id: 'projects-search', placeholder: t('projects.search_placeholder'), autocomplete: 'off' });
  search.addEventListener('input', () => { state.query = search.value; apply(); });
  const types = TASKS.filter((task) => projects.some((p) => p.task === task));
  const chips = el('div', { class: 'pl-chips', role: 'group', 'aria-label': t('projects.filter_type') });
  const mark = () => chips.querySelectorAll('.chip-btn').forEach((b) => {
    const on = b.dataset.task === state.task;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const chip = (task, label, count) => el('button', {
    type: 'button', class: 'chip-btn', 'data-task': task, onclick: () => { state.task = task; mark(); apply(); },
  }, label, el('span', { class: 'count' }, num(count)));
  fill(chips, chip('', t('projects.all'), projects.length),
    ...types.map((task) => chip(task, taskName(task), projects.filter((p) => p.task === task).length)));
  mark();
  const sort = el('select', { id: 'projects-sort' }, ...SORTS.map((s) => el('option', { value: s }, t(`projects.sort_${s}`))));
  sort.value = state.sort;
  sort.addEventListener('change', () => { state.sort = sort.value; remember(SORT_KEY, state.sort); apply(); });
  const views = el('div', { class: 'pl-view', role: 'group', 'aria-label': t('projects.view') });
  const pickView = (view) => {
    state.view = view;
    remember(VIEW_KEY, view, localStorage);
    views.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === view ? 'true' : 'false'));
    apply();
  };
  fill(views, ...VIEWS.map((view) => el('button', {
    type: 'button', class: 'seg-btn', 'data-view': view,
    'aria-pressed': view === state.view ? 'true' : 'false', onclick: () => pickView(view),
  }, t(`projects.view_${view}`))));
  const node = el('div', { class: 'pl-toolbar' },
    el('label', { class: 'pl-search', for: 'projects-search' }, icon('search', 16), el('span', { class: 'sr-only' }, t('projects.search_label')), search),
    chips,
    el('label', { class: 'pl-sort', for: 'projects-sort' }, el('span', null, t('projects.sort')), sort),
    views);
  const reset = () => { search.value = ''; state.query = ''; state.task = ''; mark(); };
  return { node, reset };
}

/**
 * Where each step of a project stands, from what is known of it (Explore aside: its map is read on the project
 * page only): the list gives the first steps;
 * `details` (read later) the versions, trainings and models.
 * @param {object} p The project, as GET /projects gives it.
 * @param {{datasetCount?: number, runCount?: number, runActive?: number, modelCount?: number}} [details] What
 *   was read of the project's last three steps.
 * @returns {Array<{step: string, state: 'done'|'attention'|'busy'|'todo'}>} The steps in order.
 */
export function projectSteps(p, details = {}) {
  const ctx = { project: p, ...details };
  return PROGRESS_STEPS.map((step) => ({ step, state: stepState(step, ctx) }));
}

/**
 * The step to go on with: the first one that is not done, or none when every step is done.
 * @param {Array<{step: string, state: string}>} steps The steps, as projectSteps gives them.
 * @returns {string} The step, or ''.
 */
export function nextStep(steps) {
  const open = steps.find((s) => s.state !== 'done');
  return open ? open.step : '';
}

/**
 * The model line of a card: the current model, its metric on the validation part and the value.
 * @param {{models?: object[], current?: number|null}} answer The answer of GET /projects/{id}/models.
 * @returns {string} For example "#3 · mAP50 0.812", "#3" without a metric, or '' without a current model.
 */
export function modelLine(answer) {
  const models = (answer && answer.models) || [];
  const current = models.find((m) => m.number === (answer && answer.current));
  if (!current) return '';
  const value = ((current.results || {}).val || {})[current.metric];
  return value == null ? `#${current.number}` : `#${current.number} · ${tr(`tr.metric.${current.metric}`, current.metric)} ${fmtMetric(value)}`;
}

/** One number of a card: what it is above, the value in mono below. */
const meta = (label, value, cls) => el('div', { class: cls }, el('dt', null, label), el('dd', null, value));

/**
 * The card of one project. Its title is the link to the project (the whole card is the click area); the menu
 * and the next step sit above that area and work on their own.
 * @param {object} p The project, as GET /projects gives it.
 * @param {{onChange: (p: object) => void, onDelete: (p: object) => void}} [actions] What its menu does after a
 *   rename or a description, and when Delete is chosen (nothing by default).
 * @returns {HTMLElement} The card.
 */
export function projectCard(p, actions = { onChange: () => {}, onDelete: () => {} }) {
  const c = p.counts || {};
  const href = `/projects/${p.id}`;
  const steps = projectSteps(p);
  return el('article', { class: `project-card card task-${p.task}`, 'data-project': String(p.id) },
    el('div', { class: 'pc-cover', 'aria-hidden': 'true' },
      el('span', { class: 'pc-media' }), el('span', { class: 'pc-media' }), el('span', { class: 'pc-media' })),
    el('div', { class: 'pc-body' },
      el('div', { class: 'pc-title' },
        el('h2', null, el('a', { class: 'pc-link', href }, p.name)),
        el('span', { class: 'project-id' }, `#${p.id}`),
        projectMenu(p, 'pc-menu', actions)),
      taskBadge(p.task, segModeOf(p)),
      p.description ? el('p', { class: 'project-desc' }, p.description) : null,
      el('dl', { class: 'pc-meta' },
        meta(t('project.images'), num(c.active || 0)),
        meta(t(p.task === 'regression' ? 'projects.targets' : 'projects.classes'), num((p.classes || []).length)),
        meta(t('projects.model'), '—', 'pc-model')),
      stepsBar(steps),
      el('div', { class: 'pc-foot' },
        el('span', { class: 'project-created' }, `${t('projects.updated')} ${fmtDate(p.updated || p.created)}`),
        nextLink(href, steps))));
}

/** The steps as a bar of one segment each, done ones in the colour of the type; its name says how many. */
function stepsBar(steps) {
  const done = steps.filter((s) => s.state === 'done').length;
  return el('div', { class: 'pc-steps', role: 'img', 'aria-label': t('projects.steps_done', { n: num(done), total: num(steps.length) }) },
    ...steps.map((s) => el('span', { class: `is-${s.state}`, title: t(`step.${s.step}`) })));
}

/** The link to the next step, or an empty place when every step is done. */
function nextLink(href, steps) {
  const step = nextStep(steps);
  return step
    ? el('a', { class: 'pc-next', href: `${href}#${step}` }, t('projects.next', { step: t(`step.${step}`) }), icon('chevron', 14))
    : el('span', { class: 'pc-next' });
}

/**
 * Reads what a project's last three steps hold: the data versions, the trainings and the models. A failed read
 * leaves its part out, so the steps stay right about what the list said.
 * @param {object} p The project.
 * @returns {Promise<{details: object, model: string}>} The counts for `projectSteps` and the line of the current model.
 */
export async function readDetails(p) {
  const base = `/projects/${p.id}`;
  const [datasets, runs, models] = await Promise.all([
    api('GET', `${base}/datasets?limit=0`).catch(() => null),   // only the count
    api('GET', `${base}/runs?limit=1`).catch(() => null),   // the counts come with the summary of every run (#1775)
    api('GET', `${base}/models`).catch(() => null),
  ]);

  const details = {
    ...(datasets ? { datasetCount: datasets.total } : {}),
    ...(runs ? { runCount: runs.total ?? (runs.runs || []).length, runActive: (runs.active || []).length } : {}),
    ...(models ? { modelCount: (models.models || []).length } : {}),
  };
  return { details, model: models ? modelLine(models) : '' };
}

/**
 * What was read of the projects, so the table and the cards ask the API once per project: the details (versions,
 * trainings, models) and the three images of the cover. Reads that are under way are shared too.
 * @returns {{known: Map<number, {details: object, model: string}>, details: (p: object) => Promise<{details: object, model: string}>, cover: (p: object) => Promise<object|null>}}
 *   `known` holds the details already read; `details` and `cover` read once and answer the same promise after.
 */
export function detailsCache() {
  const known = new Map();
  const reads = new Map();
  const covers = new Map();
  const details = (p) => {
    if (!reads.has(p.id)) reads.set(p.id, readDetails(p).then((read) => { known.set(p.id, read); return read; }));
    return reads.get(p.id);
  };
  const cover = (p) => {
    if (!covers.has(p.id)) covers.set(p.id, api('GET', `/projects/${p.id}/images?limit=3`).catch(() => null));
    return covers.get(p.id);
  };
  return { known, details, cover };
}

/**
 * Reads the details of a card (its cover, its versions, trainings and models) and draws them in. A failed read
 * leaves the neutral cover and the dash: the card stays right about what the list said.
 * @param {object} p The project.
 * @param {HTMLElement} card Its card.
 * @param {ReturnType<typeof detailsCache>} [cache] What was read already (a new one by default).
 * @returns {Promise<void>} Resolves once the card is drawn.
 */
export async function loadCardDetails(p, card, cache = detailsCache()) {
  const base = `/projects/${p.id}`;
  const [images, read] = await Promise.all([cache.cover(p), cache.details(p)]);
  const media = card.querySelectorAll('.pc-media');
  ((images && images.items) || []).slice(0, media.length).forEach((img, i) => {
    media[i].appendChild(el('img', { src: `/api${base}/images/${img.id}/thumb`, alt: '', loading: 'lazy', decoding: 'async' }));
  });
  if (read.model) card.querySelector('.pc-model dd').textContent = read.model;
  const steps = projectSteps(p, read.details);
  card.querySelector('.pc-steps').replaceWith(stepsBar(steps));
  card.querySelector('.pc-next').replaceWith(nextLink(`/projects/${p.id}`, steps));
}

/**
 * Reads the model and the steps of every project for the table, DETAIL_READS at a time, and calls `drawn` as each
 * one arrives (at once for one the cards read already).
 * @param {object[]} projects The projects.
 * @param {ReturnType<typeof detailsCache>} cache Where the reads are kept, by project id.
 * @param {(p: object) => void} drawn Called with a project once its details are in the cache.
 */
function watchRows(projects, cache, drawn) {
  const waiting = [...projects];
  const pump = () => {
    const p = waiting.shift();
    if (!p) return;
    cache.details(p).then(() => drawn(p)).catch(() => {}).finally(pump);
  };
  for (let i = 0; i < DETAIL_READS; i += 1) pump();
}

/** Reads the details of each card once it is in view, DETAIL_READS at a time. */
function watchCards(cards, cache) {
  const waiting = [];
  let reading = 0;
  const pump = () => {
    while (reading < DETAIL_READS && waiting.length) {
      const [p, card] = waiting.shift();
      reading += 1;
      loadCardDetails(p, card, cache).catch(() => {}).finally(() => { reading -= 1; pump(); });
    }
  };
  const queue = (pair) => { waiting.push(pair); pump(); };
  if (typeof IntersectionObserver === 'undefined') { cards.forEach(queue); return; }
  const byCard = new Map(cards.map(([p, card]) => [card, p]));
  const seen = new IntersectionObserver((entries) => {
    entries.filter((e) => e.isIntersecting).forEach((e) => {
      seen.unobserve(e.target);
      queue([byCard.get(e.target), e.target]);
    });
  }, { rootMargin: '200px' });
  cards.forEach(([, card]) => seen.observe(card));
}
