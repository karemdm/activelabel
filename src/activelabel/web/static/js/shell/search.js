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
export function goTo(href) {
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
  const button = document.getElementById('search-toggle');
  if (!button) return null;
  const input = el('input', {
    type: 'search', class: 'search-input', id: 'search-input', role: 'combobox', autocomplete: 'off', spellcheck: 'false',
    'aria-expanded': 'true', 'aria-controls': 'search-list', 'aria-autocomplete': 'list', 'aria-label': t('search.label'), placeholder: t('search.placeholder'),
  });
  const list = el('ul', { class: 'plain search-list', id: 'search-list', role: 'listbox', 'aria-label': t('search.results') });
  const empty = el('p', { class: 'muted search-empty', hidden: true });
  const palette = el('dialog', { class: 'search-dialog', 'aria-label': t('search.title') },
    el('div', { class: 'search-field' }, icon('search', 18), input, el('kbd', { class: 'search-esc' }, 'Esc')),
    list, empty);
  document.body.appendChild(palette);
  let projects = [];
  let items = [];
  let active = 0;
  let before = null;   // where the keyboard was, to give it back on close

  function mark() {
    [...list.children].forEach((li, i) => li.setAttribute('aria-selected', String(i === active)));
    const current = list.children[active];
    if (current) {
      input.setAttribute('aria-activedescendant', current.id);
      if (current.scrollIntoView) current.scrollIntoView({ block: 'nearest' });
    } else input.removeAttribute('aria-activedescendant');
  }
  function draw() {
    items = searchItems(projects, input.value, options);
    active = 0;
    fill(list, ...items.map((item, i) => el('li', {
      id: `search-opt-${i}`, role: 'option', class: `search-opt is-${item.kind}`, 'aria-selected': 'false',
      onclick: () => choose(i), onmousemove: () => { if (active !== i) { active = i; mark(); } },
    }, el('span', { class: 'search-opt-label' }, item.label), el('span', { class: 'search-opt-hint' }, item.hint))));
    empty.hidden = items.length > 0;
    empty.textContent = items.length ? '' : t('search.none');
    mark();
  }
  function choose(i) {
    const item = items[i];
    if (!item) return;
    palette.close();
    goTo(item.href);
  }
  async function open() {
    if (palette.open || document.querySelector('dialog[open]')) return;
    before = document.activeElement;
    document.dispatchEvent(new CustomEvent(PANEL_OPEN, { detail: { panel: 'search' } }));
    input.value = '';
    draw();
    palette.showModal();
    input.focus();
    try {
      projects = await api('GET', '/projects');
    } catch (err) {
      projects = [];   // the steps of the page on screen can still be found
    }
    if (palette.open) draw();
  }
  input.addEventListener('input', draw);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!items.length) return;
      active = (active + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
      mark();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(active);
    }
  });
  /* a click on the backdrop (outside the box) closes it, like Esc */
  palette.addEventListener('click', (e) => { if (e.target === palette) palette.close(); });
  palette.addEventListener('close', () => {
    const back = before && before.isConnected && before !== document.body ? before : button;
    back.focus();
  });
  button.addEventListener('click', open);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) {
      e.preventDefault();
      if (palette.open) palette.close();
      else open();
    }
  });
  return { open, palette };
}
