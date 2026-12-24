// @ts-check
/* Step 3, Curation: the folded Limits panel (#340, #865). A histogram per measured metric with the limits of that
 * metric under it (a line on the chart marks each one), then the other limits, and one Apply button. */
import { HIST_LIMITS, contradictoryLimits, limitMarkers } from './curation_tiles.js';
import { limitField, mountLimitCounts } from './limit_counts.js';
import { api } from '../../shell/api.js';
import { el, esc } from '../../shell/dom.js';
import { nf1, t, tn, tr } from '../../shell/i18n.js';
import { toast } from '../../shell/toast.js';

/**
 * One histogram: the bars, the lines of the limits that belong to the metric, and the axis.
 * @param {string} metric The metric (`blur`, `brightness`...).
 * @param {{counts: number[], edges?: number[]}} data The counts of its bins and the edges between them.
 * @param {Object<string, number>} thresholds The limits in use.
 * @returns {HTMLElement} The figure.
 */
export function histogram(metric, data, thresholds) {
  const counts = data.counts;
  const edges = data.edges || [];
  const max = Math.max(1, ...counts);
  const w = 200;
  const hgt = 60;
  const bw = w / counts.length;
  const bars = counts.map((c, i) => {
    const bh = Math.round((c / max) * (hgt - 4));
    return `<rect x="${(i * bw + 0.5).toFixed(1)}" y="${hgt - bh}" width="${(bw - 1).toFixed(1)}" height="${bh}" rx="1"></rect>`;
  }).join('');
  const lines = limitMarkers(metric, edges, thresholds).map((m) => {
    const x = (m.at * w).toFixed(1);
    return `<line class="hist-limit" x1="${x}" x2="${x}" y1="0" y2="${hgt}" vector-effect="non-scaling-stroke"></line>`;
  }).join('');
  const lo = edges.length ? edges[0] : null;
  const hi = edges.length ? edges[edges.length - 1] : null;
  const fmt = (x) => (x == null ? '' : nf1.format(x));
  const name = tr(`metric.${metric}`, metric);
  const label = `${name}: ${fmt(lo)} – ${fmt(hi)}; ${tn('cur.hist_count', max)}`;
  return el('figure', { class: 'hist' },
    el('figcaption', null, el('strong', null, name), el('span', { class: 'muted' }, tn('cur.hist_count', max))),
    el('div', { html: `<svg viewBox="0 0 ${w} ${hgt}" width="100%" role="img" aria-label="${esc(label)}" preserveAspectRatio="none">${bars}${lines}</svg>` }),
    el('div', { class: 'hist-axis', 'aria-hidden': 'true' }, el('span', null, fmt(lo)), el('span', null, lo != null ? fmt((lo + hi) / 2) : ''), el('span', null, fmt(hi))));
}
/**
 * The signature of what the form is drawn from: the form is drawn again only when it changes, so typing is kept.
 * @param {object|null} summary The curation summary.
 * @param {number|null} [task] The task the step is limited to.
 * @returns {string} The signature.
 */
export function limitsSig(summary, task = null) {
  return JSON.stringify([(summary && summary.histograms) || {}, (summary && summary.thresholds) || {}, task]);
}

/**
 * The form of the limits: the histograms with their limits, then the other limits, and Apply. Apply checks the
 * values (numbers, low below high) before it saves them.
 * @param {{summary: object|null, projectId: number, task?: number|null, open: () => void, saved: (summary: object) => Promise<void>}} o
 *   The curation summary, the project, the task the counts are limited to (#2422), what opens the folded panel on an error and what runs with the new summary.
 * @returns {HTMLFormElement|null} The form, or null when there is neither a histogram nor a limit.
 */
export function limitsForm(o) {
  const h = (o.summary && o.summary.histograms) || {};
  const th = (o.summary && o.summary.thresholds) || {};
  const shown = Object.keys(HIST_LIMITS).filter((m) => h[m] && (h[m].counts || []).length);
  if (!shown.length && !Object.keys(th).length) return null;
  const inFigures = new Set(shown.flatMap((m) => HIST_LIMITS[m]));
  const figure = (m) => {
    const node = histogram(m, h[m], th);
    HIST_LIMITS[m].filter((k) => k in th).forEach((k) => node.appendChild(limitField(k, th[k])));
    return node;
  };
  const others = Object.entries(th).filter(([k]) => !inFigures.has(k));
  const formError = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  const apply = el('button', { type: 'submit', class: 'btn', disabled: true }, t('cur.thresholds_apply'));
  const form = /** @type {HTMLFormElement} */ (el('form', { class: 'th-form', novalidate: true },
    el('div', { class: 'hists' }, ...shown.map(figure)),
    shown.length ? el('p', { class: 'muted hist-legend' }, t('cur.hist_legend')) : null,
    others.length ? el('div', { class: 'th-grid' }, ...others.map(([k, v]) => limitField(k, v))) : null, formError,
    el('div', { class: 'form-actions' }, apply, el('span', { class: 'muted' }, t('cur.thresholds_help')))));
  form.addEventListener('input', () => { apply.disabled = false; });
  mountLimitCounts(form, o.projectId, o.task ?? null);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(o, form, formError); });
  return form;
}

/**
 * Reads the fields, refuses an empty or contradictory value next to them, else saves the limits.
 *
 * @param {{projectId: (string|number), task?: (number|null), open: function(): void, saved: function(object): (void|Promise<void>)}} o The panel options.
 * @param {HTMLFormElement} form The limits form.
 * @param {HTMLElement} formError The element that shows the error.
 * @returns {Promise<void>} Resolves once the limits are saved or the error is shown.
 */
async function submit(o, form, formError) {
  const fail = (message) => { formError.textContent = message; formError.hidden = false; };
  formError.hidden = true;
  const body = {};
  for (const input of form.querySelectorAll('input')) {
    input.removeAttribute('aria-invalid');
    const value = input.value.trim();
    if (value === '' || !Number.isFinite(Number(value))) {  /* Number('') is 0: an emptied field must not become a threshold */
      input.setAttribute('aria-invalid', 'true');
      o.open();
      input.focus();
      fail(t('cur.threshold_number', { name: tr(`threshold.${input.name}`, input.name) }));
      return;
    }
    body[input.name] = Number(value);
  }
  const pair = contradictoryLimits(body);
  if (pair) {
    const [low, high] = pair;
    form.querySelector(`[name="${low}"]`).setAttribute('aria-invalid', 'true');
    form.querySelector(`[name="${high}"]`).setAttribute('aria-invalid', 'true');
    o.open();
    /** @type {HTMLInputElement} */ (form.querySelector(`[name="${low}"]`)).focus();
    fail(t('cur.threshold_order', { low: tr(`threshold.${low}`, low), high: tr(`threshold.${high}`, high) }));
    return;
  }
  try {
    const summary = await api('PUT', `/projects/${o.projectId}/curation/thresholds${o.task != null ? `?task=${o.task}` : ''}`, { json: body });
    toast(t('cur.thresholds_saved'), 'success', 3000);
    await o.saved(summary);
  } catch (err) {
    fail(err.message);  /* the server explains a refused value (out of range) next to the fields */
  }
}
