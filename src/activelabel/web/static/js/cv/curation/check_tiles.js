// @ts-check
/* Step 3, Curation: the tiles of the checks and the panel of the chosen one, as the tiles of the Continuous Learning
 * (#3650). A tile is low and of one height: an icon (the colour of a warning only when the check found something), the
 * count, the short name and one short line. The whole description and the limits are in the panel under the tiles. */
import { DIST, KEPT, LABELS, LOW, SEARCH, SIMILAR } from './curation_tiles.js';
import { ANY } from './curation_address.js';
import { issueName } from '../common/names.js';
import { el, icon } from '../../shell/dom.js';
import { setUnavailable, whenOn } from '../../shell/unavailable.js';
import { num, t, tr } from '../../shell/i18n.js';

/** The tiles that are tools, not checks: the text search and the distribution count nothing, so they show no figure (#3978). */
const TOOLS = [SEARCH, DIST];

/** The icon of each tile, by its filter. */
const ICONS = {
  '': 'images', [ANY]: 'warning', exact_duplicate: 'copy', near_duplicate: 'mix', blurry: 'eye', dark: 'moon', bright: 'sun',
  low_contrast: 'sliders', small: 'fit', odd_aspect: 'expand', grayscale: 'info', file_missing: 'error', file_changed: 'refresh',
  [LOW]: 'grid', [KEPT]: 'check', [SEARCH]: 'search', [SIMILAR]: 'copy', [LABELS]: 'target', [DIST]: 'chart',
};
/** The tone of the icon of a tile that found something; any other tile is neutral. */
const TONES = { file_missing: 'danger', file_changed: 'danger', small: 'info', odd_aspect: 'info', grayscale: 'info', [LOW]: 'info', [KEPT]: 'success', [SIMILAR]: 'info', [SEARCH]: 'neutral', [DIST]: 'neutral', '': 'neutral' };
/** The limits of each check, as the Limits panel names them. */
const LIMITS = {
  dark: ['dark'], bright: ['bright'], low_contrast: ['low_contrast'], blurry: ['blur_floor', 'blur_ceiling', 'blur_relative'],
  small: ['min_side'], odd_aspect: ['max_aspect'], near_duplicate: ['phash_distance', 'embedding_distance'],
};

/**
 * The icon of a tile.
 * @param {string} key The filter of the tile.
 * @returns {string} The name of the icon.
 */
export const tileIcon = (key) => ICONS[key] || 'filter';

/**
 * The tone of the icon of a tile: a warning only when the check found something (#3650).
 * @param {string} key The filter of the tile.
 * @param {number|null} count What it found, or null before the analysis.
 * @returns {string} `danger`, `warn`, `info`, `success` or `neutral`.
 */
export const tileTone = (key, count) => (count ? TONES[key] || 'warn' : 'neutral');

/**
 * The name of a tile.
 * @param {string} key The filter of the tile.
 * @param {boolean} info Whether the check only describes the image.
 * @returns {string} The name.
 */
export function chipName(key, info) {
  if (key === '') return t('cur.all');
  if (key === ANY) return t('cur.only_issues');
  if (key === 'exact_duplicate') return t('cur.tile.exact_duplicates');
  if (key === LOW) return t('cur.tile.low_uniqueness');
  if (key === KEPT) return t('cur.chip_kept');
  if (key === SEARCH) return t('cur.tile.search');
  if (key === SIMILAR) return t('cur.tile.similar');
  if (key === LABELS) return t('cur.tile.labelcheck');
  if (key === DIST) return t('cur.tile.distribution');
  const name = key.split(',').map(issueName).join(' / ');
  return info ? t('cur.chip_info', { name }) : name;
}

/**
 * The name on a tile: the short one where the whole name is long ("Same image" for "Same image (equal hash)": its
 * line says the hash is equal).
 * @param {string} key The filter of the tile.
 * @param {boolean} info Whether the check only describes the image.
 * @returns {string} The name.
 */
export const tileName = (key, info) => (key === 'exact_duplicate' ? t('cur.tile.exact_duplicates.short') : chipName(key, info));

/**
 * The whole description of a check: the tooltip of its tile and the text of its panel.
 * @param {string} key The filter of the tile.
 * @returns {string|null} The text, or null.
 */
export function chipHelp(key) {
  if (key === '') return t('cur.all.help');
  if (key === ANY) return t('cur.only_issues.help');
  if (key === 'exact_duplicate') return tr('cur.tile.exact_duplicates.help', '') || null;
  if (key === LOW) return t('uniq.value_help');
  if (key === KEPT) return t('cur.chip_kept.help');
  if (key === SEARCH || key === SIMILAR || key === LABELS || key === DIST) return t(`cur.tile.${key}.help`);
  return tr(`issue.${key}.help`, '') || null;
}

