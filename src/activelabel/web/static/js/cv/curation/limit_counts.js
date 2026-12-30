// @ts-check
/* Step 3, Curation: under each quality limit, how many images that limit finds (#1333). The count is asked of the
 * server a moment after the last change, with the values typed in the form (nothing is saved by asking). */
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { tn, tr } from '../../shell/i18n.js';
import { HIST_LIMITS } from './curation_tiles.js';

/** The limits counted that have no histogram: the near-duplicate distance of the similarity map (#1738). */
const MAP_LIMITS = ['embedding_distance'];
/** The pause, in milliseconds, after the last change of a limit before the count is asked. */
const COUNT_PAUSE_MS = 500;

/** One limit as a labeled number field (named after the limit).
 *  @param {string} k The name of the limit.
 *  @param {number|string} v Its value now.
 *  @returns {HTMLElement} The field. */
export function limitField(k, v) {
  const id = `th-${k}`;
  return el('div', { class: 'field inline' }, el('label', { for: id }, tr(`threshold.${k}`, k)),
    el('input', { id, name: k, type: 'number', inputmode: 'decimal', step: 'any', value: String(v) }));
}

/**
 * Put a count line under every limit field, inside it of the form and keep it up to date.
 * @param {HTMLFormElement} form The thresholds form (its inputs are named after the limits).
 * @param {number} projectId The project.
 * @param {number|null} [task] Count only the images of this task (#2422).
 * @returns {void}
 */
export function mountLimitCounts(form, projectId, task = null) {
  const names = [...Object.values(HIST_LIMITS).flat(), ...MAP_LIMITS];
  /** @type {Map<string, HTMLElement>} */
  const lines = new Map();
  for (const name of names) {
    const input = form.querySelector(`input[name="${name}"]`);
    const field = input && input.closest('.field');
    if (!field) continue;
    const line = el('p', { class: 'muted th-count', 'data-limit-count': name, 'aria-live': 'polite' });
    field.append(line); /* inside the field: in the grid of the other limits a line of its own would take a cell (#2949) */
    lines.set(name, line);
  }
  if (!lines.size) return;
  let timer = 0;
  let latest = 0;
  const ask = async () => {
    const query = new URLSearchParams();
    for (const name of lines.keys()) {
      const value = /** @type {HTMLInputElement} */ (form.querySelector(`input[name="${name}"]`)).value.trim();
      if (value !== '' && Number.isFinite(Number(value))) query.set(name, value);
    }
    if (task != null) query.set('task', String(task));
    const turn = ++latest;
    try {
      const counts = await api('GET', `/projects/${projectId}/curation/limit-counts?${query}`);
      if (turn !== latest) return; /* a later change already asked again */
      for (const [name, line] of lines) {
        /* a limit with no count in the answer cannot be counted yet: the map-based one waits for the similarity map (#3980) */
        line.textContent = counts[name] === undefined ? tr('cur.limit_needs_map', '') : tn('cur.limit_count', counts[name]);
      }
    } catch {
      if (turn === latest) for (const line of lines.values()) line.textContent = ''; /* a refused value: the form explains it on Apply */
    }
  };
  form.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(ask, COUNT_PAUSE_MS);
  });
  ask();
}
