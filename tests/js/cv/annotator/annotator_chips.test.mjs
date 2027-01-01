import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/5/annotate?task=2&mode=review&image=a' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const c = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_chips.js');
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');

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

test('#4076: the segment on view pressed again shows all, a state under Annotated is chosen and stays, Show all shows all', () => {
  assert.equal(c.nextFilter('all', 'todo'), 'todo');
  assert.equal(c.nextFilter('todo', 'todo'), 'all');
  assert.equal(c.nextFilter('complete', 'done'), 'all', 'Annotated is on while a state is chosen');
  assert.equal(c.nextFilter('done', 'state:complete'), 'complete');
  assert.equal(c.nextFilter('complete', 'state:complete'), 'complete');
  assert.equal(c.nextFilter('empty', 'state:done'), 'done');
  assert.equal(c.nextFilter('issues', 'issues'), 'all');
  assert.equal(c.nextFilter('all', 'all'), 'all');
  assert.equal(c.segmentOf('empty'), 'done');
  assert.equal(c.segmentOf('issues'), 'issues');
});

test('#4076: the chips of the annotate screen: three segments, the states under Annotated of shapes, Problems once flagged and Show all at the end', () => {
  setMessages({ 'annotator.filter_todo': 'Not annotated', 'annotator.filter_done': 'Annotated', 'annotator.filter_all': 'Show all', 'annotator.filter_issues': 'Problems', 'annotator.chip_review': 'Review', 'annotator.done_hint': 'They teach the model', 'annotator.state_group': 'States', 'annotator.state_all': 'All', 'annotator.state_complete': 'Complete', 'annotator.state_empty': 'No object', 'annotator.state_hint_complete': 'Every object is drawn', 'annotator.state_hint_empty': 'Complete, with no object', 'annotator.state_live_zero': '{state}, no image.', 'annotator.state_live_one': '{state}, {n} image.', 'annotator.state_live_other': '{state}, {n} images.' }, 'en');
  const counts = { todo: 3, done: 5, empty: 2, issues: 0, total: 9 };
  const ids = (groups) => groups.map((g) => (Array.isArray(g) ? g : g.chips).map((chip) => chip.id));
  const off = c.statusGroups({ filter: 'todo', counts, pending: 1, reviewHref: '/r', shapes: true });
  assert.deepEqual(ids(off), [['todo', 'review', 'done'], ['all']]);
  assert.equal(off[0][2].title, 'They teach the model', 'Annotated says what it holds');
  assert.deepEqual(off[1][0], { id: 'all', text: 'Show all', count: 9, pressed: false, end: true });
  const on = c.statusGroups({ filter: 'complete', counts: { ...counts, issues: 1 }, pending: 0, reviewHref: '/r', shapes: true });
  assert.deepEqual(ids(on), [['todo', 'review', 'done'], ['state-done', 'state-complete', 'state-empty'], ['issues'], ['all']]);
  assert.equal(on[0][1].href, null, 'nothing to review: the chip says so');
  assert.equal(on[0][2].pressed, true);
  assert.deepEqual(on[1].chips.map((chip) => [chip.text, chip.count, chip.pressed, chip.filter]), [['All', 5, false, 'state:done'], ['Complete', 3, true, 'state:complete'], ['No object', 2, false, 'state:empty']]);
  assert.equal(on[1].quiet, true);
  assert.deepEqual(ids(c.statusGroups({ filter: 'done', counts, pending: 0, reviewHref: '/r', shapes: false })), [['todo', 'review', 'done'], ['all']], 'no states in classification');
  assert.equal(c.stateSaid('complete', 45), 'Complete, 45 images.');
  assert.equal(c.stateSaid('done', 1), 'All, 1 image.');
  assert.equal(c.stateSaid('empty', 0), 'No object, no image.');
});

test('#4079: Geometry issues shows with its count once an image is flagged, and stays while pressed', () => {
  setMessages({ 'annotator.filter_geometry': 'Geometry issues', 'annotator.filter_geometry_help': 'Very small, duplicate…', 'annotator.filter_all': 'Show all' }, 'en');
  const counts = { todo: 3, done: 5, empty: 2, issues: 0, geometry: 0, total: 9 };
  const ids = (groups) => groups.map((g) => (Array.isArray(g) ? g : g.chips).map((chip) => chip.id));
  assert.deepEqual(ids(c.statusGroups({ filter: 'all', counts, pending: 0, reviewHref: '/r', shapes: true })).flat().includes('geometry'), false, 'none flagged: no chip');
  const groups = c.statusGroups({ filter: 'all', counts: { ...counts, issues: 1, geometry: 4 }, pending: 0, reviewHref: '/r', shapes: true });
  assert.deepEqual(ids(groups), [['todo', 'review', 'done'], ['issues'], ['geometry'], ['all']]);
  assert.deepEqual(groups[2][0], { id: 'geometry', text: 'Geometry issues', count: 4, pressed: false, title: 'Very small, duplicate…' });
  const pressed = c.statusGroups({ filter: 'geometry', counts, pending: 0, reviewHref: '/r', shapes: true });
  assert.equal(pressed.flat().find((chip) => chip.id === 'geometry')?.pressed, true, 'all fixed: the chip stays while pressed');
  assert.equal(c.nextFilter('geometry', 'geometry'), 'all', 'pressed again: everything');
});

test('#4076: a quiet group names its title to a screen reader only; a chip has its hint and Show all its class; the row speaks', () => {
  const pressed = [];
  const row = c.chipRow({ label: 'Image status', onFilter: (id) => pressed.push(id) });
  row.update([{ title: 'States', quiet: true, chips: [{ id: 'state-complete', filter: 'state:complete', text: 'Complete', count: 1, title: 'Every object is drawn' }] }, [{ id: 'all', text: 'Show all', count: 2, end: true }]]);
  const sub = row.element.querySelector('.annot-chip-sub');
  assert.equal(sub.getAttribute('aria-label'), 'States');
  assert.equal(sub.querySelector('.annot-chip-title'), null);
  const chip = sub.querySelector('[data-chip="state-complete"]');
  assert.equal(chip.getAttribute('title'), 'Every object is drawn');
  chip.click();
  assert.deepEqual(pressed, ['state:complete'], 'the chip sets its filter');
  assert.ok(row.element.querySelector('[data-chip="all"]').classList.contains('annot-everything'));
  row.say('Complete, 1 image.');
  assert.equal(row.element.querySelector('span[role="status"]').textContent, 'Complete, 1 image.');
});

test('#4075: a control given to the row stays before its last group, the action that ends the row, at each redraw', () => {
  const extra = document.createElement('div');
  const row = c.chipRow({ label: 'Image status', onFilter: () => {}, extra });
  row.update([[{ id: 'todo', text: 'Not annotated', count: 3, pressed: true }]]);
  row.update([[{ id: 'todo', text: 'Not annotated', count: 3, pressed: true }], [{ id: 'all', text: 'All', count: 3 }]]);
  const groups = row.element.querySelectorAll('.annot-chip-group');
  assert.equal(groups.length, 2);
  assert.equal(groups[0].nextElementSibling, extra);
  assert.equal(extra.nextElementSibling, groups[1]);
});
