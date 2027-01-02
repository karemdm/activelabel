// @ts-check
/* The Data split step, what a dataset version unfolds under its row of the table (#1433): the parts as a bar and a
 * legend, the class balance, what the checks found (warnings in a few groups), the split it really got and the
 * actions of the version. */
import { partBalance } from './distributions.js';
import { exportRow } from './export.js';
import { inheritBadge, inheritText } from './inherit_ui.js';
import { checkedText, leakPanel } from './leaks.js';
import { FOLD_COLOURS, partName } from '../common/names.js';
import { pixelPanel, shareText } from './pixel_stats.js';
import { openStaleImages } from './stale_images.js';
import { driftReason, staleCount, sharesOf } from './split_math.js';
import { targetPanel } from './target_stats.js';
import { once } from '../../shell/dialogs.js';
import { el, icon } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { setUnavailable, whenOn } from '../../shell/unavailable.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { can } from '../../shell/capabilities.js';

/** How many classes the class balance on a version card shows. */
const CARD_CLASSES = 8;

const WARN_GROUP = {
  class_missing: 'classes', classes_missing: 'classes', part_empty: 'size', few_images: 'size',
  labels_without_geometry: 'labels', multiple_classes: 'labels', keypoints_count_mismatch: 'labels',
  classes_unused: 'classes', few_images_folds: 'size', no_curation: 'curation', target_constant: 'labels',
  split_leaks: 'leaks', map_incomplete: 'curation', split_group_leaks: 'leaks', video_parts_shared: 'leaks',
  group_folder_missing: 'groups', group_csv_missing: 'groups', group_csv_unknown: 'groups', inherit_removed: 'size', inherit_left_out: 'size',
  target_out_of_range: 'balance', background_heavy: 'balance', unlabelled_left_out: 'labels', unlabelled_or_empty_left_out: 'labels', background_left_out: 'labels', unreviewed_left_out: 'labels', batch_left_out: 'labels', in_progress_left_out: 'labels', inherit_identical: 'size',
};

/**
 * What the version cards read of the Data split step.
 * @typedef {object} VersionCardStep
 * @property {number} projectId The project.
 * @property {Record<string, any>} ctx The context the steps share (`project`, `panels`, ...).
 * @property {Parameters<typeof exportRow>[0]} page What the project page gives the step (for the export).
 * @property {(tab: string, focus?: boolean) => void} showTab Opens another step.
 * @property {(trigger: HTMLElement|null, from?: {version: number}|null) => Promise<void>} openNew Opens the dialog of a new version.
 */

/**
 * Whether the project is a classification one.
 * @param {{ctx: Record<string, any>}} step The step (only its context is read).
 * @returns {boolean} True for a classification project.
 */
export function isClassification(step) {
  return can(step.ctx.project, 'single_class');
}

/**
 * Sizes: {train, val, test} or {test, folds: [n, ...]}; the preview may send counts or id lists
 * @param {any} x A count or a list of ids.
 * @returns {number} How many.
 */
function count(x) {
  return (Array.isArray(x) ? x.length : Number(x) || 0);
}

/**
 * The sizes of the parts of a version as counts, from a version or from the preview (counts or lists of ids).
 * @param {any} d The version or preview.
 * @returns {any} `{train, val, test}` or `{test, folds}`.
 */
export function normSizes(d) {
  if (d.sizes) return d.sizes;
  const src = d.parts || d;
  const out = {};
  ['train', 'val', 'test'].forEach((k) => { if (src[k] != null) out[k] = count(src[k]); });
  if (Array.isArray(d.folds)) out.folds = d.folds.map(count);
  return out;
}

/* one entry per part to draw: {key, label, n, cls, part, fold}; folds take the series colors in turn */
/**
 * Parts to show: the ones with images, and the ones that were asked for even if they ended up empty
 * @param {any} sizes The sizes of the parts.
 * @param {any} options The options the version was asked with.
 * @returns {any[]} The parts to show.
 */
