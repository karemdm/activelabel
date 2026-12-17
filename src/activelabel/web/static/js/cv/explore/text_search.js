// @ts-check
/* Text search and zero-shot classification in the Curation step (#624): with a similarity map made by an image-text
 * model (OpenCLIP or SigLIP), the images are found by a description, or each one gets the project class whose prompt
 * fits it best, without training. Both are jobs of the global queue; the result filters the grid of the step and opens
 * in FiftyOne (a saved view). The suggestions stay apart from the labels. */
import { api } from '../../shell/api.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../../shell/features.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';

export const COUNTS = [24, 48, 96, 200];           // images a search keeps in the grid
export const MAX_TEXT = 200;                       // characters of a description or a template (the server's limit)
export const SEARCH_VIEW = 'curation - text search';
export const ZERO_SHOT_VIEW = 'curation - zero-shot';

/** A confidence (0 to 1) as a whole percentage. */
export const percent = (value) => `${num(Math.round((value || 0) * 100))}%`;

/** The line that says where a search (`kind` 'search') or a classification (`kind` 'zs') is. */
export function statusText(state, kind) {
  if (!state || !state.status) return '';
  if (state.status === 'queued') return t('ts.queued');
  if (state.status === 'running') return tr(`ts.phase.${state.phase || 'text'}`, t('ts.phase.text'));
  if (state.status === 'failed') return t(`ts.${kind}_failed`, { error: state.error === 'interrupted' ? t('ts.interrupted') : state.error || '' });
  if (state.status === 'cancelled') return t('ts.cancelled');
  return '';
}

/** Why the map cannot be searched by text, in the interface language ('' when it can). */
export function unavailableText(available) {
  if (!available || available.ready) return '';
  if (available.reason === 'text_model_needed') return t('ts.needs_text_model', { model: available.label || available.model || '' });
  return t('ts.needs_map');
}

/** The grid filter of a finished search or of one class of the classification (null: no filter). */
export function gridQuery(filter) {
  if (!filter) return null;
  if (filter.zeroShot) return { status: 'active', zeroShot: filter.zeroShot };
  return { status: 'active', textQuery: filter.textQuery, textCount: filter.textCount };
}

/**
 * What the step gives the block.
 * @typedef {object} TextSearchPage
 * @property {number} projectId The project.
 * @property {Record<string, any>} [ctx] The context the steps share.
 * @property {(job: {id?: string}) => Promise<void>|void} [jobStarted] Tells the step a job started.
 * @property {(filter: Record<string, any>|null) => void} [onFilter] Asks the grid to show a search or a class.
 */

/**
 * What the block keeps: the page's fields, its nodes, the answer of the server and what is typed.
 * @typedef {object} TextSearchBlock
 * @property {TextSearchPage} page What the step gives the block.
 * @property {number} projectId The project.
 * @property {Record<string, any>|undefined} ctx The context the steps share.
 * @property {TextSearchPage['jobStarted']} jobStarted Tells the step a job started.
 * @property {TextSearchPage['onFilter']} onFilter Asks the grid to show a search or a class.
 * @property {HTMLElement} node The block's section.
 * @property {HTMLElement} filterLine The line that says what the grid shows.
 * @property {HTMLElement} live The line read aloud.
 * @property {{available: Record<string, any>, search: Record<string, any>, zero_shot: Record<string, any>}} data The last answer of the endpoint.
 * @property {Record<string, any>|null} filter What the grid shows now.
 * @property {string} query The description being typed.
 * @property {string|null} template The prompt of the classes being typed (null: the server's default).
 * @property {number} count The images a search keeps in the grid.
 * @property {ReturnType<typeof poll>} poller Reads the state while a job runs.
 * @property {() => Promise<boolean>} readFn Reads the state.
 * @property {(e: Event) => Promise<void>} startSearchFn Starts a text search.
 * @property {(e: Event) => Promise<void>} startZeroShotFn Starts the zero-shot classification.
 * @property {() => *} loadFn Starts reading the state.
 */

/** The text and zero-shot block. `page` gives {projectId, ctx, jobStarted, onFilter}; `onFilter(filter)` asks the grid
 *  to show a search ({textQuery, textCount}), the images of one suggested class ({zeroShot}) or everything (null).
 *  Returns {node, filterLine, load, clear, filter}. */
export function textSearchBlock(page) {
  const block = /** @type {TextSearchBlock} */ ({
    page, projectId: page.projectId, ctx: page.ctx, jobStarted: page.jobStarted, onFilter: page.onFilter,
    data: { available: {}, search: {}, zero_shot: {} },
    filter: null, // what the grid shows now
    query: '', // the description being typed
    template: null, // the prompt of the classes being typed (null: the server's default)
    count: 48,
    readFn: () => read(block), startSearchFn: (e) => startSearch(block, e), startZeroShotFn: (e) => startZeroShot(block, e), loadFn: () => load(block),
  });
  mountBlock(block);
  return {
    node: block.node,
    filterLine: block.filterLine,
    load: block.loadFn,
    /** Drop the filter without asking the grid again (the step changed its own filter). */
    clear: () => { block.filter = null; drawFilter(block); },
    filter: () => gridQuery(block.filter),
  };
}

