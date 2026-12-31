// @ts-check
/* The toolbar of the Projects page (#862): the search, the type chips (with how many projects each type has), the
 * order and the view. Each change updates the choice it is given and says whether the server must be asked again.
 * As in Continuous Learning (#4061; CL `pages/projects.js` drawSortControls), the List is ordered by the heads of its
 * table only; the compact order (a column and its ↓/↑) shows for the Blocks and on a phone, where there is no head. */
import { TASKS, taskName } from '../cv/common/names.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, t } from '../shell/i18n.js';
import { onTyping } from '../shell/typing.js';
import { DIR_KEY, SORTS, SORT_KEY, VIEW_KEY, defaultDesc, remember } from './projects_query.js';

/** The two views of the list. */
export const VIEWS = ['list', 'grid'];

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
  const cancelTyping = onTyping(search, () => ask());
  const ask = () => { cancelTyping(); state.query = search.value; state.page = 0; onChange(true); };
  search.addEventListener('keydown', (e) => { if (e.key === 'Enter') ask(); });
  const chips = el('div', { class: 'pl-chips', role: 'group', 'aria-label': t('projects.filter_type') });
  const mark = () => chips.querySelectorAll('.chip-btn').forEach((b) => {
    const on = /** @type {HTMLElement} */ (b).dataset.task === state.task;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const chip = (task, label, count) => el('button', {
    type: 'button', class: `chip-btn${task ? ` task-${task}` : ''}`, 'data-task': task, onclick: () => { state.task = task; state.page = 0; mark(); onChange(true); },
  }, task ? icon(task, 14) : null, el('span', null, label), el('span', { class: 'count' }, num(count)));
  /* the types the workspace uses: the chips show with two or more, as in Continuous Learning (CL drawTypeChips, #4062) */
  const used = TASKS.filter((task) => tasks[task]);
  /* the chips say how many projects of each type pass the search; the chosen type stays even when the search leaves none */
  const count = (found) => {
    const total = Object.values(found).reduce((sum, n) => sum + n, 0);
    chips.hidden = used.length < 2 && !state.task;
    fill(chips, ...(chips.hidden ? [] : [chip('', t('projects.all'), total), ...TASKS.filter((task) => used.includes(task) || found[task] || task === state.task).map((task) => chip(task, taskName(task), found[task] || 0))]));
    mark();
  };
  count(tasks);
  const sort = el('select', { id: 'projects-sort' }, ...SORTS.map((s) => el('option', { value: s }, t(`projects.sort_${s}`))));
  const flip = el('button', { type: 'button', class: 'icon-btn pl-sort-dir', id: 'projects-sort-dir' });
  const showOrder = () => {
    sort.value = state.sort;
    flip.textContent = state.desc ? '↓' : '↑';
    flip.setAttribute('aria-label', t(state.desc ? 'projects.sort_desc' : 'projects.sort_asc'));
    flip.title = flip.getAttribute('aria-label') || '';
  };
  showOrder();
  const ordered = () => { state.page = 0; remember(SORT_KEY, state.sort); showOrder(); onChange(true); };
  sort.addEventListener('change', () => {
    state.sort = sort.value;
    state.desc = defaultDesc(state.sort);
    remember(DIR_KEY, 'default');
    ordered();
  });
  flip.addEventListener('click', () => {
    state.desc = !state.desc;
    remember(DIR_KEY, state.desc ? 'desc' : 'asc');
    ordered();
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
    el('div', { class: 'pl-sort' }, el('label', { for: 'projects-sort' }, t('projects.sort')), sort, flip),
    views);
  const reset = () => { cancelTyping(); search.value = ''; state.query = ''; state.task = ''; state.page = 0; mark(); };
  return { node, reset, sync: showOrder, count };
}
