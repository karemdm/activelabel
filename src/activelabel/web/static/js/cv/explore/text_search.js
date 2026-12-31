// @ts-check
/* Text search and zero-shot classification in the Curation step (#624): the images are found by a description, read by
 * an image-text model (OpenCLIP or SigLIP) chosen before the box (#3984: the map's, or another that reads the images in
 * the queue the first time, without touching the map); with a map made by such a model, each image also gets the
 * project class whose prompt fits it best, without training. Both are jobs of the global queue; the result filters the
 * grid of the step and opens in FiftyOne (a saved view). The suggestions stay apart from the labels. */
import { api, publishFailure } from '../../shell/api.js';
import { mapNeededNote } from '../map/map_needed.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../../shell/features.js';
import { el, fill, icon } from '../../shell/dom.js';
import { setUnavailable, whenOn } from '../../shell/unavailable.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { cancelById } from '../../shell/job_cancel.js';
import { queuedText } from '../../shell/queued.js';
import { statusText as mapStatus } from '../map/similarity.js';
import { NO_BACKBONES, backboneSelect, embeddingText, firstSearchText, labelOf, optionOf, readBackbones } from './search_backbone.js';

export const COUNTS = [24, 48, 96, 200];           // images a search keeps in the grid
const MAX_TEXT = 200;                       // characters of a description or a template (the server's limit)
const SEARCH_VIEW = 'curation - text search';
const ZERO_SHOT_VIEW = 'curation - zero-shot';

/**
 * A confidence (0 to 1) as a whole percentage.
 * @param {number|null|undefined} value The confidence, from 0 to 1.
 * @returns {string} The text, such as "87%".
 */
export const percent = (value) => `${num(Math.round((value || 0) * 100))}%`;

/**
 * The line that says where a search (`kind` 'search') or a classification (`kind` 'zs') is.
 * @param {Record<string, any>|null|undefined} state The job as the server reports it (status, phase, error).
 * @param {string} kind `'search'` or `'zs'`.
 * @param {string} [model] The name of the model a search reads the images with (#3984).
 * @returns {string} The sentence ('' when there is nothing to say).
 */
export function statusText(state, kind, model = '') {
  if (!state || !state.status) return '';
  if (state.status === 'queued') return queuedText(state);
  if (state.status === 'running' && state.phase === 'embedding') return embeddingText(state, model || state.asked_backbone || '');
  if (state.status === 'running' && (state.phase === 'environment' || state.phase === 'weights')) return mapStatus(state);   // the steps of the map's own job
  if (state.status === 'running') return tr(`ts.phase.${state.phase || 'text'}`, t('ts.phase.text'));
  if (state.status === 'failed') return t(`ts.${kind}_failed`, { error: state.error === 'interrupted' ? t('ts.interrupted') : state.error || '' });
  if (state.status === 'cancelled') return t('ts.cancelled');
  return '';
}

/**
 * Why the map cannot be searched by text, in the interface language ('' when it can).
 * @param {Record<string, any>|null|undefined} available What the server says: `ready`, `reason`, `label`, `model`.
 * @returns {string} The reason.
 */
export function unavailableText(available) {
  if (!available || available.ready) return '';
  if (madeByImageModel(available)) return t('ts.needs_text_model', { model: available.label || available.model });
  return t('ts.needs_map');
}

/**
 * Whether the map was made by a model that reads no text; a provisional map has no model and asks for one (#2955).
 * @param {Record<string, any>} available What the server says: `reason`, `label`, `model`.
 * @returns {boolean} True when the map has a model and that model cannot read text.
 */
function madeByImageModel(available) {
  return available.reason === 'text_model_needed' && !!(available.label || available.model);
}

/**
 * What the grid shows with a filter of the block, for the line above it and the scope line (#1741).
 * @param {Record<string, any>|null} filter A finished search ({textQuery}), a suggested class ({zeroShot}) or the
 *   images whose suggestion differs from their labels ({zeroShotDiverges}).
 * @returns {string} The text ('' without a filter).
 */
export function filterText(filter) {
  if (!filter) return '';
  if (filter.zeroShot) return t('ts.filter_class', { name: filter.zeroShot });
  if (filter.zeroShotDiverges) return t('ts.filter_diverging');
  return t('ts.filter_query', { query: filter.textQuery });
}

/**
 * The line of a finished search: how many images it ranked and, while the grid shows it, how many of them are there.
 * @param {Record<string, any>} search The state of the search ({query, images}).
 * @param {number|null} shown The images the grid shows of it (null: the grid shows something else).
 * @returns {string} The text.
 */
