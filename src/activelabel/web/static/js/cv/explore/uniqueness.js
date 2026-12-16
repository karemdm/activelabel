// @ts-check
/* The uniqueness of the images in the Curation step (#667): a score from 0 (almost the same as another image) to 1
 * (nothing like the others), computed on the embeddings of the similarity map. The block computes it (a job of the
 * global queue, like the map) and the controls sort the grid by it and keep only the images below a value. */
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { nf2, num, parseNumber, t, tn, tr } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';

export const SORTS = ['', 'uniqueness_desc', 'uniqueness_asc'];

/** The line that says where the scoring is. */
export function statusText(state) {
  if (state.status === 'queued') return t('uniq.queued');
  if (state.status === 'running') return tr(`uniq.phase.${state.phase || 'scoring'}`, t('uniq.phase.scoring'));
  if (state.status === 'failed') return t('uniq.failed', { error: state.error === 'interrupted' ? t('uniq.interrupted') : state.error || '' });
  if (state.status === 'cancelled') return t('uniq.cancelled');
  return '';
}

/** The value typed in the "below" field: a number from 0 to 1, or NaN. Empty is null (no filter). */
export function parseBelow(text) {
  if (!String(text).trim()) return null;
  const value = parseNumber(text);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : NaN;
}

/** The uniqueness block. `page` gives {projectId, onChange}. Returns {node, controls, load, setMap, query}.
 *  `onChange()` is called when the grid must be asked again (a new sort or filter, or scores that appeared or went). */
export function uniquenessBlock(page) {
  const fm = { page };
  fm.readFn = () => read(fm);
  fm.cancelFn = () => cancel(fm);
  fm.loadFn = () => load(fm);
  fm.queryFn = () => query(fm);

  uniquenessBlockStage1(fm);
  return {
    node: fm.node, controls: fm.controls, load: fm.loadFn, query: fm.queryFn,
    /** Tells whether the similarity map exists: the scores are made from its embeddings. */
    setMap(ready) { if (ready !== fm.mapReady) { fm.mapReady = ready; draw(fm); } },
    /** Keeps only the images below this value, or every image with null (#865: the low-uniqueness tile). */
    filterBelow(value) { applyBelow(fm, value == null ? '' : nf2.format(value)); },
  };
}

function uniquenessBlockStage1(fm) {
  fm.projectId = fm.page.projectId;
  fm.onChange = fm.page.onChange;
  fm.node = el('section', { class: 'uniq', 'aria-labelledby': 'h-uniq' });
  fm.controls = el('div', { class: 'uniq-controls', hidden: true });
  fm.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.state = {};
  fm.mapReady = false; // the similarity map exists: the scores are made from its embeddings
  fm.sort = '';
  fm.below = null;
  fm.belowText = '';
  fm.belowError = false;
  fm.hadScores = false;
  fm.poller = poll(fm.readFn, { every: 2000, node: fm.node });
  draw(fm);
}

