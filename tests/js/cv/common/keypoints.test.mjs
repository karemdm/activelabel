import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { keypointEditor, parseNames, pointSide, suggestPairs, usableRows } = await import('../../../../src/activelabel/web/static/js/cv/common/keypoints.js');

setMessages({
  'kp.title': 'Keypoints', 'kp.names': 'Point names', 'kp.names_hint': 'One per line', 'kp.names_ph': 'nose', 'kp.choose': 'Choose a point',
  'kp.point_a': '{title} {n} first', 'kp.point_b': '{title} {n} second', 'kp.remove': 'Remove {title} {n}', 'kp.remove_short': 'Remove',
  'kp.pairs_title': 'Pairs', 'kp.pairs_hint': 'Swap places', 'kp.pairs_undefined': 'Not defined yet', 'kp.pairs_none': 'No twins',
  'kp.suggest': 'Suggest', 'kp.suggested': 'Found {n}', 'kp.suggest_none': 'No sides in the names', 'kp.add_pair': 'Add pair',
  'kp.skeleton_title': 'Skeleton', 'kp.skeleton_hint': 'Lines', 'kp.add_line': 'Add line', 'kp.need_names': 'Name the points',
}, 'en');

const mount = (initial) => {
  const editor = keypointEditor(initial);
  document.body.replaceChildren(editor.node);
  return editor;
};
const type = (editor, text) => {
  const area = editor.node.querySelector('textarea');
  area.value = text;
  area.dispatchEvent(new window.Event('input'));
};
const choose = (select, value) => {
  select.value = String(value);
  select.dispatchEvent(new window.Event('change'));
};
const click = (selector) => document.querySelector(selector).click();
const PAIRS = '.kp-details .kp-block:first-child';
const LINES = '.kp-details .kp-block:last-child';

test('#315: names are typed one per line, trimmed, without empty lines', () => {
  assert.deepEqual(parseNames(' nose \r\n\r\nleft_eye\n  \nright eye'), ['nose', 'left_eye', 'right eye']);
  assert.deepEqual(parseNames(''), []);
  assert.deepEqual(parseNames(null), []);
});

test('#315: the pairs the names suggest are the same as the server finds', () => {
  assert.deepEqual(suggestPairs(['nose', 'left_eye', 'right_eye', 'left_ear', 'right_ear']), [[1, 2], [3, 4]]);
  assert.deepEqual(suggestPairs(['eye_L', 'eye_R', 'mouth']), [[0, 1]]);
  assert.deepEqual(suggestPairs(['nariz', 'olho_esquerdo', 'olho_direito', 'mão_esquerda', 'mão_direita']), [[1, 2], [3, 4]]);
  assert.deepEqual(suggestPairs(['esquerdo_pe', 'direito_pe']), [[0, 1]]);
  assert.deepEqual(suggestPairs(['L-wrist', 'R-wrist', 'l ankle', 'r ankle']), [[0, 1], [2, 3]]);
  assert.deepEqual(suggestPairs(['left_eye', 'right_nose', 'left_hand', 'a']), []);
  assert.deepEqual(suggestPairs([]), []);
});

test('#315: only complete rows of two different points of the list are kept', () => {
  assert.deepEqual(usableRows([[0, 1], [2, null], [1, 1], [0, 5], [2, 0]], 3), [[0, 1], [2, 0]]);
});

test('#315: a project without names shows the note and no pairs or lines; typing names shows them', () => {
  const editor = mount({ names: [], flip_pairs: null, skeleton: [] });
  assert.equal(document.querySelector('.kp-details').hidden, true);
  assert.deepEqual(editor.get(), { keypoint_names: [], keypoint_flip_pairs: null, keypoint_skeleton: [] });
  type(editor, 'nose\nleft_eye\nright_eye');
  assert.equal(document.querySelector('.kp-details').hidden, false);
  assert.deepEqual(editor.get().keypoint_names, ['nose', 'left_eye', 'right_eye']);
});