export function partItems(sizes, options) {
  const asked = ((options || {}).split) || {};
  const wanted = (p) => count(sizes[p]) > 0 || p === 'train' || Number(asked[p]) > 0;
  /** @type {Array<{key: string, label: string, n: number, cls: string, part?: string, fold?: number}>} */
  const items = [];
  if (Array.isArray(sizes.folds)) {
    sizes.folds.forEach((n, i) => items.push({ key: `fold${i}`, label: t('ds.fold', { n: i + 1 }), n: count(n), cls: `fold-${i % FOLD_COLOURS}`, fold: i }));
  } else {
    ['train', 'val'].forEach((p) => { if (sizes[p] != null && wanted(p)) items.push({ key: p, label: partName(p), n: count(sizes[p]), cls: p, part: p }); });
  }
  if (sizes.test != null && wanted('test')) items.push({ key: 'test', label: partName('test'), n: count(sizes.test), cls: 'test', part: 'test' });
  return items;
}

/**
 * How many images the parts hold together.
 * @param {any[]} items The parts, each with `key`, `label`, `n` and `cls`.
 * @returns {number} The sum.
 */
export function totalOf(items) {
  return items.reduce((a, x) => a + x.n, 0);
}

/**
 * The shares of the parts, rounded so that they add up to 100 (largest remainder, #636)
 * @param {any[]} items The parts, each with `key`, `label`, `n` and `cls`.
 * @returns {number[]} The percent of each part.
 */
function pctsOf(items) {
  return sharesOf(items.map((x) => x.n));
}

/**
 * The class balance of a version on its card (#867), closed: the share of each class in each part, the
 * classes that are rarest (or missing from a part) first, at most CARD_CLASSES of them.
 * @param {object[]} items The parts of the version.
 * @param {object} stats The version's stats ({part: {objects: {class: n}}}).
 * @returns {HTMLElement | null} The closed section, or null without class counts.
 */
function cardBalance(items, stats) {
  const per = items.map((x) => statFor(stats, x));
  const names = [...new Set(per.flatMap((s) => Object.keys(s.objects || {})))];
  const rank = (c) => {
    const cells = per.map((s) => (s.objects || {})[c] || 0);
    return { c, zero: cells.some((n, i) => n === 0 && items[i].n > 0), sum: cells.reduce((a, n) => a + n, 0) };
  };
  const ranked = names.map(rank).sort((a, b) => (Number(b.zero) - Number(a.zero)) || (a.sum - b.sum) || a.c.localeCompare(b.c));
  const chart = partBalance(items, per, ranked.slice(0, CARD_CLASSES).map((r) => r.c));
  return chart ? el('details', { class: 'ds-card-balance' }, el('summary', null, t('dist.balance_title')), el('p', { class: 'muted ds-help' }, t('dist.balance_help_card')), chart) : null;
}

/**
 * The values of the targets of a regression version, closed by default (#961).
 * @param {Array<{key: string, label: string, cls: string}>} items The parts of the version.
 * @param {object} stats The version's stats (`targets` for a regression version).
 * @param {number|string} projectId The project.
 * @returns {HTMLElement | null} The closed section, or null without targets.
 */
function cardTargets(items, stats, projectId) {
  const panel = targetPanel((stats || {}).targets, items, projectId, false);
  return panel ? el('details', { class: 'ds-card-balance' }, el('summary', null, t('tg.title')), panel) : null;
}

/**
 * The pixels of each class of a segmentation version, closed by default (#978).
 * @param {Array<{key: string, label: string, cls: string}>} items The parts of the version.
 * @param {object} stats The version's stats (`pixels` for a segmentation version).
 * @returns {HTMLElement | null} The closed section, or null without pixels.
 */
function cardPixels(items, stats) {
  const panel = pixelPanel((stats || {}).pixels, items, false);
  return panel ? el('details', { class: 'ds-card-balance' }, el('summary', null, t('px.title')), panel) : null;
}

/**
 * The bar whose segments are as wide as the parts; parts with no images have none.
 * @param {any[]} items The parts, each with `key`, `label`, `n` and `cls`.
 * @param {string} label The text for screen readers.
 * @returns {HTMLElement} The bar.
 */
export function partsBar(items, label) {
  return el('div', { class: 'ds-bar', role: 'img', 'aria-label': label },
    ...items.filter((x) => x.n > 0).map((x) => el('span', { class: `ds-seg ds-${x.cls}`, style: `flex-grow:${x.n}`, title: `${x.label}: ${num(x.n)}` })));
}

/**
 * The legend of the bar: each part with its count and percent.
 * @param {any[]} items The parts, each with `key`, `label`, `n` and `cls`.
 * @returns {HTMLElement} The list.
 */
