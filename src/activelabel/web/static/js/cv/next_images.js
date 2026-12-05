/* Next images, a tab of the Annotations step (#149): the active-learning cycle in one place. It suggests the next
 * images to annotate (the most uncertain for a model, from a pre-annotation run, spread over the similarity map),
 * opens them in Images or in FiftyOne as a new round, orders the review of pre-annotations by confidence, and shows
 * the rounds with the model saved after each (docs/ACTIVE_LEARNING.md). */
import { openLightbox } from './grid.js';
import { api } from '../shell/api.js';
import { el, fill, icon } from '../shell/dom.js';
import { fiftyoneError, fiftyoneMissing, sayFiftyoneMissing } from '../shell/features.js';
import { fmtDateTime, nf2, nf3, num, t, tr } from '../shell/i18n.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { toast, toastError } from '../shell/toast.js';

/** The text of a run in the list: its number, model and task.
 *  @param {{number: number, model: number, model_label: string, task_name: string}} r A run with confidences.
 *  @returns {string} For example "#3 · m2 Faster R-CNN · Task 1". */
export function runText(r) {
  return [`#${r.number}`, [`m${r.model}`, r.model_label].filter(Boolean).join(' '), r.task_name].filter(Boolean).join(' · ');
}

/** The count typed: a whole number from 1 to `most`, or null. */
export function parseCount(text, most) {
  const n = Number(String(text).trim());
  return Number.isInteger(n) && n >= 1 && n <= most ? n : null;
}

/** The change of the metric from a round's model to the one saved after it, signed so that + is better.
 *  @returns {number|null} null when either value is missing. */
export function gain(entry) {
  const before = entry.value;
  const after = entry.after ? entry.after.value : null;
  if (typeof before !== 'number' || typeof after !== 'number') return null;
  return entry.lower_is_better ? before - after : after - before;
}

/** Kinds of model whose runs list candidate objects: an image can have none. */
export const OBJECT_KINDS = ['detection', 'keypoints', 'instance'];
/** Shares of the batch that can be reserved for images without detections. */
export const EMPTY_SHARES = [0, 0.1, 0.2, 0.3];

/** How a round chose its images, in words: "Entropy · k-center" or "Diversity only · clusters"
 *  (plus "10 % without detections" when a share was reserved for them). */
export function choiceText(entry) {
  const how = entry.run != null ? tr(`al.strategy.${entry.strategy}`, entry.strategy) : t('al.diversity_only');
  const parts = [how, tr(`al.method.${entry.diversity}`, entry.diversity)];
  if (entry.empty_share > 0) parts.push(t('al.empty_share_text', { pct: num(Math.round(entry.empty_share * 100)) }));
  return parts.join(' · ');
}

