// @ts-check
/* Step 3, Curation, the pure parts: the limits and the chips of the filter, the problem tiles with their counts, the
 * lines of the histograms, and the reason a duplicate is kept. */

/** Pairs of limits where the first must not be above the second (the server refuses them too, #340). */
const ORDERED = [['dark', 'bright'], ['blur_floor', 'blur_ceiling']];

/**
 * The first pair of limits that contradict each other.
 * @param {Record<string, *>} values The limits by name, as the form holds them.
 * @returns {string[]|null} The `[low, high]` names of the pair, or null when none contradict.
 */
export const contradictoryLimits = (values) => ORDERED.find(([low, high]) => values[low] > values[high]) || null;

/**
 * Whether a filter chip is left out: no image has the issue (the chip "all" and the filter now chosen stay).
 * @param {string} key The filter of the chip ('' for "all").
 * @param {number|undefined} count How many images have the issue.
 * @param {string} current The filter chosen now.
 * @returns {boolean} True when the chip is not shown.
 */
export const chipIsOff = (key, count, current) => key !== '' && key !== current && !(count > 0);

/** The limits shown under each histogram (#340); the others (size, aspect, duplicates) stay in "Other limits". */
export const HIST_LIMITS = {
  brightness: ['dark', 'bright'],
  contrast: ['low_contrast'],
  sharpness: ['blur_floor', 'blur_ceiling', 'blur_relative'],
};
/** The limits that are a value of the measured metric itself, so they are drawn as a line on the chart
 *  (`blur_relative` is a fraction of the project's typical sharpness: no line). */
const LINED = ['dark', 'bright', 'low_contrast', 'blur_floor', 'blur_ceiling'];

/**
 * The vertical lines of a histogram: each limit of the metric that falls inside the range of the chart.
 * @param {string} metric The measured metric of the chart (`brightness`, `contrast`, `sharpness`).
 * @param {number[]|null|undefined} edges The edges of the bins of the chart.
 * @param {Record<string, number>|null|undefined} thresholds The limits by name.
 * @returns {{key: string, at: number}[]} The limit and its place from 0 (left edge) to 1 (right edge).
 */
export function limitMarkers(metric, edges, thresholds) {
  const lo = edges && edges.length ? edges[0] : null;
  const hi = edges && edges.length ? edges[edges.length - 1] : null;
  if (lo == null || !(hi > lo)) return [];
  return (HIST_LIMITS[metric] || []).filter((k) => LINED.includes(k) && typeof (thresholds || {})[k] === 'number'
    && thresholds[k] >= lo && thresholds[k] <= hi).map((k) => ({ key: k, at: (thresholds[k] - lo) / (hi - lo) }));
}

/**
 * The filter to go to when an arrow key is pressed on a chip (the chips are one radio group); the arrows wrap around.
 * @param {string[]} keys The chips that can be chosen, in order.
 * @param {string} current The chip with the focus.
 * @param {string} key The key pressed.
 * @returns {string|null} The chip to choose, or null for any other key.
 */
export function nextChip(keys, current, key) {
  if (!keys.length) return null;
  const i = keys.indexOf(current);
  if (key === 'Home') return keys[0];
  if (key === 'End') return keys[keys.length - 1];
  if (key === 'ArrowRight' || key === 'ArrowDown') return keys[(i + 1) % keys.length];
  if (key === 'ArrowLeft' || key === 'ArrowUp') return keys[(i < 0 ? 0 : i - 1 + keys.length) % keys.length];
  return null;
}


/**
 * The problems the tiles at the top count (#865), with their icon, tone and what they open: `issue` is the server
 * filter of the grid (several flags separated by commas; `exact_duplicate` is the part of the near duplicates that
 * are exact copies), `uniqueness` the "below" filter of the uniqueness, `tab` a tab of the step (the label check).
 */
const TILES = [
  { key: 'exact_duplicates', icon: 'copy', tone: 'danger', issue: 'exact_duplicate' },
  { key: 'near_duplicate', icon: 'images', tone: 'warning', issue: 'near_duplicate' },
  { key: 'blurry', icon: 'warning', tone: 'warning', issue: 'blurry' },
  { key: 'dark_bright', icon: 'moon', tone: 'warning', issue: 'dark,bright' },
  { key: 'suspicious_annotations', icon: 'error', tone: 'danger', tab: 'labelcheck' },
  { key: 'low_uniqueness', icon: 'chart', tone: 'accent', uniqueness: true },
];

/**
 * The tiles of an analysis: each problem with its count and its share of the active images (0..1). A count the
 * server sends as null (no label check run, no uniqueness computed) leaves its tile out.
 *
 * @param {object|null} summary The curation summary (`issues`, `counts`, `totals.active`).
 * @returns {{key: string, icon: string, tone: string, issue: string|null, uniqueness: boolean, tab: string|null, count: number, share: number}[]}
 *   One per tile shown, in order.
 */
export function issueTiles(summary) {
  const flags = (summary && summary.issues) || {};
  const counts = (summary && summary.counts) || {};
  const active = (summary && summary.totals && summary.totals.active) || 0;
  const countOf = {
    exact_duplicates: counts.exact_duplicates || 0,
    near_duplicate: flags.near_duplicate || 0,
    blurry: flags.blurry || 0,
    dark_bright: (flags.dark || 0) + (flags.bright || 0),
    suspicious_annotations: counts.suspicious_annotations,
    low_uniqueness: counts.low_uniqueness,
  };
  return TILES.filter((x) => countOf[x.key] != null).map((x) => ({
    key: x.key, icon: x.icon, tone: x.tone, issue: x.issue || null, uniqueness: !!x.uniqueness, tab: x.tab || null,
    count: countOf[x.key], share: active ? Math.min(1, countOf[x.key] / active) : 0,
  }));
}

/**
 * The tile whose filter is `issue`, for the chip of a filter no chip of one problem stands for (#2249): "Dark or
 * bright" filters `dark,bright` and "Exact copies" `exact_duplicate`, so the chosen filter always has a pressed chip
 * with its count, and the grid never looks empty under "All".
 * @param {object|null} summary The curation summary.
 * @param {string} issue The filter chosen (a key, or keys joined by commas).
 * @returns {{key: string, count: number}|null} The tile and its count, or null when no tile filters it.
 */
export function tileOfIssue(summary, issue) {
  const tile = issueTiles(summary).find((x) => x.issue === issue);
  return tile ? { key: tile.key, count: tile.count } : null;
}

/**
 * Whether a tile can be pressed (#2249): a tile that filters the grid and has no image would only empty it, so it is
 * disabled, unless it is the one pressed (pressing it again shows every image); a tile that opens a tab always works.
 * @param {{tab: string|null, count: number}} tile The tile.
 * @param {boolean} pressed Whether it is the one pressed.
 * @returns {boolean} Whether the button is enabled.
 */
export const tileEnabled = (tile, pressed) => !!tile.tab || pressed || tile.count > 0;

/**
 * The text of why the image of a duplicate group is kept, in the language of the page.
 *
 * @param {object|null} summary The curation summary (`keep_reasons`: `{code: {pt, en}}`).
 * @param {string} code The reason of the group.
 * @param {string} locale The language of the page (`pt-BR`, `en`...).
 * @returns {string} The text, or the code when the server sent none for it.
 */
export function keepReason(summary, code, locale) {
  const texts = ((summary && summary.keep_reasons) || {})[code] || {};
  return texts[String(locale).slice(0, 2)] || texts.en || code;
}