export function legend(items) {
  return el('ul', { class: 'ds-legend' }, ...items.map((x) => el('li', null,
  el('span', { class: `ds-dot ds-${x.cls}`, 'aria-hidden': 'true' }), `${x.label}: `, el('strong', null, num(x.n)),
  el('span', { class: 'muted' }, ` · ${pctsOf(items)[items.indexOf(x)]}%`))));
}

/**
 * The parts and their counts as one text, for the label of the bar.
 * @param {any[]} items The parts, each with `key`, `label`, `n` and `cls`.
 * @returns {string} The text.
 */
export function barLabel(items) {
  return items.map((x) => `${x.label} ${num(x.n)}`).join(', ');
}

/* background images of a stats object {part: {images, background, objects}} */
/** Keys of a version's stats that are reports about the whole split, not parts (#961, #978). */
const REPORT_KEYS = new Set(['targets', 'pixels']);

/**
 * The statistics of every part of a version, whether it was cut in folds or in parts.
 * @param {any} stats The statistics of the version.
 * @returns {any[]} The statistics of each part.
 */
export function statsList(stats) {
  const parts = stats && !Array.isArray(stats.folds) ? Object.entries(stats).filter(([k]) => !REPORT_KEYS.has(k)).map(([, s]) => s) : [];
  return (stats ? (Array.isArray(stats.folds) ? [...stats.folds, stats.test] : parts).filter((s) => s && typeof s === 'object') : []);
}

/**
 * How many images without objects the parts hold.
 * @param {any} stats The statistics of the version.
 * @returns {number} The count.
 */
function backgroundOf(stats) {
  return statsList(stats).reduce((a, s) => a + (Number(s.background) || 0), 0);
}

/**
 * The statistics of one part or fold of the version.
 * @param {any} stats The statistics of the version.
 * @param {any} item The part or fold.
 * @returns {any} Its statistics, or an empty object.
 */
export function statFor(stats, item) {
  if (!stats) return {};
  if (item.fold != null) return (Array.isArray(stats.folds) ? stats.folds[item.fold] : stats[`fold${item.fold + 1}`] || stats[`fold_${item.fold + 1}`] || stats[`fold${item.fold}`]) || {};
  return stats[item.key] || {};
}
/* one warning per fact: an empty part says so once (not "class missing" for every class), and the
   proportion drift is said once */

/**
 * The warnings of a version as they are shown: each once, a missing class of an empty part as an empty part, the
 * drift of the proportions as one warning, and the classes missing from one part together.
 * @param {any[]|null} warnings The warnings of the version.
 * @param {any[]} items The parts.
 * @returns {any[]} The warnings to show.
 */
export function cleanWarnings(warnings, items) {
  const empty = new Set(items.filter((x) => x.n === 0).map((x) => (x.fold != null ? `fold${x.fold}` : x.part)));
  const seen = new Set();
  const out = [];
  /* why the proportions moved: the largest group that must stay together (a ratio drift alone does not say) */
  const groupCause = ((warnings || []).find((w) => w.code === 'group_too_big') || {}).cause;
  for (const w of warnings || []) {
    if (w.code === 'video_split') continue;
    const where = w.fold != null ? `fold${w.fold}` : w.part;
    let x = w;
    if (empty.has(where) && /class_missing|few_images/.test(String(w.code))) x = { code: 'part_empty', part: w.part, fold: w.fold };
    else if (/drift|group_too_big/.test(String(w.code))) x = { code: 'drift', cause: groupCause };
    const key = JSON.stringify([x.code, x.part, x.fold, x.class, x.target]);
    if (!seen.has(key)) { seen.add(key); out.push(x); }
  }
  /* several classes missing from the same part: one warning listing them */
  const grouped = [];
  const byPart = new Map();
  for (const w of out) {
    if (w.code !== 'class_missing') { grouped.push(w); continue; }
    const where = w.fold != null ? `fold${w.fold}` : w.part;
    if (!byPart.has(where)) {
      byPart.set(where, { code: 'classes_missing', part: w.part, fold: w.fold, classes: [], available: [], avoidable: [], groups: [], parts: w.parts });
      grouped.push(byPart.get(where));
    }
    const group = byPart.get(where);
    group.classes.push(w.class);
    group.available.push(w.available);
    group.avoidable.push(w.avoidable);
    group.groups.push(w.groups);
  }
  const fewFolds = grouped.filter((w) => w.code === 'few_images' && w.fold != null);
  if (fewFolds.length > 1) {   // said once, before the first warning about a fold (not between two folds)
    const at = grouped.findIndex((w) => w.fold != null);
    const rest = grouped.filter((w) => !fewFolds.includes(w));
    rest.splice(at, 0, { code: 'few_images_folds', folds: fewFolds.map((w) => w.fold) });
    grouped.splice(0, grouped.length, ...rest);
  }
  return grouped.map((w) => (w.code === 'classes_missing' && w.classes.length === 1
    ? { code: 'class_missing', part: w.part, fold: w.fold, class: w.classes[0], available: w.available[0], avoidable: w.avoidable[0], groups: w.groups[0], parts: w.parts } : w));
}

