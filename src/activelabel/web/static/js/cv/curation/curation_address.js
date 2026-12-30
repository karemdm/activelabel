// @ts-check
/* What the Curation step keeps in the address, so a reload (F5), Back and Forward, or a link reopen the step with the
 * same tile pressed: the problem (`problem=near_duplicate`, `dark,bright` for a tile of several problems, `any` for
 * "only with issues", `none` for every image), the low-uniqueness tile (`low=1`) and the Excluded tab
 * (`view=excluded`), the tag of the images (`tag=check`, #2520) and the task the step is limited to (`scope=2`, #2422; `task` stays the gallery's own). What is not ours (`lang`, `task`, the gallery's own parameters) is kept as it is; a value the
 * step does not know is ignored. */

import { ISSUES } from '../common/names.js';
import { PANEL_TILES } from './curation_tiles.js';

/** The parameters of the step. */
const KEYS = ['problem', 'low', 'view', 'scope', 'tag'];

/** The quick filter "only with issues" in the step's state (the server filter `issue=any`), and its name in the address. */
export const ANY = '*';
const ANY_NAME = 'any';
/** Every image, said on purpose (not the step's first look, which opens on the problems when there are any). */
const NONE_NAME = 'none';
/** The tiles an address may name: the flags, the exact copies, the kept images (#3230) and the tiles with a panel of
 *  their own (#3973). */
const PROBLEMS = [...ISSUES, 'exact_duplicate', 'kept', ...PANEL_TILES];

/**
 * What the step keeps in the address.
 * @typedef {{issue: string, low: boolean, view: string, decided: boolean, task?: number|null, tag?: string}} CurationAddress
 *   `issue`: a key, `*` for only with issues or empty; `low`: the low-uniqueness tile is pressed; `view`: `active` or
 *   `excluded`; `tag`: the tag of the images shown (empty: every image); `decided`: the person (or an address) chose the filter, so an empty `issue` is "every image" and not
 *   "not looked at yet".
 */

/**
 * The query string with the step's parameters set from its state (and the old ones taken out).
 * @param {string} search The query string now (`location.search`).
 * @param {CurationAddress} state The filter of the step.
 * @returns {string} The query string: empty, or starting with `?`.
 */
export function withCuration(search, state) {
  const params = new URLSearchParams(search);
  KEYS.forEach((key) => params.delete(key));
  if (state.task != null) params.set('scope', String(state.task));
  if (state.tag && state.view !== 'excluded') params.set('tag', state.tag);
  if (state.view === 'excluded') params.set('view', 'excluded');
  else if (state.low) params.set('low', '1');
  else if (state.issue) params.set('problem', state.issue === ANY ? ANY_NAME : state.issue);
  else if (state.decided) params.set('problem', NONE_NAME);
  const text = params.toString();
  return text ? `?${text}` : '';
}

/**
 * The query string without the step's parameters: the other steps do not carry the filter of Curation (#2281).
 * @param {string} search The query string now (`location.search`).
 * @returns {string} The query string: empty, or starting with `?`.
 */
export function withoutCuration(search) {
  return withCuration(search, { issue: '', low: false, view: 'active', decided: false });
}

/**
 * The filter of the step an address asks for.
 * @param {string} search The query string (`location.search`).
 * @returns {CurationAddress|null} The filter (with `task` when the address names one), or null when the address says nothing about it (the step starts as always).
 */
export function curationFromSearch(search) {
  const params = new URLSearchParams(search);
  const scope = params.get('scope');
  const task = scope && /^\d+$/.test(scope) && Number(scope) > 0 ? Number(scope) : null;
  const filter = problemFromSearch(params);
  const tag = (params.get('tag') || '').trim();
  const more = { ...(task != null ? { task } : {}), ...(tag ? { tag } : {}) };
  if (!Object.keys(more).length) return filter;
  return { ...(filter || { issue: '', low: false, view: 'active', decided: false }), ...more };
}

/**
 * The problem filter of an address, without the task.
 * @param {URLSearchParams} params The query.
 * @returns {CurationAddress|null} The filter, or null when the address says nothing (or something unknown) about it.
 */
function problemFromSearch(params) {
  if (params.get('view') === 'excluded') return { issue: '', low: false, view: 'excluded', decided: true };
  if (params.get('low') === '1') return { issue: '', low: true, view: 'active', decided: true };
  const problem = params.get('problem') || '';
  if (problem === NONE_NAME) return { issue: '', low: false, view: 'active', decided: true };
  if (problem === ANY_NAME) return { issue: ANY, low: false, view: 'active', decided: true };
  const known = problem !== '' && problem.split(',').every((k) => PROBLEMS.includes(k));   // an unknown one opens as without it (#3230)
  return known ? { issue: problem, low: false, view: 'active', decided: true } : null;
}

/**
 * Writes the filter of the step into the address (the history entry is replaced, so pressing tiles does not pile up
 * pages to go Back through).
 * @param {CurationAddress} state The filter of the step.
 */
export function curationToUrl(state) {
  const search = withCuration(window.location.search, state);
  if (search === window.location.search) return;
  window.history.replaceState(window.history.state, '', `${window.location.pathname}${search}${window.location.hash}`);
}
