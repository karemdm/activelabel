// @ts-check
/* Step 3, Curation: the limits of a check in the panel of the check (#4124), as the sliders of the health checks of the
 * Continuous Learning (curation-lists.js `slider`/`sliders`). Each limit has the histogram of what it cuts, with a line
 * at the limit, a slider and the count of the images it finds, read again a moment after it moves; the limits that
 * tune a rule (the blurry check's fraction and ceiling) are number fields under "Advanced". "Save limits" saves them
 * to the project, so the flags follow. */
import { checkLimits, limitField } from './limit_field.js';
import { limitMarkers } from './curation_tiles.js';
import { mountLimitCounts } from './limit_counts.js';
import { api } from '../../shell/api.js';
import { el, esc } from '../../shell/dom.js';
import { nf1, nf4, t, tn, tr } from '../../shell/i18n.js';
import { toast } from '../../shell/toast.js';

/** @typedef {{min: number, max: number, step?: number, whole?: boolean}} LimitRange */
/** @typedef {{edges?: number[], counts: number[]}} Histogram */

/** The limits of each check: each with the chart of what it cuts (a metric of the summary, or a chart of the pairs of
 *  images read for the near duplicates), and the limits that tune a rule, under "Advanced". */
const CHECKS = {
  dark: { sliders: [['brightness', 'dark']] },
  bright: { sliders: [['brightness', 'bright']] },
  low_contrast: { sliders: [['contrast', 'low_contrast']] },
  blurry: { sliders: [['sharpness', 'blur_floor']], advanced: ['blur_relative', 'blur_ceiling'] },
  small: { sliders: [['short_side', 'min_side']] },
  odd_aspect: { sliders: [['aspect', 'max_aspect']] },
  near_duplicate: { sliders: [['phash', 'phash_distance'], ['embedding', 'embedding_distance']] },
};
/** The charts of pairs of images, read apart (they cost more than the summary), with the span each will have: the
 *  slider takes it before the chart is read, so the thumb and the line agree once it is. */
const PAIR_SPANS = { phash: [-0.5, 10.5], embedding: [0, 0.1] };
const PAIR_CHARTS = Object.keys(PAIR_SPANS);
/** The limits whose pair sits in another panel (#340): dark stays at or below bright, so each slider stops at the other. */
const PAIRED = { dark: { bound: 'max', by: 'bright' }, bright: { bound: 'min', by: 'dark' } };

/**
 * The limits a check has in its panel.
 * @param {string} key The filter of the tile.
 * @returns {string[]} The names of its limits, the sliders first.
 */
export const checkLimitNames = (key) => (CHECKS[key] ? [...CHECKS[key].sliders.map((s) => s[1]), ...(CHECKS[key].advanced || [])] : []);

/**
 * The span of a slider: from the least value the server accepts up to the end of its chart, widened to hold the
 * value and kept inside the range the server accepts.
 * @param {number} value The limit now.
 * @param {number[]|undefined} edges The edges of the bins of its chart.
 * @param {LimitRange|null} range Its range from the server.
 * @returns {{min: number, max: number, step: number}} The span and the step.
 */
export function sliderSpan(value, edges, range) {
  const r = range || { min: 0, max: Math.max(1, value * 2) };
  const step = r.step || (r.whole ? 1 : 0.01);
  const lo = r.min;   /* from the least value accepted, so any limit (the default too) can be set back */
  let hi = edges && edges.length ? Math.max(edges[edges.length - 1], value) : Math.max(r.min + step, value * 2);
  hi = Math.min(r.max, r.whole ? Math.floor(hi) : hi);
  if (!(hi > lo)) hi = Math.min(r.max, lo + step);
  return { min: lo, max: hi, step };
}

/**
 * One chart: the bars, a line at each limit it carries, and the axis (moved here from the Limits panel, #340).
 * @param {string} metric The chart (`sharpness`, `brightness`, `phash`...).
 * @param {Histogram} data The counts of its bins and the edges between them.
 * @param {Object<string, number>} thresholds The limits in use.
 * @returns {HTMLElement} The figure.
 */