/**
 * The short line of a tile, under its name (at most two lines; the whole text is in the panel).
 * @param {string} key The filter of the tile.
 * @returns {string} The line, or '' for a filter without one (an old address).
 */
export function tileFind(key) {
  const name = key === '' ? 'all' : key === ANY ? 'any' : key;
  return tr(`cur.find.${name}`, '');
}

/**
 * The limits a check uses, with their values now.
 * @param {string} key The filter of the tile.
 * @param {Record<string, number>|null|undefined} thresholds The limits in use.
 * @returns {{key: string, value: number}[]} One per limit the summary has, in the order of the Limits panel.
 */
export function checkLimits(key, thresholds) {
  return (LIMITS[key] || []).filter((k) => typeof (thresholds || {})[k] === 'number').map((k) => ({ key: k, value: thresholds[k] }));
}

/**
 * The figure of a tile (#3978): its count; "Not run" for a check without one yet (no dash); none for a tool.
 * @param {string} key The filter of the tile.
 * @param {number|null} count What it found, or null while it has not run.
 * @returns {string|null} The text, or null for no figure.
 */
export function tileFigure(key, count) {
  if (count != null) return num(count);
  return TOOLS.includes(key) ? null : t('cur.tile_not_run');
}

/**
 * What to do for a check that has not run (#3978), as the Continuous Learning says it: the analysis for its checks,
 * the panel of the tile for the others (it has the button that runs it).
 * @param {string} key The filter of the tile.
 * @param {boolean} panel Whether the tile opens a panel even without a count.
 * @returns {string} The sentence.
 */
export const notRunHelp = (key, panel) => (panel ? t('cur.tile_open_to_run') : t('cur.tile_pending'));

/**
 * One tile of a check, in the radio group of the filters.
 * @param {{key: string, info: boolean, count: number|null, chosen: boolean, enabled: boolean, onPick: (key: string) => void, panel?: boolean}} o
 *   The filter, whether its check only describes the image, what it found (null before the analysis), whether it is
 *   the filter chosen, whether it can be pressed, what runs when it is, and whether it opens a panel even without a
 *   count (#3973: the similar images, the label check, the uniqueness and the distribution).
 * @returns {HTMLButtonElement} The button.
 */
export function checkTile(o) {
  const pending = o.count == null && !o.panel;
  const figure = tileFigure(o.key, o.count);
  const notRun = o.count == null && figure !== null;
  const help = [chipHelp(o.key), notRun ? notRunHelp(o.key, !!o.panel) : ''].filter(Boolean).join(' ') || null;
  return /** @type {HTMLButtonElement} */ (setUnavailable(el('button', {
    type: 'button', role: 'radio', class: `cur-tile${o.count === 0 ? ' is-empty' : ''}${pending ? ' is-pending' : ''}`,
    'data-tone': tileTone(o.key, o.count), 'data-issue': o.key, 'data-act': pending ? null : o.key,
    'aria-checked': o.chosen ? 'true' : 'false', tabindex: o.chosen ? '0' : '-1', title: help,
    onclick: pending ? null : whenOn(() => o.onPick(o.key)),
  },
  el('span', { class: 'cur-tile-icon', 'aria-hidden': 'true' }, icon(tileIcon(o.key), 16)),
  el('span', { class: 'cur-tile-text' },
    figure === null ? null : el('span', { class: `cur-tile-count${notRun ? ' is-pending' : ''}` }, figure),
    el('span', { class: 'cur-tile-label' }, tileName(o.key, o.info)),
    tileFind(o.key) ? el('span', { class: 'cur-tile-find' }, tileFind(o.key)) : null)), !o.enabled, pending ? t('cur.tile_pending') : t('cur.tile_none')));
}

/**
 * The panel of the chosen check, under the tiles (#3650): its name, the whole description and the limits it uses,
 * with the way to the Limits panel. None for "All": every image needs no description.
 * @param {{key: string, info: boolean, thresholds?: Record<string, number>|null, onLimits: () => void}} o The filter
 *   chosen, whether its check only describes the image, the limits in use and what opens the Limits panel.
 * @returns {HTMLElement|null} The panel, or null for "All".
 */
export function checkPanel(o) {
  if (o.key === '') return null;
  const help = chipHelp(o.key);
  const limits = checkLimits(o.key, o.thresholds);
  return el('div', { class: 'cur-check-panel', 'data-issue': o.key },
    el('strong', { class: 'cur-check-panel-name' }, chipName(o.key, o.info)),
    help ? el('p', { class: 'muted' }, help) : null,
    limits.length ? el('p', { class: 'cur-check-panel-limits' },
      ...limits.map((l) => el('span', null, `${tr(`threshold.${l.key}`, l.key)} ${num(l.value)}`)),
      el('button', { type: 'button', class: 'btn small', 'data-act': 'open-limits', onclick: o.onLimits }, t('cur.limits_change'))) : null);
}
