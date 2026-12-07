// @ts-check
/* Step 4, Data split: the frozen dataset versions (train / validation / test or k folds), making a new one
 * with its checks, and what changed in the labels since a version was made. */
import { partBalance } from './distributions.js';
import { downloadFinished, exportRow } from './export.js';
import { leakPanel } from './leaks.js';
import { partName, taskBadge } from './names.js';
import { api, errorParams } from '../shell/api.js';
import { confirmDialog, once, openModal, returnFocus } from '../shell/dialogs.js';
import { add, el, fill, icon } from '../shell/dom.js';
import { fmtDateTime, lower, num, t, tn, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { emptyState, errorState } from '../shell/widgets.js';

/** How many series colours the folds of a cross-validation take in turn (.ds-fold-0 to .ds-fold-5). */
const FOLD_COLOURS = 6;
/** How many classes the class balance on a version card shows. */
const CARD_CLASSES = 8;

/* images whose labels changed after the version was made (0 when none); the version keeps the old ones */
/* images whose labels changed, or that were excluded or put back, since the version was made (#636) */
/** Whole percentages of some counts that add up to 100 (largest remainder); equal counts always show the same
    percentage, so a group of equal counts gets the extra points together or not at all: when the leftover points
    cannot cover a group, it keeps its rounded-down share and the sum can then fall short of 100; all zeros when
    the total is 0. */
export function sharesOf(counts) {
  const total = counts.reduce((a, n) => a + n, 0);
  if (!(total > 0)) return counts.map(() => 0);
  const out = counts.map((n) => Math.floor((n / total) * 100));
  let left = 100 - out.reduce((a, n) => a + n, 0);
  /* the remainders, largest first (then the bigger groups of equal counts); a group that does not fit is left out */
  const groups = [...new Set(counts)].map((n) => {
    const share = (n / total) * 100;
    return { n, at: counts.flatMap((c, i) => (c === n ? [i] : [])), rest: Number((share - Math.floor(share)).toFixed(9)) };
  }).sort((a, b) => b.rest - a.rest || b.at.length - a.at.length || b.n - a.n);
  for (const g of groups) {
    if (g.rest > 0 && g.at.length <= left) { g.at.forEach((i) => { out[i] += 1; }); left -= g.at.length; }
  }
  return out;
}
/** Whether the shares of some counts do not add up to 100, so that they are said to be rounded (#1050). */
export const sharesRounded = (counts) => counts.some((n) => n > 0) && sharesOf(counts).reduce((a, n) => a + n, 0) !== 100;
/** What a number field holds when it is a whole number, else NaN: "70.5", "1e2" and "" are not (parseInt would
 *  have cut them to 70, 1 and NaN while the field kept showing what was typed). */
export const wholeNumber = (text) => (/^\s*[+-]?\d+\s*$/.test(String(text)) ? parseInt(String(text), 10) : NaN);
/** The seeds the server accepts (numpy's generators take 32-bit unsigned integers). */
export const MAX_SEED = 4294967295;
/** The longest note the server stores (characters). */
export const MAX_NOTE = 1000;
/** The line under the K-fold fields: how many folds share the training part ("1 fold", "5 folds"; no K yet gets its own text). */
export function kfoldSumText(k, train, test) {
  return Number.isFinite(k) ? tn('ds.kfold_sum', k, { train, test }) : t('ds.kfold_sum_nok', { train, test });
}
/** The split a version really got, as shares of its images ("60/28/12 %": train / validation / test), or '' for a
 *  K-fold version or one without sizes; groups of images can make it differ from what was asked (#544). */
export function realSplitText(version) {
  const sizes = version.sizes || {};
  if (Array.isArray(sizes.folds)) return '';
  const counts = ['train', 'val', 'test'].filter((p) => sizes[p] != null).map((p) => Number(sizes[p]) || 0);
  if (!(counts.length > 1 && counts.some((n) => n > 0))) return '';
  return `${sharesOf(counts).join('/')} %${sharesRounded(counts) ? ` · ${t('ds.shares_rounded')}` : ''}`;
}
/** The line under the fields once the preview shows a split that is not the one asked for (#1092): groups of images
 *  and rare classes can move more than two points. Empty when the split matches what was asked.
 *  @param {{train?: number, val?: number, test?: number, folds?: number[]}} sizes The parts of the preview, as counts.
 *  @param {number[]} asked The shares asked: `[train, val, test]`, or `[test]` for K-fold.
 *  @returns {string} The text to show instead of the asked shares, or ''. */
export function realSumText(sizes, asked) {
  const kfold = asked.length === 1;
  if (kfold !== Array.isArray(sizes.folds)) return '';   // the preview does not describe the mode asked for
  const real = kfold
    ? sharesOf([...sizes.folds, Number(sizes.test) || 0]).slice(-1)
    : sharesOf([Number(sizes.train) || 0, Number(sizes.val) || 0, Number(sizes.test) || 0]);
  if (!asked.every(Number.isFinite) || !real.some((n) => n > 0) || real.every((n, i) => Math.abs(n - asked[i]) <= 2)) return '';
  return kfold ? t('ds.sum_real_kfold', { asked: asked[0], real: real[0] }) : t('ds.sum_real_split', { asked: asked.join('/'), real: real.join('/') });
}
/** What keeps images together (#609): only videos and near duplicates, the images of one Task, or one group of the
 *  similarity map. */
export const GROUP_MODES = ['none', 'task', 'cluster'];
/** Why the real split differs from the one asked for, as the suffix of its text: a cut-free video says nothing more. */
export const driftReason = (cause) => (cause === 'video' ? '' : ['duplicates', 'task', 'cluster'].includes(cause) ? `_${cause}` : '_generic');
export const staleCount = (v) => { const s = v.stale || {}; return ['changed_images', 'added', 'removed', 'excluded', 'restored'].reduce((n, k) => n + (s[k] || 0), 0); };

export function datasetsPanel(page) {
  const { ctx, projectId, renderStepper, showTab } = page;
  const node = el('section', { class: 'panel', id: 'panel-datasets', 'aria-labelledby': 'h-datasets' });
  const panel = { node, mounted: false };
  const listBox = el('div', { class: 'ds-list' }, el('p', { class: 'muted', role: 'status' }, t('common.loading')));
  let loaded = false;  // until the list is read the box says so, instead of showing "no version" or nothing
  let versions = [];
  const isClassification = () => ctx.project && ctx.project.task === 'classification';
  ctx.watchers.push(() => downloadFinished(projectId, ctx.jobs));

  /* sizes: {train, val, test} or {test, folds: [n, ...]}; the preview may send counts or id lists */
  const count = (x) => (Array.isArray(x) ? x.length : Number(x) || 0);
  function normSizes(d) {
    if (d.sizes) return d.sizes;
    const src = d.parts || d;
    const out = {};
    ['train', 'val', 'test'].forEach((k) => { if (src[k] != null) out[k] = count(src[k]); });
    if (Array.isArray(d.folds)) out.folds = d.folds.map(count);
    return out;
  }
  /* one entry per part to draw: {key, label, n, cls, part, fold}; folds take the series colours in turn */
  /* parts to show: the ones with images, and the ones that were asked for even if they ended up empty */
  function partItems(sizes, options) {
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
  const totalOf = (items) => items.reduce((a, x) => a + x.n, 0);
  const pctOf = (n, total) => (total > 0 ? Math.round((n / total) * 100) : 0);
  /* the shares of the parts, rounded so that they add up to 100 (largest remainder, #636) */
  const pctsOf = (items) => sharesOf(items.map((x) => x.n));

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
    return chart ? el('details', { class: 'ds-card-balance' }, el('summary', null, t('dist.balance_title')), chart) : null;
  }

  function partsBar(items, label) {
    return el('div', { class: 'ds-bar', role: 'img', 'aria-label': label },
      ...items.filter((x) => x.n > 0).map((x) => el('span', { class: `ds-seg ds-${x.cls}`, style: `flex-grow:${x.n}`, title: `${x.label}: ${num(x.n)}` })));
  }
  const legend = (items) => el('ul', { class: 'ds-legend' }, ...items.map((x) => el('li', null,
    el('span', { class: `ds-dot ds-${x.cls}`, 'aria-hidden': 'true' }), `${x.label}: `, el('strong', null, num(x.n)),
    el('span', { class: 'muted' }, ` · ${pctsOf(items)[items.indexOf(x)]}%`))),
  ...(sharesRounded(items.map((x) => x.n)) ? [el('li', { class: 'muted ds-rounded' }, t('ds.shares_rounded'))] : []));
  const barLabel = (items) => items.map((x) => `${x.label} ${num(x.n)}`).join(', ');

  /* background images of a stats object {part: {images, background, objects}} */
  const statsList = (stats) => (stats ? (Array.isArray(stats.folds) ? [...stats.folds, stats.test] : Object.values(stats)).filter((s) => s && typeof s === 'object') : []);
  const backgroundOf = (stats) => statsList(stats).reduce((a, s) => a + (Number(s.background) || 0), 0);
  function statFor(stats, item) {
    if (!stats) return {};
    if (item.fold != null) return (Array.isArray(stats.folds) ? stats.folds[item.fold] : stats[`fold${item.fold + 1}`] || stats[`fold_${item.fold + 1}`] || stats[`fold${item.fold}`]) || {};
    return stats[item.key] || {};
  }

  /* one warning per fact: an empty part says so once (not "class missing" for every class), and the
     proportion drift is said once */
  function cleanWarnings(warnings, items) {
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
      else if (/drift|group/.test(String(w.code))) x = { code: 'drift', cause: groupCause };
      const key = JSON.stringify([x.code, x.part, x.fold, x.class]);
      if (!seen.has(key)) { seen.add(key); out.push(x); }
    }
    /* several classes missing from the same part: one warning listing them */
    const grouped = [];
    const byPart = new Map();
    for (const w of out) {
      if (w.code !== 'class_missing') { grouped.push(w); continue; }
      const where = w.fold != null ? `fold${w.fold}` : w.part;
      if (!byPart.has(where)) {
        byPart.set(where, { code: 'classes_missing', part: w.part, fold: w.fold, classes: [], available: [], avoidable: [] });
        grouped.push(byPart.get(where));
      }
      const group = byPart.get(where);
      group.classes.push(w.class);
      group.available.push(w.available);
      group.avoidable.push(w.avoidable);
    }
    const fewFolds = grouped.filter((w) => w.code === 'few_images' && w.fold != null);
    if (fewFolds.length > 1) {
      const at = grouped.indexOf(fewFolds[0]);
      const rest = grouped.filter((w) => !fewFolds.includes(w));
      rest.splice(at, 0, { code: 'few_images_folds', folds: fewFolds.map((w) => w.fold) });
      grouped.splice(0, grouped.length, ...rest);
    }
    return grouped.map((w) => (w.code === 'classes_missing' && w.classes.length === 1
      ? { code: 'class_missing', part: w.part, fold: w.fold, class: w.classes[0], available: w.available[0], avoidable: w.avoidable[0] } : w));
  }

  /* why a hold-out version cannot train a model (an empty training or validation part), or null */
  function trainBlockReason(sizes) {
    if (Array.isArray(sizes.folds)) return null;
    if (!count(sizes.train)) return t('ds.cannot_train_train');
    if (!count(sizes.val)) return t('ds.cannot_train_val');
    return null;
  }

  /* information about the videos that were cut into segments (not a warning) */
  const videoInfos = (warnings) => (warnings || []).filter((w) => w.code === 'video_split');
  /* parts of one video sit in training and in validation/test: the scores may be optimistic (shown prominently) */
  const sharedVideos = (warnings) => (warnings || []).find((w) => w.code === 'video_parts_shared') || null;
  const sharedAlert = (w, tag = 'div') => (w ? el(tag, { class: 'ds-shared', role: 'alert' }, icon('warning', 16), el('strong', null, t('ds.w_video_parts_shared'))) : null);
  /* the gap actually used for a video, from the version's or the preview's video list */
  const gapSecondsOf = (w, videos) => { const v = (videos || []).find((x) => x.video === w.video); return v && Number(v.gap_seconds) > 0 ? Number(v.gap_seconds) : 0; };
  function videoText(w, videos = null) {
    const parts = (w.parts || []).map((p) => (p === 'fold' ? t('ds.folds_word') : partName(p))).join(t('ds.and'));
    const vars = { name: w.name || w.video, parts, gap: num(w.gap || 0) };
    const secs = gapSecondsOf(w, videos);
    const gapNote = secs ? ` ${t('ds.video_gap_s', { s: num(secs) })}` : '';
    const key = w.gap > 0 ? 'ds.w_video_split' : 'ds.w_video_split_nogap';
    return tn(key, w.segments, vars) + gapNote;
  }

  /* whether a missing class could have been in every part (the API says; older versions do not) */
  function avoidText(w) {
    if (w.code === 'class_missing') {
      if (w.avoidable == null) return '';
      return w.avoidable ? tn('ds.w_avoidable', w.available || 0) : tn('ds.w_unavoidable', w.available || 0);
    }
    const flags = (w.avoidable || []).filter((x) => x != null);
    if (!flags.length) return '';
    const fixed = flags.filter((x) => x === false).length;
    if (fixed === 0) return t('ds.w_avoidable_all');
    return fixed === flags.length ? t('ds.w_unavoidable_all') : tn('ds.w_unavoidable_some', fixed, { total: num(flags.length) });
  }

  /* warnings in plain words; short = for the badges on a card */
  function warnText(w, items, short = false) {
    const part = w.fold != null ? t('ds.fold', { n: w.fold + 1 }) : partName(w.part);
    const code = String(w.code || '');
    if (code === 'class_missing') return short ? t('ds.b_class_missing', { class: w.class, part }) : `${t('ds.w_class_missing', { class: w.class, part })} ${avoidText(w)}`.trim();
    if (code === 'classes_missing') {
      const list = w.classes.slice(0, 6).join(', ') + (w.classes.length > 6 ? ` (+${w.classes.length - 6})` : '');
      return short ? tn('ds.b_classes_missing', w.classes.length, { part }) : `${tn('ds.w_classes_missing', w.classes.length, { part, list })} ${avoidText(w)}`.trim();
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
    if (/drift|group/.test(code)) {
      const total = totalOf(items);
      const real = total > 0 ? pctsOf(items).join('/') : items.map(() => 0).join('/');
      return short ? t('ds.b_group_drift', { real }) : t(`ds.w_group_drift${driftReason(w.cause)}`, { real });   // only frames of a video talk about videos
    }
    if (code === 'map_incomplete') return tn(short ? 'ds.b_map_incomplete' : 'ds.w_map_incomplete', w.images || 0, { n: num(w.images || 0) });
    if (code === 'split_leaks') return tn(short ? 'ds.b_split_leaks' : 'ds.w_split_leaks', w.pairs || 0, { n: num(w.pairs || 0), images: num(w.images || 0) });
    if (/dup|curation/.test(code)) return short ? t('ds.b_duplicates') : t('ds.w_duplicates');
    return tr(`ds.w_${code}`, code);
  }

  // ---------------------------------------------------------------- list
  function splitText(v) {
    const o = v.options || {};
    if (o.kfold) return t(o.split && Number(o.split.test) > 0 ? 'ds.kfold_short' : 'ds.kfold_only', { k: o.kfold });
    const s = o.split || {};
    /* what was asked for; the real sizes are in the bar and the legend below (groups can make them differ) */
    return t('ds.split_asked', { split: [s.train, s.val, s.test].filter((x) => x != null).map((x) => `${x}%`).join(' / ') });
  }

  /* warnings go into a few groups: one line says how many, the list opens on demand */
  const WARN_GROUP = {
    class_missing: 'classes', classes_missing: 'classes', part_empty: 'size', few_images: 'size',
    labels_without_geometry: 'labels', multiple_classes: 'labels', keypoints_count_mismatch: 'labels',
    classes_unused: 'classes', few_images_folds: 'size', no_curation: 'curation', target_constant: 'labels',
    split_leaks: 'leaks', map_incomplete: 'curation',
  };
  const warnGroup = (w) => WARN_GROUP[w.code] || (/drift|group/.test(String(w.code)) ? 'balance' : 'other');
  function warnSummary(list) {
    const count = new Map();
    list.forEach((w) => count.set(warnGroup(w), (count.get(warnGroup(w)) || 0) + 1));
    const groups = [...count].map(([g, n]) => t(`ds.warn_g_${g}`, { n: num(n) })).join(' · ');
    return `${tn('ds.warn_count', list.length)}: ${groups}`;
  }

  /** One version's card; `lead` makes its "Train with this version" the screen's one primary button (#336). */
  function versionCard(v, lead = false) {
    const sizes = normSizes(v);
    const items = partItems(sizes, v.options);
    const bg = backgroundOf(v.stats);
    const cleaned = cleanWarnings(v.warnings, items).filter((w) => w.code !== 'video_parts_shared' && w.code !== 'split_leaks');
    const warns = cleaned.map((w) => el('li', { class: 'ds-badge warn', title: warnText(w, items) }, icon('warning', 14), warnText(w, items, true)));
    const infoBadges = videoInfos(v.warnings).map((w) => el('li', { class: 'ds-badge', title: videoText(w, v.videos) }, icon('video', 14), tn('ds.b_video_split', w.segments)));
    const grouping = (v.options || {}).group_by;
    if (grouping && grouping !== 'none') infoBadges.push(el('li', { class: 'ds-badge' }, t(`ds.b_group_${grouping}`)));
    if ((v.options || {}).balance_map) infoBadges.push(el('li', { class: 'ds-badge' }, t('ds.b_balance_map')));
    if (v.leaks && !(v.leaks.pairs > 0)) infoBadges.push(el('li', { class: 'ds-badge', title: t('leaks.checked', { list: (v.leaks.checked || []).map((k) => t(`leaks.kind_${k}`)).join(', ') }) }, icon('check', 14), t('leaks.badge_none')));
    const id = `ds-v${v.version}`;
    const noTrain = trainBlockReason(sizes);
    const stale = staleCount(v);
    return el('li', { class: 'ds-card card', id, 'aria-labelledby': `${id}-title` },
      el('div', { class: 'ds-card-head' },
        el('h3', { id: `${id}-title` }, `v${v.version}`),
        el('span', { class: 'muted' }, fmtDateTime(v.created)),
        v.type ? taskBadge(v.type) : null,
        v.incomplete ? el('span', { class: 'ds-badge bad', title: t('ds.incomplete_help') }, icon('error', 14), t('ds.incomplete')) : null,
        el('button', { type: 'button', class: 'icon-btn danger ds-del', 'aria-label': t('ds.delete_aria', { n: v.version }), title: t('ds.delete'), onclick: () => remove(v) }, icon('trash', 18))),
      v.note ? el('p', { class: 'ds-note' }, v.note) : null,
      el('p', { class: 'muted ds-meta' }, splitText(v), bg > 0 ? ` · ${t('ds.background_count', { n: num(bg) })}` : ''),
      partsBar(items, barLabel(items)),
      legend(items),
      cardBalance(items, v.stats),
      warns.length ? el('details', { class: 'ds-warn-group' },
        el('summary', null, icon('warning', 14), warnSummary(cleaned)),
        el('ul', { class: 'ds-badges', 'aria-label': t('ds.warnings') }, ...warns)) : null,
      sharedAlert(sharedVideos(v.warnings)),
      leakPanel(v.leaks, projectId, true),
      infoBadges.length ? el('ul', { class: 'ds-badges' }, ...infoBadges) : null,
      noTrain ? el('p', { class: 'ds-block', id: `${id}-block` }, icon('warning', 14), noTrain) : null,
      stale ? el('div', { class: 'ds-stale', role: 'status' },
        el('p', null, icon('warning', 14), el('strong', null, tn('ds.stale', stale, { n: num(stale) }))),
        el('button', { type: 'button', class: 'btn small ds-new-from', onclick: once(() => openNew(null, v)) }, icon('plus', 14), t('ds.new_from'))) : null,
      el('div', { class: 'ds-view' },
        el('span', { class: 'muted' }, t('ds.see_images')),
        ...items.filter((x) => x.n > 0).map((x) => el('button', { type: 'button', class: 'btn small', 'aria-label': t('ds.see_part', { n: v.version, part: x.label }),
          onclick: () => { ctx.panels.images.showDataset(v.version, x.part || null, x.fold != null ? x.fold : null); showTab('images', true); } }, x.label)),
        el('button', { type: 'button', class: `btn small${lead ? ' primary' : ''} ds-train-with`, disabled: !!v.incomplete || !!noTrain, 'aria-describedby': noTrain ? `${id}-block` : null,
          onclick: () => { showTab('training'); ctx.panels.training.startWith(v.version); } }, icon('chart', 14), t('ds.train_with'))),
      exportRow(page, v));
  }

  /* the newest version leads on to training while the project has no run yet; after that "New version" is the
     primary and every "Train with this version" is outlined (#336) */
  const leadVersion = () => {
    const v = versions[0];
    return v && !ctx.runCount && !v.incomplete && !trainBlockReason(normSizes(v)) ? v.version : null;
  };

  function draw() {
    if (!loaded) return;
    const lead = leadVersion();
    newBtn.hidden = !versions.length;
    newBtn.classList.toggle('primary', lead == null);
    fill(listBox, versions.length
      ? el('ul', { class: 'ds-cards' }, ...versions.map((v) => versionCard(v, v.version === lead)))
      : emptyState('images', t('ds.empty'),
        el('button', { type: 'button', class: 'btn primary', onclick: once(() => openNew(newBtn)) }, icon('plus', 16), t('ds.new'))));
  }

  async function load() {
    try {
      const d = await api('GET', `/projects/${projectId}/datasets`);
      versions = (d.versions || []).slice().sort((a, b) => b.version - a.version);
      /* the primary depends on whether the project has a run: opened first, this step asks for the count itself */
      if (ctx.runCount == null && ctx.panels.training) await ctx.panels.training.count();
    } catch (err) {
      toastError(err);
      if (!loaded) fill(listBox, errorState(err.message, el('button', { type: 'button', class: 'btn', onclick: once(load) }, t('ovc.retry'))));
      return;
    }
    ctx.datasetCount = versions.length;
    ctx.versions = versions;   // the overview lists the newest (#861)
    loaded = true;
    draw();
    renderStepper();
  }

  async function remove(v) {
    const ok = await confirmDialog({ title: t('ds.delete_title', { n: v.version }), text: t('ds.delete_text'), confirmLabel: t('ds.delete') });
    if (!ok) return;
    const send = (extra) => api('DELETE', `/projects/${projectId}/datasets/${v.version}`, { json: { confirm: true, ...extra } });
    try {
      try {
        await send({});
      } catch (err) {
        /* finished runs used this version: say which, and delete only when the person accepts they cannot be repeated */
        if (err.code !== 'dataset_used_by_runs') throw err;
        const again = await confirmDialog({
          title: t('ds.delete_used_title', { n: v.version }),
          text: t('ds.delete_used_text', { runs: errorParams(err.params).runs }),
          confirmLabel: t('ds.delete_used_confirm'),
        });
        if (!again) return;
        await send({ confirm_runs: true });
      }
      toast(t('ds.deleted', { n: v.version }), 'success', 3000);
      ctx.panels.images.forgetDataset(v.version);
    } catch (err) {
      toastError(err);
    }
    await load();
  }

  // ---------------------------------------------------------------- new version form
  /* `from`: a version whose options fill the form ("new version from this one") */
  async function openNew(trigger, from = null) {
    const opener = document.activeElement;   // the empty state's own button when the header one is hidden
    let tasks;
    try {
      tasks = ((await api('GET', `/projects/${projectId}/tasks`)).tasks || []).filter((x) => x.active > 0);
    } catch (err) {
      toastError(err);
      return;
    }
    const cls = isClassification();
    const st = { tasks: new Set(tasks.map((x) => x.id)), mode: 'split', bg: false, maxK: null, blocked: false, noMap: false };
    let timer = null;
    let token = 0;

    const numInput = (id, value, min, max) => el('input', { type: 'number', id, inputmode: 'numeric', min: String(min), max: String(max), step: '1', value: String(value) });
    const train = numInput('ds-train', 70, 1, 100);
    const val = numInput('ds-val', 20, 0, 99);
    const test = numInput('ds-test', 10, 0, 99);
    const kInput = numInput('ds-k', 5, 2, 10);
    const kHelp = el('p', { class: 'muted ds-help', id: 'ds-k-help' });
    kInput.setAttribute('aria-describedby', 'ds-k-help');
    /* the most folds allowed: 10, or fewer when the images allow fewer (from the preview) */
    const kLimit = () => (st.maxK == null ? 10 : Math.min(10, st.maxK));
    const kValid = () => { const k = wholeNumber(kInput.value); return k >= 2 && k <= kLimit(); };
    const kOff = () => st.maxK != null && st.maxK < 2;   // not even two folds: the K-fold mode is off
    const allowBox = el('input', { type: 'checkbox', id: 'ds-allow-empty', onchange: () => syncCreate() });
    const ktestInput = numInput('ds-ktest', 10, 0, 90);
    const seed = el('input', { type: 'number', id: 'ds-seed', inputmode: 'numeric', min: '0', max: String(MAX_SEED), step: '1', value: '42' });
    const note = el('input', { type: 'text', id: 'ds-note', maxlength: String(MAX_NOTE), autocomplete: 'off' });
    const bgBox = el('input', { type: 'checkbox', id: 'ds-bg', role: 'switch' });
    const videosSel = el('select', { id: 'ds-videos' }, el('option', { value: 'auto' }, t('ds.videos_auto')), el('option', { value: 'whole' }, t('ds.videos_whole')));
    /* what keeps images together (#609); the map options wait for a preview that says a similarity map exists */
    const groupSel = el('select', { id: 'ds-group', 'aria-describedby': 'ds-group-help' }, ...GROUP_MODES.map((m) => el('option', { value: m }, t(`ds.group_${m}`))));
    const balanceBox = el('input', { type: 'checkbox', id: 'ds-balance-map', role: 'switch' });
    const mapNote = el('p', { class: 'muted ds-help', hidden: true }, t('ds.map_needed'));
    const syncGroup = () => {
      const grouped = groupSel.value !== 'none';
      if (groupSel.value === 'cluster') balanceBox.checked = false;   // one map group cannot stay together and be spread too
      balanceBox.disabled = groupSel.value === 'cluster' || st.noMap;
      videosSel.disabled = grouped;   // a Task or a map group holds whole videos
    };
    const gapInput = el('input', { type: 'text', id: 'ds-gap', inputmode: 'decimal', autocomplete: 'off', value: num(0.5) });   // text: "0,5" in pt
    /* the safety gap is a choice: on by default, off sends 0 seconds (frames of one video may then sit on both sides) */
    const gapBox = el('input', { type: 'checkbox', id: 'ds-gap-on', role: 'switch', checked: true });
    const gapField = el('div', { class: 'ds-gap-field' }, el('div', { class: 'field ds-num' }, el('label', { for: 'ds-gap' }, t('ds.gap')), gapInput),
      el('p', { class: 'muted ds-help' }, t('ds.gap_help')));
    const gapOff = el('p', { class: 'ds-gap-off', role: 'status', hidden: true }, icon('warning', 14), t('ds.gap_off_warn'));
    const syncGap = () => { gapField.hidden = !gapBox.checked; gapOff.hidden = gapBox.checked; };
    gapBox.addEventListener('change', () => { syncGap(); changed(); });
    const create = el('button', { type: 'submit', class: 'btn primary' }, t('ds.create'));
    if (from) {
      const o = from.options || {};
      const asked = new Set(o.tasks || []);
      if (asked.size) st.tasks = new Set(tasks.filter((x) => asked.has(x.id)).map((x) => x.id));
      st.bg = !!o.background && !cls;
      bgBox.checked = st.bg;
      seed.value = String(o.seed != null ? o.seed : 42);
      videosSel.value = o.videos || 'auto';
      groupSel.value = GROUP_MODES.includes(o.group_by) ? o.group_by : 'none';
      balanceBox.checked = !!o.balance_map;
      const gapSeconds = o.gap_seconds != null ? Number(o.gap_seconds) : 0.5;
      gapBox.checked = gapSeconds > 0;
      gapInput.value = num(gapSeconds > 0 ? gapSeconds : 0.5);
      const sp = o.split || {};
      if (o.kfold) {
        st.mode = 'kfold';
        kInput.value = String(o.kfold);
        ktestInput.value = String(sp.test != null ? sp.test : 10);
      } else {
        [train.value, val.value, test.value] = [sp.train, sp.val, sp.test].map((x, i) => String(x != null ? x : [70, 20, 10][i]));
      }
    }
    /* a version whose training or validation part is empty is created only on an explicit "create anyway" */
    const syncCreate = () => { create.disabled = st.blocked && !allowBox.checked; };

    // tasks
    const taskBoxes = tasks.map((x) => {
      const box = el('input', { type: 'checkbox', id: `ds-task-${x.id}`, checked: st.tasks.has(x.id), onchange: (e) => { if (e.target.checked) st.tasks.add(x.id); else st.tasks.delete(x.id); changed(); } });
      return el('li', null, el('label', { for: box.id, class: 'ds-check' }, box, el('span', { class: 'ds-check-name' }, x.name), el('span', { class: 'muted' }, tn('tasks.meta_images', x.active))));
    });

    // ratios
    const ratioBar = el('div', { class: 'ds-bar', 'aria-hidden': 'true' });
    const sumText = el('p', { class: 'ds-sum', role: 'status' });
    /* the three shares stay linked, so changing one moves the others: say what moved, and that there is no test part (#1093) */
    const adjustNote = el('p', { class: 'hint ds-adjust', role: 'status', hidden: true });
    const modeBox = el('div', { class: 'ds-ratios' });
    const raw = (inp) => wholeNumber(inp.value);   // as typed: a negative or a too big value stays visible
    const int = (inp) => { const n = raw(inp); return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : NaN; };
    const validPct = (inp) => Number.isFinite(raw(inp)) && raw(inp) >= 0 && raw(inp) <= 100;
    const field = (label, input) => el('div', { class: 'field ds-num' }, el('label', { for: input.id }, label), input);
    /* the video options, shown once a preview says the chosen tasks have videos (#636) */
    const videoOpts = el('div', { class: 'ds-video-opts', hidden: true },
      field(t('ds.videos'), videosSel), el('p', { class: 'muted ds-help' }, t('ds.videos_help')),
      el('div', { class: 'field ds-switch' }, el('label', { for: 'ds-gap-on', class: 'ds-check' }, gapBox, el('span', null, t('ds.gap_switch')))),
      gapField, gapOff);

    function drawRatios() {
      const parts = st.mode === 'split'
        ? [['train', int(train)], ['val', int(val)], ['test', int(test)]]
        : [['fold-0', 100 - (int(ktestInput) || 0)], ['test', int(ktestInput) || 0]];
      fill(ratioBar, ...parts.map(([cl, n]) => el('span', { class: `ds-seg ds-${cl}`, style: `flex-grow:${Number.isFinite(n) ? n : 0}` })));
      if (st.mode === 'split') {
        const sum = [train, val, test].reduce((a, i) => a + (raw(i) || 0), 0);
        sumText.className = `ds-sum ${sum === 100 && [train, val, test].every(validPct) ? 'ok' : 'bad'}`;
        sumText.textContent = t('ds.sum', { n: sum });
      } else {
        const k = kValid() ? wholeNumber(kInput.value) : NaN;   // no green sum line while K is not allowed
        sumText.className = `ds-sum ${Number.isFinite(k) ? 'ok' : 'bad'}`;
        sumText.textContent = kfoldSumText(k, 100 - (int(ktestInput) || 0), int(ktestInput) || 0);
      }
    }
    function drawMode() {
      fill(modeBox,
        st.mode === 'split'
          ? el('div', { class: 'ds-nums' }, field(t('ds.pct_train'), train), field(t('ds.pct_val'), val), field(t('ds.pct_test'), test))
          : el('div', { class: 'ds-nums' }, field(t('ds.k'), kInput), field(t('ds.pct_test'), ktestInput)),
        st.mode === 'split' && !kOff() ? null : kHelp,
        ratioBar, sumText, adjustNote);
      drawRatios();
    }
    /* the three percentages stay linked: changing one adjusts the next so the sum is 100; the note says what moved */
    function linkShares(apply) {
      const before = [int(val), int(test)];
      apply();
      const after = [int(val), int(test)];
      const moved = before[0] !== after[0] || before[1] !== after[1];
      adjustNote.textContent = [
        moved ? t('ds.adjusted', { val: after[0], test: after[1] }) : '',
        after[1] === 0 ? t('ds.no_test') : '',
      ].filter(Boolean).join(' ');
      adjustNote.hidden = !adjustNote.textContent;
    }
    train.addEventListener('input', () => {
      const a = int(train);
      if (Number.isNaN(a)) return;
      linkShares(() => {
        const v = Math.min(int(val) || 0, 100 - a);
        val.value = String(v);
        test.value = String(100 - a - v);
      });
    });
    val.addEventListener('input', () => {
      const v = int(val);
      if (Number.isNaN(v)) return;
      linkShares(() => {
        const m = Math.min(v, 100 - (int(train) || 0));
        if (m !== v) val.value = String(m);
        test.value = String(100 - (int(train) || 0) - m);
      });
    });
    test.addEventListener('input', () => {
      const x = int(test);
      if (Number.isNaN(x)) return;
      linkShares(() => {
        const m = Math.min(x, 100 - (int(train) || 0));
        if (m !== x) test.value = String(m);
        val.value = String(100 - (int(train) || 0) - m);
      });
    });

    /* the request body, or the reason it cannot be sent */
    function options() {
      if (!st.tasks.size) return { error: t('ds.err_tasks') };
      const sd = wholeNumber(seed.value);
      if (!(sd >= 0 && sd <= MAX_SEED)) return { error: t('ds.err_seed', { max: num(MAX_SEED) }) };
      const gap = gapBox.checked ? parseFloat(String(gapInput.value).replace(',', '.')) : 0;
      const badGap = !(gap >= 0 && gap <= 3600) || (gapBox.checked && gap === 0);
      if (badGap) gapInput.setAttribute('aria-invalid', 'true'); else gapInput.removeAttribute('aria-invalid');
      if (badGap) return { error: t('ds.err_gap') };
      const body = { tasks: [...st.tasks], background: cls ? false : st.bg, seed: sd, videos: videosSel.value, gap_seconds: gap, group_by: groupSel.value, balance_map: balanceBox.checked };
      if (st.mode === 'split') {
        const s = { train: raw(train), val: raw(val), test: raw(test) };
        const bad = ['train', 'val', 'test'].find((k) => !validPct({ train, val, test }[k]));
        if (bad) return { error: t('ds.err_pct_range', { part: partName(bad) }) };
        if (s.train < 1) return { error: t('ds.err_train_min') };
        if (s.train + s.val + s.test !== 100) return { error: t('ds.err_sum_is', { n: s.train + s.val + s.test }) };
        body.split = s;
        body.kfold = null;
      } else {
        const k = wholeNumber(kInput.value);
        const tp = int(ktestInput);
        if (st.maxK != null && st.maxK < 2) return { error: t('ds.k_none') };
        if (st.maxK != null && k > st.maxK) return { error: t('ds.err_k_max', { max: num(st.maxK) }) };
        if (!(k >= 2 && k <= 10)) return { error: t('ds.err_k') };
        if (!validPct(ktestInput) || tp > 90) return { error: t('ds.err_test_range') };
        body.split = { train: 100 - tp, val: 0, test: tp };
        body.kfold = k;
      }
      return { body };
    }

    // ---- live preview
    const previewBox = el('div', { class: 'ds-preview', 'aria-live': 'polite' });
    const showMsg = (text, cl = 'muted') => fill(previewBox, el('p', { class: cl, role: cl === 'ds-error' ? 'alert' : null }, text));

    /* the most folds the images allow (from the preview): limits K in the field and says why; a K above it is
       brought down to it (true then, so the caller asks the preview again) */
    function limitK(maxK) {
      st.maxK = Number.isFinite(maxK) ? maxK : null;
      if (st.maxK == null) return false;
      const cap = Math.max(2, kLimit());
      kInput.max = String(cap);
      kHelp.textContent = st.maxK < 2 ? t('ds.k_none') : t('ds.k_max', { max: num(st.maxK) });
      kfoldRadio.disabled = kOff();
      if (!(wholeNumber(kInput.value) > cap)) return false;
      kInput.value = String(cap);
      return true;
    }

    function renderPreview(d) {
      const sizes = normSizes(d);
      const items = partItems(sizes, d.options);
      if (limitK(d.max_kfold) && st.mode === 'kfold') { changed(); return; }   // the preview again, with the K allowed
      const realSum = realSumText(sizes, st.mode === 'split' ? [int(train), int(val), int(test)] : [int(ktestInput)]);
      if (realSum) { sumText.className = 'ds-sum warn'; sumText.textContent = realSum; }   // the real shares, not the asked ones, under the fields
      videoOpts.hidden = !(Array.isArray(d.videos) && d.videos.length);
      noMap(!(d.map_groups > 0));
      const blocked = (d.empty_parts || []).filter((p) => p === 'train' || p === 'val');
      st.blocked = blocked.length > 0;
      const reason = trainBlockReason(sizes);
      const emptyNote = blocked.length
        ? el('li', { class: 'report-line ds-warn ds-blocked', role: 'alert' }, icon('warning'),
          el('div', null,
            el('p', null, t('ds.empty_blocked', { parts: blocked.map((p) => lower(partName(p))).join(t('ds.and')) })),
            el('label', { for: allowBox.id, class: 'ds-check' }, allowBox, el('span', null, t('ds.allow_empty')))))
        : reason ? el('li', { class: 'report-line ds-warn ds-blocked' }, icon('warning'), reason) : null;
      const total = totalOf(items);
      const stats = d.stats || {};
      const per = items.map((x) => statFor(stats, x));
      const bgTotal = per.reduce((a, s) => a + (Number(s.background) || 0), 0);
      const names = [];
      per.forEach((s) => Object.keys(s.objects || {}).forEach((c) => { if (!names.includes(c)) names.push(c); }));
      const head = el('tr', null, el('th', { scope: 'col' }, ''), ...items.map((x) => el('th', { scope: 'col' }, x.label)));
      const row = (label, cells, cl = '') => el('tr', { class: cl }, el('th', { scope: 'row' }, label), ...cells.map((c) => el('td', null, num(c))));
      /* a class row: the count, the share of the class in each part, and a marked 0 in a part that has images */
      const classRow = (c, cells, zero) => {
        const sum = cells.reduce((a, n) => a + n, 0);
        return el('tr', { class: zero ? 'ds-rare' : '' }, el('th', { scope: 'row' }, c),
          ...cells.map((n, i) => (n === 0 && items[i].n > 0
            ? el('td', { class: 'ds-zero', title: t('ds.zero_help', { class: c, part: items[i].label }) }, icon('warning', 12), el('strong', null, '0'), el('span', { class: 'sr-only' }, ` ${t('ds.zero_sr')}`))
            : el('td', { title: sum ? t('ds.class_share', { pct: pctOf(n, sum) }) : null }, num(n), el('small', { class: 'ds-share' }, sum ? `${pctOf(n, sum)}%` : '')))));
      };
      /* the rarest classes first (those missing from a part before the others): they are the ones at risk */
      const ranked = names.map((c) => {
        const cells = per.map((s) => (s.objects || {})[c] || 0);
        const zero = cells.some((n, i) => n === 0 && items[i].n > 0);
        return { c, cells, zero, sum: cells.reduce((a, n) => a + n, 0) };
      }).sort((a, b) => (Number(b.zero) - Number(a.zero)) || (a.sum - b.sum) || a.c.localeCompare(b.c));
      const classList = ranked.map((r) => r.c);
      const classRows = ranked.map((r) => classRow(r.c, r.cells, r.zero));
      const SHOWN = 8;
      let all = false;
      const body = el('tbody');
      const balanceBox = el('div', { class: 'ds-balance' });
      const more = el('button', { type: 'button', class: 'btn small', 'aria-expanded': 'false', onclick: () => { all = !all; paint(); } });
      function paint() {
        fill(body,
          row(bgTotal > 0 ? t('ds.images_with_bg') : t('ds.images'), items.map((x, i) => (per[i].images != null ? per[i].images : x.n)), 'strong'),
          bgTotal > 0 ? row(t('ds.background'), per.map((s) => s.background || 0)) : null,
          classRows.length ? el('tr', { class: 'sub' }, el('th', { scope: 'colgroup', colspan: String(items.length + 1) }, cls ? t('ds.images_per_class') : t('ds.objects_per_class'))) : null,
          ...(all ? classRows : classRows.slice(0, SHOWN)));
        const shown = (all ? classRows : classRows.slice(0, SHOWN)).length;
        const chart = partBalance(items, per, classList.slice(0, shown));
        fill(balanceBox, chart ? el('h4', { class: 'section-title' }, t('dist.balance_title')) : null, chart ? el('p', { class: 'muted ds-help' }, t('dist.balance_help')) : null, chart);
        more.hidden = classRows.length <= SHOWN;
        more.textContent = all ? t('ds.show_less') : t('ds.show_all', { n: num(classRows.length) });
        more.setAttribute('aria-expanded', String(all));
      }
      paint();
      const warns = cleanWarnings(d.warnings, items).filter((w) => !(w.code === 'part_empty' && blocked.includes(w.part)))  // said above, with the choice
        .filter((w) => w.code !== 'video_parts_shared' && w.code !== 'split_leaks')   // said by the leak report
        .map((w) => el('li', { class: 'report-line ds-warn' }, icon('warning'), warnText(w, items)));
      const infos = videoInfos(d.warnings).map((w) => el('li', { class: 'report-line ds-info' }, icon('info'), videoText(w, d.videos)));
      fill(previewBox,
        el('h3', { class: 'section-title' }, t('ds.preview'), el('span', { class: 'muted' }, ` · ${tn('status.images_active', total)}`)),
        partsBar(items, barLabel(items)),
        legend(items),
        el('div', { class: 'ds-table-wrap' }, el('table', { class: 'ds-table' }, el('thead', null, head), body)),
        more,
        balanceBox,
        sharedAlert(sharedVideos(d.warnings)),
        leakPanel(d.leaks, projectId),
        warns.length || emptyNote ? el('ul', { class: 'ds-warns', 'aria-label': t('ds.warnings') }, emptyNote, ...warns) : el('p', { class: 'report-line ds-ok' }, icon('check'), t('ds.no_warnings')),
        infos.length ? el('ul', { class: 'ds-warns ds-infos' }, ...infos) : null);
    }

    async function runPreview() {
      const opts = options();
      if (opts.error) return;
      const mine = ++token;
      try {
        const d = await api('POST', `/projects/${projectId}/datasets/preview`, { json: opts.body });
        if (mine !== token) return;
        renderPreview(d);
        syncCreate();
      } catch (err) {
        if (mine !== token) return;
        create.disabled = true;  // a version the server refuses to preview cannot be created
        if (err.code === 'kfold_too_few_groups' && limitK(err.params.groups)) { changed(); return; }  // that many groups is the most folds
        if (err.code === 'split_no_map') noMap(true);
        showMsg(err.message || String(err), 'ds-error');
      }
    }
    function changed() {
      drawRatios();
      clearTimeout(timer);
      token += 1;
      allowBox.checked = false;  // a new choice of proportions needs a new "create anyway"
      st.blocked = false;
      const opts = options();
      create.disabled = true;   // off while the preview is worked out (the answer turns it on, see syncCreate)
      if (opts.error) { showMsg(opts.error, 'ds-error'); return; }
      showMsg(t('ds.previewing'));
      timer = setTimeout(runPreview, 400);
    }

    /* without a similarity map its groups cannot be used: the options say so instead of failing */
    function noMap(missing) {
      st.noMap = missing;
      groupSel.querySelector('option[value="cluster"]').disabled = missing;
      mapNote.hidden = !missing;
      syncGroup();
    }
    groupSel.addEventListener('change', () => { syncGroup(); changed(); });
    balanceBox.addEventListener('change', changed);

    let kfoldRadio = null;
    const modeOpt = (mode, label) => {
      const input = el('input', { type: 'radio', name: 'ds-mode', id: `ds-mode-${mode}`, value: mode, class: 'sr-only', checked: st.mode === mode, onchange: () => { st.mode = mode; drawMode(); changed(); } });
      if (mode === 'kfold') kfoldRadio = input;
      return el('label', { for: input.id, class: 'seg-opt' }, input, label);
    };
    const bgRow = cls ? null : el('div', { class: 'field ds-switch' },
      el('label', { for: 'ds-bg', class: 'ds-check' }, bgBox, el('span', null, t('ds.background_switch'))),
      el('p', { class: 'muted ds-help' }, t('ds.background_help')));
    bgBox.addEventListener('change', () => { st.bg = bgBox.checked; changed(); });

    const form = el('form', { class: 'dialog-body form ds-form', method: 'dialog', novalidate: true },
      el('h2', null, t('ds.new_title')),
      el('div', { class: 'ds-form-grid' },
        el('div', { class: 'ds-opts' },
          el('fieldset', { class: 'field' }, el('legend', null, t('ds.tasks')), el('ul', { class: 'ds-tasks' }, ...taskBoxes)),
          el('fieldset', { class: 'field' }, el('legend', null, t('ds.split')),
            el('div', { class: 'seg', role: 'radiogroup', 'aria-label': t('ds.split') }, modeOpt('split', t('ds.mode_split')), modeOpt('kfold', t('ds.mode_kfold'))),
            modeBox),
          el('fieldset', { class: 'field ds-group' }, el('legend', null, t('ds.group_by')),
            field(t('ds.group_label'), groupSel), el('p', { class: 'muted ds-help', id: 'ds-group-help' }, t('ds.group_help')),
            el('div', { class: 'field ds-switch' }, el('label', { for: 'ds-balance-map', class: 'ds-check' }, balanceBox, el('span', null, t('ds.balance_map'))),
              el('p', { class: 'muted ds-help' }, t('ds.balance_map_help')), mapNote)),
          bgRow,
          el('details', { class: 'ds-adv field' }, el('summary', null, t('ds.advanced')),
            field(t('ds.seed'), seed), el('p', { class: 'muted ds-help' }, t('ds.seed_help')),
            videoOpts),
          el('div', { class: 'field' }, el('label', { for: 'ds-note' }, `${t('ds.note')} `, el('span', { class: 'muted' }, `(${t('step.optional')})`)), note)),
        el('aside', { class: 'ds-side', 'aria-label': t('ds.preview') }, previewBox)),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')), create));
    const dlg = el('dialog', { class: 'dialog wide ds-dialog', 'aria-label': t('ds.new_title') }, form);
    [seed, kInput, ktestInput, train, val, test, gapInput].forEach((i) => i.addEventListener('input', changed));
    videosSel.addEventListener('change', changed);
    /* the most folds depends on the test share: an older preview's limit must not clamp the new K (#636) */
    ktestInput.addEventListener('input', () => { st.maxK = null; kInput.max = '10'; });
    kInput.addEventListener('change', () => {
      const k = wholeNumber(kInput.value);
      if (st.maxK >= 2 && k > st.maxK) { kInput.value = String(st.maxK); changed(); }
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const opts = options();
      if (opts.error) return;
      create.disabled = true;
      try {
        /** @type {Record<string, any>} */
        const body = { ...opts.body, note: note.value.trim() };
        if (st.blocked && allowBox.checked) body.allow_empty = true;
        const v = await api('POST', `/projects/${projectId}/datasets`, { json: body });
        dlg.close();
        toast(t('ds.created', { n: v.version }), 'success', 4000);
        await load();
      } catch (err) {
        create.disabled = false;
        toastError(err);
      }
    });
    dlg.addEventListener('close', () => { clearTimeout(timer); token += 1; dlg.remove(); returnFocus(trigger, opener, node.querySelector('.ds-empty-actions .btn')); });
    drawMode();
    syncGap();
    syncGroup();
    document.body.appendChild(dlg);
    openModal(dlg);
    changed();
    const first = dlg.querySelector('input');
    if (first) first.focus();
  }

  const newBtn = el('button', { type: 'button', class: 'btn primary', id: 'ds-new', onclick: once(() => openNew(newBtn)) }, icon('plus', 16), t('ds.new'));
  add(node,
    el('div', { class: 'ds-head' },
      el('div', null, el('h2', { id: 'h-datasets' }, t('step.datasets')), el('p', { class: 'muted' }, t('ds.intro'))),
      newBtn),
    listBox);

  panel.mount = load;
  panel.refresh = load;
  panel.show = draw;   // coming back after a run started: the primary moves from the newest version to "New version"
  /** Number of versions for the step's status line, before the panel is opened. */
  panel.count = async () => {
    try {
      ctx.versions = (await api('GET', `/projects/${projectId}/datasets`)).versions || [];
      ctx.datasetCount = ctx.versions.length;
      renderStepper();
    } catch (err) { /* the status stays "no versions" */ }
  };
  return panel;
}
