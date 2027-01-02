// @ts-check
/* The home page: the list of projects (#862). Its List mode is a table (projects_table.js, #1383); its Blocks mode a
 * grid of cards with a cover of three of its images, its type, its numbers, how far its steps are and the next one.
 * The list comes from GET /projects with the model and steps 4-6 of each project (#2583): a row reads nothing more.
 * A card reads its cover once it is in view, a few at a time, and each cover is read once (#1600). */
import { taskBadge } from '../cv/common/names.js';
import { segModeOf } from '../cv/common/seg_mode.js';
import { PROGRESS_STEPS, stepState } from '../cv/project/stepper.js';
import { api } from '../shell/api.js';
import { confirmDeleteProject } from '../shell/project_delete.js';
import { focusNeighbour, showDeletedToast, trashLink } from '../shell/trash_undo.js';
import { el, fill, icon } from '../shell/dom.js';
import { fullName } from '../shell/explained.js';
import { fmtDate, fmtMetric, num, t, tn, tr } from '../shell/i18n.js';
import { pager } from '../shell/pager.js';
import { projectMenu } from './project_actions.js';
import { projectsTable } from './projects_table.js';
import { toastError } from '../shell/toast.js';
import { NEW_PATH, openNewProject } from './new.js';
import { firstRun } from './projects_first_run.js';
import { headButtons, importButton } from './new_project_menu.js';
import { errorState } from '../shell/widgets.js';
import { DIR_KEY, PAGE_SIZE, SORT_KEY, VIEW_KEY, lastPage, listQuery, readAddress, remember, remembered, rememberedOrder, tableSort, writeAddress } from './projects_query.js';
import { VIEWS, projectToolbar } from './projects_toolbar.js';
import { can } from '../shell/capabilities.js';
import { forgetThresholds } from '../cv/annotator/review_queue.js';

/** How many cards read their cover at the same time. */
const COVER_READS = 3;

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
  if (head) fill(head, trash, ...headButtons());
  showDeletedToast();
  if (location.pathname === NEW_PATH) openNewProject();   // /projects/new: the list with the New project dialog over it (#4063)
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
    /* the first run (#4064): one primary on the page, the first step's; the head keeps Import a project, as in CL */
    if (head) fill(head, trash, importButton());
    const count = document.getElementById('projects-count');
    if (count) count.textContent = `${t('projects.empty_title')}.`;
    fill(root, firstRun());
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
 * search, the type, the order or the page asks the server for that page, with the model and steps of each project;
 * the cover of a card is read for the cards in view only, once each.
 * @param {HTMLElement} host The element the list is in (it is marked busy while a page is read).
 * @param {import('./projects_toolbar.js').Chosen} state What is chosen (kept up to date here).
 * @param {{tasks: Record<string, number>, all: number}} first The first answer (its counts draw the type chips).
 * @param {() => void} [trashChanged] Called when a delete or an Undo changed what the Trash holds.
 * @returns {{nodes: HTMLElement[], show: (answer: object) => void}} What goes on the page, and a way to show the first answer.
 */
function projectList(host, state, first, trashChanged = () => {}) {
  const status = document.getElementById('projects-count') || el('p', { id: 'projects-count' });   // under the title, as in Continuous Learning (#4061)
  const none = el('div', { class: 'pl-none', hidden: true });
  const tableBox = el('div', { class: 'pt-panel' });
  const grid = el('ul', { class: 'project-grid' });
  const pagerBox = el('div', { class: 'pl-pager' });
  const cover = coverCache();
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
    const { details, model } = progressOf(p);
    const steps = projectSteps(p, details);
    return { steps, next: nextStep(steps), model };
  };
  const paint = (answer) => {
    run.answer = answer;
    run.stop();
    const asList = state.view === 'list' || isPhone();
    const nothing = answer.total === 0;   // no match: the message and Clear filters alone, no empty table head or grid (#3117)
    grid.hidden = asList || nothing;
    tableBox.hidden = !asList || nothing;
    if (asList) {
      const onSort = ({ key, dir }) => { Object.assign(state, { sort: key, desc: dir === 'descending', page: 0 }); remember(SORT_KEY, key); remember(DIR_KEY, state.desc ? 'desc' : 'asc'); toolbar.sync(); load(); };
      fill(tableBox, projectsTable({ projects: answer.items, sort: tableSort(state), onSort, detailsOf, actions }));
      run.stop = () => {};
    } else {
      const cards = answer.items.map((p) => [p, projectCard(p, actions)]);
      fill(grid, ...cards.map(([, card]) => el('li', null, card)));
      run.stop = watchCards(cards, cover);
    }
    toolbar.node.classList.toggle('is-list', asList);
    toolbar.count(answer.tasks);
    status.textContent = countLine(answer.total, answer.all);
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
  return { nodes: [toolbar.node, none, tableBox, grid, pagerBox], show: (answer) => (pastTheEnd(answer) ? go(lastPage(answer.total)) : paint(answer)) };
}

