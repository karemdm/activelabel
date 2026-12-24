// @ts-check
/* The home page: the list of projects (#862). Its List mode is a table (projects_table.js, #1383); its Blocks mode a
 * grid of cards with a cover of three of its images, its type, its numbers, how far its steps are and the next one.
 * The list comes from GET /projects; the model and steps 4-6 of a row or card are read later, a few at a time, so
 * they never hold the page back. Only the mode on screen reads (the rows in List, the cards in view in Blocks), and
 * each project is read once: both modes share the result (#1600). */
import { taskBadge } from '../cv/common/names.js';
import { segModeOf } from '../cv/common/seg_mode.js';
import { PROGRESS_STEPS, stepState } from '../cv/project/stepper.js';
import { api } from '../shell/api.js';
import { confirmDeleteProject } from '../shell/project_delete.js';
import { focusNeighbour, showDeletedToast, trashLink } from '../shell/trash_undo.js';
import { el, fill, icon } from '../shell/dom.js';
import { fmtDate, fmtMetric, num, t, tr } from '../shell/i18n.js';
import { pager } from '../shell/pager.js';
import { projectMenu } from './project_actions.js';
import { projectsTable, refreshRow } from './projects_table.js';
import { toastError } from '../shell/toast.js';
import { newProjectMenu, openExample } from './new_project_menu.js';
import { emptyState, errorState } from '../shell/widgets.js';
import { DIR_KEY, PAGE_SIZE, SORT_KEY, VIEW_KEY, lastPage, listQuery, readAddress, remember, remembered, rememberedOrder, tableSort, writeAddress } from './projects_query.js';
import { VIEWS, projectToolbar } from './projects_toolbar.js';
import { can } from '../shell/capabilities.js';

/** How many cards read their details at the same time. */
const DETAIL_READS = 3;

/** Reads the page of projects the choice asks for.
 * @param {import('./projects_query.js').Choice} choice What is chosen.
 * @returns {Promise<{items: object[], total: number, all: number, tasks: Record<string, number>}>} The page and the totals. */
const readPage = (choice) => api('GET', `/projects?${listQuery(choice)}`);

/**
 * Draws the page of projects (list or cards, search, filters and paging) into `#projects-root`.
 * @returns {Promise<void>} Resolves when the first page is drawn.
 */
export async function initProjects() {
  const root = document.getElementById('projects-root');
  const head = document.getElementById('new-project-slot');
  const trash = trashLink();
  if (head) fill(head, trash, newProjectMenu());
  showDeletedToast();
  const state = { ...rememberedOrder(), view: remembered(VIEW_KEY, VIEWS, 'local'), ...readAddress(location.search) };
  let first;
  try {
    first = await readPage(state);
  } catch (err) {
    fill(root, errorState(t('common.load_failed')));
    toastError(err);
    return;
  }
  if (!first.all) {
    /* one primary on the page: the empty state's (the header's New project hides) */
    if (head) head.hidden = true;
    fill(root,
      emptyState('images', { title: t('projects.empty_title'), text: t('projects.empty_text'), card: true },
        newProjectMenu(), el('button', { type: 'button', class: 'link-btn', onclick: () => openExample() }, t('projects.open_example')), trashLink()));
    return;
  }
  const list = projectList(root, state, first, () => trash.refresh && trash.refresh());
  /* the rows are drawn again on each change: the live region of the loading text would read them all */
  root.removeAttribute('aria-live');
  fill(root, ...list.nodes);
  list.show(first);
  focusNeighbour(root);   // after a delete the keyboard is on the project next to it, not back at the top of the page
}

/**
 * The list of projects: the toolbar, the table or the blocks of the page on screen and the pager. A change of the
 * search, the type, the order or the page asks the server for that page; the details of a row or card (model, steps,
 * cover) are read for the projects of the page only, once each.
 * @param {HTMLElement} host The element the list is in (it is marked busy while a page is read).
 * @param {import('./projects_toolbar.js').Chosen} state What is chosen (kept up to date here).
 * @param {{tasks: Record<string, number>, all: number}} first The first answer (its counts draw the type chips).
 * @param {() => void} [trashChanged] Called when a delete or an Undo changed what the Trash holds.
 * @returns {{nodes: HTMLElement[], show: (answer: object) => void}} What goes on the page, and a way to show the first answer.
 */
