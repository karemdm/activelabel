// @ts-check
/* The search of the top bar (#860): Ctrl K (Cmd K on a Mac) or the Buscar button opens a window that finds a
 * project by its name, and a step of the project on screen by its name. The arrows move through the results,
 * Enter opens one, Esc closes the window and gives the keyboard back. */
import { api } from './api.js';
import { el, fill, icon } from './dom.js';
import { t } from './i18n.js';
import { PANEL_OPEN } from './sidebar.js';

/** How many results the window lists at most. */
export const SEARCH_LIMIT = 8;

/** A name folded for comparing: lower case, without accents or the spaces around it. */
export const fold = (text) => String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

/**
 * The results for what was typed: the steps of the project on screen first, then the projects. A name that
 * starts with the text comes before one that only has it inside; with nothing typed, everything in that order.
 * @param {Array<{id: number|string, name: string, task: string}>} projects The projects (GET /api/projects).
 * @param {string} query What was typed.
 * @param {object} [options]
 * @param {number|string} [options.projectId] The project on screen, whose steps can be found.
 * @param {string[]} [options.steps] The steps of a project, in order (their names are `step.<step>`).
 * @param {(task: string) => string} [options.taskLabel] The name of a type of task, beside each project.
 * @returns {Array<{kind: 'step'|'project', label: string, hint: string, href: string}>} At most SEARCH_LIMIT.
 */
export function searchItems(projects, query, { projectId = '', steps = [], taskLabel = (task) => task } = {}) {
  const here = projectId === '' || projectId == null ? null : projects.find((p) => String(p.id) === String(projectId));
  /** @type {Array<{kind: 'step'|'project', label: string, hint: string, href: string}>} */
  const stepItems = here
    ? steps.map((s) => ({ kind: 'step', label: t(`step.${s}`), hint: t('search.step_of', { project: here.name }), href: `/projects/${here.id}#${s}` }))
    : [];
  const all = [...stepItems, ...projects.map((p) => /** @type {const} */ ({ kind: 'project', label: p.name, hint: taskLabel(p.task), href: `/projects/${p.id}` }))];
  const q = fold(query);
  if (!q) return all.slice(0, SEARCH_LIMIT);
  const rank = (item) => {
    const name = fold(item.label);
    return name.startsWith(q) ? 0 : name.includes(q) ? 1 : 2;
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
 * Wires the Buscar button (#search-toggle) and Ctrl K / Cmd K to the search window. Does nothing on a page
 * without the button.
 * @param {object} [options] As for searchItems: projectId, steps and taskLabel.
 * @returns {{ open: () => Promise<void>, palette: HTMLDialogElement } | null} The window, or null.
 */
export function initSearch(options = {}) {
  const fm = { options };
  fm.drawFn = () => draw(fm);
  fm.openFn = () => open(fm);
  fm.button = document.getElementById('search-toggle');
  if (!fm.button) return null;
  initSearchStage1(fm);
  return { open: fm.openFn, palette: fm.palette };
}

function initSearchStage1(fm) {
  fm.input = el('input', {
    type: 'search', class: 'search-input', id: 'search-input', role: 'combobox', autocomplete: 'off', spellcheck: 'false',
    'aria-expanded': 'true', 'aria-controls': 'search-list', 'aria-autocomplete': 'list', 'aria-label': t('search.label'), placeholder: t('search.placeholder'),
  });
  fm.list = el('ul', { class: 'plain search-list', id: 'search-list', role: 'listbox', 'aria-label': t('search.results') });
  fm.empty = el('p', { class: 'muted search-empty', hidden: true });
  fm.palette = el('dialog', { class: 'search-dialog', 'aria-label': t('search.title') },
    el('div', { class: 'search-field' }, icon('search', 18), fm.input, el('kbd', { class: 'search-esc' }, 'Esc')),
    fm.list, fm.empty);
  document.body.appendChild(fm.palette);
  fm.projects = [];
  fm.items = [];
  fm.active = 0;
  fm.before = null; // where the keyboard was, to give it back on close
  fm.input.addEventListener('input', fm.drawFn);
  fm.input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!fm.items.length) return;
      fm.active = (fm.active + (e.key === 'ArrowDown' ? 1 : fm.items.length - 1)) % fm.items.length;
      mark(fm);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(fm, fm.active);
    }
  });
  /* a click on the backdrop (outside the box) closes it, like Esc */
  fm.palette.addEventListener('click', (e) => { if (e.target === fm.palette) fm.palette.close(); });
  fm.palette.addEventListener('close', () => {
    const back = fm.before && fm.before.isConnected && fm.before !== document.body ? fm.before : fm.button;
    back.focus();
  });
  fm.button.addEventListener('click', fm.openFn);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      if (fm.palette.open) fm.palette.close();
      else open(fm);
    }
  });
}

function mark(fm) {
  [...fm.list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === fm.active)));
  const current = fm.list.children[fm.active];
  if (current) {
    fm.input.setAttribute('aria-activedescendant', current.id);
    if (current.scrollIntoView) current.scrollIntoView({ block: 'nearest' });
  } else fm.input.removeAttribute('aria-activedescendant');
}
function draw(fm) {
  fm.items = searchItems(fm.projects, fm.input.value, fm.options);
  fm.active = 0;
  fill(fm.list, ...fm.items.map((item, i) => el('li', {
    id: `search-opt-${i}`, role: 'option', class: `search-opt is-${item.kind}`, 'aria-selected': 'false',
    onclick: () => choose(fm, i), onmousemove: () => { if (fm.active !== i) { fm.active = i; mark(fm); } },
  }, el('span', { class: 'search-opt-label' }, item.label), el('span', { class: 'search-opt-hint' }, item.hint))));
  fm.empty.hidden = fm.items.length > 0;
  fm.empty.textContent = fm.items.length ? '' : t('search.none');
  mark(fm);
}
function choose(fm, i) {
  const item = fm.items[i];
  if (!item) return;
  fm.palette.close();
  goTo(item.href);
}
async function open(fm) {
  if (fm.palette.open || document.querySelector('dialog[open]')) return;
  fm.before = document.activeElement;
  document.dispatchEvent(new CustomEvent(PANEL_OPEN, { detail: { panel: 'search' } }));
  fm.input.value = '';
  draw(fm);
  fm.palette.showModal();
  fm.input.focus();
  try {
    fm.projects = await api('GET', '/projects');
  } catch (err) {
    fm.projects = [];   // the steps of the page on screen can still be found
  }
  if (fm.palette.open) draw(fm);
}
