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

/** The text and zero-shot block. `page` gives {projectId, ctx, jobStarted, onFilter}; `onFilter(filter)` asks the grid
 *  to show a search ({textQuery, textCount}), the images of one suggested class ({zeroShot}) or everything (null).
 *  Returns {node, filterLine, load, clear, filter}. */
export function textSearchBlock(page) {
  const fm = { page };
  fm.readFn = () => read(fm);
  fm.startSearchFn = (e) => startSearch(fm, e);
  fm.startZeroShotFn = (e) => startZeroShot(fm, e);
  fm.loadFn = () => load(fm);

  textSearchBlockStage1(fm);
  return {
    node: fm.node,
    filterLine: fm.filterLine,
    load: fm.loadFn,
    /** Drop the filter without asking the grid again (the step changed its own filter). */
    clear: () => { fm.filter = null; drawFilter(fm); },
    filter: () => gridQuery(fm.filter),
  };
}

function textSearchBlockStage1(fm) {
  fm.projectId = fm.page.projectId;
  fm.ctx = fm.page.ctx;
  fm.jobStarted = fm.page.jobStarted;
  fm.onFilter = fm.page.onFilter;
  fm.node = el('section', { class: 'ts', 'aria-labelledby': 'h-ts' });
  fm.filterLine = el('div', { class: 'similar-line', hidden: true, 'aria-live': 'polite' });
  fm.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.data = { available: {}, search: {}, zero_shot: {} };
  fm.filter = null; // what the grid shows now
  fm.query = ''; // the description being typed
  fm.template = null; // the prompt of the classes being typed (null: the server's default)
  fm.count = 48;
  fm.poller = poll(fm.readFn, { every: 1500, node: fm.node });
  draw(fm);
}