/**
 * Why a hold-out version cannot train a model (an empty training or validation part), or null
 * @param {any} sizes The sizes of the parts.
 * @returns {string|null} The reason, or null when it can train.
 */
export function trainBlockReason(sizes) {
  if (Array.isArray(sizes.folds)) return null;
  if (!count(sizes.train)) return t('ds.cannot_train_train');
  if (!count(sizes.val)) return t('ds.cannot_train_val');
  return null;
}

/**
 * Information about the videos that were cut into segments (not a warning)
 * @param {any[]|null} warnings The warnings.
 * @returns {any[]} The notes of the cut videos.
 */
export function videoInfos(warnings) {
  return (warnings || []).filter((w) => w.code === 'video_split');
}

/**
 * Parts of one video sit in training and in validation/test: the scores may be optimistic (shown prominently)
 * @param {any[]|null} warnings The warnings.
 * @returns {any|null} The warning, or null.
 */
export function sharedVideos(warnings) {
  return (warnings || []).find((w) => w.code === 'video_parts_shared') || null;
}

/**
 * The alert that parts of one video are in different parts of the version.
 * @param {any|null} w The warning of the shared videos.
 * @param {string} [tag] The element to build.
 * @returns {HTMLElement|null} The alert, or null without the warning.
 */
export function sharedAlert(w, tag = 'div') {
  return (w ? el(tag, { class: 'ds-shared', role: 'alert' }, icon('warning', 16), el('strong', null, t('ds.w_video_parts_shared'))) : null);
}

/**
 * The gap actually used for a video, from the version's or the preview's video list
 * @param {any} w The warning of the video.
 * @param {any[]|null} videos The videos of the version.
 * @returns {number} The seconds, or 0.
 */
function gapSecondsOf(w, videos) { const v = (videos || []).find((x) => x.video === w.video); return v && Number(v.gap_seconds) > 0 ? Number(v.gap_seconds) : 0; }

/**
 * The text of the note on a video that was cut into segments, with the gap kept between them.
 * @param {any} w The note.
 * @param {any[]|null} [videos] The videos of the version.
 * @returns {string} The text.
 */
export function videoText(w, videos = null) {
  const parts = (w.parts || []).map((p) => (p === 'fold' ? t('ds.folds_word') : partName(p))).join(t('ds.and'));
  const vars = { name: w.name || w.video, parts, gap: num(w.gap || 0) };
  const secs = gapSecondsOf(w, videos);
  const gapNote = secs ? ` ${t('ds.video_gap_s', { s: num(secs) })}` : '';
  const key = w.gap > 0 ? 'ds.w_video_split' : 'ds.w_video_split_nogap';
  return tn(key, w.segments, vars) + gapNote;
}

/**
 * A class with images enough for every part, but in fewer groups of images that stay together than parts (#1935)
 * @param {number|null} groups The groups of images that stay together.
 * @param {number} available The images of the class.
 * @param {number|null} parts The parts.
 * @returns {boolean} True when there are fewer groups than parts.
 */
const fewGroups = (groups, available, parts) => groups != null && parts != null && groups < parts && available >= parts;

/**
 * Whether a missing class could have been in every part (the API says; older versions do not)
 * @param {any} w The warning.
 * @returns {string} The text, or an empty one.
 */