/**
 * Makes the nodes of the block, starts its poller and draws it.
 * @param {TextSearchBlock} block The block.
 */
function mountBlock(block) {
  block.node = el('section', { class: 'ts', 'aria-labelledby': 'h-ts' });
  block.filterLine = el('div', { class: 'similar-line', hidden: true, 'aria-live': 'polite' });
  block.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  block.poller = poll(block.readFn, { every: 1500, node: block.node });
  draw(block);
}

/** @param {TextSearchBlock} block The block. */
function setFilter(block, next) {
  block.filter = next;
  drawFilter(block);
  draw(block);   // the buttons that depend on the filter ("Show in the grid", the pressed class)
  if (block.onFilter) block.onFilter(gridQuery(block.filter));
}
/** @param {TextSearchBlock} block The block. */
async function read(block) {
  const was = block.data.search && block.data.search.status;
  try {
    const got = (await api('GET', `/projects/${block.projectId}/curation/text-search`)) || {};
    block.data = { available: got.available || {}, search: got.search || {}, zero_shot: got.zero_shot || {} };
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return false;
  }
  if (block.template == null) block.template = (block.data.zero_shot && block.data.zero_shot.template) || block.data.available.template || '';
  if (!block.query && block.data.search) block.query = block.data.search.asked || block.data.search.query || '';
  const search = block.data.search || {};
  if (isActiveJob({ status: was }) && search.status === 'done' && search.query) setFilter(block, { textQuery: search.query, textCount: block.count });  // a new result: show it
  else if (block.filter && !block.data.available.ready) setFilter(block, null);   // the map changed: nothing left to show
  draw(block);
  return isActiveJob(block.data.search) || isActiveJob(block.data.zero_shot);
}
/** @param {TextSearchBlock} block The block. */
function load(block) {
  return block.poller.start();
}
/** @param {TextSearchBlock} block The block. */
async function startSearch(block, e) {
  e.preventDefault();
  if (!block.query.trim()) { toast(t('ts.query_empty'), 'error', 4000); return; }
  try {
    block.data.search = await api('POST', `/projects/${block.projectId}/curation/text-search`, { json: { query: block.query } });
    toast(t('ts.started'), 'info', 3000);
    draw(block);
    block.poller.start(800);
  } catch (err) {
    toastError(err);
    load(block);
  }
}
/** @param {TextSearchBlock} block The block. */
async function startZeroShot(block, e) {
  e.preventDefault();
  try {
    block.data.zero_shot = await api('POST', `/projects/${block.projectId}/curation/zero-shot`, { json: { template: block.template } });
    toast(t('ts.zs_started'), 'info', 3000);
    draw(block);
    block.poller.start(800);
  } catch (err) {
    toastError(err);
    load(block);
  }
}
/** @param {TextSearchBlock} block The block. */
async function cancel(block, kind) {
  try {
    await api('POST', `/projects/${block.projectId}/curation/${kind}/cancel`);
    load(block);
  } catch (err) { toastError(err); }
}
/** @param {TextSearchBlock} block The block. */
async function openApp(block, view) {
  if (sayFiftyoneMissing()) return;
  const tab = block.ctx ? reserveTab(t('cur.fo_waiting')) : null;
  try {
    const job = await api('POST', `/projects/${block.projectId}/fiftyone`, { json: { view } });
    if (job && job.id && block.ctx) block.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('cur.fo_starting'), 'info', 4000);
    if (block.jobStarted) await block.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/** @param {TextSearchBlock} block The block. */
function drawFilter(block) {
  block.filterLine.hidden = !block.filter;
  if (!block.filter) { fill(block.filterLine); return; }
  const text = block.filter.zeroShot ? t('ts.filter_class', { name: block.filter.zeroShot }) : t('ts.filter_query', { query: block.filter.textQuery });
  fill(block.filterLine, el('span', null, text),
    el('button', { type: 'button', class: 'btn small', 'data-act': 'ts-clear', onclick: () => setFilter(block, null) }, t('ts.filter_clear')));
}
/** @param {TextSearchBlock} block The block. */
function searchPart(block) {
  const search = block.data.search || {};
  const active = isActiveJob(search);
  const input = el('input', { id: 'ts-query', type: 'text', value: block.query, maxlength: String(MAX_TEXT), autocomplete: 'off', placeholder: t('ts.query_placeholder'), oninput: (e) => { block.query = e.target.value; } });
  const countSel = el('select', { id: 'ts-count', class: 'tr-select', onchange: (e) => {
    block.count = Number(e.target.value);
    if (block.filter && block.filter.textQuery) setFilter(block, { ...block.filter, textCount: block.count });
  } }, ...COUNTS.map((n) => el('option', { value: String(n), selected: n === block.count }, num(n))));
  const status = statusText(search, 'search');
  const done = !!(search.query && search.images);   // the last result stays shown while a new search runs
  return el('div', { class: 'ts-part' },
    el('h4', null, t('ts.search_title')),
    el('form', { class: 'cur-actions ts-form', onsubmit: block.startSearchFn },
      el('label', { for: 'ts-query', class: 'ts-label' }, t('ts.query_label')), input,
      el('label', { for: 'ts-count', class: 'sim-device' }, t('ts.count_label'), ' ', countSel),
      el('button', { type: 'submit', class: 'btn', disabled: active }, t('ts.search')),
      active ? el('button', { type: 'button', class: 'btn', onclick: () => cancel(block, 'text-search') }, t('ts.cancel')) : null),
    el('p', { class: 'hint' }, t('ts.query_hint')),
    status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
    done ? el('div', { class: 'cur-actions' },
      el('span', null, tn('ts.search_done', search.images || 0, { query: search.query })),
      !(block.filter && block.filter.textQuery === search.query)
        ? el('button', { type: 'button', class: 'btn', 'data-act': 'ts-show', onclick: () => setFilter(block, { textQuery: search.query, textCount: block.count }) }, t('ts.show'))
        : null,
      fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: () => openApp(block, SEARCH_VIEW) }, t('ts.open_fo')))) : null,
    search.outdated ? el('p', { class: 'sim-note' }, icon('info'), t('ts.outdated')) : null,
    search.fiftyone_error ? el('p', { class: 'sim-note' }, icon('info'), t('ts.fo_failed', { error: search.fiftyone_error })) : null);
}
/** @param {TextSearchBlock} block The block. */
function zeroShotPart(block) {
  const zs = block.data.zero_shot || {};
  const classes = block.data.available.classes || [];
  if (!classes.length) return el('div', { class: 'ts-part' }, el('h4', null, t('ts.zs_title')), el('p', { class: 'hint' }, t('ts.zs_needs_classes')));
  const active = isActiveJob(zs);
  const input = el('input', { id: 'ts-template', type: 'text', value: block.template || '', maxlength: String(MAX_TEXT), autocomplete: 'off', oninput: (e) => { block.template = e.target.value; } });
  const status = statusText(zs, 'zs');
  const summary = zs.summary || [];
  return el('div', { class: 'ts-part' },
    el('h4', null, t('ts.zs_title')),
    el('form', { class: 'cur-actions ts-form', onsubmit: block.startZeroShotFn },
      el('label', { for: 'ts-template', class: 'ts-label' }, t('ts.template_label')), input,
      el('button', { type: 'submit', class: 'btn', disabled: active }, t('ts.zs_start')),
      active ? el('button', { type: 'button', class: 'btn', onclick: () => cancel(block, 'zero-shot') }, t('ts.cancel')) : null),
    el('p', { class: 'hint' }, t('ts.template_hint', { classes: classes.join(', ') })),
    status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
    summary.length ? el('p', null, tn('ts.zs_done', zs.images || 0)) : null,
    summary.length ? el('div', { class: 'issue-chips ts-classes', role: 'group', 'aria-label': t('ts.zs_filter') },
      ...summary.map((row) => {
        const on = !!(block.filter && block.filter.zeroShot === row.name);
        return el('button', {
          type: 'button', class: `chip-btn${on ? ' active' : ''}`, 'aria-pressed': on ? 'true' : 'false', 'data-act': 'ts-class', 'data-class': row.name,
          disabled: !row.images, title: t('ts.zs_class_help', { confidence: percent(row.confidence) }),
          onclick: () => {
            setFilter(block, on ? null : { zeroShot: row.name });
            const again = [.../** @type {NodeListOf<HTMLElement>} */ (block.node.querySelectorAll('[data-act="ts-class"]'))].find((b) => b.dataset.class === row.name);
            if (again) again.focus();   // drawn again: the focus stays on the class
          },
        }, el('span', null, row.name), el('span', { class: 'count' }, num(row.images)));
      })) : null,
    summary.length ? el('div', { class: 'cur-actions' },
      el('span', { class: 'muted' }, t('ts.zs_apart')),
      fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: () => openApp(block, ZERO_SHOT_VIEW) }, t('ts.open_fo')))) : null,
    zs.outdated ? el('p', { class: 'sim-note' }, icon('info'), t('ts.outdated')) : null,
    zs.fiftyone_error ? el('p', { class: 'sim-note' }, icon('info'), t('ts.fo_failed', { error: zs.fiftyone_error })) : null);
}
/** @param {TextSearchBlock} block The block. */
function draw(block) {
  const available = block.data.available || {};
  block.live.textContent = statusText(block.data.search, 'search') || statusText(block.data.zero_shot, 'zs');
  const why = unavailableText(available);
  fill(block.node,
    el('h3', { id: 'h-ts' }, t('ts.title')),
    el('p', { class: 'muted' }, t('ts.intro')),
    why ? el('p', { class: 'hint', 'data-act': 'ts-unavailable' }, icon('info'), why) : null,
    available.ready ? el('div', { class: 'ts-parts' }, searchPart(block), zeroShotPart(block)) : null,
    available.ready && available.label ? el('p', { class: 'muted' }, t('ts.model_used', { model: available.label })) : null,
    block.live);
}
