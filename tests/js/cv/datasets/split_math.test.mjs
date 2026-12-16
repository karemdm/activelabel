import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { GROUP_MODES, driftReason, staleCount, sharesOf, sharesRounded, wholeNumber, kfoldSumText, realSplitText, realSumText, MAX_SEED, MAX_NOTE } = await import('../../../../src/activelabel/web/static/js/cv/datasets/split_math.js');

test('staleCount adds the images changed, added and removed since the version was made', () => {
  assert.equal(staleCount({}), 0);
  assert.equal(staleCount({ stale: { changed_images: 2, added: 1, removed: 3 } }), 6);
  assert.equal(staleCount({ stale: { changed_images: 0, added: 0, removed: 0, excluded: 2, restored: 1 } }), 3);   // #636
});

test('the shares of the parts are whole percentages that add up to 100 (#636)', () => {
  assert.deepEqual(sharesOf([1, 0, 99]), [1, 0, 99]);
  assert.deepEqual(sharesOf([2, 1, 0]), [67, 33, 0]);
  const five = sharesOf([18, 18, 18, 18, 18, 10]);
  assert.equal(five.reduce((a, n) => a + n, 0), 100);
  assert.deepEqual(sharesOf([0, 0]), [0, 0]);
  const folds = sharesOf([2, 2, 2, 2, 2, 110]);
  assert.equal(new Set(folds.slice(0, 5)).size, 1, 'equal parts show the same percentage');
  /* #1050: 4, 1 and 1 images of 6 showed 67/17/17 (101 %) */
  assert.deepEqual(sharesOf([4, 1, 1]), [66, 17, 17]);
  assert.equal(sharesRounded([4, 1, 1]), false, 'a sum of 100 is not said to be rounded');
  assert.equal(sharesRounded([2, 2, 2, 2, 2, 110]), true, 'a sum short of 100 is said to be rounded');
  assert.equal(sharesRounded([0, 0]), false);
  assert.equal(realSplitText({ sizes: { train: 4, val: 1, test: 1 } }), '66/17/17 %');
  assert.ok(realSplitText({ sizes: { train: 1, val: 1, test: 1 } }).startsWith('33/33/33 % · '), 'the rounded note follows the shares');
  for (const counts of [[4, 1, 1], [5, 3, 2], [7, 1, 1, 1], [2, 2, 2, 2, 2, 110]]) {
    assert.ok(sharesOf(counts).reduce((a, n) => a + n, 0) <= 100, `never above 100 for ${counts}`);
  }
});

test('wholeNumber refuses decimals instead of cutting them (#544)', () => {
  assert.equal(wholeNumber('70'), 70);
  assert.equal(wholeNumber(' -3 '), -3);
  for (const bad of ['70.5', '1.7', '1e2', '', 'abc', '0x10']) assert.ok(Number.isNaN(wholeNumber(bad)), bad);
});

test('the seed and note limits match the server', () => {
  assert.equal(MAX_SEED, 2 ** 32 - 1);
  assert.equal(MAX_NOTE, 1000);
});

test('the K-fold sum line uses the singular for one fold and has a text without K (#544)', () => {
  setMessages({
    'ds.kfold_sum_one': '{n} fold shares {train}% · test {test}%',
    'ds.kfold_sum_other': '{n} folds share {train}% · test {test}%',
    'ds.kfold_sum_nok': 'Folds share {train}% · test {test}%',
  }, 'en');
  assert.equal(kfoldSumText(1, 90, 10), '1 fold shares 90% · test 10%');
  assert.equal(kfoldSumText(5, 90, 10), '5 folds share 90% · test 10%');
  assert.equal(kfoldSumText(NaN, 90, 10), 'Folds share 90% · test 10%');
});

test('realSplitText shows the shares a version really got, not for K-fold (#544)', () => {
  assert.equal(realSplitText({ sizes: { train: 36, val: 17, test: 7 } }), '60/28/12 %');
  assert.equal(realSplitText({ sizes: { test: 7, folds: [10, 10] } }), '');
  assert.equal(realSplitText({}), '');
});

test('driftReason names the cause of a drift in the real split, nothing for a video (#609)', () => {
  assert.equal(driftReason('video'), '');
  for (const cause of ['duplicates', 'task', 'cluster', 'folder', 'csv']) assert.equal(driftReason(cause), `_${cause}`);
  for (const cause of ['other', undefined, null, '']) assert.equal(driftReason(cause), '_generic');
});

test('GROUP_MODES are none, task, cluster, folder and csv (#609, #976)', () => {
  assert.deepEqual(GROUP_MODES, ['none', 'task', 'cluster', 'folder', 'csv']);
});

test('#1092: the line under the fields gives the real shares when the split moved from what was asked', () => {
  setMessages({ 'ds.sum_real_split': 'Asked {asked}%: got {real}%.', 'ds.sum_real_kfold': 'Test asked {asked}%: got {real}%.' }, 'en');
  assert.equal(realSumText({ train: 62, val: 29, test: 9 }, [70, 20, 10]), 'Asked 70/20/10%: got 62/29/9%.');
  assert.equal(realSumText({ train: 70, val: 20, test: 10 }, [70, 20, 10]), '', 'what was asked: nothing to add');
  assert.equal(realSumText({ train: 69, val: 20, test: 11 }, [70, 20, 10]), '', 'within two points');
  assert.equal(realSumText({ folds: [13, 12, 15], test: 16 }, [10]), 'Test asked 10%: got 29%.');
  assert.equal(realSumText({ folds: [18, 18, 19], test: 1 }, [2]), '');
  assert.equal(realSumText({ train: 0, val: 0, test: 0 }, [70, 20, 10]), '', 'no images: nothing to say');
});