function hasScores(fm) {
  return (fm.state.scored || 0) > 0;
} // the grid sorts and filters on the server: only the count is needed
function query(fm) {
  return ({ sort: fm.sort, uniqueBelow: fm.below });
}
function changed(fm) { if (fm.onChange) fm.onChange(); }
async function read(fm) {
  const was = fm.state.status;
  try {
    fm.state = (await api('GET', `/projects/${fm.projectId}/curation/uniqueness?scores=false`)) || {};   // the light answer, how many scored (#902)
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return false;
  }
  const has = hasScores(fm);
  const stale = !has && (fm.sort || fm.below != null);   // nothing left to sort or filter by
  if (stale) { fm.sort = ''; fm.below = null; fm.belowText = ''; fm.belowError = false; }
  draw(fm);
  if (stale || has !== fm.hadScores || (was !== fm.state.status && fm.state.status === 'done')) {
    fm.hadScores = has;
    changed(fm);
  }
  return isActiveJob(fm.state);
}
function load(fm) {
  return fm.poller.start();
}
async function start(fm, button) {
  button.disabled = true;
  try {
    fm.state = await api('POST', `/projects/${fm.projectId}/curation/uniqueness`);
    toast(t('uniq.started'), 'info', 4000);
    draw(fm);
    fm.poller.start(1000);
  } catch (err) {
    toastError(err);
    button.disabled = false;
  }
}
async function cancel(fm) {
  try {
    fm.state = await api('POST', `/projects/${fm.projectId}/curation/uniqueness/cancel`);
    load(fm);
  } catch (err) { toastError(err); }
}
function applyBelow(fm, text) {
  fm.belowText = text;
  const value = parseBelow(text);
  fm.belowError = Number.isNaN(value);
  if (fm.belowError) { drawControls(fm); return; }
  fm.below = value;
  drawControls(fm);
  changed(fm);
}
function drawControls(fm) {
  fm.controls.hidden = !hasScores(fm);
  if (!hasScores(fm)) { fill(fm.controls); return; }
  const sortSel = el('select', { id: 'uniq-sort', class: 'tr-select', onchange: (e) => { fm.sort = e.target.value; drawControls(fm); changed(fm); } },
    ...SORTS.map((s) => el('option', { value: s, selected: s === fm.sort }, t(`uniq.sort.${s || 'none'}`))));
  const input = el('input', {
    id: 'uniq-below', type: 'text', inputmode: 'decimal', autocomplete: 'off', value: fm.belowText, placeholder: nf2.format(0.3),
    'aria-invalid': fm.belowError ? 'true' : null, 'aria-describedby': 'uniq-below-help',
  });
  const clear = () => { fm.below = null; fm.belowError = false; applyBelow(fm, ''); };
  const form = el('form', { class: 'uniq-below', novalidate: true, onsubmit: (e) => { e.preventDefault(); applyBelow(fm, input.value); } },
    el('label', { for: 'uniq-below' }, t('uniq.below_label')),
    input,
    el('button', { type: 'submit', class: 'btn' }, t('uniq.below_apply')),
    fm.below != null ? el('button', { type: 'button', class: 'btn', onclick: clear }, t('uniq.below_clear')) : null);
  fill(fm.controls,
    el('div', { class: 'uniq-row' },
      el('label', { class: 'uniq-sort', for: 'uniq-sort' }, t('uniq.sort_label'), ' ', sortSel),
      form),
    el('p', { class: fm.belowError ? 'tr-form-error' : 'hint', id: 'uniq-below-help', role: fm.belowError ? 'alert' : null },
      fm.belowError ? t('uniq.below_invalid') : t('uniq.below_help')));
}
function draw(fm) {
  const active = isActiveJob(fm.state);
  const has = hasScores(fm);
  const blocked = !fm.mapReady && !active;
  const startBtn = el('button', {
    type: 'button', class: 'btn', disabled: active || !fm.mapReady,
    'aria-describedby': blocked ? 'uniq-reason' : null, onclick: (e) => start(fm, e.currentTarget),
  }, has ? t('uniq.recompute') : t('uniq.compute'));
  const actions = el('div', { class: 'cur-actions' }, startBtn,
    active ? el('button', { type: 'button', class: 'btn', onclick: fm.cancelFn }, t('uniq.cancel')) : null);
  const status = statusText(fm.state);
  fm.live.textContent = status;
  const body = [];
  if (has) {
    body.push(el('p', null, tn('uniq.summary', fm.state.scored), fm.state.missing ? ` ${t('uniq.missing', { n: num(fm.state.missing) })}` : ''));
    if (fm.state.outdated) body.push(el('p', { class: 'sim-note' }, icon('info'), t('uniq.outdated')));
    if (fm.state.other_model) body.push(el('p', { class: 'sim-note' }, icon('info'), t('uniq.other_model')));
    if (fm.state.fiftyone_error) body.push(el('p', { class: 'sim-note' }, icon('info'), t('uniq.fo_failed', { error: fm.state.fiftyone_error })));
  }
  fill(fm.node,
    el('h3', { id: 'h-uniq' }, t('uniq.title')),
    el('p', { class: 'muted' }, t('uniq.intro')),
    actions,
    blocked ? el('p', { class: 'hint', id: 'uniq-reason' }, t('uniq.needs_map')) : null,
    status ? el('p', { class: active ? 'muted' : 'sim-note' }, status) : null,
    ...body,
    fm.live);
  drawControls(fm);
}
