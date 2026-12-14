// @ts-check
/* The home page: the list of projects (#862). Each project is a card with a cover of three of its images, its
 * type, its numbers (images, classes, current model), how far its six steps are and the next one, and a menu
 * that opens any step. The list comes from GET /projects; the cover, the model and steps 4-6 of a card are read
 * once it comes into view, a few cards at a time, so they never hold the page back. */
import { TASKS, taskBadge, taskName } from '../cv/names.js';
import { QUEUE_ROWS, STEP_OF, queueRows } from '../cv/queue.js';
import { segModeOf } from '../cv/seg_mode.js';
import { STEPS, stepState } from '../cv/stepper.js';
import { api } from '../shell/api.js';
import { menuButton } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { fmtDate, fmtDateTime, fmtMetric, num, runName, t, tr } from '../shell/i18n.js';
import { fold } from '../shell/search.js';
import { toastError } from '../shell/toast.js';
import { openPackageImport } from './package_import.js';
import { emptyState, errorState, progressBar, statusBadge } from '../shell/widgets.js';

/** How many cards read their details at the same time. */
const DETAIL_READS = 3;

export async function initProjects() {
  const root = document.getElementById('projects-root');
  const importPackage = document.getElementById('import-package-btn');
  if (importPackage) importPackage.addEventListener('click', () => openPackageImport());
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
    const headNew = document.getElementById('new-project-link');
    if (headNew) headNew.hidden = true;
    fill(root,
      emptyState('images', { title: t('projects.empty_title'), text: t('projects.empty_text'), card: true },
        el('a', { class: 'btn primary big', href: '/projects/new' }, t('projects.create_first')),
        el('a', { class: 'btn big', href: '/projects/import' }, t('projects.import_first'))));
    return;
  }
  const cards = projects.map((p) => [p, projectCard(p)]);
  const items = new Map(cards.map(([p, card]) => [p, el('li', null, card)]));
  const grid = el('ul', { class: 'project-grid' });
  const newItem = el('li', null, newProjectCard());
  const status = el('p', { class: 'pl-status', role: 'status' });
  const none = el('div', { class: 'pl-none', hidden: true });
  const state = { query: '', task: '', sort: remembered(SORT_KEY, SORTS), view: remembered(VIEW_KEY, VIEWS) };
  const apply = () => {
    const shown = sortProjects(filterProjects(projects, state), state.sort);
    fill(grid, ...shown.map((p) => items.get(p)), newItem);
    grid.classList.toggle('is-list', state.view === 'list');
    status.textContent = t('projects.shown', { n: num(shown.length), total: num(projects.length) });
    none.hidden = shown.length > 0;
  };
  const toolbar = projectToolbar(projects, state, apply);
  fill(none, el('p', { class: 'muted' }, t('projects.none_found')),
    el('button', { type: 'button', class: 'btn', onclick: () => { toolbar.reset(); apply(); } }, t('projects.clear_filters')));
  /* the cards are drawn again on each filter: the live region of the loading text would read them all */
  root.removeAttribute('aria-live');
  const jobs = jobsPanel();
  const feed = activityPanel();
  feed.add(projects.flatMap((p) => projectEvents(p)));
  fill(root, statsStrip(workspaceStats(projects)), toolbar.node, status, none, grid,
    el('div', { class: 'pl-activity' }, jobs.node, feed.node));
  apply();
  watchCards(cards, (p, answers) => feed.add(projectEvents(p, answers).filter((e) => e.kind !== 'created')));
  followQueue(jobs);
}
/** How many lines the recent activity shows. */
const ACTIVITY_LIMIT = 8;

/**
 * What happened in a project, newest first: its creation and, once its details were read, its data versions
 * and its finished, failed or cancelled trainings.
 * @param {object} p The project, as GET /projects gives it.
 * @param {{datasets?: object|null, runs?: object|null}} [answers] The answers of GET /projects/{id}/datasets
 *   and /runs, when the card read them.
 * @returns {Array<{kind: 'created'|'dataset'|'run', when: string, tone: string, icon: string, text: string, href: string,
 *   project: string}>} The events.
 */
