/* Text search and zero-shot classification in the Curation step (#624): with a similarity map made by an image-text
 * model (OpenCLIP or SigLIP), the images are found by a description, or each one gets the project class whose prompt
 * fits it best, without training. Both are jobs of the global queue; the result filters the grid of the step and opens
 * in FiftyOne (a saved view). The suggestions stay apart from the labels. */
import { api } from '../shell/api.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../shell/features.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, t, tr } from '../shell/i18n.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { poll } from '../shell/poll.js';
import { toast, toastError } from '../shell/toast.js';

const ACTIVE = (s) => !!s && (s.status === 'queued' || s.status === 'running');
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
  const { projectId, ctx, jobStarted, onFilter } = page;
  const node = el('section', { class: 'ts', 'aria-labelledby': 'h-ts' });
  const filterLine = el('div', { class: 'similar-line', hidden: true, 'aria-live': 'polite' });
  const live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  let data = { available: {}, search: {}, zero_shot: {} };
  let filter = null;      // what the grid shows now
  let query = '';         // the description being typed
  let template = null;    // the prompt of the classes being typed (null: the server's default)
  let count = 48;

  const setFilter = (next) => {
    filter = next;
    drawFilter();
    draw();   // the buttons that depend on the filter ("Show in the grid", the pressed class)
    if (onFilter) onFilter(gridQuery(filter));
  };

  async function read() {
    const was = data.search && data.search.status;
    try {
      const got = (await api('GET', `/projects/${projectId}/curation/text-search`)) || {};
      data = { available: got.available || {}, search: got.search || {}, zero_shot: got.zero_shot || {} };
    } catch (err) {
      if (err.status !== 404) toastError(err);
      return false;
    }
    if (template == null) template = (data.zero_shot && data.zero_shot.template) || data.available.template || '';
    if (!query && data.search) query = data.search.asked || data.search.query || '';
    const search = data.search || {};
    if (ACTIVE({ status: was }) && search.status === 'done' && search.query) setFilter({ textQuery: search.query, textCount: count });  // a new result: show it
    else if (filter && !data.available.ready) setFilter(null);   // the map changed: nothing left to show
    draw();
    return ACTIVE(data.search) || ACTIVE(data.zero_shot);
  }
  const poller = poll(read, { every: 1500, node });
  const load = () => poller.start();

  async function startSearch(e) {
    e.preventDefault();
    if (!query.trim()) { toast(t('ts.query_empty'), 'error', 4000); return; }
    try {
      data.search = await api('POST', `/projects/${projectId}/curation/text-search`, { json: { query } });
      toast(t('ts.started'), 'info', 3000);
      draw();
      poller.start(800);
    } catch (err) {
      toastError(err);
      load();
    }
  }

  async function startZeroShot(e) {
    e.preventDefault();
    try {
      data.zero_shot = await api('POST', `/projects/${projectId}/curation/zero-shot`, { json: { template } });
      toast(t('ts.zs_started'), 'info', 3000);
      draw();
      poller.start(800);
    } catch (err) {
      toastError(err);
      load();
    }
  }

  async function cancel(kind) {
    try {
      await api('POST', `/projects/${projectId}/curation/${kind}/cancel`);
      load();
    } catch (err) { toastError(err); }
  }

  async function openApp(view) {
    if (sayFiftyoneMissing()) return;
    const tab = ctx ? reserveTab(t('cur.fo_waiting')) : null;
    try {
      const job = await api('POST', `/projects/${projectId}/fiftyone`, { json: { view } });
      if (job && job.id && ctx) ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
      toast(t('cur.fo_starting'), 'info', 4000);
      if (jobStarted) await jobStarted(job);
    } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
  }

  function drawFilter() {
    filterLine.hidden = !filter;
    if (!filter) { fill(filterLine); return; }
    const text = filter.zeroShot ? t('ts.filter_class', { name: filter.zeroShot }) : t('ts.filter_query', { query: filter.textQuery });
    fill(filterLine, el('span', null, text),
      el('button', { type: 'button', class: 'btn small', 'data-act': 'ts-clear', onclick: () => setFilter(null) }, t('ts.filter_clear')));
  }

  function searchPart() {
    const search = data.search || {};
    const active = ACTIVE(search);
    const input = el('input', { id: 'ts-query', type: 'text', value: query, maxlength: String(MAX_TEXT), autocomplete: 'off', placeholder: t('ts.query_placeholder'), oninput: (e) => { query = e.target.value; } });
    const countSel = el('select', { id: 'ts-count', class: 'tr-select', onchange: (e) => {
      count = Number(e.target.value);
      if (filter && filter.textQuery) setFilter({ ...filter, textCount: count });
    } }, ...COUNTS.map((n) => el('option', { value: String(n), selected: n === count }, num(n))));
    const status = statusText(search, 'search');
    const done = !!(search.query && search.images);   // the last result stays shown while a new search runs
    return el('div', { class: 'ts-part' },
      el('h4', null, t('ts.search_title')),
      el('form', { class: 'cur-actions ts-form', onsubmit: startSearch },
        el('label', { for: 'ts-query', class: 'ts-label' }, t('ts.query_label')), input,
        el('label', { for: 'ts-count', class: 'sim-device' }, t('ts.count_label'), ' ', countSel),
        el('button', { type: 'submit', class: 'btn', disabled: active }, t('ts.search')),
        active ? el('button', { type: 'button', class: 'btn', onclick: () => cancel('text-search') }, t('ts.cancel')) : null),
      el('p', { class: 'hint' }, t('ts.query_hint')),
      status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
      done ? el('div', { class: 'cur-actions' },
        el('span', null, t('ts.search_done', { query: search.query, n: num(search.images || 0) })),
        !(filter && filter.textQuery === search.query)
          ? el('button', { type: 'button', class: 'btn', 'data-act': 'ts-show', onclick: () => setFilter({ textQuery: search.query, textCount: count }) }, t('ts.show'))
          : null,
        fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: () => openApp(SEARCH_VIEW) }, t('ts.open_fo')))) : null,
      search.outdated ? el('p', { class: 'sim-note' }, icon('info'), t('ts.outdated')) : null,
      search.fiftyone_error ? el('p', { class: 'sim-note' }, icon('info'), t('ts.fo_failed', { error: search.fiftyone_error })) : null);
  }

  function zeroShotPart() {
    const zs = data.zero_shot || {};
    const classes = data.available.classes || [];
    if (!classes.length) return el('div', { class: 'ts-part' }, el('h4', null, t('ts.zs_title')), el('p', { class: 'hint' }, t('ts.zs_needs_classes')));
    const active = ACTIVE(zs);
    const input = el('input', { id: 'ts-template', type: 'text', value: template || '', maxlength: String(MAX_TEXT), autocomplete: 'off', oninput: (e) => { template = e.target.value; } });
    const status = statusText(zs, 'zs');
    const summary = zs.summary || [];
    return el('div', { class: 'ts-part' },
      el('h4', null, t('ts.zs_title')),
      el('form', { class: 'cur-actions ts-form', onsubmit: startZeroShot },
        el('label', { for: 'ts-template', class: 'ts-label' }, t('ts.template_label')), input,
        el('button', { type: 'submit', class: 'btn', disabled: active }, t('ts.zs_start')),
        active ? el('button', { type: 'button', class: 'btn', onclick: () => cancel('zero-shot') }, t('ts.cancel')) : null),
      el('p', { class: 'hint' }, t('ts.template_hint', { classes: classes.join(', ') })),
      status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
      summary.length ? el('p', null, t('ts.zs_done', { n: num(zs.images || 0) })) : null,
      summary.length ? el('div', { class: 'issue-chips ts-classes', role: 'group', 'aria-label': t('ts.zs_filter') },
        ...summary.map((row) => {
          const on = !!(filter && filter.zeroShot === row.name);
          return el('button', {
            type: 'button', class: `chip-btn${on ? ' active' : ''}`, 'aria-pressed': on ? 'true' : 'false', 'data-act': 'ts-class', 'data-class': row.name,
            disabled: !row.images, title: t('ts.zs_class_help', { confidence: percent(row.confidence) }),
            onclick: () => {
              setFilter(on ? null : { zeroShot: row.name });
              const again = [...node.querySelectorAll('[data-act="ts-class"]')].find((b) => b.dataset.class === row.name);
              if (again) again.focus();   // drawn again: the focus stays on the class
            },
          }, el('span', null, row.name), el('span', { class: 'count' }, num(row.images)));
        })) : null,
      summary.length ? el('div', { class: 'cur-actions' },
        el('span', { class: 'muted' }, t('ts.zs_apart')),
        fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: () => openApp(ZERO_SHOT_VIEW) }, t('ts.open_fo')))) : null,
      zs.outdated ? el('p', { class: 'sim-note' }, icon('info'), t('ts.outdated')) : null,
      zs.fiftyone_error ? el('p', { class: 'sim-note' }, icon('info'), t('ts.fo_failed', { error: zs.fiftyone_error })) : null);
  }

  function draw() {
    const available = data.available || {};
    live.textContent = statusText(data.search, 'search') || statusText(data.zero_shot, 'zs');
    const why = unavailableText(available);
    fill(node,
      el('h3', { id: 'h-ts' }, t('ts.title')),
      el('p', { class: 'muted' }, t('ts.intro')),
      why ? el('p', { class: 'hint', 'data-act': 'ts-unavailable' }, icon('info'), why) : null,
      available.ready ? el('div', { class: 'ts-parts' }, searchPart(), zeroShotPart()) : null,
      available.ready && available.label ? el('p', { class: 'muted' }, t('ts.model_used', { model: available.label })) : null,
      live);
  }

  draw();
  return {
    node,
    filterLine,
    load,
    /** Drop the filter without asking the grid again (the step changed its own filter). */
    clear: () => { filter = null; drawFilter(); },
    filter: () => gridQuery(filter),
  };
}