function avoidText(w) {
  if (w.code === 'class_missing') {
    if (w.avoidable == null) return '';
    if (w.avoidable) return tn('ds.w_avoidable', w.available || 0);
    return fewGroups(w.groups, w.available, w.parts) ? tn('ds.w_unavoidable_groups', w.groups, { parts: num(w.parts) }) : tn('ds.w_unavoidable', w.available || 0);
  }
  const flags = (w.avoidable || []).filter((x) => x != null);
  if (!flags.length) return '';
  const fixed = flags.filter((x) => x === false).length;
  if (fixed === 0) return t('ds.w_avoidable_all');
  const grouped = (w.groups || []).some((g, i) => w.avoidable[i] === false && fewGroups(g, w.available[i], w.parts));
  if (fixed === flags.length) return t(grouped ? 'ds.w_unavoidable_all_groups' : 'ds.w_unavoidable_all');
  return tn(grouped ? 'ds.w_unavoidable_some_groups' : 'ds.w_unavoidable_some', fixed, { total: num(flags.length) });
}

/**
 * Why each class missing from a part is missing (#2294): its images, its groups and whether another seed could help,
 * one line per class, as the warning of a single class says it.
 * @param {Record<string, any>} w A warning (`classes_missing` with `classes`, `available`, `avoidable`, `groups`).
 * @returns {Array<[string, string]>} `[class, why]` pairs; none for another warning or a version made before the reasons.
 */
export function classReasons(w) {
  if (w.code !== 'classes_missing') return [];
  return /** @type {Array<[string, string]>} */ ((w.classes || []).map((c, i) => [c, avoidText({
    code: 'class_missing', available: (w.available || [])[i], avoidable: (w.avoidable || [])[i], groups: (w.groups || [])[i], parts: w.parts,
  })]).filter(([, why]) => why));
}

/**
 * The reasons of each missing class as a list under the warning (#2294).
 * @param {Record<string, any>} w A warning.
 * @returns {HTMLElement|null} The list, or null when the warning has no reasons by class.
 */
export function classReasonList(w) {
  const reasons = classReasons(w);
  if (!reasons.length) return null;
  return el('ul', { class: 'ds-class-reasons' }, ...reasons.map(([c, why]) => el('li', null, el('strong', null, c), ': ', why)));
}

/**
 * Warnings in plain words; short = for the badges on a card; reasonsApart = the reason of each missing class is
 * listed apart (#2294), so the line does not sum them up
 * @param {any} w The warning.
 * @param {any[]} items The parts.
 * @param {boolean} [short] The short text of a badge.
 * @param {boolean} [reasonsApart] The reason of each missing class is listed apart, so the line does not sum them up.
 * @returns {string} The text.
 */