function searchDoneText(search, shown) {
  const total = search.images || 0;
  if (shown == null) return tn('ts.search_done', total, { query: search.query });
  return tn('ts.search_grid', shown, { query: search.query, total: num(total) });
}

/**
 * The grid filter of a finished search or of one class of the classification (null: no filter).
 * @param {Record<string, any>|null} filter What the block shows now (`textQuery`, `zeroShot` or `zeroShotDiverges`).
 * @returns {Record<string, any>|null} The query of the grid, or null without a filter.
 */
export function gridQuery(filter) {
  if (!filter) return null;
  if (filter.zeroShot) return { status: 'active', zeroShot: filter.zeroShot };
  if (filter.zeroShotDiverges) return { status: 'active', zeroShotDiverges: true };
  return { status: 'active', textQuery: filter.textQuery, textCount: filter.textCount };
}

/**
 * What the step gives the block.
 * @typedef {object} TextSearchPage
 * @property {number} projectId The project.
 * @property {Record<string, any>} [ctx] The context the steps share.
 * @property {(job: {id?: string}) => Promise<void>|void} [jobStarted] Tells the step a job started.
 * @property {(filter: Record<string, any>|null) => void} [onFilter] Asks the grid to show a search or a class.
 * @property {(button: HTMLButtonElement) => Promise<void>|void} [recompute] Computes the map again with an image-text model.
 * @property {() => boolean} [isOpen] Whether the search is on screen: its last result is then shown in the grid (#3642).
 * @property {() => void} [changed] Tells the step the labels changed (pre-annotations written).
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
 * @property {string} drawn The answer the block was last drawn from (a poll that brings nothing new draws nothing).
 * @property {Record<string, any>|null} filter What the grid shows now.
 * @property {string} query The description being typed.
 * @property {string|null} template The prompt of the classes being typed (null: the server's default).
 * @property {number} count The images a search keeps in the grid.
 * @property {import('./search_backbone.js').Backbones} backbones The models a search can use (#3984).
 * @property {string} backbone The model chosen in the select ('' for the one offered first).
 * @property {number|null} shown The images the grid shows now with the block's filter (null: not known yet).
 * @property {boolean} offered The last result was put in the grid once: after "Show all" it waits for a click.
 * @property {ReturnType<typeof poll>} poller Reads the state while a job runs.
 * @property {() => Promise<boolean>} readFn Reads the state.
 * @property {(e: Event) => Promise<void>} startSearchFn Starts a text search.
 * @property {(e: Event) => Promise<void>} startZeroShotFn Starts the zero-shot classification.
 * @property {() => *} loadFn Starts reading the state.
 */

/**
 * The text and zero-shot block. `onFilter(filter)` of the page asks the grid to show a search ({textQuery, textCount}),
 * the images of one suggested class ({zeroShot}) or everything (null).
 * @param {TextSearchPage} page What the step gives the block (projectId, ctx, jobStarted, onFilter, ...).
 * @returns {{node: HTMLElement, filterLine: HTMLElement, load: () => *, clear: () => void, filter: () => (Record<string, any>|null), shown: (n: number) => void,
 *   showLast: () => void}}
 *   The section, the line that says what the grid shows, the function that reads the state, `clear` (drops the filter
 *   without asking the grid), `filter` (the grid query now), `shown` (the grid was read with `n` images) and
 *   `showLast` (the search came on screen: its last result goes to the grid).
 */
export function textSearchBlock(page) {
  const block = /** @type {TextSearchBlock} */ ({
    page, projectId: page.projectId, ctx: page.ctx, jobStarted: page.jobStarted, onFilter: page.onFilter,
    data: { available: {}, search: {}, zero_shot: {} }, drawn: '',
    filter: null, // what the grid shows now
    query: '', // the description being typed
    template: null, // the prompt of the classes being typed (null: the server's default)
    count: 48,
    backbones: NO_BACKBONES,
    backbone: '',
    shown: null,
    offered: false,
    readFn: () => read(block), startSearchFn: (e) => startSearch(block, e), startZeroShotFn: (e) => startZeroShot(block, e), loadFn: () => load(block),
  });
  mountBlock(block);
  return {
    node: block.node,
    filterLine: block.filterLine,
    load: block.loadFn,
    /** Drop the filter without asking the grid again (the step changed its own filter). */
    clear: () => { block.filter = null; block.shown = null; drawFilter(block); draw(block); },
    filter: () => gridQuery(block.filter),
    /** The grid was read again with `n` images: the line of the search counts them (#1741). */
    shown: (n) => { const was = block.shown; block.shown = block.filter ? n : null; if (block.shown !== was) draw(block); },
    showLast: () => showLast(block),
  };
}