function setFilter(fm, next) {
  fm.filter = next;
  drawFilter(fm);
  draw(fm);   // the buttons that depend on the filter ("Show in the grid", the pressed class)
  if (fm.onFilter) fm.onFilter(gridQuery(fm.filter));
}
async function read(fm) {
  const was = fm.data.search && fm.data.search.status;
  try {
    const got = (await api('GET', `/projects/${fm.projectId}/curation/text-search`)) || {};
    fm.data = { available: got.available || {}, search: got.search || {}, zero_shot: got.zero_shot || {} };
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return false;
  }
  if (fm.template == null) fm.template = (fm.data.zero_shot && fm.data.zero_shot.template) || fm.data.available.template || '';
  if (!fm.query && fm.data.search) fm.query = fm.data.search.asked || fm.data.search.query || '';
  const search = fm.data.search || {};
  if (isActiveJob({ status: was }) && search.status === 'done' && search.query) setFilter(fm, { textQuery: search.query, textCount: fm.count });  // a new result: show it
  else if (fm.filter && !fm.data.available.ready) setFilter(fm, null);   // the map changed: nothing left to show
  draw(fm);
  return isActiveJob(fm.data.search) || isActiveJob(fm.data.zero_shot);
}
function load(fm) {
  return fm.poller.start();
}
async function startSearch(fm, e) {
  e.preventDefault();
  if (!fm.query.trim()) { toast(t('ts.query_empty'), 'error', 4000); return; }
  try {
    fm.data.search = await api('POST', `/projects/${fm.projectId}/curation/text-search`, { json: { query: fm.query } });
    toast(t('ts.started'), 'info', 3000);
    draw(fm);
    fm.poller.start(800);
  } catch (err) {
    toastError(err);
    load(fm);
  }
}
async function startZeroShot(fm, e) {
  e.preventDefault();
  try {
    fm.data.zero_shot = await api('POST', `/projects/${fm.projectId}/curation/zero-shot`, { json: { template: fm.template } });
    toast(t('ts.zs_started'), 'info', 3000);
    draw(fm);
    fm.poller.start(800);
  } catch (err) {
    toastError(err);
    load(fm);
  }
}
async function cancel(fm, kind) {
  try {
    await api('POST', `/projects/${fm.projectId}/curation/${kind}/cancel`);
    load(fm);
  } catch (err) { toastError(err); }
}
async function openApp(fm, view) {
  if (sayFiftyoneMissing()) return;
  const tab = fm.ctx ? reserveTab(t('cur.fo_waiting')) : null;
  try {
    const job = await api('POST', `/projects/${fm.projectId}/fiftyone`, { json: { view } });
    if (job && job.id && fm.ctx) fm.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('cur.fo_starting'), 'info', 4000);
    if (fm.jobStarted) await fm.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
function drawFilter(fm) {
  fm.filterLine.hidden = !fm.filter;
  if (!fm.filter) { fill(fm.filterLine); return; }
  const text = fm.filter.zeroShot ? t('ts.filter_class', { name: fm.filter.zeroShot }) : t('ts.filter_query', { query: fm.filter.textQuery });
  fill(fm.filterLine, el('span', null, text),
    el('button', { type: 'button', class: 'btn small', 'data-act': 'ts-clear', onclick: () => setFilter(fm, null) }, t('ts.filter_clear')));
}
function searchPart(fm) {
  const search = fm.data.search || {};
  const active = isActiveJob(search);
  const input = el('input', { id: 'ts-query', type: 'text', value: fm.query, maxlength: String(MAX_TEXT), autocomplete: 'off', placeholder: t('ts.query_placeholder'), oninput: (e) => { fm.query = e.target.value; } });
  const countSel = el('select', { id: 'ts-count', class: 'tr-select', onchange: (e) => {
    fm.count = Number(e.target.value);
    if (fm.filter && fm.filter.textQuery) setFilter(fm, { ...fm.filter, textCount: fm.count });
  } }, ...COUNTS.map((n) => el('option', { value: String(n), selected: n === fm.count }, num(n))));
  const status = statusText(search, 'search');
  const done = !!(search.query && search.images);   // the last result stays shown while a new search runs
  return el('div', { class: 'ts-part' },
    el('h4', null, t('ts.search_title')),
    el('form', { class: 'cur-actions ts-form', onsubmit: fm.startSearchFn },
      el('label', { for: 'ts-query', class: 'ts-label' }, t('ts.query_label')), input,
      el('label', { for: 'ts-count', class: 'sim-device' }, t('ts.count_label'), ' ', countSel),
      el('button', { type: 'submit', class: 'btn', disabled: active }, t('ts.search')),
      active ? el('button', { type: 'button', class: 'btn', onclick: () => cancel(fm, 'text-search') }, t('ts.cancel')) : null),
    el('p', { class: 'hint' }, t('ts.query_hint')),
    status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
    done ? el('div', { class: 'cur-actions' },
      el('span', null, tn('ts.search_done', search.images || 0, { query: search.query })),
      !(fm.filter && fm.filter.textQuery === search.query)
        ? el('button', { type: 'button', class: 'btn', 'data-act': 'ts-show', onclick: () => setFilter(fm, { textQuery: search.query, textCount: fm.count }) }, t('ts.show'))
        : null,
      fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: () => openApp(fm, SEARCH_VIEW) }, t('ts.open_fo')))) : null,
    search.outdated ? el('p', { class: 'sim-note' }, icon('info'), t('ts.outdated')) : null,
    search.fiftyone_error ? el('p', { class: 'sim-note' }, icon('info'), t('ts.fo_failed', { error: search.fiftyone_error })) : null);
}
function zeroShotPart(fm) {
  const zs = fm.data.zero_shot || {};
  const classes = fm.data.available.classes || [];
  if (!classes.length) return el('div', { class: 'ts-part' }, el('h4', null, t('ts.zs_title')), el('p', { class: 'hint' }, t('ts.zs_needs_classes')));
  const active = isActiveJob(zs);
  const input = el('input', { id: 'ts-template', type: 'text', value: fm.template || '', maxlength: String(MAX_TEXT), autocomplete: 'off', oninput: (e) => { fm.template = e.target.value; } });
  const status = statusText(zs, 'zs');
  const summary = zs.summary || [];
  return el('div', { class: 'ts-part' },
    el('h4', null, t('ts.zs_title')),
    el('form', { class: 'cur-actions ts-form', onsubmit: fm.startZeroShotFn },
      el('label', { for: 'ts-template', class: 'ts-label' }, t('ts.template_label')), input,
      el('button', { type: 'submit', class: 'btn', disabled: active }, t('ts.zs_start')),
      active ? el('button', { type: 'button', class: 'btn', onclick: () => cancel(fm, 'zero-shot') }, t('ts.cancel')) : null),
    el('p', { class: 'hint' }, t('ts.template_hint', { classes: classes.join(', ') })),
    status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
    summary.length ? el('p', null, tn('ts.zs_done', zs.images || 0)) : null,
    summary.length ? el('div', { class: 'issue-chips ts-classes', role: 'group', 'aria-label': t('ts.zs_filter') },
      ...summary.map((row) => {
        const on = !!(fm.filter && fm.filter.zeroShot === row.name);
        return el('button', {
          type: 'button', class: `chip-btn${on ? ' active' : ''}`, 'aria-pressed': on ? 'true' : 'false', 'data-act': 'ts-class', 'data-class': row.name,
          disabled: !row.images, title: t('ts.zs_class_help', { confidence: percent(row.confidence) }),
          onclick: () => {
            setFilter(fm, on ? null : { zeroShot: row.name });
            const again = [...fm.node.querySelectorAll('[data-act="ts-class"]')].find((b) => b.dataset.class === row.name);
            if (again) again.focus();   // drawn again: the focus stays on the class
          },
        }, el('span', null, row.name), el('span', { class: 'count' }, num(row.images)));
      })) : null,
    summary.length ? el('div', { class: 'cur-actions' },
      el('span', { class: 'muted' }, t('ts.zs_apart')),
      fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: () => openApp(fm, ZERO_SHOT_VIEW) }, t('ts.open_fo')))) : null,
    zs.outdated ? el('p', { class: 'sim-note' }, icon('info'), t('ts.outdated')) : null,
    zs.fiftyone_error ? el('p', { class: 'sim-note' }, icon('info'), t('ts.fo_failed', { error: zs.fiftyone_error })) : null);
}
function draw(fm) {
  const available = fm.data.available || {};
  fm.live.textContent = statusText(fm.data.search, 'search') || statusText(fm.data.zero_shot, 'zs');
  const why = unavailableText(available);
  fill(fm.node,
    el('h3', { id: 'h-ts' }, t('ts.title')),
    el('p', { class: 'muted' }, t('ts.intro')),
    why ? el('p', { class: 'hint', 'data-act': 'ts-unavailable' }, icon('info'), why) : null,
    available.ready ? el('div', { class: 'ts-parts' }, searchPart(fm), zeroShotPart(fm)) : null,
    available.ready && available.label ? el('p', { class: 'muted' }, t('ts.model_used', { model: available.label })) : null,
    fm.live);
}