export function warnText(w, items, short = false, reasonsApart = false) {
  const part = w.fold != null ? t('ds.fold', { n: w.fold + 1 }) : partName(w.part);
  const code = String(w.code || '');
  if (code === 'class_missing') return short ? t('ds.b_class_missing', { class: w.class, part }) : `${t('ds.w_class_missing', { class: w.class, part })} ${avoidText(w)}`.trim();
  if (code === 'classes_missing') {
    const list = w.classes.slice(0, 6).join(', ') + (w.classes.length > 6 ? ` (+${w.classes.length - 6})` : '');
    if (short) return tn('ds.b_classes_missing', w.classes.length, { part });
    /* with the reason of each class listed under it (#2294), the line does not sum them up as well */
    return reasonsApart ? tn('ds.w_classes_missing', w.classes.length, { part, list }) : `${tn('ds.w_classes_missing', w.classes.length, { part, list })} ${avoidText(w)}`.trim();
  }
  if (code === 'part_empty') return short ? t('ds.b_part_empty', { part }) : t('ds.w_part_empty', { part });
  if (code === 'few_images') return short ? t('ds.b_few_images', { part }) : t('ds.w_few_images', { part });
  if (code === 'few_images_folds') {   // the same fact for several folds: said once (#636)
    const folds = w.folds.map((f) => num(f + 1)).join(', ');
    return short ? tn('ds.b_few_images_folds', w.folds.length) : t('ds.w_few_images_folds', { folds });
  }
  if (code === 'classes_unused') {
    const list = (w.classes || []).slice(0, 6).join(', ') + ((w.classes || []).length > 6 ? ` (+${w.classes.length - 6})` : '');
    return short ? tn('ds.b_classes_unused', (w.classes || []).length) : tn('ds.w_classes_unused', (w.classes || []).length, { list });
  }
  if (code === 'target_constant') {   // regression (#619): every value of a target is the same
    const vars = { target: w.target, value: num(w.value) };
    return short ? t('ds.b_target_constant', vars) : t('ds.w_target_constant', vars);
  }
  if (code === 'labels_without_geometry' || code === 'multiple_classes' || code === 'keypoints_count_mismatch') {
    const vars = { n: num(w.count || 0), expected: num(w.expected || 0) };
    return short ? tn(`ds.b_${code}`, w.count || 0, vars) : tn(`ds.w_${code}`, w.count || 0, vars);
  }
  if (code === 'group_folder_missing' || code === 'group_csv_missing' || code === 'unlabelled_left_out' || code === 'unlabelled_or_empty_left_out' || code === 'background_left_out' || code === 'unreviewed_left_out' || code === 'batch_left_out' || code === 'in_progress_left_out') return tn(`ds.${short ? 'b' : 'w'}_${code}`, w.images || 0, { n: num(w.images || 0) });
  if (code === 'inherit_identical') return t(`ds.${short ? 'b' : 'w'}_${code}`, { version: num(w.version) });
  if (code === 'group_csv_unknown') {
    const list = (w.examples || []).slice(0, 6).join(', ') + ((w.count || 0) > 6 ? ` (+${w.count - 6})` : '');
    return short ? tn('ds.b_group_csv_unknown', w.count || 0, { n: num(w.count || 0) }) : tn('ds.w_group_csv_unknown', w.count || 0, { n: num(w.count || 0), list });
  }
  if (code === 'inherit_removed') {   // images of the previous version that left their part (#975)
    const n = (w.excluded || 0) + (w.unlabelled || 0) + (w.other || 0);
    const vars = { n: num(n), version: num(w.version), excluded: num(w.excluded || 0), unlabelled: num(w.unlabelled || 0), other: num(w.other || 0) };
    return tn(`ds.${short ? 'b' : 'w'}_inherit_removed`, n, vars);
  }
  if (code === 'inherit_left_out') return tn(`ds.${short ? 'b' : 'w'}_inherit_left_out`, w.images || 0, { n: num(w.images || 0), version: num(w.version) });
  if (/drift|group/.test(code)) {
    const total = totalOf(items);
    const real = total > 0 ? pctsOf(items).join('/') : items.map(() => 0).join('/');
    return short ? t('ds.b_group_drift', { real }) : t(`ds.w_group_drift${driftReason(w.cause)}`, { real });   // only frames of a video talk about videos
  }
  if (code === 'background_heavy') {   // #978: a model that predicts only background already scores well
    const share = shareText(w.share);
    return short ? t('ds.b_background_heavy', { share }) : t('ds.w_background_heavy', { share, weights: t('tr.p.class_weights'), inverse: t('tr.opt.inverse'), loss: t('tr.p.loss'), dice: t('tr.opt.cross_entropy_dice') });
  }
  if (code === 'target_out_of_range') return tn(`ds.${short ? 'b' : 'w'}_target_out_of_range`, w.count || 0, { n: num(w.count || 0), target: w.target, part });   // #961
  if (code === 'map_incomplete') return tn(short ? 'ds.b_map_incomplete' : 'ds.w_map_incomplete', w.images || 0, { n: num(w.images || 0) });
  if (code === 'split_leaks') return tn(short ? 'ds.b_split_leaks' : 'ds.w_split_leaks', w.pairs || 0, { n: num(w.pairs || 0), images: num(w.images || 0) });
  if (/dup|curation/.test(code)) return short ? t('ds.b_duplicates') : t('ds.w_duplicates');
  return tr(`ds.w_${code}`, code);
}

// ---------------------------------------------------------------- list

/**
 * The group a warning is counted in.
 * @param {any} w The warning.
 * @returns {string} The group.
 */
function warnGroup(w) {
  return WARN_GROUP[w.code] || (/drift|group/.test(String(w.code)) ? 'balance' : 'other');
}

/**
 * The count of the warnings by group, as one line.
 * @param {any[]} list The warnings.
 * @returns {string} The text.
 */
export function warnSummary(list) {
  const count = new Map();
  list.forEach((w) => count.set(warnGroup(w), (count.get(warnGroup(w)) || 0) + 1));
  const groups = [...count].map(([g, n]) => t(`ds.warn_g_${g}`, { n: num(n) })).join(' · ');
  return `${tn('ds.warn_count', list.length)}: ${groups}`;
}

