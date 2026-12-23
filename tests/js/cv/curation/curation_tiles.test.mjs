import test from 'node:test';
import assert from 'node:assert/strict';
import { chipIsOff, contradictoryLimits, issueTiles, keepReason, limitMarkers, nextChip, tileEnabled, tileOfIssue, HIST_LIMITS } from '../../../../src/activelabel/web/static/js/cv/curation/curation_tiles.js';

test('#340: a filter with no images is off, except "all" and the one already chosen', () => {
  assert.equal(chipIsOff('dark', 0, ''), true);
  assert.equal(chipIsOff('dark', undefined, ''), true);
  assert.equal(chipIsOff('dark', 3, ''), false);
  assert.equal(chipIsOff('', 0, ''), false);
  assert.equal(chipIsOff('dark', 0, 'dark'), false);   // the person can still see and leave it
});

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
  assert.deepEqual(Object.keys(HIST_LIMITS), ['brightness', 'contrast', 'sharpness']);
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

test('#865: six tiles count the problems of the analysis and their share of the images', () => {
  const summary = {
    totals: { active: 10 }, issues: { near_duplicate: 4, blurry: 1, dark: 2, bright: 1 },
    counts: { exact_duplicates: 1, suspicious_annotations: 3, low_uniqueness: 5 },
  };
  const tiles = issueTiles(summary);
  assert.deepEqual(tiles.map((x) => x.key), ['exact_duplicates', 'near_duplicate', 'blurry', 'dark_bright', 'suspicious_annotations', 'low_uniqueness']);
  assert.deepEqual(tiles.map((x) => [x.count, x.share]), [[1, 0.1], [4, 0.4], [1, 0.1], [3, 0.3], [3, 0.3], [5, 0.5]]);
  assert.deepEqual(tiles.map((x) => x.issue), ['exact_duplicate', 'near_duplicate', 'blurry', 'dark,bright', null, null]);
  assert.equal(tiles[4].tab, 'labelcheck');   // the label check opens its tab (#1735)
  assert.equal(tiles[5].uniqueness, true);
  /* no label check run and no uniqueness computed: those two tiles are left out */
  const fewer = issueTiles({ ...summary, counts: { exact_duplicates: 0, suspicious_annotations: null, low_uniqueness: null } });
  assert.deepEqual(fewer.map((x) => x.key), ['exact_duplicates', 'near_duplicate', 'blurry', 'dark_bright']);
  assert.equal(issueTiles(null)[0].share, 0);
});

test('#865: the reason a duplicate is kept reads in the language of the page', () => {
  const summary = { keep_reasons: { area: { pt: 'maior área', en: 'larger area' } } };
  assert.equal(keepReason(summary, 'area', 'pt-BR'), 'maior área');
  assert.equal(keepReason(summary, 'area', 'fr'), 'larger area');
  assert.equal(keepReason(summary, 'manual', 'en'), 'manual');
});

test('#2249: the filter of a tile is found with its count, and a tile without images that filters the grid is disabled', () => {
  const summary = { totals: { active: 60 }, issues: { dark: 2, bright: 1, blurry: 0 }, counts: { exact_duplicates: 0 } };
  assert.deepEqual(tileOfIssue(summary, 'dark,bright'), { key: 'dark_bright', count: 3 });
  assert.deepEqual(tileOfIssue(summary, 'exact_duplicate'), { key: 'exact_duplicates', count: 0 });
  assert.equal(tileOfIssue(summary, 'small'), null);
  assert.equal(tileEnabled({ tab: null, count: 0 }, false), false);
  assert.equal(tileEnabled({ tab: null, count: 0 }, true), true);    // pressed: pressing it again shows every image
  assert.equal(tileEnabled({ tab: null, count: 3 }, false), true);
  assert.equal(tileEnabled({ tab: 'labelcheck', count: 0 }, false), true);
});