test('#315: not defined pairs are told, and are not the same as none', () => {
  const editor = mount({ names: ['a', 'b', 'c'], flip_pairs: null, skeleton: [] });
  assert.match(document.getElementById('e-kp-state').textContent, /Not defined yet/);
  assert.equal(editor.get().keypoint_flip_pairs, null);
  const none = document.getElementById('e-kp-none');
  none.checked = true;
  none.dispatchEvent(new window.Event('change'));
  assert.deepEqual(editor.get().keypoint_flip_pairs, []);
  assert.equal(document.getElementById('e-kp-state').hidden, true);
  none.checked = false;
  none.dispatchEvent(new window.Event('change'));
  assert.equal(editor.get().keypoint_flip_pairs, null);
  const defined = mount({ names: ['a', 'b', 'c'], flip_pairs: [], skeleton: [] });
  assert.equal(document.getElementById('e-kp-none').checked, true);
  assert.deepEqual(defined.get().keypoint_flip_pairs, []);
});

test('#315: a pair is added with its two selects, an incomplete one is not sent, and removing works', () => {
  const editor = mount({ names: ['a', 'b', 'c'], flip_pairs: null, skeleton: [] });
  click('#e-kp-pairs-add');
  const [first, second] = document.querySelectorAll(`${PAIRS} .kp-rows select`);
  assert.equal(first.options.length, 4);   // "Choose a point" and the three names
  assert.equal(editor.get().keypoint_flip_pairs, null);   // nothing chosen yet
  choose(first, 1);
  assert.equal(editor.get().keypoint_flip_pairs, null);   // one point only
  choose(second, 2);
  assert.deepEqual(editor.get().keypoint_flip_pairs, [[1, 2]]);
  assert.equal(document.getElementById('e-kp-state').hidden, true);
  document.querySelector(`${PAIRS} .kp-row button`).click();
  assert.equal(editor.get().keypoint_flip_pairs, null);
});

test('#315: the suggestion fills the pairs from the names and says when the names have no sides', () => {
  const editor = mount({ names: [], flip_pairs: null, skeleton: [] });
  type(editor, 'nose\nleft_eye\nright_eye');
  click('#e-kp-suggest');
  assert.deepEqual(editor.get().keypoint_flip_pairs, [[1, 2]]);
  assert.equal(document.querySelectorAll(`${PAIRS} .kp-row`).length, 1);
  assert.match(document.getElementById('e-kp-note').textContent, /Found 1/);
  const plain = mount({ names: ['a', 'b'], flip_pairs: null, skeleton: [] });
  click('#e-kp-suggest');
  assert.match(document.getElementById('e-kp-note').textContent, /No sides/);
  assert.equal(plain.get().keypoint_flip_pairs, null);
});

test('#315: skeleton lines are edited like pairs, and a point may be in several of them', () => {
  const editor = mount({ names: ['a', 'b', 'c'], flip_pairs: [], skeleton: [[0, 1]] });
  assert.deepEqual(editor.get().keypoint_skeleton, [[0, 1]]);
  click('#e-kp-lines-add');
  const rows = document.querySelectorAll(`${LINES} .kp-row`);
  assert.equal(rows.length, 2);
  const [a, b] = rows[1].querySelectorAll('select');
  choose(a, 0);
  choose(b, 2);
  assert.deepEqual(editor.get().keypoint_skeleton, [[0, 1], [0, 2]]);
});

test('#315: names that are removed take their pairs and lines out of what is sent', () => {
  const editor = mount({ names: ['a', 'b', 'c'], flip_pairs: [[0, 2]], skeleton: [[1, 2]] });
  type(editor, 'a\nb');
  assert.deepEqual(editor.get(), { keypoint_names: ['a', 'b'], keypoint_flip_pairs: null, keypoint_skeleton: [] });
});

test('#3325: the side of a point comes from its name, as the pairs do; the middle has none', () => {
  assert.deepEqual(['left_wrist', 'right_eye', 'eye_L', 'R-knee', 'olho_esquerdo', 'ombro direito', 'nose', '', null].map(pointSide), ['left', 'right', 'left', 'right', 'left', 'right', null, null, null]);
});
