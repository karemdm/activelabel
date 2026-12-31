import test from 'node:test';
import assert from 'node:assert/strict';
import { DIST, KEPT, LABELS, LEAKS, LOW, PANEL_TILES, SEARCH, SIMILAR, chipEnabled, contradictoryLimits, keepReason, limitMarkers, nextChip, panelChips, problemChips, leaksChip, zeroLimitsLast, HIST_LIMITS } from '../../../../src/activelabel/web/static/js/cv/curation/curation_tiles.js';

test('#340: limits that contradict each other are found', () => {
  assert.deepEqual(contradictoryLimits({ dark: 200, bright: 10, blur_floor: 1, blur_ceiling: 5 }), ['dark', 'bright']);
  assert.deepEqual(contradictoryLimits({ dark: 20, bright: 100, blur_floor: 500, blur_ceiling: 5 }), ['blur_floor', 'blur_ceiling']);
  assert.equal(contradictoryLimits({ dark: 40, bright: 40, blur_floor: 5, blur_ceiling: 5 }), null);
  assert.equal(contradictoryLimits({}), null);
});

test('#340: a limit is a line on the histogram of its metric, only when it falls inside the chart', () => {
  const th = { dark: 40, bright: 215, low_contrast: 20, blur_floor: 10, blur_ceiling: 150, blur_relative: 0.3 };
  const edges = [0, 100, 200, 250];
  assert.deepEqual(limitMarkers('brightness', edges, th), [{ key: 'dark', at: 0.16 }, { key: 'bright', at: 0.86 }]);
  assert.deepEqual(limitMarkers('contrast', [0, 10], th), []);        // 20 is beyond the chart
  assert.deepEqual(limitMarkers('sharpness', [0, 200], th).map((m) => m.key), ['blur_floor', 'blur_ceiling']);  // blur_relative is no value of the chart
  assert.deepEqual(limitMarkers('brightness', [], th), []);
  assert.deepEqual(limitMarkers('size', edges, th), []);
  assert.deepEqual(Object.keys(HIST_LIMITS), ['brightness', 'contrast', 'sharpness', 'short_side', 'aspect', 'phash', 'embedding']);
  assert.deepEqual(limitMarkers('aspect', [1, 5], { max_aspect: 3 }), [{ key: 'max_aspect', at: 0.5 }], '#4124: every limit marks its chart');
  assert.deepEqual(limitMarkers('phash', [-0.5, 10.5], { phash_distance: 6 }).map((m) => m.key), ['phash_distance']);
});

test('#340: the arrow keys move between the filters like a radio group', () => {
  const keys = ['', 'dark', 'blurry'];
  assert.equal(nextChip(keys, '', 'ArrowRight'), 'dark');
  assert.equal(nextChip(keys, 'blurry', 'ArrowDown'), '');          // wraps around
  assert.equal(nextChip(keys, '', 'ArrowLeft'), 'blurry');
  assert.equal(nextChip(keys, 'dark', 'ArrowUp'), '');
  assert.equal(nextChip(keys, 'dark', 'Home'), '');
  assert.equal(nextChip(keys, '', 'End'), 'blurry');
  assert.equal(nextChip(keys, 'dark', 'Enter'), null);
  assert.equal(nextChip([], '', 'ArrowRight'), null);
});

test('#2275: one row of chips filters by problem: the core checks always, the others when an image has them', () => {
  const summary = {
    totals: { active: 10 }, issues: { near_duplicate: 4, blurry: 1, dark: 2, bright: 0, small: 10, file_missing: 0 },
    counts: { exact_duplicates: 1, suspicious_annotations: 3, low_uniqueness: 5 },
  };
  const chips = problemChips(summary, '');
  assert.deepEqual(chips.map((x) => x.key), ['exact_duplicate', 'near_duplicate', 'blurry', 'dark', 'bright', 'low_contrast', 'small', LOW]);
  assert.deepEqual(chips.map((x) => x.count), [1, 4, 1, 2, 0, 0, 10, 5]);
  assert.deepEqual(chips.filter((x) => x.info).map((x) => x.key), ['small']);
  assert.deepEqual(chips.filter((x) => x.panel).map((x) => x.key), [LOW], 'the low uniqueness opens its panel (#3973)');
  /* no uniqueness computed: its tile stays, without a number, for its panel computes it; a filter chosen with no image keeps its chip */
  const fewer = problemChips({ ...summary, counts: { exact_duplicates: 0, low_uniqueness: null } }, 'file_missing');
  assert.deepEqual(fewer.map((x) => x.key), ['exact_duplicate', 'near_duplicate', 'blurry', 'dark', 'bright', 'low_contrast', 'file_missing', 'small', LOW]);
  assert.equal(fewer.at(-1).count, null);
  assert.equal(problemChips(null, '').length, 7);
  const limited = problemChips({ issues: {}, thresholds: { min_side: 64 } }, '');   // #4124: once analyzed, the checks with limits always open
  assert.deepEqual(limited.filter((c) => c.panel).map((c) => c.key), ['near_duplicate', 'blurry', 'dark', 'bright', 'low_contrast', 'small', 'odd_aspect', LOW]);
  assert.ok(limited.every((c) => c.key === 'exact_duplicate' || chipEnabled(c, false)), 'only the copies stay disabled at 0');
  assert.equal(problemChips(summary, SIMILAR).some((x) => x.key === SIMILAR), false, 'a panel tile is no old address');
  /* an old address with two problems at once still has its pressed chip */
  assert.deepEqual(problemChips(summary, 'dark,bright').at(-1), { key: 'dark,bright', count: 0, info: false });
});

