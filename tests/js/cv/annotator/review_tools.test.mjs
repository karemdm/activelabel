import test from 'node:test';
import assert from 'node:assert/strict';

const { pickTool, removeOwn, toggleSam } = await import('../../../../src/activelabel/web/static/js/cv/annotator/review_tools.js');

/** A state with the parts the tools reach, recording what they were told. */
function state({ sam = false, labels = [], selected = null } = {}) {
  const seen = [];
  const a = {
    tool: 'select', labels, selected,
    tools: { setCurrent: (id) => seen.push(['column', id]) },
    canvas: { setPanTool: (on) => seen.push(['pan', on]) },
    shapes: { setTool: (id) => seen.push(['shapes', id]), remove: () => seen.push(['remove']) },
    decide: { element: { hidden: false } },
    sam: sam ? { state: { on: false }, setOn(on) { this.state.on = on; seen.push(['sam', on]); } } : undefined,
  };
  return { a, seen };
}

test('#3566: a tool picked moves the column and the shape layer; Pan drags the image and the shapes stay selectable', () => {
  const { a, seen } = state();
  pickTool(a, 'box');
  pickTool(a, 'pan');
  assert.equal(a.tool, 'pan');
  assert.deepEqual(seen, [['column', 'box'], ['pan', false], ['shapes', 'box'], ['column', 'pan'], ['pan', true], ['shapes', 'select']]);
});

test('the Hole tool picked again goes back to Polygon, as on the labeling screen', () => {
  const { a } = state();
  pickTool(a, 'hole');
  pickTool(a, 'hole');
  assert.equal(a.tool, 'polygon');
});

test('#1674, #2770: Segment by click turns on with S and hides the answers; off, the tool goes back to Select', () => {
  const { a } = state({ sam: true, labels: [{ label: 'cat', model: 'm', score: 0.9 }] });
  pickTool(a, 'sam');
  assert.equal(a.sam.state.on, true);
  assert.equal(a.decide.element.hidden, true);
  toggleSam(a, false);
  assert.equal(a.sam.state.on, false);
  assert.equal(a.tool, 'select');
  assert.equal(a.decide.element.hidden, false, 'a suggestion still waits: the answers come back');
});

test('#4073: Delete takes away a shape of the person, never a suggestion', () => {
  const labels = [{ label: 'cat', model: 'm', score: 0.9 }, { label: 'dog' }];
  const one = state({ labels, selected: 0 });
  removeOwn(one.a);
  assert.deepEqual(one.seen, []);
  const two = state({ labels, selected: 1 });
  removeOwn(two.a);
  assert.deepEqual(two.seen, [['remove']]);
});
