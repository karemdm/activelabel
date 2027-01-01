import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/5/annotate' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { leave, pickTool, suggestionAt } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_layers.js');

test('#1674: Segment by click refines only a model suggestion that is selected, never a label of a person', () => {
  const labels = [{ label: 'cat', polygons: [] }, { label: 'dog', polygons: [], score: 0.5, model: 'm1' }];
  const shapes = (place) => ({ selected: () => place, labels: () => labels });
  assert.deepEqual(suggestionAt(shapes(1)), { place: 1, label: labels[1] });
  assert.equal(suggestionAt(shapes(0)), null);
  assert.equal(suggestionAt(shapes(null)), null);
});

test('a tool picked reaches the column, the canvas and the shape layer; Hole picked again goes back to Polygon', () => {
  const seen = [];
  const a = {
    tools: { setCurrent: (id) => seen.push(['column', id]) },
    canvas: { setPanTool: (on) => seen.push(['pan', on]) },
    shapes: { setTool: (id) => seen.push(['shapes', id]) },
    sam: { setOn: (on) => seen.push(['sam', on]) },
  };
  pickTool(a, 'pan');
  assert.deepEqual(seen, [['column', 'pan'], ['pan', true], ['shapes', 'select'], ['sam', false]]);
  pickTool(a, 'hole');
  assert.equal(a.tool, 'hole');
  pickTool(a, 'hole');
  assert.equal(a.tool, 'polygon');
});

test('the page going saves the change being made and sends the saves', () => {
  const seen = [];
  leave({ session: { leave: () => seen.push('session') }, shapes: { flush: () => seen.push('shapes') } });
  assert.deepEqual(seen, ['session', 'shapes']);
});