/**
 * Puts the last finished search in the grid when the search is on screen and the grid shows nothing of the block, once:
 * the result is there without "Show in the grid" (#3642), and after "Show all" it stays a click away.
 * @param {TextSearchBlock} block The block.
 */
function showLast(block) {
  const search = block.data.search || {};
  const isOpen = block.page.isOpen ? block.page.isOpen() : true;
  if (block.filter || block.offered || !isOpen || !block.data.available.search_ready) return;
  if (search.status !== 'done' || !search.query || !search.images) return;
  block.offered = true;
  setFilter(block, { textQuery: search.query, textCount: block.count });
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

/**
 * Sets what the grid shows and tells the step.
 * @param {TextSearchBlock} block The block.
 * @param {Record<string, any>|null} next The new filter, or null for every image.
 * @returns {void}
 */
function setFilter(block, next) {
  block.filter = next;
  block.shown = null;   // the grid reads the new filter and says how many images it shows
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
  if (isActiveJob({ status: was }) && !isActiveJob(search)) loadBackbones(block);   // the images a model read changed
  if (isActiveJob({ status: was }) && search.status === 'done' && search.query) setFilter(block, { textQuery: search.query, textCount: block.count });  // a new result: show it
  else if (block.filter && !stillShown(block.filter, block.data.available)) setFilter(block, null);   // the map changed: nothing left to show
  else showLast(block);   // the search opened with a result: it is in the grid (#3642)
  if (JSON.stringify(block.data) !== block.drawn) draw(block);   // nothing new: what is typed and the focus stay as they are
  return isActiveJob(block.data.search) || isActiveJob(block.data.zero_shot) || isActiveJob(block.data.available.map_job);
}

/**
 * Whether what the grid shows can still be shown: a search keeps its own model (#3984), a class needs the map.
 * @param {Record<string, any>} filter What the grid shows.
 * @param {Record<string, any>} available What the server says can be asked for.
 * @returns {boolean} True when it stays.
 */
export function stillShown(filter, available) {
  return filter.textQuery ? !!available.search_ready : !!available.ready;
}

/** @param {TextSearchBlock} block The block. */
function load(block) {
  loadBackbones(block);
  return block.poller.start();
}

/**
 * Reads the models a search can use, and draws the block again when they changed (what is typed stays, #1741).
 * @param {TextSearchBlock} block The block.
 * @returns {Promise<void>}
 */
async function loadBackbones(block) {
  const got = await readBackbones(block.projectId);
  if (JSON.stringify(got) === JSON.stringify(block.backbones)) return;
  block.backbones = got;
  draw(block);
}
/**
 * Starts a text search with the description typed.
 * @param {TextSearchBlock} block The block.
 * @param {Event} e The submit event.
 * @returns {Promise<void>}
 */
async function startSearch(block, e) {
  e.preventDefault();
  if (!block.query.trim()) { toast(t('error.text_query_empty'), 'error', 4000); return; }
  try {
    const backbone = (optionOf(block.backbones, block.backbone) || { model: '' }).model;
    block.data.search = await api('POST', `/projects/${block.projectId}/curation/text-search`, { json: { query: block.query, backbone } });
    toast(t('ts.started'), 'info', 3000);
    draw(block);
    block.poller.start(800);
  } catch (err) {
    toastError(err);
    load(block);
  }
}
/**
 * Starts the zero-shot classification with the prompt typed.
 * @param {TextSearchBlock} block The block.
 * @param {Event} e The submit event.
 * @returns {Promise<void>}
 */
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
async function preannotate(block) {
  try {
    const got = (await api('POST', `/projects/${block.projectId}/curation/zero-shot/preannotate`)) || {};
    toast(tn('ts.zs_preannotated', got.images || 0), 'success', 4000);
    if (block.page.changed) block.page.changed();
    load(block);
  } catch (err) { toastError(err); }
}
/**
 * Computes the map again, with the dialog of the map to choose the image-text model.
 * @param {TextSearchBlock} block The block.
 * @param {HTMLButtonElement} button The button that was pressed.
 * @returns {Promise<void>}
 */
async function recompute(block, button) {
  if (block.page.recompute) await block.page.recompute(button);   // the dialog of the map, the image-text model chosen
}
/**
 * Stops the search or the classification that is going.
 * @param {TextSearchBlock} block The block.
 * @param {string} kind `'zero-shot'` for the classification, anything else for the search.
 * @returns {Promise<void>}
 */
async function cancel(block, kind) {
  try {
    await cancelById((kind === 'zero-shot' ? block.data.zero_shot : block.data.search).job);
    load(block);
  } catch (err) { toastError(err); }
}
/**
 * Opens the result in the FiftyOne App, in a new tab.
 * @param {TextSearchBlock} block The block.
 * @param {string} view The name of the view to open.
 * @returns {Promise<void>}
 */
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
  fill(block.filterLine, el('span', null, filterText(block.filter)),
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
  const status = statusText(search, 'search', labelOf(block.backbones, search.asked_backbone || ''));
  const first = active ? '' : firstSearchText(optionOf(block.backbones, block.backbone), block.backbones.map);
  const done = !!(search.query && search.images);   // the last result stays shown while a new search runs
  const inGrid = !!(block.filter && block.filter.textQuery === search.query);
  return el('div', { class: 'ts-part' },
    el('h3', null, t('ts.search_title')),
    el('form', { class: 'cur-actions ts-form', onsubmit: block.startSearchFn },
      backboneSelect(block.backbones, block.backbone, active, (model) => { block.backbone = model; draw(block); }),
      el('label', { for: 'ts-query', class: 'ts-label' }, t('ts.query_label')), input,
      el('label', { for: 'ts-count', class: 'sim-device' }, t('ts.count_label'), ' ', countSel),
      el('button', { type: 'submit', class: 'btn', disabled: active }, t('ts.search')),
      active ? el('button', { type: 'button', class: 'btn', onclick: () => cancel(block, 'text-search') }, t('ts.cancel')) : null),
    el('p', { class: 'hint' }, t('ts.query_hint')),
    first ? el('p', { class: 'hint', 'data-act': 'ts-first' }, first) : null,
    status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
    done ? el('div', { class: 'cur-actions' },
      el('span', null, searchDoneText(search, inGrid ? block.shown : null)),
      !inGrid
        ? el('button', { type: 'button', class: 'btn', 'data-act': 'ts-show', onclick: () => setFilter(block, { textQuery: search.query, textCount: block.count }) }, t('ts.show'))
        : null,
      fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: () => openApp(block, SEARCH_VIEW) }, t('ts.open_fo')))) : null,
    search.outdated ? el('p', { class: 'sim-note' }, icon('info'), t('ts.outdated')) : null,
    search.fiftyone_error ? el('p', { class: 'sim-note' }, icon('info'), publishFailure('ts', search.fiftyone_error)) : null);
}
/** @param {TextSearchBlock} block The block. */
function zeroShotPart(block) {
  const zs = block.data.zero_shot || {};
  const classes = block.data.available.classes || [];
  if (!classes.length) return el('div', { class: 'ts-part' }, el('h3', null, t('ts.zs_title')), el('p', { class: 'hint' }, t('ts.zs_needs_classes')));
  const active = isActiveJob(zs);
  const input = el('input', { id: 'ts-template', type: 'text', value: block.template || '', maxlength: String(MAX_TEXT), autocomplete: 'off', oninput: (e) => { block.template = e.target.value; } });
  const status = statusText(zs, 'zs');
  const summary = zs.summary || [];
  return el('div', { class: 'ts-part' },
    el('h3', null, t('ts.zs_title')),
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
        return setUnavailable(el('button', {
          type: 'button', class: `chip-btn${on ? ' active' : ''}`, 'aria-pressed': on ? 'true' : 'false', 'data-act': 'ts-class', 'data-class': row.name,
          title: t('ts.zs_class_help', { confidence: percent(row.confidence) }),
          onclick: whenOn(() => {
            setFilter(block, on ? null : { zeroShot: row.name });
            const again = [.../** @type {NodeListOf<HTMLElement>} */ (block.node.querySelectorAll('[data-act="ts-class"]'))].find((b) => b.dataset.class === row.name);
            if (again) again.focus();   // drawn again: the focus stays on the class
          }),
        }, el('span', null, row.name), el('span', { class: 'count' }, num(row.images))), !row.images, t('ts.zs_class_none'));
      }), divergingChip(block, zs)) : null,
    summary.length ? el('div', { class: 'cur-actions' },
      el('span', { class: 'muted' }, t('ts.zs_apart')),
      zs.unlabeled ? el('button', { type: 'button', class: 'btn', 'data-act': 'ts-preannotate', title: t('ts.zs_preannotate_help'), disabled: active, onclick: () => preannotate(block) },
        tn('ts.zs_preannotate', zs.unlabeled)) : null,
      fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: () => openApp(block, ZERO_SHOT_VIEW) }, t('ts.open_fo')))) : null,
    zs.outdated ? el('p', { class: 'sim-note' }, icon('info'), t('ts.outdated')) : null,
    zs.fiftyone_error ? el('p', { class: 'sim-note' }, icon('info'), publishFailure('ts', zs.fiftyone_error)) : null);
}
/**
 * The chip of the images whose suggestion is not one of their labels' classes (#1741), the first to review.
 * @param {TextSearchBlock} block The block.
 * @param {Record<string, any>} zs The state of the classification.
 * @returns {HTMLElement|null} The chip (null when no image differs).
 */