/**
 * The button that starts a training with a version; `lead` makes it the screen's one primary button (#336).
 * @param {VersionCardStep} step The step.
 * @param {object} v The version.
 * @param {boolean} [lead] Whether it is the primary button of the screen.
 * @returns {HTMLElement} The button (off for an incomplete version or one that cannot train: it stays focusable and says why),
 *   with a long and a short text: a narrow table shows the short one (#3651).
 */
export function trainButton(step, v, lead = false) {
  const noTrain = trainBlockReason(normSizes(v));
  const why = v.incomplete ? t('ds.cannot_train_incomplete') : noTrain;
  return setUnavailable(el('button', { type: 'button', class: `btn small${lead ? ' primary' : ''} ds-train-with`,
    'aria-label': t('ds.train_with'), onclick: whenOn(() => { step.showTab('training'); step.ctx.panels.training.startWith(v.version); }) },
  icon('chart', 14), el('span', { class: 'ds-train-long' }, t('ds.train_with')), el('span', { class: 'ds-train-short' }, t('ds.train_short'))), !!why, why || '');
}

/** The warnings that have their own alert on a version (a video shared between parts, leaks) instead of a badge. */
const OWN_ALERTS = ['video_parts_shared', 'split_leaks', 'split_group_leaks'];

/**
 * The warnings of a version, without the ones that have their own panel (a video shared between parts, leaks).
 * A version made before the background images had their own warning says `unlabelled_left_out` for the images
 * without annotation and the ones without objects together: with no `background_left_out` beside it, it is worded
 * for both (#2784), unless the server already read the split from the project (`split`, #3476).
 * @param {{warnings?: any[], options?: any, [field: string]: any}} v The version.
 * @param {boolean} [analysed] Whether the curation measured the project's images.
 * @returns {any[]} The warnings.
 */
export function shownWarnings(v, analysed = false) {
  const items = partItems(normSizes(v), v.options);
  /* "duplicates not checked" was true when the version was made: once the curation ran, the leaks panel is the check */
  const oldLeftOut = !(v.warnings || []).some((w) => w.code === 'background_left_out');
  return cleanWarnings(v.warnings, items)
    .filter((w) => !OWN_ALERTS.includes(w.code) && !(analysed && w.code === 'no_curation'))
    .map((w) => (oldLeftOut && w.code === 'unlabelled_left_out' && !w.split ? { ...w, code: 'unlabelled_or_empty_left_out' } : w));
}

/**
 * Every warning the Checks column of a version counts: the badges plus the alerts with their own panel, so a version
 * with leaks never shows "no warnings" in its row (#2818).
 * @param {{warnings?: any[], [field: string]: any}} v The version.
 * @param {boolean} [analysed] Whether the curation measured the project's images.
 * @returns {any[]} The warnings, one per alert.
 */
export function checkWarnings(v, analysed = false) {
  const alerts = OWN_ALERTS.map((code) => (v.warnings || []).find((w) => w.code === code)).filter(Boolean);
  return [...shownWarnings(v, analysed), ...alerts];
}

/**
 * Whether the curation measured the project's images (so the duplicates can be checked).
 * @param {{ctx?: {project?: {counts?: {analyzed?: number}}}}} step The step.
 * @returns {boolean} True when some image was measured.
 */
export function curationRan(step) {
  return (((step.ctx || {}).project || {}).counts || {}).analyzed > 0;
}

/**
 * One version unfolded: its note, the split, the parts, the balance, the checks and the way to see its images.
 * @param {VersionCardStep} step The step.
 * @param {{version: number, stale?: Record<string, number>, [field: string]: any}} v The version.
 * @returns {HTMLElement} The detail.
 */