/**
 * The line under the title: how many projects there are, and how many pass the search and the type when they narrow it.
 * @param {number} shown The projects that pass the search and the type.
 * @param {number} all Every project.
 * @returns {string} For example "5 projects", or "3 of 5 projects" with a filter.
 */
export function countLine(shown, all) {
  return shown === all ? tn('projects.count', all, { n: num(all) }) : tn('projects.count_found', all, { shown: num(shown), n: num(all) });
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
    if (!ok) return;
    forgetThresholds(p.id);   // what the review screen kept for it (#4441)
    await afterDelete();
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
 * page only): the counts give the first steps; `details` (see `progressOf`) the versions, trainings and models.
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
 * The model line of a card or row: the current model, its metric on the validation part and the value.
 * @param {{number: number, metric?: string, value?: number|null, latest?: boolean}|null|undefined} model The current
 *   model, as the `progress` of GET /projects gives it (without one, the newest, the one pre-annotation uses: `latest`;
 *   none without a model).
 * @returns {string} For example "#3 · mAP50 0.812", "#3" without a metric, "#3 (latest)" when no model is marked as
 *   current, or '' without a model.
 */
export function modelLine(model) {
  if (!model) return '';
  const line = model.value == null || !model.metric ? `#${model.number}` : `#${model.number} · ${tr(`tr.metric.${model.metric}`, model.metric)} ${fmtMetric(model.value)}`;
  return model.latest ? `${line} · ${t('projects.model_latest')}` : line;
}

/**
 * One number of a card: what it is above, the value in mono below.
 * @param {string} label What the number is.
 * @param {string|Node} value The value.
 * @param {string} [cls] The class of the element.
 * @returns {HTMLElement} The element.
 */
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
  const { details, model } = progressOf(p);
  const steps = projectSteps(p, details);
  return el('article', { class: `project-card card task-${p.task}`, 'data-project': String(p.id) },
    emptyCover(p) || el('div', { class: 'pc-cover', 'aria-hidden': 'true' },
      el('span', { class: 'pc-media' }), el('span', { class: 'pc-media' }), el('span', { class: 'pc-media' })),
    el('div', { class: 'pc-body' },
      el('div', { class: 'pc-title' },
        el('h2', null, fullName(el('a', { class: 'pc-link', href, translate: 'no' }, p.name), p.name)),
        el('span', { class: 'project-id' }, `#${p.id}`),
        projectMenu(p, 'pc-menu', actions)),
      taskBadge(p.task, segModeOf(p)),
      p.description ? el('p', { class: 'project-desc', translate: 'no' }, p.description) : null,
      el('dl', { class: 'pc-meta' },
        meta(t('project.images'), num(c.active || 0)),
        meta(t(can(p, 'numeric_targets') ? 'projects.targets' : 'projects.classes'), num(p.class_count ?? (p.classes || []).length)),
        meta(t('projects.model'), model || '—', 'pc-model')),
      stepsBar(steps),
      el('div', { class: 'pc-foot' },
        el('span', { class: 'project-created', title: `${t('projects.updated')} ${fmtDate(p.updated || p.created)}` }, fmtDate(p.updated || p.created)),
        nextLink(href, steps))));
}

/**
 * The cover of a project with no images: the icon of its type and a short line, so it reads as empty and not as
 * tiles that failed to load (#3461).
 * @param {object} p The project, as GET /projects gives it.
 * @returns {HTMLElement|null} The cover, or null when the project has images (its tiles are drawn instead).
 */
