// @ts-check
/* The list of the Models step in a large project (#1765): a search over the models, the page of the table shown
 * (sorted over every model, then cut) and the pager with "1–25 of 152". */
import { exporting } from './model_export.js';
import { running } from './model_evaluation.js';
import { kindChip } from './models_table.js';
import { checking } from './own_model.js';
import { el } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { pager } from '../../shell/pager.js';
import { fold } from '../../shell/search.js';

/** Models per page of the table. */
export const MODELS_PAGE = 25;
/** From this many models the step offers the search. */
export const SEARCH_FROM = 10;
/** How long typing waits before the list is filtered (ms). */
const SEARCH_DELAY = 250;

/**
 * Whether a model matches the search: its name ("m12"), architecture, kind or note has every word typed.
 * @param {object} m The model.
 * @param {string} query What was typed.
 * @param {(m: object) => string} arch The architecture of a model, by its name.
 * @returns {boolean} Whether it matches (always with nothing typed).
 */
export function matches(m, query, arch) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = fold([`m${m.number}`, arch(m), kindChip(m).textContent, m.note || ''].join(' '));
  return words.every((w) => text.includes(w));
}

/**
 * The models of one page: the ones that match the search, sorted over all of them, then cut to the page.
 * @param {object[]} models Every model.
 * @param {{query: string, page: number}} view What was typed and the page (0-based; one past the last shows the last).
 * @param {(m: object) => string} arch The architecture of a model, by its name.
 * @param {(rows: object[]) => object[]} sorted The rows in the table's order.
 * @returns {{rows: object[], total: number, page: number}} The page's models, how many match and the page shown.
 */
export function pageOf(models, view, arch, sorted) {
  const found = sorted(models.filter((m) => matches(m, view.query, arch)));
  const page = Math.max(0, Math.min(view.page, Math.ceil(found.length / MODELS_PAGE) - 1));
  return { rows: found.slice(page * MODELS_PAGE, (page + 1) * MODELS_PAGE), total: found.length, page };
}

/**
 * The search bar of the models (kept between redraws, so typing keeps the focus).
 * @param {(query: string) => void} onSearch Called with what was typed, a moment after the typing stops.
 * @returns {HTMLElement} The bar, hidden until `showSearch` shows it.
 */
export function modelsSearch(onSearch) {
  let timer = 0;
  const input = el('input', { type: 'search', id: 'md-search', autocomplete: 'off', placeholder: t('md.search'), 'aria-label': t('md.search') });
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => onSearch(input.value), SEARCH_DELAY); });
  return el('div', { class: 'md-toolbar', role: 'search', hidden: true }, input);
}

/**
 * What goes under the table: how many models match a search, the message when none does, and the pager.
 * @param {object} o
 * @param {number} o.total The models that match.
 * @param {number} o.all Every model.
 * @param {number} o.page The page shown (0-based).
 * @param {string} o.query What was typed.
 * @param {(page: number) => void} o.onGo Called with the page asked for.
 * @param {() => void} o.onClear Clears the search.
 * @returns {HTMLElement[]} The parts to show (none for a short list without a search).
 */
export function listFooter({ total, all, page, query, onGo, onClear }) {
  const parts = [];
  if (query.trim()) {
    parts.push(el('p', { class: 'muted md-found', role: 'status' },
      total ? t('md.search_count', { n: num(total), total: num(all) }) : t('md.search_none', { query: query.trim() }), ' ',
      el('button', { type: 'button', class: 'btn small', 'data-act': 'search-clear', onclick: onClear }, t('md.search_clear'))));
  }
  if (total > MODELS_PAGE) parts.push(pager({ id: 'md-pager', page, size: MODELS_PAGE, total, onGo }));
  return parts;
}

/** Up to this many models the table opens with every row unfolded. */
const UNFOLDED_AT_FIRST = 6;

/**
 * @typedef {object} ListState What these helpers read and change of the panel's state.
 * @property {any[]} models The saved models as last read.
 * @property {number} rev Counts the changes of the models read.
 * @property {Set<number>} open The models unfolded under their row.
 * @property {boolean} opened Whether the first unfolding was done.
 * @property {{get: (n: number) => *}} [evals] The evaluation of each model.
 */
/**
 * The models busy with an export, a check or an evaluation: the only ones read again while one waits.
 * @param {ListState} state The panel's state.
 * @returns {number[]} Their numbers.
 */
export function busyNumbers(state) {
  return state.models.filter((m) => exporting(m) || checking(m) || running(m.evaluation) || (!!state.evals && running(state.evals.get(m.number)))).map((m) => m.number);
}
/**
 * Keeps the models read: every one, or only the busy ones read again (a model gone from the answer was deleted).
 * @param {ListState} state The panel's state.
 * @param {object[]} read The models of the answer.
 * @param {number[]} only The models asked for (empty: every one).
 */
export function keepModels(state, read, only) {
  const before = JSON.stringify(only.length ? state.models.filter((m) => only.includes(m.number)) : state.models);
  if (only.length) {
    const fresh = new Map(read.map((m) => [m.number, m]));
    state.models = state.models.filter((m) => !only.includes(m.number) || fresh.has(m.number)).map((m) => fresh.get(m.number) || m);
  } else state.models = read;
  if (JSON.stringify(read) !== before) state.rev += 1;
}
/**
 * A short list unfolds whole at first; a long one only the current model and the ones evaluated.
 * @param {ListState} state The panel's state.
 */
export function openAtFirst(state) {
  if (state.opened || !state.models.length) return;
  state.opened = true;
  state.models.filter((m) => state.models.length <= UNFOLDED_AT_FIRST || m.current || (m.evaluation || {}).evaluated).forEach((m) => state.open.add(m.number));
}
