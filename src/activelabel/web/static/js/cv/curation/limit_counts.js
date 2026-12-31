// @ts-check
/* Step 3, Curation: under each limit, how many images that limit finds (#1333). The count is asked of the server a
 * moment after the last change, with the values of the form (nothing is saved by asking); each check asks only for
 * its own limits (#4124). Under a slider the line names the limit and its value, as the Continuous Learning says it
 * ("Sharpness below 25: 6 images", curation-lists.js `slider`). */
import { api } from '../../shell/api.js';
import { checkLimits } from './limit_field.js';
import { el } from '../../shell/dom.js';
import { tn, tr } from '../../shell/i18n.js';

/** The limit counted only once the similarity map is computed: the near-duplicate distance of the map (#1738). */
const MAP_LIMIT = 'embedding_distance';
/** The pause, in milliseconds, after the last change of a limit before the count is asked. */
const COUNT_PAUSE_MS = 500;

/**
 * The count line of one limit.
 * @param {HTMLInputElement} input The field of the limit.
 * @param {number|undefined} count What the server counted, or undefined when it could not count it.
 * @returns {string} The line.
 */
function countText(input, count) {
  if (count === undefined) return input.name === MAP_LIMIT ? tr('cur.limit_needs_map', '') : '';
  const field = input.closest('.field');
  const output = field && field.querySelector('output');
  if (input.type !== 'range' || !output) return tn('cur.limit_count', count);
  const label = field.querySelector('label');
  return tn('cur.slider_count', count, { limit: label ? label.textContent : input.name, value: output.textContent });
}

/**
 * Put a count line under every limit field, inside it of the form and keep it up to date.
 * @param {HTMLFormElement} form The thresholds form (its inputs are named after the limits).
 * @param {number} projectId The project.
 * @param {number|null} [task] Count only the images of this task (#2422).
 * @returns {void}
 */
export function mountLimitCounts(form, projectId, task = null) {
  /** @type {Map<string, HTMLElement>} */
  const lines = new Map();
  for (const input of /** @type {HTMLInputElement[]} */ ([...form.querySelectorAll('input[name]')])) {
    const name = input.name;
    const field = input.closest('.field');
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
    const wrong = new Set(checkLimits(form).flatMap((p) => p.names)); /* only the values that are fine are asked (#4187) */
    for (const name of lines.keys()) {
      const value = /** @type {HTMLInputElement} */ (form.querySelector(`input[name="${name}"]`)).value.trim();
      if (value !== '' && Number.isFinite(Number(value)) && !wrong.has(name)) query.set(name, value);
    }
    if (task != null) query.set('task', String(task));
    const turn = ++latest;
    try {
      const counts = await api('GET', `/projects/${projectId}/curation/limit-counts?${query}`);
      if (turn !== latest) return; /* a later change already asked again */
      for (const [name, line] of lines) {
        if (wrong.has(name)) { line.textContent = ''; continue; } /* its range is explained beside the field */
        /* a limit with no count in the answer cannot be counted yet: the map-based one waits for the similarity map (#3980) */
        line.textContent = countText(/** @type {HTMLInputElement} */ (form.querySelector(`input[name="${name}"]`)), counts[name]);
      }
    } catch {
      if (turn === latest) for (const line of lines.values()) line.textContent = ''; /* a refused value: the form explains it on Save */
    }
  };
  form.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(ask, COUNT_PAUSE_MS);
  });
  ask();
}
