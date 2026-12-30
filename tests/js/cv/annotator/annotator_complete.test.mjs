import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const c = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_complete.js');
setMessages({ 'annotator.state_class_is': 'Annotated as', 'annotator.state_class_none': 'No class yet. Pick one.', 'annotator.state_class_pick': 'Pick the class to confirm', 'annotator.state_done': 'Complete', 'annotator.filter_empty': 'No objects', 'annotator.state_todo': 'Not annotated', 'annotator.state_review_one': '{n} suggestion to review', 'annotator.state_review_other': '{n} suggestions to review', 'annotator.state_shapes_one': '{n} shape', 'annotator.state_shapes_other': '{n} shapes', 'annotator.complete': 'Mark as complete', 'annotator.complete_named': 'Mark (Ctrl+Enter)', 'annotator.complete_done': 'Done', 'annotator.complete_review': 'Review first', 'annotator.complete_unmark': 'Press again to unmark', 'annotator.announce_unmarked': 'Mark off', 'annotator.state_progress': 'In progress', 'annotator.finish': 'Finish', 'annotator.finish_named': 'Finish (Ctrl+Enter)', 'annotator.announce_finished': 'Finished' }, 'en');

test('#1669: the state of an image comes from its shapes: a suggestion waits, a confirmed shape or "no objects" is complete', () => {
  assert.deepEqual(c.imageState({}, []), { state: 'todo', suggestions: 0, shapes: 0 });
  assert.deepEqual(c.imageState({ reviewed: true }, []), { state: 'done', suggestions: 0, shapes: 0 });
  assert.deepEqual(c.imageState(undefined, [{ score: null }]), { state: 'done', suggestions: 0, shapes: 1 });
  assert.deepEqual(c.imageState({ reviewed: true }, [{}, { score: 0.3, model: 'm' }]), { state: 'review', suggestions: 1, shapes: 2 });
});

test('#1669: the strip writes the state and the count; the button marks only an image still to label, once its labels are read', () => {
  const strip = c.stateStrip();
  strip.set({ state: 'review', suggestions: 2, shapes: 3 });
  assert.equal(strip.element.dataset.state, 'review');
  assert.equal(strip.element.textContent, '2 suggestions to review3 shapes');
  strip.set({ state: 'done', suggestions: 0, shapes: 1 });
  assert.ok(strip.element.querySelector('svg'), 'a complete image gets the check');
  strip.set({ state: 'done', suggestions: 0, shapes: 0 });
  assert.equal(strip.element.textContent, 'No objects', 'an image marked with no objects says so, not "Complete 0 shapes"');
  let pressed = 0;
  const button = c.completeButton(() => { pressed += 1; });
  button.set('todo', false);
  assert.equal(button.element.disabled, true, 'not before the labels are read');
  button.set('todo');
  assert.equal(button.element.disabled, false);
  assert.equal(button.element.title, 'Mark (Ctrl+Enter)');
  assert.equal(button.element.getAttribute('aria-keyshortcuts'), 'Control+Enter');
  button.element.click();
  assert.equal(pressed, 1);
  button.set('done');
  assert.equal(button.element.querySelector('.annot-complete-text').textContent, 'Finish', '#3960: the button names its action, never the state of the image');
  assert.equal(button.element.querySelector('.annot-complete-short'), null, '#3697: one word at every width');
  assert.equal(button.element.disabled, true);
  button.set('review');
  assert.equal(button.element.title, 'Review first');
  assert.equal(button.element.querySelector('.annot-complete-text').textContent, 'Finish');
  button.set('done', true, true);
  assert.equal(button.element.querySelector('.annot-complete-text').textContent, 'Mark as complete', 'marked with no objects: the same action, pressed');
  assert.equal(button.element.getAttribute('aria-pressed'), 'true');
});

