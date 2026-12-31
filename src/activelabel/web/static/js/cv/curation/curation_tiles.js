// @ts-check
/* Step 3, Curation, the pure parts: the limits, the chips of the problems with their counts, the lines of the
 * histograms, and the reason a duplicate is kept. */
import { INFORMATIVE, ISSUES } from '../common/names.js';

/** Pairs of limits where the first must not be above the second (the server refuses them too, #340). */
const ORDERED = [['dark', 'bright'], ['blur_floor', 'blur_ceiling']];

/**
 * The first pair of limits that contradict each other.
 * @param {Record<string, *>} values The limits by name, as the form holds them.
 * @returns {string[]|null} The `[low, high]` names of the pair, or null when none contradict.
 */
export const contradictoryLimits = (values) => ORDERED.find(([low, high]) => values[low] > values[high]) || null;

/** The limits each chart can carry (#340, #4124): the measured metrics, the size and shape of the images, and the
 *  distances of the pairs of near duplicates. */
export const HIST_LIMITS = {
  brightness: ['dark', 'bright'],
  contrast: ['low_contrast'],
  sharpness: ['blur_floor', 'blur_ceiling', 'blur_relative'],
  short_side: ['min_side'],
  aspect: ['max_aspect'],
  phash: ['phash_distance'],
  embedding: ['embedding_distance'],
};
/** The limits that are a value of what the chart counts, so they are drawn as a line on it
 *  (`blur_relative` is a fraction of the project's typical sharpness: no line). */
const LINED = ['dark', 'bright', 'low_contrast', 'blur_floor', 'blur_ceiling', 'min_side', 'max_aspect', 'phash_distance', 'embedding_distance'];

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


/** The filter of the low-uniqueness chip: not a flag of the image but the "below" filter of the uniqueness (#865). */
export const LOW = 'low';
/** The filter of the images kept as they are (#2939): reviewed, no longer problems, and the way back. */
export const KEPT = 'kept';
/** The tile of the text search (#3973, the Search tab of Explore before). */
export const SEARCH = 'search';
/** The tile of the groups of similar images (#3973, the Similar tab of Explore before). */
export const SIMILAR = 'similar';
/** The tile of the label check (#3973, a tab of Curation before). */
export const LABELS = 'labelcheck';
/** The tile of the distribution of the annotations (#3973, a tab of Curation before). */
export const DIST = 'distribution';
/** The tile of the near-copies in different parts of the split (#4117), the first tile as in the Continuous Learning. */
export const LEAKS = 'leaks';
/** The tiles whose panel holds their own list: they do not filter the grid, which waits for what they send to it. */
export const PANEL_TILES = [LEAKS, SEARCH, SIMILAR, LABELS, DIST];

/**
 * The Leaks tile (#4117): the groups of near-copies in different parts of the split; it works without the analysis.
 * @param {number|null} count The groups that leak, or null while unknown (no version, or not read yet).
 * @returns {{key: string, count: number|null, info: boolean, panel: boolean}} The tile.
 */
export const leaksChip = (count) => ({ key: LEAKS, count, info: false, panel: true });

/**
 * The tiles of one screen that do not come from the analysis (#3973): the text search, the similar images, the label
 * check and the distribution, each with its count (null while unknown). They work before the analysis, so they are never disabled.
 * @param {{similar: number|null, labels: number|null}} counts The groups of similar images and the annotations the
 *   label check suspects.
 * @returns {{key: string, count: number|null, info: boolean, panel: boolean}[]} One per tile, in order.
 */
export function panelChips(counts) {
  return [
    { key: SEARCH, count: null, info: false, panel: true },
    { key: SIMILAR, count: counts.similar, info: false, panel: true },
    { key: LABELS, count: counts.labels, info: false, panel: true },
    { key: DIST, count: null, info: true, panel: true },
  ];
}