function divergingChip(block, zs) {
  if (!zs.diverging) return null;
  const on = !!(block.filter && block.filter.zeroShotDiverges);
  return el('button', {
    type: 'button', class: `chip-btn${on ? ' active' : ''}`, 'aria-pressed': on ? 'true' : 'false', 'data-act': 'ts-diverging',
    title: t('ts.zs_diverging_help'),
    onclick: () => {
      setFilter(block, on ? null : { zeroShotDiverges: true });
      const again = /** @type {HTMLElement|null} */ (block.node.querySelector('[data-act="ts-diverging"]'));
      if (again) again.focus();
    },
  }, t('ts.zs_diverging', { n: num(zs.diverging) }));
}
/**
 * Why the block cannot be used, with the button that computes the map with an image-text model (#1741).
 * @param {TextSearchBlock} block The block.
 * @param {string} why The reason.
 * @returns {HTMLElement} The note.
 */
function unavailableNote(block, why) {
  const job = block.data.available.map_job;
  if (isActiveJob(job)) {   // the map is being made: say so, with the way to the details, and no button to press again (#2368)
    const text = job.status === 'queued' ? t('ts.map_queued') : tr(`sim.phase.${job.phase || 'embedding'}`, t('ts.map_running'));
    return el('div', { class: 'sim-note', 'data-act': 'ts-unavailable', 'aria-live': 'polite' }, icon('info'), el('span', null, text),
      el('a', { class: 'btn small', href: '/activity' }, t('sim.details')));
  }
  const noMap = !madeByImageModel(block.data.available);   // no map yet, or a provisional one: "Compute", not "Recompute" (#2955)
  if (noMap) return mapNeededNote(why, block.page.recompute ? (button) => recompute(block, button) : null, { 'data-act': 'ts-unavailable' });
  return el('div', { class: 'sim-note', 'data-act': 'ts-unavailable' }, icon('info'), el('span', { class: 'ts-why' }, why),
    block.page.recompute ? el('button', { type: 'button', class: 'btn small', 'data-act': 'ts-recompute', onclick: (e) => recompute(block, e.currentTarget) }, t('ts.recompute')) : null);
}
/**
 * Draws the block again, keeping the focus and the caret of a field being typed in.
 * @param {TextSearchBlock} block The block.
 */