export function projectEvents(p, { datasets = null, runs = null } = {}) {
  const href = `/projects/${p.id}`;
  const event = (kind, when, tone, glyph, text, step) => ({ kind, when: String(when || ''), tone, icon: glyph, text, href: step ? `${href}#${step}` : href, project: p.name });
  const events = [];
  if (p.created) events.push(event('created', p.created, 'neutral', 'plus', t('projects.ev_created'), ''));
  for (const v of (datasets && datasets.versions) || []) {
    if (v.created) events.push(event('dataset', v.created, 'neutral', 'copy', t('projects.ev_dataset', { n: runName(v.version) }), 'datasets'));
  }
  const ENDED = { done: ['ok', 'check', 'projects.ev_run_done'], failed: ['bad', 'error', 'projects.ev_run_failed'], cancelled: ['neutral', 'close', 'projects.ev_run_cancelled'] };
  for (const r of (runs && runs.runs) || []) {
    const ended = ENDED[r.status];
    if (ended) events.push(event('run', r.finished || r.created, ended[0], ended[1], t(ended[2], { n: runName(r.number) }), 'training'));
  }
  return events.sort((a, b) => b.when.localeCompare(a.when));
}

/**
 * Draws the running jobs from the queue of the sidebar (cv/queue.js), which keeps reading it: the card shows
 * the last read at once and each new one, so a job started later (another tab, the API) appears by itself.
 * The listener goes when the card leaves the page.
 * @param {{node: HTMLElement, draw: (rows: object[]) => void}} jobs The jobs card.
 */
function followQueue(jobs) {
  const last = queueRows();
  if (last) jobs.draw(last);
  const onRows = (e) => {
    if (!jobs.node.isConnected) { document.removeEventListener(QUEUE_ROWS, onRows); return; }
    jobs.draw((e.detail && e.detail.rows) || []);
  };
  document.addEventListener(QUEUE_ROWS, onRows);
}

/** The running jobs of every project (the heavy work of the queue), with a way to the queue panel. */
function jobsPanel() {
  const list = el('ul', { class: 'pl-jobs' });
  const toggle = document.getElementById('queue-toggle');
  const node = el('section', { class: 'card pl-panel', 'aria-labelledby': 'pl-jobs-title' },
    el('div', { class: 'pl-panel-head' },
      el('h2', { id: 'pl-jobs-title' }, t('projects.jobs_title')),
      /* the panel closes on a click outside it: this click must not reach the page after opening it */
      toggle ? el('button', { type: 'button', class: 'btn small', onclick: (e) => { e.stopPropagation(); toggle.click(); } }, t('projects.jobs_queue')) : null),
    list);
  const draw = (rows) => fill(list, ...(rows.length ? rows.map(jobRow) : [el('li', { class: 'pl-empty' }, t('projects.jobs_none'))]));
  draw([]);
  return { node, draw };
}

/**
 * One running or waiting job: its state, what it is, its project (a link to the step that follows it) and,
 * while it runs, its progress.
 * @param {object} row A row of the queue, as rowsFromQueue gives it.
 * @returns {HTMLElement} The line.
 */
export function jobRow(row) {
  const name = tr(`job.kind.${row.kind}`, row.kind);
  const running = row.status === 'running';
  /* the queue gives an empty project_name for a project that no longer exists: no link to it */
  const gone = Boolean(row.project_id) && !row.project_name;
  const href = row.project_id && !gone ? `/projects/${row.project_id}#${STEP_OF[row.kind] || 'images'}` : null;
  return el('li', { class: `pl-job st-${row.status}`, 'data-job': row.id },
    el('div', { class: 'pl-job-top' },
      statusBadge(row.status, running ? t('queue.running') : t('queue.waiting')),
      el('strong', null, name),
      href ? el('a', { href }, row.project_name) : null,
      gone ? el('span', { class: 'muted' }, t('projects.job_project_deleted')) : null),
    running
      ? el('div', { class: 'pl-job-progress' }, progressBar(row.done, row.total, name), row.total ? el('span', { class: 'muted small' }, `${num(row.done)} / ${num(row.total)}`) : null)
      : null);
}

