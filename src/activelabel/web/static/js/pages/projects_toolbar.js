// @ts-check
/* The toolbar of the Projects page (#862): the search, the type chips (with how many projects each type has), the
 * order and the view. Each change updates the choice it is given and says whether the server must be asked again. */
import { TASKS, taskName } from '../cv/common/names.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, t } from '../shell/i18n.js';
import { DIR_KEY, SORTS, SORT_KEY, VIEW_KEY, defaultDesc, remember } from './projects_query.js';

/** The two views of the list. */
export const VIEWS = ['list', 'grid'];
/** How long the search waits for the next key before it asks the server. */
const TYPING_MS = 250;

/**
 * @typedef {import('./projects_query.js').Choice & {view: string}} Chosen What is chosen on the page.
 */

/**
 * The search, the type chips, the order and the view. Each change updates `state` and calls `onChange`.
 * @param {object} o
 * @param {Record<string, number>} o.tasks How many projects of each type of task pass the search.
 * @param {Chosen} o.state What is chosen.
 * @param {(refetch: boolean) => void} o.onChange Called after a change; true when the server has to be asked again
 *   (a new search, type or order, from the first page), false when only the view changed.
 * @returns {{node: HTMLElement, reset: () => void, sync: () => void, count: (tasks: Record<string, number>) => void}} The
 *   toolbar, a way to clear the search and the type, one to show the order of `state` again (a click on a head of the
 *   table changed it) and one to draw the type chips again with the counts of the search.
 */
export function projectToolbar({ tasks, state, onChange }) {
  const search = el('input', { type: 'search', id: 'projects-search', placeholder: t('projects.search_placeholder'), autocomplete: 'off', value: state.query });
  let timer = /** @type {ReturnType<typeof setTimeout>|undefined} */ (undefined);
  const ask = () => { clearTimeout(timer); state.query = search.value; state.page = 0; onChange(true); };
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(ask, TYPING_MS); });
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') ask(); });
  const chips = el('div', { class: 'pl-chips', role: 'group', 'aria-label': t('projects.filter_type') });
  const mark = () => chips.querySelectorAll('.chip-btn').forEach((b) => {
    const on = /** @type {HTMLElement} */ (b).dataset.task === state.task;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const chip = (task, label, count) => el('button', {
    type: 'button', class: 'chip-btn', 'data-task': task, onclick: () => { state.task = task; state.page = 0; mark(); onChange(true); },
  }, label, el('span', { class: 'count' }, num(count)));
  /* the chips say how many projects of each type pass the search; the chosen type stays even when the search leaves none */
  const count = (found) => {
    const total = Object.values(found).reduce((sum, n) => sum + n, 0);
    fill(chips, chip('', t('projects.all'), total), ...TASKS.filter((task) => found[task] || task === state.task).map((task) => chip(task, taskName(task), found[task] || 0)));
    mark();
  };
  count(tasks);
  const sort = el('select', { id: 'projects-sort' }, ...SORTS.map((s) => el('option', { value: s }, t(`projects.sort_${s}`))));
  sort.value = state.sort;
  sort.addEventListener('change', () => {
    state.sort = sort.value;
    state.desc = defaultDesc(state.sort);
    state.page = 0;
    remember(SORT_KEY, state.sort);
    remember(DIR_KEY, 'default');
    onChange(true);
  });
  const views = el('div', { class: 'pl-view', role: 'group', 'aria-label': t('projects.view') });
  const pickView = (view) => {
    state.view = view;
    remember(VIEW_KEY, view, 'local');
    views.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.view === view ? 'true' : 'false'));
    onChange(false);
  };
  fill(views, ...VIEWS.map((view) => el('button', {
    type: 'button', class: 'seg-btn', 'data-view': view,
    'aria-pressed': view === state.view ? 'true' : 'false', onclick: () => pickView(view),
  }, t(`projects.view_${view}`))));
  const node = el('div', { class: 'pl-toolbar' },
    el('label', { class: 'pl-search', for: 'projects-search' }, icon('search', 16), el('span', { class: 'sr-only' }, t('projects.search_label')), search),
    chips,
    el('label', { class: 'pl-sort', for: 'projects-sort' }, el('span', { class: 'sr-only' }, t('projects.sort')), sort),
    views);
  const reset = () => { clearTimeout(timer); search.value = ''; state.query = ''; state.task = ''; state.page = 0; mark(); };
  return { node, reset, sync: () => { sort.value = state.sort; }, count };
}