export function versionDetail(step, v) {
  const sizes = normSizes(v);
  const items = partItems(sizes, v.options);
  const bg = backgroundOf(v.stats);
  const cleaned = shownWarnings(v, curationRan(step));
  const titleOf = (w) => {   // each class says why (#2294)
    const reasons = classReasons(w);
    return [warnText(w, items, false, reasons.length > 0), ...reasons.map(([c, why]) => `${c}: ${why}`)].join('\n');
  };
  const warns = cleaned.map((w) => explained(el('li', { class: 'ds-badge warn' }, icon('warning', 14), warnText(w, items, true)), titleOf(w)));
  const infoBadges = videoInfos(v.warnings).map((w) => explained(el('li', { class: 'ds-badge' }, icon('video', 14), tn('ds.b_video_split', w.segments)), videoText(w, v.videos)));
  const grouping = (v.options || {}).group_by;
  if (grouping && grouping !== 'none') infoBadges.push(el('li', { class: 'ds-badge' }, t(`ds.b_group_${grouping}`)));
  if (v.inherit) infoBadges.push(explained(el('li', { class: 'ds-badge' }, inheritBadge(v.inherit)), inheritText(v.inherit)));
  if ((v.options || {}).balance_map) infoBadges.push(el('li', { class: 'ds-badge' }, t('ds.b_balance_map')));
  /* "no leakage" only when the perceptual hashes were compared too: with only identical copies compared, the
     duplicates are "not checked" and a "none found" next to that contradicts it (#2522) */
  if (v.leaks && !(v.leaks.pairs > 0) && !((v.leaks.groups || {}).count > 0) && (v.leaks.checked || []).includes('phash')) {
    infoBadges.push(explained(el('li', { class: 'ds-badge' }, icon('check', 14), t('leaks.badge_none')), t('leaks.checked', { list: checkedText(v.leaks) })));
  }
  const id = `ds-v${v.version}`;
  const noTrain = trainBlockReason(sizes);
  const stale = staleCount(v);
  return el('div', { class: 'ds-detail', id },
    v.incomplete ? explained(el('p', { class: 'ds-badge bad' }, icon('error', 14), t('ds.incomplete')), t('ds.incomplete_help')) : null,
    v.note ? el('p', { class: 'ds-note', translate: 'no' }, v.note) : null,
    /* the parts and the balance on the left; what to know and do about the version on the right (#2271) */
    el('div', { class: 'ds-detail-cols' },
      el('div', { class: 'ds-detail-main' },
        bg > 0 ? el('p', { class: 'muted ds-meta' }, t('ds.background_count', { n: num(bg) })) : null,   /* the split asked is the column of the row (#2294) */
        partsBar(items, barLabel(items)),
        legend(items),
        (v.stats || {}).targets ? null : cardBalance(items, v.stats), // a regression version has its targets instead (#2234)
        cardTargets(items, v.stats, step.projectId),
        cardPixels(items, v.stats)),
      el('div', { class: 'ds-detail-side' },
        /* the count is the Checks column of the row: the warnings themselves, without a second count (#2636) */
        warns.length ? el('ul', { class: 'ds-badges ds-warns', 'aria-label': t('ds.warnings') }, ...warns) : null,
        sharedAlert(sharedVideos(v.warnings)),
        leakPanel(v.leaks, step.projectId, true, () => { step.showTab('curation', true); if (step.ctx.panels.curation) step.ctx.panels.curation.showLeaks(v.version); }),   // its groups in the Leaks tile (#4117)
        infoBadges.length ? el('ul', { class: 'ds-badges' }, ...infoBadges) : null,
        noTrain ? el('p', { class: 'ds-block', id: `${id}-block` }, icon('warning', 14), noTrain) : null,
        stale ? el('div', { class: 'ds-stale', role: 'status' },
          el('p', null, icon('warning', 14), el('strong', null, tn('ds.stale', stale, { n: num(stale) }))),
          el('div', { class: 'ds-stale-actions' },
            el('button', { type: 'button', class: 'btn small ds-stale-see', onclick: once(() => openStaleImages(step, v.version)) }, icon('images', 14), tn('ds.changes_see', stale, { n: num(stale) })),
            el('button', { type: 'button', class: 'btn small ds-new-from', onclick: once(() => step.openNew(null, v)) }, icon('plus', 14), t('ds.new_updated')))) : null,
        el('div', { class: 'ds-view' },
          el('span', { class: 'muted' }, t('ds.see_images')),
          ...items.filter((x) => x.n > 0).map((x) => el('button', { type: 'button', class: 'btn small', 'aria-label': t('ds.see_part', { n: v.version, part: x.label }),
            onclick: () => { step.ctx.panels.images.showDataset(v.version, x.part || null, x.fold != null ? x.fold : null); step.showTab('images', true); } }, x.label))),
        exportRow(step.page, v),
        /* checked again in the background (#3124): last, so its line coming and going moves no button above it (#4571) */
        v.leaks_checking ? el('p', { class: 'muted ds-help leak-checking', role: 'status' }, t('leaks.checking')) : null)));
}
/* the newest version leads on to training while the project has no run yet; after that "New version" is the
   primary and every "Train with this version" is outlined (#336) */