/** The recent activity: the newest ACTIVITY_LIMIT events of the projects read so far. */
function activityPanel() {
  const list = el('ul', { class: 'pl-feed' });
  const node = el('section', { class: 'card pl-panel', 'aria-labelledby': 'pl-feed-title' },
    el('div', { class: 'pl-panel-head' }, el('h2', { id: 'pl-feed-title' }, t('projects.activity_title'))),
    list);
  let events = [];
  const add = (more) => {
    events = [...events, ...more].sort((a, b) => b.when.localeCompare(a.when)).slice(0, ACTIVITY_LIMIT);
    fill(list, ...events.map((e) => el('li', null,
      el('span', { class: `pl-ev-ic tone-${e.tone}`, 'aria-hidden': 'true' }, icon(e.icon, 14)),
      el('div', null, el('a', { href: e.href }, e.text), el('small', null, `${e.project} · ${fmtDateTime(e.when)}`)))));
  };
  return { node, add };
}

/** Where the order and the view of the list are kept for the session. */
export const SORT_KEY = 'al-projects-sort';
export const VIEW_KEY = 'al-projects-view';
/** The orders of the list (the first is the default) and its two views. */
export const SORTS = ['updated', 'name', 'images', 'created'];
const VIEWS = ['grid', 'list'];

/** A choice kept in sessionStorage, or the first of `allowed` when none (or an unknown one) is kept. */
function remembered(key, allowed) {
  let value = null;
  try { value = sessionStorage.getItem(key); } catch { /* storage blocked: the default */ }
  return allowed.includes(value) ? value : allowed[0];
}

/** Keeps a choice for the session; without storage it lasts as long as the page. */
function remember(key, value) {
  try { sessionStorage.setItem(key, value); } catch { /* storage blocked */ }
}

/**
 * The totals of the workspace, from what GET /projects already gives (no read per project).
 * @param {object[]} projects The projects.
 * @returns {{projects: number, images: number, annotated: number}} How many projects, images and annotated images.
 */
export function workspaceStats(projects) {
  const sum = (key) => projects.reduce((total, p) => total + ((p.counts || {})[key] || 0), 0);
  return { projects: projects.length, images: sum('active'), annotated: sum('annotated') };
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

/** The totals of the workspace above the list. */
function statsStrip(stats) {
  const item = (label, value) => el('div', null, el('dt', null, label), el('dd', null, num(value)));
  return el('dl', { class: 'ws-stats' },
    item(t('projects.stat_projects'), stats.projects),
    item(t('project.images'), stats.images),
    item(t('projects.stat_annotated'), stats.annotated));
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
    remember(VIEW_KEY, view);
    views.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === view ? 'true' : 'false'));
    apply();
  };
  fill(views, ...VIEWS.map((view) => el('button', {
    type: 'button', class: 'icon-btn', 'data-view': view, 'aria-label': t(`projects.view_${view}`), title: t(`projects.view_${view}`),
    'aria-pressed': view === state.view ? 'true' : 'false', onclick: () => pickView(view),
  }, icon(view, 18))));
  const node = el('div', { class: 'pl-toolbar' },
    el('label', { class: 'pl-search', for: 'projects-search' }, icon('search', 16), el('span', { class: 'sr-only' }, t('projects.search_label')), search),
    chips,
    el('label', { class: 'pl-sort', for: 'projects-sort' }, el('span', null, t('projects.sort')), sort),
    views);
  const reset = () => { search.value = ''; state.query = ''; state.task = ''; mark(); };
  return { node, reset };
}

/**
 * Where each of the six steps of a project stands, from what is known of it: the list gives the first three;
 * `details` (read later) the versions, trainings and models.
 * @param {object} p The project, as GET /projects gives it.
 * @param {{datasetCount?: number, runCount?: number, runActive?: number, modelCount?: number}} [details] What
 *   was read of the project's last three steps.
 * @returns {Array<{step: string, state: 'done'|'attention'|'busy'|'todo'}>} The six steps in order.
 */