function projectList(host, state, first, trashChanged = () => {}) {
  const status = el('p', { class: 'pl-status', role: 'status' });
  const none = el('div', { class: 'pl-none', hidden: true });
  const tableBox = el('div', { class: 'pt-panel' });
  const grid = el('ul', { class: 'project-grid' });
  const pagerBox = el('div', { class: 'pl-pager' });
  const cache = detailsCache();
  const run = { seq: 0, push: false, stop: () => {}, answer: /** @type {any} */ (first) };
  /* a page that is empty because it lies past the end (projects deleted, a narrower search, an old address) */
  const pastTheEnd = (answer) => !answer.items.length && answer.total > 0 && state.page > lastPage(answer.total);
  const load = async () => {
    const mine = ++run.seq;
    host.setAttribute('aria-busy', 'true');
    try {
      const answer = await readPage(state);
      if (mine !== run.seq) return;   // a later change asked again: this answer is old
      if (pastTheEnd(answer)) { state.page = lastPage(answer.total); await load(); return; }
      paint(answer);
    } catch (err) {
      if (mine === run.seq) toastError(err);
    } finally {
      if (mine === run.seq) host.removeAttribute('aria-busy');
    }
  };
  /* the row leaves the list at once, in place: the list is read again and the toast with Undo shows on this page; Undo reads it
     again and the project is back where its order puts it (restoring keeps its dates) (#2367) */
  const afterDelete = async () => {
    await load();
    if (!run.answer.all) { location.reload(); return; }   // the last project went: the page with the empty state shows the toast
    showDeletedToast(async () => { await load(); trashChanged(); }, true);
    focusNeighbour(host);
    trashChanged();
  };
  const actions = { onChange: () => load(), onDelete: (p) => deleteProject(p, afterDelete) };
  const detailsOf = (p) => {
    const read = cache.known.get(p.id);
    const steps = projectSteps(p, read && read.details);
    return { steps, next: nextStep(steps), model: read ? read.model : null };   // null: not read yet
  };
  const paint = (answer) => {
    run.answer = answer;
    run.stop();
    const asList = state.view === 'list' || isPhone();
    grid.hidden = asList;
    tableBox.hidden = !asList;
    if (asList) {
      const onSort = ({ key, dir }) => { Object.assign(state, { sort: key, desc: dir === 'descending', page: 0 }); remember(SORT_KEY, key); remember(DIR_KEY, state.desc ? 'desc' : 'asc'); toolbar.sync(); load(); };
      fill(tableBox, projectsTable({ projects: answer.items, sort: tableSort(state), onSort, detailsOf, actions }));
      run.stop = watchRows(answer.items, cache, (p) => refreshRow(tableBox, p, detailsOf(p)));
    } else {
      const cards = answer.items.map((p) => [p, projectCard(p, actions)]);
      fill(grid, ...cards.map(([, card]) => el('li', null, card)));
      run.stop = watchCards(cards, cache);
    }
    toolbar.node.classList.toggle('is-list', asList);
    toolbar.count(answer.tasks);
    status.textContent = t('projects.shown', { n: num(answer.total), total: num(answer.all) });
    status.hidden = answer.total > PAGE_SIZE;   // the pager says "1–50 of 252": one count on the page, not two
    none.hidden = answer.total > 0;
    const focused = pagerBox.contains(document.activeElement);   // the pager is drawn again: the keyboard stays on the page number
    fill(pagerBox, answer.total > PAGE_SIZE ? pager({ page: state.page, size: PAGE_SIZE, total: answer.total, onGo: turn, id: 'pl-pager' }) : null);
    if (focused) /** @type {HTMLElement|null} */ (pagerBox.querySelector('[aria-current="page"]'))?.focus();
    const address = `${location.pathname}${writeAddress(location.search, state)}${location.hash}`;
    if (address !== `${location.pathname}${location.search}${location.hash}`) history[run.push ? 'pushState' : 'replaceState'](history.state, '', address);   // a page the person turns to is a Back stop; typing and filtering are not
    run.push = false;
  };
  const go = (page) => { state.page = page; load().then(() => window.scrollTo({ top: 0 })); };
  const turn = (page) => { run.push = true; go(page); };
  /* Back and Forward between pages: the address is the choice, so the list is read again from it */
  window.addEventListener('popstate', () => {
    const asked = readAddress(location.search);
    if (asked.page !== state.page || asked.query !== state.query.trim() || asked.task !== state.task) location.reload();
  });
  const toolbar = projectToolbar({ tasks: first.tasks, state, onChange: (refetch) => (refetch ? load() : paint(run.answer)) });
  if (typeof matchMedia === 'function') matchMedia(PHONE_QUERY).addEventListener('change', () => paint(run.answer));
  fill(none, el('p', { class: 'muted' }, t('projects.none_found')),
    el('button', { type: 'button', class: 'btn', onclick: () => { toolbar.reset(); load(); } }, t('projects.clear_filters')));
  return { nodes: [toolbar.node, status, none, tableBox, grid, pagerBox], show: (answer) => (pastTheEnd(answer) ? go(lastPage(answer.total)) : paint(answer)) };
}