/** The block. `page` is the project page; `ways` = {openImages(ids, text), preannotate()}. Returns {node, load}. */
export function nextImagesBlock(page, ways) {
  const { ctx, projectId, jobStarted } = page;
  const node = el('div', { class: 'al' });
  const live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  let data = null;
  let result = null;
  let busy = false;
  const form = { run: null, strategy: '', diversity: 'kcenter', count: '', emptyShare: 0 };

  const runOf = () => (data.runs || []).find((r) => r.number === form.run) || null;
  const hasObjects = () => OBJECT_KINDS.includes((runOf() || {}).kind);
  const canFiftyone = () => !fiftyoneMissing() && !!ctx.project && !['keypoints', 'regression'].includes(ctx.project.task);

  async function load() {
    try {
      data = await api('GET', `/projects/${projectId}/active-learning`);
    } catch (err) {
      if (err.status !== 404) toastError(err);
      return;
    }
    if (form.run != null && !runOf()) form.run = null;
    if (form.run == null && data.runs.length && !form.touched) form.run = data.runs[0].number;
    const run = runOf();
    if (run && !run.strategies.includes(form.strategy)) form.strategy = run.strategies[0] || '';
    if (!data.embeddings) form.diversity = 'none';
    else if (form.diversity === 'none' && !form.touched) form.diversity = 'kcenter';
    if (!form.count) form.count = String(data.default_count);
    draw();
  }

  /** What keeps the suggestion from running, or null. */
  function blocker() {
    if (!data.pool) return t('al.all_done');
    if (form.run == null && !data.embeddings) return t('al.needs_something');
    if (form.run == null && form.diversity === 'none') return t('al.needs_diversity');
    if (parseCount(form.count, data.max_count) == null) return t('al.count_invalid', { most: num(data.max_count) });
    return null;
  }

  async function suggest() {
    busy = true;
    draw();
    try {
      const share = hasObjects() ? { empty_share: form.emptyShare } : {};
      result = await api('POST', `/projects/${projectId}/active-learning/suggest`, { json: {
        run: form.run, strategy: form.strategy, diversity: form.diversity, count: parseCount(form.count, data.max_count), ...share,
      } });
      result.choice = { run: form.run, strategy: result.strategy, diversity: form.diversity, ...(result.empty_share > 0 ? { empty_share: result.empty_share } : {}) };
      live.textContent = t('al.result', { n: num(result.items.length), pool: num(result.pool) });
    } catch (err) {
      toastError(err);
    }
    busy = false;
    draw();
  }

  /** Keeps the batch as a round (the same batch twice is one round) and gives it back. */
  async function startRound() {
    const answer = await api('POST', `/projects/${projectId}/active-learning/rounds`, { json: {
      images: result.items.map((x) => x.id), ...result.choice,
    } });
    if (answer.new) toast(t('al.round_started', { n: answer.round.number }), 'success', 4000);
    load();
    return answer.round;
  }

  async function openInImages() {
    try {
      const round = await startRound();
      ways.openImages(round.images, t('al.chip_round', { n: round.number, count: num(round.images.length) }));
    } catch (err) { toastError(err); }
  }

  async function sendToFiftyone() {
    if (sayFiftyoneMissing()) return;
    const tab = reserveTab(t('cur.fo_waiting'));
    try {
      const round = await startRound();
      const started = await api('POST', `/projects/${projectId}/annotate`, { json: { tool: 'fiftyone', scope: 'selected', ids: round.images } });
      if (started && started.id) ctx.openWhenDone.set(started.id, tab); else dropTab(tab);
      toast(t('al.fo_started'), 'info', 4000);
      await jobStarted(started);
    } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
  }

  async function openRound(entry) {
    try {
      const round = await api('GET', `/projects/${projectId}/active-learning/rounds/${entry.number}`);
      ways.openImages(round.images, t('al.chip_round', { n: round.number, count: num(round.images.length) }));
    } catch (err) { toastError(err); }
  }

  async function review() {
    try {
      /* the least confident ones first, as many as a batch (their ids go in the address of the gallery) */
      const items = ((await api('GET', `/projects/${projectId}/active-learning/review`)).items || []).slice(0, data.max_count);
      if (!items.length) { toast(t('al.review_none'), 'info', 3000); load(); return; }
      ways.openImages(items.map((x) => x.id), t('al.chip_review', { count: num(items.length) }));
    } catch (err) { toastError(err); }
  }

  function field(id, label, control, hint) {
    return el('div', { class: 'field' }, el('label', { for: id }, label), control, hint ? el('p', { class: 'hint', id: `${id}-hint` }, hint) : null);
  }

  function formNode() {
    const run = runOf();
    const runSel = el('select', { id: 'al-run', class: 'tr-select', onchange: (e) => {
      form.touched = true;
      form.run = e.target.value === '' ? null : Number(e.target.value);
      const r = runOf();
      form.strategy = r ? r.strategies[0] || '' : '';
      result = null;
      draw();
    } },
    ...data.runs.map((r) => el('option', { value: String(r.number), selected: r.number === form.run }, runText(r))),
    el('option', { value: '', selected: form.run == null }, t('al.run_none')));
    const runHint = !data.runs.length ? t('al.no_runs') : run ? t('al.run_scored', { n: num(run.scored), pool: num(data.pool) }) : t('al.run_none_help');
    const strategySel = run && run.strategies.length
      ? el('select', { id: 'al-strategy', class: 'tr-select', 'aria-describedby': 'al-strategy-hint', onchange: (e) => { form.strategy = e.target.value; result = null; draw(); } },
        ...run.strategies.map((s) => el('option', { value: s, selected: s === form.strategy }, tr(`al.strategy.${s}`, s))))
      : null;
    const methodSel = el('select', { id: 'al-diversity', class: 'tr-select', 'aria-describedby': 'al-diversity-hint', onchange: (e) => { form.touched = true; form.diversity = e.target.value; result = null; draw(); } },
      ...data.methods.map((m) => el('option', { value: m, selected: m === form.diversity, disabled: m !== 'none' ? !data.embeddings : form.run == null }, tr(`al.method.${m}`, m))));
    const emptySel = hasObjects()
      ? el('select', { id: 'al-empty', class: 'tr-select', 'aria-describedby': 'al-empty-hint', onchange: (e) => { form.emptyShare = Number(e.target.value); result = null; draw(); } },
        ...EMPTY_SHARES.map((s) => el('option', { value: String(s), selected: s === form.emptyShare },
          s ? t('al.empty_share_pct', { pct: num(Math.round(s * 100)) }) : t('al.empty_share_none'))))
      : null;
    const countInput = el('input', { id: 'al-count', type: 'number', min: '1', max: String(data.max_count), step: '1', value: form.count,
      'aria-invalid': parseCount(form.count, data.max_count) == null ? 'true' : null,
      onchange: (e) => { form.count = e.target.value; draw(); } });
    const stop = blocker();
    return el('div', null,
      el('div', { class: 'pre-form al-form' },
        field('al-run', t('al.run'), runSel, runHint),
        strategySel ? field('al-strategy', t('al.strategy'), strategySel, tr(`al.strategy_help.${form.strategy}`, '')) : null,
        field('al-diversity', t('al.diversity'), methodSel, data.embeddings ? tr(`al.method_help.${form.diversity}`, '') : t('al.needs_map')),
        emptySel ? field('al-empty', t('al.empty_share'), emptySel, t('al.empty_share_help')) : null,
        field('al-count', t('al.count'), countInput, null)),
      !data.runs.length ? el('p', { class: 'hint' }, el('button', { type: 'button', class: 'pre-reset', onclick: ways.preannotate }, t('al.go_preannotate'))) : null,
      el('div', { class: 'pre-actions' },
        el('button', { type: 'button', class: 'btn primary', id: 'al-suggest', disabled: busy || !!stop, 'aria-describedby': stop ? 'al-stop' : null, onclick: suggest }, icon('star', 16), t('al.suggest')),
        stop ? el('span', { class: 'hint', id: 'al-stop' }, stop) : null));
  }

  function resultNode() {
    if (!result) return null;
    const items = result.items.map((x) => ({ id: x.id, name: x.name }));
    return el('div', { class: 'al-result' },
      el('p', { class: 'report-line ok' }, icon('check'), t(result.kind ? 'al.result' : 'al.result_diversity', { n: num(result.items.length), pool: num(result.pool) })),
      result.empty_share > 0 ? el('p', { class: 'hint', id: 'al-empty-count' }, t('al.empty_count', { n: num(result.empty || 0) })) : null,
      el('div', { class: 'cur-actions' },
        el('button', { type: 'button', class: 'btn primary', id: 'al-open', onclick: openInImages }, t('al.open_images')),
        canFiftyone() ? el('button', { type: 'button', class: 'btn', id: 'al-fiftyone', onclick: sendToFiftyone }, t('al.open_fiftyone')) : null),
      el('p', { class: 'hint' }, t('al.round_hint')),
      el('ul', { class: 'thumb-grid al-grid', 'aria-label': t('al.result_list') }, ...result.items.map((x, i) => el('li', { class: 'thumb', 'data-id': x.id },
        el('button', { type: 'button', class: 'thumb-btn', title: x.name, onclick: () => openLightbox(projectId, items, i) },
          el('img', { src: `/api/projects/${projectId}/images/${x.id}/thumb`, alt: '', loading: 'lazy', width: '160', height: '160' })),
        el('div', { class: 'thumb-meta' },
          el('span', { class: 'thumb-name', title: x.name }, `${i + 1}. ${x.name}`),
          typeof x.uncertainty === 'number' ? el('span', { class: 'al-score', title: t('al.uncertainty_help') }, t('al.uncertainty', { v: nf2.format(x.uncertainty) })) : null)))));
  }

  function reviewNode() {
    return el('section', { class: 'pre-section', 'aria-labelledby': 'al-review-h' },
      el('h3', { id: 'al-review-h' }, t('al.review_title')),
      data.review
        ? el('div', { class: 'cur-actions' },
          el('span', null, t('al.review_text', { n: num(data.review) })),
          el('button', { type: 'button', class: 'btn', id: 'al-review', onclick: review }, t('al.review_open')))
        : el('p', { class: 'muted' }, t('al.review_none')));
  }

  function metricText(metric, value) {
    return typeof value === 'number' ? `${tr(`tr.metric.${metric}`, String(metric || '').replace(/_/g, ' '))} ${nf3.format(value)}` : '—';
  }

  function roundsNode() {
    const list = data.rounds || [];
    if (!list.length) return el('section', { class: 'pre-section' }, el('h3', null, t('al.rounds_title')), el('p', { class: 'muted' }, t('al.rounds_none')));
    return el('section', { class: 'pre-section', 'aria-labelledby': 'al-rounds-h' },
      el('h3', { id: 'al-rounds-h' }, t('al.rounds_title')),
      el('p', { class: 'muted' }, t('al.rounds_intro')),
      el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table pre-table al-table' },
        el('thead', null, el('tr', null, ...['#', t('al.col_when'), t('al.col_choice'), t('al.col_model'), t('al.col_annotated'), t('al.col_after'), ''].map((h) => el('th', { scope: 'col' }, h)))),
        el('tbody', null, ...list.map((r) => {
          const delta = gain(r);
          return el('tr', null,
            el('th', { scope: 'row' }, String(r.number)),
            el('td', null, fmtDateTime(r.created)),
            el('td', null, choiceText(r)),
            el('td', null, r.model != null ? `m${r.model} · ${metricText(r.metric, r.value)}` : '—'),
            el('td', null, `${num(r.annotated)} / ${num(r.size)}`),
            el('td', null, r.after
              ? el('span', null, `m${r.after.number} · ${metricText(r.after.metric, r.after.value)}`,
                delta != null ? el('span', { class: `al-delta ${delta > 0 ? 'up' : delta < 0 ? 'down' : ''}` }, ` (${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${nf3.format(Math.abs(delta))})`) : null)
              : el('span', { class: 'muted' }, t('al.after_none'))),
            el('td', null, el('button', { type: 'button', class: 'btn small', 'aria-label': t('al.round_open_aria', { n: r.number }), onclick: () => openRound(r) }, t('al.round_open'))));
        })))));
  }

  function draw() {
    if (!data) { fill(node, el('p', { class: 'muted' }, t('common.loading'))); return; }
    fill(node,
      el('section', { class: 'pre-section', 'aria-labelledby': 'al-h' },
        el('h3', { id: 'al-h' }, t('al.title')),
        el('p', { class: 'muted' }, t('al.intro', { pool: num(data.pool), done: num(data.annotated) })),
        formNode(),
        resultNode()),
      reviewNode(),
      roundsNode(),
      live);
  }

  draw();
  return { node, load };
}