export function histogram(metric, data, thresholds) {
  const counts = data.counts;
  const edges = data.edges || [];
  const max = Math.max(1, ...counts);
  const w = 200;
  const hgt = 60;
  const bw = w / Math.max(1, counts.length);
  const bars = counts.map((c, i) => {
    const bh = Math.round((c / max) * (hgt - 4));
    return `<rect x="${(i * bw + 0.5).toFixed(1)}" y="${hgt - bh}" width="${(bw - 1).toFixed(1)}" height="${bh}" rx="1"></rect>`;
  }).join('');
  const lines = limitMarkers(metric, edges, thresholds).map((m) => {
    const x = (m.at * w).toFixed(1);
    return `<line class="hist-limit" data-limit="${esc(m.key)}" x1="${x}" x2="${x}" y1="0" y2="${hgt}" vector-effect="non-scaling-stroke"></line>`;
  }).join('');
  const lo = edges.length ? edges[0] : null;
  const hi = edges.length ? edges[edges.length - 1] : null;
  const fmt = (x) => (x == null ? '' : (Math.abs(hi - lo) < 1 ? nf4 : nf1).format(x));
  const name = tr(`metric.${metric}`, metric);
  const most = tn(PAIR_CHARTS.includes(metric) ? 'cur.hist_pairs' : 'cur.hist_count', max);
  const label = `${name}: ${fmt(lo)} – ${fmt(hi)}; ${most}`;
  return el('figure', { class: 'hist', 'data-chart': metric },
    el('figcaption', null, el('strong', null, name), el('span', { class: 'muted' }, most)),
    el('div', { html: `<svg viewBox="0 0 ${w} ${hgt}" width="100%" role="img" aria-label="${esc(label)}" preserveAspectRatio="none">${bars}${lines}</svg>` }),
    el('div', { class: 'hist-axis', 'aria-hidden': 'true' }, el('span', null, fmt(lo)), el('span', null, lo != null ? fmt((lo + hi) / 2) : ''), el('span', null, fmt(hi))));
}

/**
 * Format a slider value with as many decimals as its step has (curation-lists.js `decimalsOf`).
 * @param {number} value The value.
 * @param {number} step The step of the slider.
 * @returns {string} The text.
 */
export function sliderText(value, step) {
  const decimals = (String(step).split('.')[1] || '').length;
  return new Intl.NumberFormat(nf1.resolvedOptions().locale, { maximumFractionDigits: decimals }).format(value);
}

/**
 * One slider of a limit, with its value; the count line is added under it by `mountLimitCounts`.
 * @param {string} name The limit.
 * @param {number} value Its value now.
 * @param {{min: number, max: number, step: number}} span The span of the slider.
 * @returns {HTMLElement} The field.
 */
function sliderField(name, value, span) {
  const id = `th-${name}`;
  const output = el('output', { for: id }, sliderText(value, span.step));
  const input = el('input', {
    id, name, type: 'range', min: String(span.min), max: String(span.max), step: String(span.step), value: String(value),
    'aria-describedby': `${id}-error`,
  });
  input.addEventListener('input', () => { output.textContent = sliderText(Number(/** @type {HTMLInputElement} */ (input).value), span.step); });
  return el('div', { class: 'field cur-slider' }, el('label', { for: id }, tr(`limit.${name}`, name)), input, output,
    el('p', { class: 'field-error th-error', id: `${id}-error`, hidden: true }));
}

/**
 * Moves the line of a limit on its chart to the value of its slider.
 * @param {HTMLElement} figure The chart.
 * @param {string} chart The name of the chart.
 * @param {string} name The limit.
 * @param {number} value Its value.
 * @returns {void}
 */