/** The checks every analysis runs: their chips stay, at 0 disabled, so the row says what was checked (#2275). */
const CORE = ['exact_duplicate', 'near_duplicate', 'blurry', 'dark', 'bright', 'low_contrast'];
/** The checks with limits in their panel (#4124, check_limits.js): once analyzed they always show and open, even at 0,
 *  so a limit can be loosened to find images. */
export const LIMITED = ['near_duplicate', 'blurry', 'dark', 'bright', 'low_contrast', 'small', 'odd_aspect'];

/**
 * The chips of the problems of an analysis, after "All" and "Only with issues" (#2275): the one way to filter the
 * grid by problem. The core checks always show (0 is disabled); a rarer flag or an informative one shows when an image
 * has it (#1735), or when it is the filter chosen; the low uniqueness always (its panel computes it, #3973); "Kept"
 * comes last while an image is kept as it is. Once analyzed, a check with limits always shows and opens its panel,
 * even at 0 (#4124).
 * @param {object|null} summary The curation summary (`issues`, `counts`, `kept`).
 * @param {string} current The filter chosen now (a flag, `LOW`, or keys joined by commas from an old address).
 * @returns {{key: string, count: number|null, info: boolean, panel?: boolean}[]} One per chip, in order; `info` for an
 *   informative check, `panel` for a tile pressed even without a count (its panel says what to do).
 */
export function problemChips(summary, current) {
  const flags = (summary && summary.issues) || {};
  const counts = (summary && summary.counts) || {};
  const limited = summary && summary.thresholds ? LIMITED : [];
  const countOf = (k) => (k === 'exact_duplicate' ? counts.exact_duplicates || 0 : k === LOW ? counts.low_uniqueness : flags[k] || 0);
  const others = ISSUES.concat(Object.keys(flags)).filter((k, i, all) => !CORE.includes(k) && all.indexOf(k) === i);
  const keys = [...CORE, ...others.filter((k) => !INFORMATIVE.includes(k)), ...others.filter((k) => INFORMATIVE.includes(k)), LOW]
    .filter((k) => CORE.includes(k) || limited.includes(k) || k === current || k === LOW || countOf(k) > 0);   // low uniqueness always: its panel computes it (#3973)
  /** @type {{key: string, count: number|null, info: boolean, panel?: boolean}[]} */
  const chips = keys.map((k) => ({ key: k, count: k === LOW ? countOf(k) ?? null : countOf(k) || 0, info: INFORMATIVE.includes(k), panel: k === LOW || limited.includes(k) }));
  const kept = (summary && summary.kept) || 0;
  if (kept || current === KEPT) chips.push({ key: KEPT, count: kept, info: false });
  if (current && current !== '*' && current !== KEPT && !keys.includes(current) && !PANEL_TILES.includes(current)) chips.push({ key: current, count: 0, info: false });   // an old address, kept images or not (#3230)
  return chips;
}

/**
 * Splits the chips of the problems for the row (#4221): a check with limits that found no image goes to the end of
 * the row, after the tiles of the map part, so the first row shows what asks for action; its limit stays at hand.
 * @template {{key: string, count: number|null, panel?: boolean}} C
 * @param {C[]} chips The chips, as `problemChips` gives them.
 * @returns {{first: C[], last: C[]}} The chips kept in place, and those moved to the end.
 */
export function zeroLimitsLast(chips) {
  const idle = (/** @type {C} */ c) => !!c.panel && LIMITED.includes(c.key) && c.count === 0;
  return { first: chips.filter((c) => !idle(c)), last: chips.filter(idle) };
}

/**
 * Whether a chip can be pressed (#2249): one without images would only empty the grid, unless it is the one chosen.
 * @param {{count: number|null, panel?: boolean}} chip The chip.
 * @param {boolean} chosen Whether it is the filter chosen now.
 * @returns {boolean} Whether the button is enabled.
 */
export const chipEnabled = (chip, chosen) => chosen || !!chip.panel || chip.count > 0;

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