test('in classification the strip says the class of the image or what to do, as in Continuous Learning', () => {
  assert.deepEqual(c.classState([]), { state: 'todo', suggestions: 0, shapes: 0, cls: null });
  assert.deepEqual(c.classState([{ label: 'cat', score: 0.4, model: 'm' }]), { state: 'review', suggestions: 1, shapes: 0, cls: null });
  assert.deepEqual(c.classState([{ label: 'dog' }, { label: 'cat', score: 0.4, model: 'm' }]), { state: 'done', suggestions: 1, shapes: 0, cls: 'dog' });
  const strip = c.stateStrip({ classification: true });
  strip.set(c.classState([]));
  assert.equal(strip.element.textContent, 'No class yet. Pick one.');
  strip.set(c.classState([{ label: 'cat', score: 0.4, model: 'm' }]));
  assert.equal(strip.element.textContent, '1 suggestion to reviewPick the class to confirm');
  strip.set(c.classState([{ label: 'dog' }]));
  assert.equal(strip.element.dataset.state, 'done');
  assert.equal(strip.element.querySelector('.annot-state-class').textContent, 'dog');
  assert.equal(strip.element.textContent, 'Annotated asdog');
});

test('#3522: on an image marked "No objects" the button stays pressed and takes the mark off, saved as not annotated', () => {
  let pressed = 0;
  const button = c.completeButton(() => { pressed += 1; });
  button.set('done', true, true);
  assert.equal(button.element.disabled, false);
  assert.equal(button.element.getAttribute('aria-pressed'), 'true');
  assert.equal(button.element.title, 'Press again to unmark');
  button.element.click();
  assert.equal(pressed, 1);
  button.set('done', true, false);
  assert.equal(button.element.disabled, true, 'an image with shapes is complete by its shapes');
  assert.equal(button.element.hasAttribute('aria-pressed'), false);
  const saves = [];
  const a = { session: { save: (...args) => saves.push(args) }, announce: { textContent: '' } };
  const item = { id: 'x', reviewed: true };
  c.unmarkEmpty(a, item);
  assert.equal(item.reviewed, false);
  assert.deepEqual(saves, [['x', [], false]]);
  assert.equal(a.announce.textContent, 'Mark off');
});

test('#3563: an image whose shapes are not finished is in progress, and the button finishes it', () => {
  assert.deepEqual(c.imageState({ in_progress: true }, [{}]), { state: 'progress', suggestions: 0, shapes: 1 });
  assert.deepEqual(c.imageState({ in_progress: true }, [{}, { score: 0.3, model: 'm' }]).state, 'review', 'a suggestion still waits first');
  const strip = c.stateStrip();
  strip.set({ state: 'progress', suggestions: 0, shapes: 2 });
  assert.equal(strip.element.textContent, 'In progress2 shapes');
  const button = c.completeButton(() => {});
  button.set('progress');
  assert.equal(button.element.disabled, false);
  assert.equal(button.element.querySelector('.annot-complete-text').textContent, 'Finish');
  assert.equal(button.element.title, 'Finish (Ctrl+Enter)');
});

test('#3563: the first shape leaves the image in progress; an annotated image stays annotated; finishing saves it complete', () => {
  const saves = [];
  const a = { session: { save: (...args) => saves.push(args) }, announce: { textContent: '' }, now: { state: 'todo' }, shapes: { labels: () => [{ label: 'cat' }] } };
  const item = { id: 'x' };
  c.saveShapes(a, item, 'x', [{ label: 'cat' }]);
  assert.equal(item.in_progress, true);
  assert.deepEqual(saves.at(-1), ['x', [{ label: 'cat' }], true, false]);
  a.now = { state: 'progress' };
  c.saveShapes(a, item, 'x', []);
  assert.equal(item.in_progress, false, 'the last shape deleted: back to not annotated');
  assert.deepEqual(saves.at(-1), ['x', [], false, undefined]);
  a.now = { state: 'done' };
  c.saveShapes(a, { id: 'y' }, 'y', [{ label: 'cat' }]);
  assert.deepEqual(saves.at(-1), ['y', [{ label: 'cat' }], true, undefined], 'an annotated image keeps its mark');
  c.finishImage(a, item);
  assert.deepEqual(saves.at(-1), ['x', [{ label: 'cat' }], true, true]);
  assert.equal(a.announce.textContent, 'Finished');
});
