import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/5/annotate' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { endNote, endOf } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_end.js');

setMessages({
  'annotator.end_todo_one': 'End. {n} image left.', 'annotator.end_todo_other': 'End. {n} images left.',
  'annotator.end_review_one': 'End. {n} image waits.', 'annotator.end_review_other': 'End. {n} images wait.',
  'annotator.end_done': 'All done.', 'annotator.end_show_todo': 'Show them', 'pre.review_app': 'Review suggestions', 'review.end_back': 'Back',
  'annotator.end_job_done': 'Job done.', 'annotator.job_next': 'Next job',
});

test('#3410: the end of the list names what is left, the images to annotate before the suggestions', () => {
  assert.deepEqual(endOf({ todo: 2, review: 3 }), { text: 'End. 2 images left.', action: 'todo' });
  assert.deepEqual(endOf({ todo: 0, review: 1 }), { text: 'End. 1 image waits.', action: 'review' });
  assert.deepEqual(endOf({ todo: 0, review: 0 }), { text: 'All done.', action: 'back' });
});

test('#3410: the note offers the next step and hides', () => {
  let shown = 0;
  const note = endNote({ back: '/projects/5#annotations', onTodo: () => { shown += 1; } });
  assert.equal(note.element.hidden, true);
  note.show({ todo: 1, review: 0 }, '/projects/5/annotate?mode=review');
  assert.equal(note.element.hidden, false);
  assert.equal(note.element.textContent, 'End. 1 image left.Show them');
  note.element.querySelector('button').click();
  assert.equal(shown, 1);
  note.show({ todo: 0, review: 4 }, '/projects/5/annotate?mode=review');
  assert.equal(note.element.querySelector('a').getAttribute('href'), '/projects/5/annotate?mode=review');
  note.show({ todo: 0, review: 0 }, '/x');
  assert.equal(note.element.querySelector('a').getAttribute('href'), '/projects/5#annotations');
  assert.equal(note.element.querySelector('a').textContent, 'Back');
  note.hide();
  assert.equal(note.element.hidden, true);
});

test('#4076: a state chip with no image says why before what is left', () => {
  const note = endNote({ back: '/b', onTodo: () => {} });
  note.show({ todo: 1, review: 0 }, '/r', 'No image marked complete yet.');
  assert.equal(note.element.querySelector('.annot-end-why').hidden, false);
  assert.equal(note.element.textContent, 'No image marked complete yet.End. 1 image left.Show them');
  note.show({ todo: 1, review: 0 }, '/r');
  assert.equal(note.element.querySelector('.annot-end-why').hidden, true, 'another end has no reason');
});

test('#4093: a job all annotated offers the next job of its task, Back beside it; the last job offers Back', () => {
  assert.deepEqual(endOf({ todo: 0, review: 0 }, true), { text: 'Job done.', action: 'job' });
  assert.equal(endOf({ todo: 2, review: 0 }, true).action, 'todo');   // what is left in the job comes first
  let moved = 0;
  let next = () => { moved += 1; };
  const note = endNote({ back: '/back', onTodo: () => {}, nextJob: () => next });
  note.show({ todo: 0, review: 0 }, '/review');
  assert.equal(note.element.querySelector('.annot-end-text').textContent, 'Job done.');
  const [back, step] = note.element.querySelectorAll('.review-end-actions > *');
  assert.equal(back.getAttribute('href'), '/back');
  assert.equal(step.textContent, 'Next job');
  assert.ok(step.classList.contains('primary'));
  step.click();
  assert.equal(moved, 1);
  next = null;
  note.show({ todo: 0, review: 0 }, '/review');
  assert.equal(note.element.querySelector('.annot-end-text').textContent, 'All done.');
  assert.equal(note.element.querySelectorAll('.review-end-actions > *').length, 1);
});
