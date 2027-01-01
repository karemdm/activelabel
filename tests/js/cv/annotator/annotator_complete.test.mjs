import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const c = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_complete.js');
setMessages({ 'annotator.state_class_is': 'Annotated as', 'annotator.state_class_none': 'No class yet. Pick one.', 'annotator.state_class_pick': 'Pick the class to confirm', 'annotator.state_done': 'Complete', 'annotator.filter_empty': 'No objects', 'annotator.state_todo': 'Not annotated', 'annotator.state_review_one': '{n} suggestion to review', 'annotator.state_review_other': '{n} suggestions to review', 'annotator.state_shapes_one': '{n} shape', 'annotator.state_shapes_other': '{n} shapes', 'annotator.complete': 'Mark complete', 'annotator.complete_on': 'Complete', 'annotator.complete_named': 'Mark (Ctrl+Enter)', 'annotator.state_nothing': 'nothing to mark', 'annotator.announce_complete': 'Marked, nothing to mark', 'annotator.announce_reopened': 'In progress again', 'annotator.undo': 'Undo', 'annotator.complete_review': 'Review first', 'annotator.complete_unmark': 'Press again to unmark', 'annotator.announce_unmarked': 'Mark off', 'annotator.state_progress': 'In progress', 'annotator.announce_finished': 'Finished', 'annotator.class_source_human': 'set by you', 'annotator.class_source_confirmed': 'confirmed by you', 'annotator.class_source_accepted_batch': 'accepted from a batch of suggestions' }, 'en');

test('#1669: the state of an image comes from its shapes: a suggestion waits, a confirmed shape or "no objects" is complete', () => {
  assert.deepEqual(c.imageState({}, []), { state: 'todo', suggestions: 0, shapes: 0 });
  assert.deepEqual(c.imageState({ reviewed: true }, []), { state: 'done', suggestions: 0, shapes: 0 });
  assert.deepEqual(c.imageState(undefined, [{ score: null }]), { state: 'done', suggestions: 0, shapes: 1 });
  assert.deepEqual(c.imageState({ reviewed: true }, [{}, { score: 0.3, model: 'm' }]), { state: 'review', suggestions: 1, shapes: 2 });
});

test('#1669: the strip writes the state and the count; #4081: one Mark complete that turns into the pressed Complete', () => {
  const strip = c.stateStrip();
  strip.set({ state: 'review', suggestions: 2, shapes: 3 });
  assert.equal(strip.element.dataset.state, 'review');
  assert.equal(strip.element.textContent, '2 suggestions to review3 shapes');
  strip.set({ state: 'done', suggestions: 0, shapes: 1 });
  assert.ok(strip.element.querySelector('svg'), 'a complete image gets the check');
  strip.set({ state: 'done', suggestions: 0, shapes: 0 });
  assert.equal(strip.element.textContent, 'Completenothing to mark', 'complete with no shape: nothing to mark');
  let pressed = 0;
  const button = c.completeButton(() => { pressed += 1; });
  const text = () => button.element.querySelector('.annot-complete-text').textContent;
  button.set('todo', false);
  assert.equal(button.element.disabled, true, 'not before the labels are read');
  button.set('todo');
  assert.equal(button.element.disabled, false);
  assert.equal(text(), 'Mark complete');
  assert.ok(button.element.classList.contains('primary'), 'the primary action of the row');
  assert.equal(button.element.getAttribute('aria-pressed'), 'false');
  assert.equal(button.element.title, 'Mark (Ctrl+Enter)');
  assert.equal(button.element.getAttribute('aria-keyshortcuts'), 'Control+Enter');
  button.element.click();
  assert.equal(pressed, 1);
  button.set('progress');
  assert.equal(text(), 'Mark complete', 'the same action with shapes');
  button.set('done');
  assert.equal(text(), 'Complete', 'pressed, it names the state');
  assert.equal(button.element.getAttribute('aria-pressed'), 'true');
  assert.equal(button.element.classList.contains('primary'), false, 'pressed, it is secondary');
  assert.equal(button.element.disabled, false, 'a complete image can lose its mark');
  assert.equal(button.element.title, 'Press again to unmark');
  button.set('review');
  assert.equal(button.element.disabled, true);
  assert.equal(button.element.title, 'Review first');
  assert.equal(text(), 'Mark complete');
});

test('in classification the strip says the class of the image or what to do, as in Continuous Learning', () => {
  assert.deepEqual(c.classState([]), { state: 'todo', suggestions: 0, shapes: 0, cls: null, source: null });
  assert.deepEqual(c.classState([{ label: 'cat', score: 0.4, model: 'm' }]), { state: 'review', suggestions: 1, shapes: 0, cls: null, source: null });
  assert.deepEqual(c.classState([{ label: 'dog' }, { label: 'cat', score: 0.4, model: 'm' }]), { state: 'done', suggestions: 1, shapes: 0, cls: 'dog', source: 'human' });
  const strip = c.stateStrip({ classification: true });
  strip.set(c.classState([]));
  assert.equal(strip.element.textContent, 'No class yet. Pick one.');
  strip.set(c.classState([{ label: 'cat', score: 0.4, model: 'm' }]));
  assert.equal(strip.element.textContent, '1 suggestion to reviewPick the class to confirm');
  strip.set(c.classState([{ label: 'dog' }]));
  assert.equal(strip.element.dataset.state, 'done');
  assert.equal(strip.element.querySelector('.annot-state-class').textContent, 'dog');
  assert.equal(strip.element.textContent, 'Annotated asdogset by you');
});