export function projectSteps(p, details = {}) {
  const ctx = { project: p, ...details };
  return STEPS.map((step) => ({ step, state: stepState(step, ctx) }));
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
 * @returns {HTMLElement} The card.
 */
export function projectCard(p) {
  const c = p.counts || {};
  const href = `/projects/${p.id}`;
  const steps = projectSteps(p);
  const go = (to) => () => location.assign(to);
  return el('article', { class: `project-card card task-${p.task}`, 'data-project': String(p.id) },
    el('div', { class: 'pc-cover', 'aria-hidden': 'true' },
      el('span', { class: 'pc-media' }), el('span', { class: 'pc-media' }), el('span', { class: 'pc-media' })),
    el('div', { class: 'pc-body' },
      el('div', { class: 'pc-title' },
        el('h2', null, el('a', { class: 'pc-link', href }, p.name)),
        el('span', { class: 'project-id' }, `#${p.id}`),
        menuButton('more', t('projects.actions', { name: p.name }), () => [
          { label: t('projects.open'), onclick: go(href) },
          ...STEPS.map((s) => ({ label: t(`step.${s}`), onclick: go(`${href}#${s}`) })),
        ], 'pc-menu')),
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

/** The six steps as a bar of six segments, done ones in the colour of the type; its name says how many. */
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

/** The last card: a dashed one that makes a new project. */
function newProjectCard() {
  return el('a', { class: 'pc-new card', href: '/projects/new' },
    icon('plus', 24), el('span', { class: 'pc-new-title' }, t('projects.new')), el('span', { class: 'muted' }, t('projects.new_hint')));
}

/**
 * Reads the details of a card (its cover, its versions, trainings and models) and draws them in. A failed read
 * leaves the neutral cover and the dash: the card stays right about what the list said.
 * @param {object} p The project.
 * @param {HTMLElement} card Its card.
 * @returns {Promise<{datasets: object|null, runs: object|null}>} The versions and trainings read (null when a
 *   read failed), for the recent activity.
 */
export async function loadCardDetails(p, card) {
  const base = `/projects/${p.id}`;
  const [images, datasets, runs, models] = await Promise.all([
    api('GET', `${base}/images?limit=3`).catch(() => null),
    api('GET', `${base}/datasets`).catch(() => null),
    api('GET', `${base}/runs`).catch(() => null),
    api('GET', `${base}/models`).catch(() => null),
  ]);
  const media = card.querySelectorAll('.pc-media');
  ((images && images.items) || []).slice(0, media.length).forEach((img, i) => {
    media[i].appendChild(el('img', { src: `/api${base}/images/${img.id}/thumb`, alt: '', loading: 'lazy', decoding: 'async' }));
  });
  const runList = runs ? runs.runs || [] : null;
  const details = {
    ...(datasets ? { datasetCount: (datasets.versions || []).length } : {}),
    ...(runList ? { runCount: runList.length, runActive: runList.filter((r) => r.status === 'queued' || r.status === 'running').length } : {}),
    ...(models ? { modelCount: (models.models || []).length } : {}),
  };
  const line = models ? modelLine(models) : '';
  if (line) card.querySelector('.pc-model dd').textContent = line;
  const steps = projectSteps(p, details);
  card.querySelector('.pc-steps').replaceWith(stepsBar(steps));
  card.querySelector('.pc-next').replaceWith(nextLink(`/projects/${p.id}`, steps));
  return { datasets, runs };
}

/** Reads the details of each card once it is in view, DETAIL_READS at a time, and hands the answers to `onRead`. */
function watchCards(cards, onRead) {
  const waiting = [];
  let reading = 0;
  const pump = () => {
    while (reading < DETAIL_READS && waiting.length) {
      const [p, card] = waiting.shift();
      reading += 1;
      loadCardDetails(p, card).then((answers) => onRead(p, answers)).catch(() => {}).finally(() => { reading -= 1; pump(); });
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