function moveLine(figure, chart, name, value) {
  const edges = /** @type {number[]} */ (JSON.parse(figure.dataset.edges || '[]'));
  const [mark] = limitMarkers(chart, edges, { [name]: value });
  const line = figure.querySelector(`line[data-limit="${name}"]`);
  if (!line) return;
  /** @type {SVGElement} */ (/** @type {unknown} */ (line)).style.display = mark ? '' : 'none';
  if (mark) { line.setAttribute('x1', (mark.at * 200).toFixed(1)); line.setAttribute('x2', (mark.at * 200).toFixed(1)); }
}

/**
 * One limit: its chart (when there is one), its slider, and the line moving with the slider.
 * @param {string} chart The chart of the limit.
 * @param {string} name The limit.
 * @param {{thresholds: Object<string, number>, ranges: Object<string, LimitRange>, charts: Object<string, Histogram>}} data
 *   The limits in use, their ranges and the charts.
 * @returns {HTMLElement} The block.
 */
function sliderBlock(chart, name, data) {
  const histo = data.charts[chart];
  const edges = histo && (histo.counts || []).length ? histo.edges : PAIR_SPANS[chart];
  const span = sliderSpan(data.thresholds[name], edges, data.ranges[name] || null);
  const pair = PAIRED[name];
  if (pair && typeof data.thresholds[pair.by] === 'number') {
    span[pair.bound] = (pair.bound === 'max' ? Math.min : Math.max)(span[pair.bound], data.thresholds[pair.by]);
  }
  const field = sliderField(name, data.thresholds[name], span);
  const figure = histo && (histo.counts || []).length ? histogram(chart, histo, { [name]: data.thresholds[name] }) : null;
  if (figure) {
    figure.dataset.edges = JSON.stringify(edges);
    field.querySelector('input').addEventListener('input', (e) => moveLine(figure, chart, name, Number(/** @type {HTMLInputElement} */ (e.target).value)));
  }
  return el('div', { class: 'cur-limit', 'data-limit': name, 'data-chart': chart }, figure, field);
}

/**
 * The limits of a check, in its panel: a slider per limit under its chart, "Advanced" with the limits that tune a rule,
 * and "Save limits", on only after a change. The near duplicates read the charts of their pairs once drawn.
 * @param {{key: string, summary: object|null, projectId: number, task?: number|null, saved: (summary: object) => (void|Promise<void>)}} o
 *   The check, the curation summary, the project, the task the counts are limited to (#2422) and what runs with the
 *   summary once saved.
 * @returns {HTMLFormElement|null} The form, or null for a check without limits (or before the analysis).
 */
export function checkLimitsForm(o) {
  const spec = CHECKS[o.key];
  const th = (o.summary && o.summary.thresholds) || {};
  if (!spec || !spec.sliders.some(([, name]) => typeof th[name] === 'number')) return null;
  const data = { thresholds: th, ranges: (o.summary && o.summary.limit_ranges) || {}, charts: (o.summary && o.summary.histograms) || {} };
  const blocks = spec.sliders.filter(([, name]) => typeof th[name] === 'number').map(([chart, name]) => sliderBlock(chart, name, data));
  const advanced = (spec.advanced || []).filter((name) => typeof th[name] === 'number');
  const formError = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  const save = el('button', { type: 'submit', class: 'btn', disabled: true }, t('cur.limits_save'));
  const form = /** @type {HTMLFormElement} */ (el('form', { class: 'th-form cur-limits-form', 'data-check': o.key, novalidate: true },
    el('div', { class: 'cur-limits' }, ...blocks),
    advanced.length ? el('details', { class: 'cur-limits-advanced' }, el('summary', null, t('cur.limits_advanced')),
      el('div', { class: 'th-grid' }, ...advanced.map((name) => limitField(name, th[name], data.ranges[name] || null)))) : null,
    formError,
    el('div', { class: 'form-actions' }, save, el('span', { class: 'muted' }, t('cur.thresholds_help')))));
  form.addEventListener('input', () => { save.disabled = false; checkLimits(form); });
  mountLimitCounts(form, o.projectId, o.task ?? null);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(o, form, formError); });
  if (spec.sliders.some(([chart]) => PAIR_CHARTS.includes(chart))) readPairCharts(o, form, th);
  return form;
}

