import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
const { fitTags } = await import('../../../../../src/activelabel/web/static/js/cv/annotator/shapes/shape_tags.js');

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height });

/** A layer of the given image edges with one box per entry of `tags` ({left, top, width, selected}), 20 px high names. */
function build(tags, image = rect(0, 0, 200, 100)) {
  const layer = window.document.createElement('div');
  const panel = window.document.createElement('div');
  layer.getBoundingClientRect = () => image;
  panel.getBoundingClientRect = () => rect(-50, 0, 400, 100);
  const nodes = tags.map((spec, i) => {
    const box = window.document.createElement('div');
    box.className = `shape-box${spec.selected ? ' is-selected' : ''}`;
    const tag = window.document.createElement('span');
    tag.className = 'shape-tag';
    tag.textContent = `n${i}`;
    tag.getBoundingClientRect = () => {
      const left = tag.classList.contains('is-flip') ? spec.right - spec.width : spec.left;   // flipped: ends at the right edge of its box
      return rect(left, spec.top ?? 40, spec.width, 20);
    };
    Object.defineProperty(tag, 'offsetParent', { get: () => (spec.hidden ? null : layer) });
    box.append(tag);
    layer.append(box);
    return tag;
  });
  return { layer, panel, nodes };
}

test('#3360: a name that would end past the right edge of the image is anchored to the right edge of its box', () => {
  const { layer, panel, nodes } = build([{ left: 10, right: 60, width: 50 }, { left: 170, right: 230, width: 60, top: 5 }]);
  fitTags(layer, panel);
  assert.equal(nodes[0].classList.contains('is-flip'), false);
  assert.equal(nodes[1].classList.contains('is-flip'), true);
});

test('#3360: a name that covers a name already shown folds into a tick; the first one drawn stays', () => {
  const { layer, panel, nodes } = build([{ left: 10, right: 60, width: 50 }, { left: 30, right: 80, width: 50 }, { left: 100, right: 150, width: 50 }]);
  fitTags(layer, panel);
  assert.deepEqual(nodes.map((n) => n.classList.contains('is-tick')), [false, true, false]);
});

test('#3360: the name of the selected box never folds, and the one it covers does', () => {
  const { layer, panel, nodes } = build([{ left: 10, right: 60, width: 50 }, { left: 30, right: 80, width: 50, selected: true }]);
  fitTags(layer, panel);
  assert.deepEqual(nodes.map((n) => n.classList.contains('is-tick')), [true, false]);
});

test('#3360: names hidden with L take no room and are not folded; laying out twice gives the same result', () => {
  const { layer, panel, nodes } = build([{ left: 10, right: 60, width: 50, hidden: true }, { left: 30, right: 80, width: 50 }]);
  fitTags(layer, panel);
  fitTags(layer, panel);
  assert.deepEqual(nodes.map((n) => n.classList.contains('is-tick')), [false, false]);
});

test('#3360: a zoomed image cut by the panel keeps the names inside what is seen', () => {
  const { layer, panel, nodes } = build([{ left: 150, right: 210, width: 60 }], rect(0, 0, 500, 100));
  panel.getBoundingClientRect = () => rect(0, 0, 200, 100);
  fitTags(layer, panel);
  assert.equal(nodes[0].classList.contains('is-flip'), true);
});

test('#3546: a tick that would sit on a name that is shown is left out; one clear of every name stays', () => {
  const { layer, panel, nodes } = build([
    { left: 10, right: 60, width: 50 },
    { left: 30, right: 80, width: 50, top: 50 },   // folds (its name covers the first one) and its tick (30, 64-70) is clear of it
  ]);
  fitTags(layer, panel);
  assert.deepEqual(nodes.map((n) => n.classList.contains('is-tick')), [false, true]);
  assert.deepEqual(nodes.map((n) => n.classList.contains('is-covered')), [false, false]);
  const crowded = build([{ left: 10, right: 60, width: 50, top: 40 }, { left: 30, right: 80, width: 50, top: 30 }]);   // its tick (30, 44-50) sits on the first name (40-60)
  fitTags(crowded.layer, crowded.panel);
  assert.deepEqual(crowded.nodes.map((n) => n.classList.contains('is-covered')), [false, true]);
  fitTags(crowded.layer, crowded.panel);
  assert.equal(crowded.nodes[1].classList.contains('is-covered'), true, 'the same result when laid out again');
});

test('#3592: the names of the image viewer fold into ticks when they cover each other, and keep their own anchoring', () => {
  const { layer, panel, nodes } = build([{ left: 10, right: 60, width: 50 }, { left: 30, right: 80, width: 50 }, { left: 170, right: 230, width: 60, top: 5 }]);
  nodes.forEach((n) => { n.className = 'lb-chip'; });
  fitTags(layer, panel, '.lb-chip:not(.static)');
  assert.deepEqual(nodes.map((n) => n.classList.contains('is-tick')), [false, true, false]);
  assert.equal(nodes[2].classList.contains('is-flip'), false, 'the viewer anchors a name at the right with is-right, not is-flip');
});