/**
 * The address of the project the list shows next to this one (the one after it, or before when it is the last).
 * @param {number} id The project.
 * @returns {string} The address, or '' when the list does not show another project.
 */
export function neighbourOf(id) {
  const links = [...document.querySelectorAll('#projects-root a[href^="/projects/"]')].map((a) => a.getAttribute('href') || '');
  const hrefs = [...new Set(links.filter((h) => /^\/projects\/\d+$/.test(h)))];
  const at = hrefs.indexOf(`/projects/${id}`);
  return at < 0 ? '' : hrefs[at + 1] || hrefs[at - 1] || '';
}

/**
 * Asks to delete the project (it goes to the Trash) and, once it is gone, lets the list say so.
 * @param {{id: number, name: string}} p The project.
 * @param {() => Promise<void>} afterDelete Draws the list without it and shows the toast with Undo.
 */
async function deleteProject(p, afterDelete) {
  try {
    /* the dialog stays open, buttons off, until the project is gone; then the page is built again: nothing of the project stays in its reads */
    const ok = await confirmDeleteProject({ id: p.id, name: p.name, next: neighbourOf(p.id) });
    if (ok) await afterDelete();
  } catch (err) {
    toastError(err);
  }
}

/** Up to this width the page is always the List: the toggle is hidden (#1384). */
const PHONE_QUERY = '(max-width: 767px)';
/**
 * Whether the window is as narrow as a phone, where the page is always the List.
 * @returns {boolean} True on a phone-sized window.
 */
const isPhone = () => typeof matchMedia === 'function' && matchMedia(PHONE_QUERY).matches;

/**
 * Where each step of a project stands, from what is known of it (Explore aside: its map is read on the project
 * page only): the list gives the first steps;
 * `details` (read later) the versions, trainings and models.
 * @param {object} p The project, as GET /projects gives it.
 * @param {{datasetCount?: number, runCount?: number, runActive?: number, modelCount?: number}} [details] What
 *   was read of the project's last three steps (`runCount` is the finished runs: a failed or canceled one is not a training done).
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
        el('h2', null, el('a', { class: 'pc-link', href, translate: 'no' }, p.name)),
        el('span', { class: 'project-id' }, `#${p.id}`),
        projectMenu(p, 'pc-menu', actions)),
      taskBadge(p.task, segModeOf(p)),
      p.description ? el('p', { class: 'project-desc', translate: 'no' }, p.description) : null,
      el('dl', { class: 'pc-meta' },
        meta(t('project.images'), num(c.active || 0)),
        meta(t(can(p, 'numeric_targets') ? 'projects.targets' : 'projects.classes'), num(p.class_count ?? (p.classes || []).length)),
        meta(t('projects.model'), el('span', { class: 'skeleton', 'aria-hidden': 'true' }), 'pc-model')),
      stepsBar(steps),
      el('div', { class: 'pc-foot' },
        el('span', { class: 'project-created', title: `${t('projects.updated')} ${fmtDate(p.updated || p.created)}` }, fmtDate(p.updated || p.created)),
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
    ...(runs ? { runCount: (runs.counts || {}).done || 0, runActive: (runs.active || []).length } : {}),   // only a finished run is a training done (#2219)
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
function detailsCache() {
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
  card.querySelector('.pc-model dd').textContent = read.model || '—';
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
 * @returns {() => void} Stops the reads that did not start yet.
 */
function watchRows(projects, cache, drawn) {
  const waiting = [...projects];
  const pump = () => {
    const p = waiting.shift();
    if (!p) return;
    cache.details(p).then(() => drawn(p)).catch(() => {}).finally(pump);
  };
  for (let i = 0; i < DETAIL_READS; i += 1) pump();
  return () => { waiting.length = 0; };   // a page left: its rows that did not start reading never will
}

/** Reads the details of each card once it is in view, DETAIL_READS at a time. Returns a function that stops it. */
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
  if (typeof IntersectionObserver === 'undefined') { cards.forEach(queue); return () => { waiting.length = 0; }; }
  const byCard = new Map(cards.map(([p, card]) => [card, p]));
  const seen = new IntersectionObserver((entries) => {
    entries.filter((e) => e.isIntersecting).forEach((e) => {
      seen.unobserve(e.target);
      queue([byCard.get(e.target), e.target]);
    });
  }, { rootMargin: '200px' });
  cards.forEach(([, card]) => seen.observe(card));
  return () => { seen.disconnect(); waiting.length = 0; };
}
