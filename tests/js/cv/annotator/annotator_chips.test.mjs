import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/5/annotate?task=2&mode=review&image=a' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const c = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_chips.js');

test('#1669: a filter chip is a toggle button, a link chip a link (or a disabled chip with nothing there), the screen on view is current', () => {
  const pressed = [];
  const row = c.chipRow({ label: 'Image status', onFilter: (id) => pressed.push(id) });
  document.body.append(row.element);
  row.update([
    [{ id: 'todo', text: 'Not annotated', count: 3, pressed: true }, { id: 'review', text: 'Review', count: 0, href: null }, { id: 'done', text: 'Annotated', count: 1200 }],
    [{ id: 'all', text: 'All', count: 1203 }, { id: 'here', text: 'Here', current: true }, { id: 'go', text: 'Go', href: '/x' }],
  ]);
  assert.equal(row.element.getAttribute('aria-label'), 'Image status');
  assert.equal(row.element.querySelectorAll('.annot-chip-group').length, 2);
  const todo = row.element.querySelector('[data-chip="todo"]');
  assert.equal(todo.tagName, 'BUTTON');
  assert.equal(todo.getAttribute('aria-pressed'), 'true');
  assert.equal(row.element.querySelector('[data-chip="done"] .annot-chip-n').textContent, '1,200');
  assert.equal(row.element.querySelector('[data-chip="review"]').getAttribute('aria-disabled'), 'true');
  assert.equal(row.element.querySelector('[data-chip="here"]').getAttribute('aria-current'), 'page');
  assert.equal(row.element.querySelector('[data-chip="here"] .annot-chip-n'), null, 'the screen on view is named only (#3961)');
  assert.equal(row.element.querySelector('[data-chip="go"]').getAttribute('href'), '/x');
  todo.focus();
  todo.click();
  assert.deepEqual(pressed, ['todo']);
  row.update([[{ id: 'todo', text: 'Not annotated', count: 2 }]]);
  assert.equal(document.activeElement, row.element.querySelector('[data-chip="todo"]'), 'a redraw keeps the chip in use focused');
  row.element.remove();
});

test('#1669: the filter travels in the address: the review links open the annotate screen with it, and a reload keeps it', () => {
  assert.equal(c.withFilter('http://localhost/projects/5/annotate?task=2&mode=review&image=a', 'todo'), '/projects/5/annotate?task=2&filter=todo');
  assert.equal(c.withFilter('http://localhost/projects/5/annotate?task=2&filter=done', 'all'), '/projects/5/annotate?task=2&filter=all', '#3419: All is kept, the screen would open on Not annotated without it');
  assert.equal(c.keepFilter('http://localhost/projects/5/annotate?task=2&image=a', 'done'), '/projects/5/annotate?task=2&image=a&filter=done');
  assert.equal(c.startFilter('?task=2&filter=done'), 'done');
  assert.equal(c.startFilter('?filter=nope'), 'all');
  assert.equal(c.startFilter(''), 'all');
});

test('#3426: a count still being read keeps its room, hidden from screen readers, so the row does not move when it comes', () => {
  const unknown = c.chipElement({ id: 'todo', text: 'Not annotated', count: undefined }, () => {});
  const n = unknown.querySelector('.annot-chip-n');
  assert.ok(n.classList.contains('is-pending'));
  assert.equal(n.getAttribute('aria-hidden'), 'true');
  assert.equal(c.chipElement({ id: 'todo', text: 'Not annotated', count: 3 }, () => {}).querySelector('.annot-chip-n').classList.contains('is-pending'), false);
});

test('#3547: a titled group is set apart with its title, and its chips still filter', () => {
  const pressed = [];
  const row = c.chipRow({ label: 'Image status', onFilter: (id) => pressed.push(id) });
  document.body.append(row.element);
  row.update([
    [{ id: 'todo', text: 'Not annotated', count: 3 }],
    { title: 'Show:', chips: [{ id: 'queue-todo', text: 'Not reviewed', count: 1, pressed: true }, { id: 'queue-all', text: 'All suggestions', count: 6 }] },
  ]);
  const sub = row.element.querySelector('.annot-chip-sub');
  assert.equal(sub.getAttribute('aria-label'), 'Show:');
  assert.equal(sub.querySelector('.annot-chip-title').textContent, 'Show:');
  assert.equal(sub.querySelectorAll('.annot-chip').length, 2);
  sub.querySelector('[data-chip="queue-all"]').click();
  assert.deepEqual(pressed, ['queue-all']);
  assert.equal(row.element.querySelectorAll('.annot-chip-sub').length, 1, 'the plain group has no title');
  row.element.remove();
});