function draw(block) {
  const available = block.data.available || {};
  block.drawn = JSON.stringify(block.data);
  block.live.textContent = statusText(block.data.search, 'search') || statusText(block.data.zero_shot, 'zs');
  const why = unavailableText(available);
  const focused = /** @type {HTMLInputElement|null} */ (document.activeElement && block.node.contains(document.activeElement) ? document.activeElement : null);
  const caret = focused && focused.id && focused.tagName === 'INPUT' ? [focused.selectionStart, focused.selectionEnd] : null;
  fill(block.node,
    el('h2', { id: 'h-ts' }, t('ts.title')),
    el('p', { class: 'muted' }, t('ts.intro'), available.ready && available.label ? ` ${t('ts.model_used', { model: available.label })}` : ''),   // the model in the text of the block (#1741)
    available.search_ready && !available.ready ? el('div', { class: 'ts-parts' }, searchPart(block)) : null,   // a search reads the images with its own model (#3984)
    why ? unavailableNote(block, why) : null,   // the zero-shot classification still needs the map of an image-text model
    available.ready ? el('div', { class: 'ts-parts' }, searchPart(block), zeroShotPart(block)) : null,
    block.live);
  const again = focused && focused.id ? /** @type {HTMLInputElement|null} */ (block.node.querySelector(`#${focused.id}`)) : null;
  if (again) { again.focus(); if (caret) again.setSelectionRange(caret[0], caret[1]); }
}