function emptyCover(p) {
  if (((p.counts || {}).active || 0) > 0) return null;
  return el('div', { class: 'pc-cover pc-cover-empty', 'aria-hidden': 'true' }, icon(p.task, 32), el('span', null, t('status.images_none')));
}

/**
 * The steps as a bar of one segment each, done ones in the color of the type; its name says how many.
 * @param {Array<{step: string, state: string}>} steps The steps, as projectSteps gives them.
 * @returns {HTMLElement} The bar.
 */
function stepsBar(steps) {
  const done = steps.filter((s) => s.state === 'done').length;
  return el('div', { class: 'pc-steps', role: 'img', 'aria-label': t('projects.steps_done', { n: num(done), total: num(steps.length) }) },
    ...steps.map((s) => el('span', { class: `is-${s.state}`, title: t(`step.${s.step}`) })));
}

/**
 * The link to the next step, or an empty place when every step is done.
 * @param {string} href The address of the project.
 * @param {Array<{step: string, state: string}>} steps The steps, as projectSteps gives them.
 * @returns {HTMLElement} The link, or an empty element.
 */
function nextLink(href, steps) {
  const step = nextStep(steps);
  return step
    ? el('a', { class: 'pc-next', href: `${href}#${step}` }, t('projects.next', { step: t(`step.${step}`) }), icon('chevron', 14))
    : el('span', { class: 'pc-next' });
}

/**
 * What the list says of a project's last three steps: the data versions, the trainings and the models. A part the
 * server could not read is left out, so the steps stay right about what the list said.
 * @param {object} p The project, as GET /projects gives it (with `progress`, #2583).
 * @returns {{details: object, model: string}} The counts for `projectSteps` and the line of the current model.
 */
export function progressOf(p) {
  const g = p.progress || {};
  const details = {
    ...(g.versions != null ? { datasetCount: g.versions } : {}),
    ...(g.runs_done != null ? { runCount: g.runs_done, runActive: g.runs_active || 0 } : {}),   // only a finished run is a training done (#2219)
    ...(g.models != null ? { modelCount: g.models } : {}),
  };
  return { details, model: modelLine(g.model) };
}

/**
 * The covers already asked for, by project, so a card that is drawn again reads nothing again.
 * @returns {(p: object) => Promise<object|null>} Reads the three images of a project's cover once.
 */
function coverCache() {
  const covers = new Map();
  return (p) => {
    if (!covers.has(p.id)) covers.set(p.id, api('GET', `/projects/${p.id}/images?limit=3`).catch(() => null));
    return covers.get(p.id);
  };
}

/**
 * Reads the cover of a card (three of its images) and draws it in. A failed read leaves the neutral cover.
 * @param {object} p The project.
 * @param {HTMLElement} card Its card.
 * @param {ReturnType<typeof coverCache>} [cover] What was read already (a new cache by default).
 * @returns {Promise<void>} Resolves once the cover is drawn.
 */
export async function loadCover(p, card, cover = coverCache()) {
  if (!card.querySelector('.pc-media')) return;   // an empty project draws no tiles (#3461)
  const images = await cover(p);
  const media = card.querySelectorAll('.pc-media');
  ((images && images.items) || []).slice(0, media.length).forEach((img, i) => {
    media[i].appendChild(el('img', { src: `/api/projects/${p.id}/images/${img.id}/thumb`, alt: '', loading: 'lazy', decoding: 'async' }));
  });
}

/**
 * Reads the cover of each card once it is in view, COVER_READS at a time. Returns a function that stops it.
 * @param {Array<[any, any]>} cards Each project with its card.
 * @param {*} cover What reads the cover of a project.
 * @returns {() => void} A function that stops the reads.
 */
function watchCards(cards, cover) {
  const waiting = [];
  let reading = 0;
  const pump = () => {
    while (reading < COVER_READS && waiting.length) {
      const [p, card] = waiting.shift();
      reading += 1;
      loadCover(p, card, cover).catch(() => {}).finally(() => { reading -= 1; pump(); });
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