test('#4221: a check with limits that found no image goes to the end of the row, the others keep their place', () => {
  const chips = problemChips({ issues: { near_duplicate: 2, small: 0 }, counts: { exact_duplicates: 0, low_uniqueness: 3 }, thresholds: { min_side: 64 } }, '');
  const { first, last } = zeroLimitsLast(chips);
  assert.deepEqual(first.map((c) => c.key), ['exact_duplicate', 'near_duplicate', LOW]);
  assert.deepEqual(last.map((c) => c.key), ['blurry', 'dark', 'bright', 'low_contrast', 'small', 'odd_aspect']);
  assert.deepEqual(zeroLimitsLast(problemChips(null, '')).last, [], 'before the analysis nothing moves');
});

test('#865: the reason a duplicate is kept reads in the language of the page', () => {
  const summary = { keep_reasons: { area: { pt: 'maior área', en: 'larger area' } } };
  assert.equal(keepReason(summary, 'area', 'pt-BR'), 'maior área');
  assert.equal(keepReason(summary, 'area', 'fr'), 'larger area');
  assert.equal(keepReason(summary, 'manual', 'en'), 'manual');
});

test('#3973: the tiles of the panels (text search, similar images, possible mislabels, distribution) always open', () => {
  const chips = panelChips({ similar: 2, labels: undefined });
  assert.deepEqual(chips.map((x) => x.key), PANEL_TILES.filter((k) => k !== LEAKS));
  assert.deepEqual(PANEL_TILES, [LEAKS, SEARCH, SIMILAR, LABELS, DIST]);
  assert.equal(chips[1].count, 2);
  assert.ok(chips.every((x) => x.panel && chipEnabled({ ...x, count: 0 }, false)));
  assert.deepEqual(chips.filter((x) => x.info).map((x) => x.key), [DIST]);
});

test('#2249: a chip without images is disabled, unless it is the one chosen', () => {
  assert.equal(chipEnabled({ count: 0 }, false), false);
  assert.equal(chipEnabled({ count: 0 }, true), true);
  assert.equal(chipEnabled({ count: 3 }, false), true);
});

test('#2939: "Kept" is the last chip while an image is kept, and stays while it is the filter chosen', () => {
  const summary = { issues: { blurry: 1 }, counts: {}, kept: 3 };
  assert.deepEqual(problemChips(summary, '').at(-1), { key: KEPT, count: 3, info: false });
  assert.equal(problemChips({ ...summary, kept: 0 }, '').some((c) => c.key === KEPT), false);
  assert.deepEqual(problemChips({ ...summary, kept: 0 }, KEPT).at(-1), { key: KEPT, count: 0, info: false });
});

test('#3230: an old address has its pressed chip after Kept too, and Kept is not drawn twice', () => {
  const summary = { issues: { dark: 2 }, counts: {}, kept: 3 };
  const chips = problemChips(summary, 'dark,bright');
  assert.deepEqual(chips.slice(-2).map((x) => x.key), [KEPT, 'dark,bright']);
  assert.equal(problemChips(summary, KEPT).filter((x) => x.key === KEPT).length, 1);
  assert.equal(problemChips({ ...summary, kept: 0 }, KEPT).filter((x) => x.key === KEPT).length, 1);
});

test('#4117: the Leaks tile opens its panel even before it is counted', () => {
  assert.deepEqual(leaksChip(null), { key: LEAKS, count: null, info: false, panel: true });
  assert.ok(chipEnabled(leaksChip(0), false));
});