test('#4084: the strip of a classification image says how its class was set, as in Continuous Learning', () => {
  const strip = c.stateStrip({ classification: true });
  strip.set(c.classState([{ label: 'dog', source: 'confirmed' }]));
  assert.equal(strip.element.querySelector('.annot-state-source').textContent, 'confirmed by you');
  strip.set(c.classState([{ label: 'dog', source: 'accepted_batch' }]));
  assert.equal(strip.element.querySelector('.annot-state-source').textContent, 'accepted from a batch of suggestions');
  strip.set({ state: 'done', suggestions: 0, shapes: 0, cls: 'dog' });
  assert.equal(strip.element.querySelector('.annot-state-source'), null, 'no origin known: none said');
});

test('#4081: Mark complete toggles: with no shape it is complete with nothing to mark, pressed again it goes back', () => {
  const saves = [];
  let labels = [];
  const a = { session: { save: (...args) => saves.push(args) }, announce: { textContent: '' }, shapes: { labels: () => labels } };
  const item = { id: 'x' };
  let undone = 0;
  assert.equal(c.toggleComplete(a, item, () => { undone += 1; }), 'marked');
  assert.equal(item.reviewed, true);
  assert.deepEqual(saves.at(-1), ['x', []]);
  assert.equal(a.announce.textContent, 'Marked, nothing to mark');
  assert.equal(c.toggleComplete(a, item, () => {}), 'unmarked', 'pressed again: the mark goes');
  assert.equal(item.reviewed, false);
  assert.deepEqual(saves.at(-1), ['x', [], false]);
  assert.equal(a.announce.textContent, 'Mark off');
  labels = [{ label: 'cat' }];
  item.in_progress = true;
  assert.equal(c.toggleComplete(a, item, () => {}), 'marked', 'with shapes: marked complete');
  assert.equal(item.in_progress, false);
  assert.deepEqual(saves.at(-1), ['x', [{ label: 'cat' }], true, true]);
  assert.equal(c.toggleComplete(a, item, () => {}), 'unmarked', 'pressed again: back in progress');
  assert.equal(item.in_progress, true);
  assert.deepEqual(saves.at(-1), ['x', [{ label: 'cat' }], true, false]);
  assert.equal(a.announce.textContent, 'In progress again');
  labels = [{ label: 'cat', score: 0.4, model: 'm' }];
  assert.equal(c.toggleComplete(a, item, () => {}), null, 'a suggestion waits: nothing marked');
  assert.equal(undone, 0);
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
});

test('#3563: the first shape leaves the image in progress; an annotated image stays annotated; finishing saves it complete', () => {
  const saves = [];
  const a = { session: { save: (...args) => saves.push(args) }, announce: { textContent: '' }, now: { state: 'todo' }, shapes: { labels: () => [{ label: 'cat' }] }, loaded: 'x' };
  const item = { id: 'x' };
  c.saveShapes(a, item, 'x', [{ label: 'cat' }]);
  assert.equal(item.in_progress, true);
  assert.deepEqual(saves.at(-1), ['x', [{ label: 'cat' }], true, false]);
  a.now = { state: 'progress' };
  c.saveShapes(a, item, 'x', []);
  assert.equal(item.in_progress, false, 'the last shape deleted: back to not annotated');
  assert.deepEqual(saves.at(-1), ['x', [], false, undefined]);
  a.now = { state: 'done' };
  a.loaded = 'y';
  c.saveShapes(a, { id: 'y' }, 'y', [{ label: 'cat' }]);
  assert.deepEqual(saves.at(-1), ['y', [{ label: 'cat' }], true, undefined], 'an annotated image keeps its mark');
  c.finishImage(a, item);
  assert.deepEqual(saves.at(-1), ['x', [{ label: 'cat' }], true, true]);
  assert.equal(a.announce.textContent, 'Finished');
});

test('#4245: the header of a class says when it was set, and nothing when the time is not known', () => {
  const strip = c.stateStrip({ classification: true });
  strip.set({ state: 'done', suggestions: 0, shapes: 0, cls: 'pug', source: 'human', when: '2026-12-31T10:00:00+00:00' });
  const time = strip.element.querySelector('time.annot-state-when');
  assert.equal(time?.getAttribute('datetime'), '2026-12-31T10:00:00+00:00');
  assert.ok(time?.textContent?.includes('2026'));
  strip.set({ state: 'done', suggestions: 0, shapes: 0, cls: 'pug', source: 'human', when: null });
  assert.equal(strip.element.querySelector('time'), null);
});

test('#4367: shapes drawn on the image on screen before its labels are read are kept for later, not saved over them', () => {
  const saves = [];
  const a = { session: { save: (...args) => saves.push(args) }, now: { state: 'todo' }, loaded: null };
  c.saveShapes(a, { id: 'x' }, 'x', [{ label: 'cat' }]);
  assert.deepEqual(saves, [], 'no save leaves before the read');
  assert.deepEqual(a.early, { id: 'x', labels: [{ label: 'cat' }] });
  c.saveShapes(a, undefined, 'y', [{ label: 'dog' }]);
  assert.deepEqual(saves.at(-1), ['y', [{ label: 'dog' }], true, undefined], 'an image no longer on screen is saved as before');
});