/**
 * Reads the charts of the pairs of images (they are not in the summary: they cost more) and puts each over its slider.
 * @param {{projectId: number, task?: number|null}} o The project and the task.
 * @param {HTMLFormElement} form The form of the near duplicates.
 * @param {Object<string, number>} th The limits in use.
 * @returns {Promise<void>} Resolves once drawn (a failed read leaves the sliders alone).
 */
async function readPairCharts(o, form, th) {
  let charts;
  try {
    charts = await api('GET', `/projects/${o.projectId}/curation/pair-histograms${o.task != null ? `?task=${o.task}` : ''}`);
  } catch {
    return;
  }
  for (const block of /** @type {HTMLElement[]} */ ([...form.querySelectorAll('.cur-limit')])) {
    const chart = block.dataset.chart;
    const name = block.dataset.limit;
    const histo = charts && charts[chart];
    if (!histo || !(histo.counts || []).some((c) => c > 0) || block.querySelector('figure')) continue;   /* no pair: no empty chart */
    const input = /** @type {HTMLInputElement} */ (block.querySelector('input'));
    const figure = histogram(chart, histo, { [name]: Number(input.value) || th[name] });
    figure.dataset.edges = JSON.stringify(histo.edges);
    input.addEventListener('input', () => moveLine(figure, chart, name, Number(input.value)));
    block.prepend(figure);
  }
}

/**
 * Reads the fields, refuses an empty or contradictory value next to them, else saves the limits.
 * @param {{projectId: number, task?: number|null, saved: (summary: object) => (void|Promise<void>)}} o The panel options.
 * @param {HTMLFormElement} form The limits form.
 * @param {HTMLElement} formError The element that shows the error.
 * @returns {Promise<void>} Resolves once the limits are saved or the error is shown.
 */
async function submit(o, form, formError) {
  const fail = (message) => { formError.textContent = message; formError.hidden = false; };
  formError.hidden = true;
  const body = {};
  for (const input of /** @type {HTMLInputElement[]} */ ([...form.querySelectorAll('input[name]')])) {
    input.removeAttribute('aria-invalid');
    const value = input.value.trim();
    if (value === '' || !Number.isFinite(Number(value))) {  /* Number('') is 0: an emptied field must not become a limit */
      input.setAttribute('aria-invalid', 'true');
      const advanced = /** @type {HTMLDetailsElement|null} */ (input.closest('details'));
      if (advanced) advanced.open = true;
      input.focus();
      fail(t('cur.threshold_number', { name: tr(`threshold.${input.name}`, input.name) }));
      return;
    }
    body[input.name] = Number(value);
  }
  const [problem] = checkLimits(form);
  if (problem) {
    for (const name of problem.names) {   /* a field at fault under Advanced is shown */
      const advanced = /** @type {HTMLDetailsElement|null} */ (form.querySelector(`[name="${name}"]`).closest('details'));
      if (advanced) advanced.open = true;
    }
    /** @type {HTMLInputElement} */ (form.querySelector(`[name="${problem.names[0]}"]`)).focus();
    fail(problem.message);
    return;
  }
  try {
    const summary = await api('PUT', `/projects/${o.projectId}/curation/thresholds${o.task != null ? `?task=${o.task}` : ''}`, { json: body });
    toast(t('cur.thresholds_saved'), 'success', 3000);
    await o.saved(summary);
  } catch (err) {
    fail(err.message);  /* the server explains a refused value (out of range, or above its pair) next to the fields */
  }
}

/**
 * What the form of a check is drawn from: it is drawn again only when that changes, so a moved slider is kept.
 * @param {string} key The check.
 * @param {object|null} summary The curation summary.
 * @param {number|null} [task] The task the step is limited to.
 * @returns {string} The signature.
 */
export function checkLimitsSig(key, summary, task = null) {
  return JSON.stringify([key, (summary && summary.histograms) || {}, (summary && summary.thresholds) || {}, (summary && summary.limit_ranges) || {}, task]);
}
