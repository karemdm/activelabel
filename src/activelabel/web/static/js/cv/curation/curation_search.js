// @ts-check
/* The search by text at the top of Curation (#3984), beside the scope, as in the Continuous Learning
 * (components/curation/curation-search.js): the model before the box (search_backbone.js: the map's, or another that
 * reads the images in the queue the first time, without touching the map), and the best matches become the selection,
 * best first ("Search "red flower" (20 images)"), so the bar and the grid work on them as on a cluster. Only the best
 * matches are taken: the search ranks every image, and acting on all of them would act on everything. */
import { api } from '../../shell/api.js';
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { NO_BACKBONES, firstSearchText, labelOf, optionOf, readBackbones } from '../explore/search_backbone.js';
import { statusText } from '../explore/text_search.js';
import { withTask } from './curation_scope.js';

/** How many of the ranked images become the selection, as in the Continuous Learning. */
export const TOP_MATCHES = 20;
/** The characters a description can have (the server's limit). */
const MAX_TEXT = 200;

/**
 * The source of the selection a search gives, as the line over the grid names it.
 * @param {string} query The text searched.
 * @returns {string} The source, such as "Search "dog"".
 */
export function searchSource(query) {
  return t('cur.search.source', { query });
}

/**
 * What the step gives the search.
 * @typedef {object} SearchHost
 * @property {number} projectId The project.
 * @property {() => number|null} task The task the step is limited to (null: every image).
 * @property {(ids: string[], query: string) => Promise<void>} onResults Makes the images the selection, best first.
 * @property {(job: {id?: string}) => (Promise<void>|void)} [jobStarted] Tells the page a job started.
 */

/**
 * What the search keeps.
 * @typedef {object} SearchState
 * @property {SearchHost} host What the step gives.
 * @property {import('../explore/search_backbone.js').Backbones} backbones The models a search can use.
 * @property {string} backbone The model chosen ('' for the one offered first).
 * @property {string} asked The text of the search the step waits for ('' when it waits for none).
 * @property {Record<string, any>} job The search as the server reports it.
 * @property {string} said The line under the box.
 * @property {HTMLFormElement} node The form.
 * @property {HTMLInputElement} input The box.
 * @property {HTMLElement} picker Where the select of the model goes.
 * @property {HTMLButtonElement} button The submit button.
 * @property {HTMLElement} line The line read aloud: where the search is, or what it found.
 * @property {ReturnType<typeof poll>} poller Reads the search while it runs.
 */

/**
 * The search of the step.
 * @param {SearchHost} host What the step gives.
 * @returns {{node: HTMLElement, load: () => Promise<void>, leave: () => void}} The form, `load` (reads the models)
 *   and `leave` (another source took the selection: the box and its line are cleared, so they never name images no
 *   longer shown).
 */
export function curationSearch(host) {
  const s = /** @type {SearchState} */ ({ host, backbones: NO_BACKBONES, backbone: '', asked: '', job: {}, said: '' });
  s.input = /** @type {HTMLInputElement} */ (el('input', { id: 'cur-search-text', type: 'search', class: 'cur-search-text', maxlength: String(MAX_TEXT), autocomplete: 'off', placeholder: t('ts.query_placeholder'), 'aria-label': t('ts.query_label') }));
  s.picker = el('span', { class: 'cur-search-model' });
  s.button = /** @type {HTMLButtonElement} */ (el('button', { type: 'submit', class: 'btn', 'data-act': 'cur-search' }, t('ts.search')));
  s.line = el('p', { class: 'muted cur-search-line', 'aria-live': 'polite' });
  s.node = /** @type {HTMLFormElement} */ (el('form', { class: 'cur-search', role: 'search', 'aria-label': t('cur.search.label'), onsubmit: (e) => start(s, e) },
    s.picker, s.input, s.button, s.line));
  s.poller = poll(() => read(s), { every: 1000, node: s.node });
  draw(s);
  return {
    node: s.node,
    load: async () => { s.backbones = await readBackbones(host.projectId); draw(s); },
    leave: () => { if (s.asked || s.said) { s.asked = ''; s.said = ''; s.input.value = ''; draw(s); } },
  };
}

/**
 * Draws the select of the model, the button and the line.
 * @param {SearchState} s The search.
 */
function draw(s) {
  const running = isActiveJob(s.job) || !!s.asked;
  const options = s.backbones.options;
  const current = s.backbone || s.backbones.default;
  fill(s.picker, options.length > 1
    ? el('select', { id: 'cur-search-model', class: 'tr-select', 'aria-label': t('ts.backbone_label'), disabled: running, onchange: (e) => { s.backbone = /** @type {HTMLSelectElement} */ (e.target).value; draw(s); } },
      ...options.map((o) => el('option', { value: o.model, selected: o.model === current }, o.model === s.backbones.map ? t('ts.backbone_of_map', { model: o.label }) : o.label)))
    : null);
  s.button.disabled = running;
  const first = running ? '' : firstSearchText(optionOf(s.backbones, s.backbone), s.backbones.map);
  s.line.textContent = (running && statusText(s.job, 'search', labelOf(s.backbones, s.job.asked_backbone || ''))) || s.said || first;
  s.line.hidden = !s.line.textContent;
}

/**
 * Starts a search with the text typed.
 * @param {SearchState} s The search.
 * @param {Event} e The submit event.
 * @returns {Promise<void>}
 */
async function start(s, e) {
  e.preventDefault();
  const query = s.input.value.trim();
  if (!query) { toast(t('error.text_query_empty'), 'error', 4000); s.input.focus(); return; }
  try {
    const backbone = (optionOf(s.backbones, s.backbone) || { model: '' }).model;
    s.job = (await api('POST', `/projects/${s.host.projectId}/curation/text-search`, { json: { query, backbone } })) || {};
    s.asked = query;
    s.said = '';
    if (s.host.jobStarted && s.job.id) s.host.jobStarted(s.job);
    draw(s);
    s.poller.start(500);
  } catch (err) {
    toastError(err);
  }
}

/**
 * Reads the search; once it is done, its best matches become the selection.
 * @param {SearchState} s The search.
 * @returns {Promise<boolean>} Whether to read again.
 */
async function read(s) {
  if (!s.asked) return false;
  const got = (await api('GET', `/projects/${s.host.projectId}/curation/text-search`)) || {};
  s.job = got.search || {};
  if (isActiveJob(s.job)) { draw(s); return true; }
  const query = s.asked;
  s.asked = '';
  if (s.job.status === 'done') await found(s, s.job.query || query);
  else s.said = statusText(s.job, 'search', labelOf(s.backbones, s.job.asked_backbone || ''));
  readBackbones(s.host.projectId).then((b) => { s.backbones = b; draw(s); });   // the images a model read changed
  draw(s);
  return false;
}

/**
 * Reads the best matches of a finished search, in the scope, and makes them the selection.
 * @param {SearchState} s The search.
 * @param {string} query The text the server searched.
 * @returns {Promise<void>}
 */
async function found(s, query) {
  const path = withTask(`/projects/${s.host.projectId}/images?status=active&offset=0&limit=${TOP_MATCHES}&text_count=${TOP_MATCHES}&text_query=${encodeURIComponent(query)}`, s.host.task());
  const page = (await api('GET', path)) || {};
  const ids = (page.items || []).map((/** @type {{id: string}} */ x) => x.id);
  s.said = ids.length ? tn('cur.search.found', ids.length, { n: num(ids.length), query }) : t('cur.search.none', { query });
  if (ids.length) await s.host.onResults(ids, query);
}
