import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, location: window.location, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const v = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_view.js');

setMessages({
  'shapes.key_duplicate': 'Copy the shape', 'shapes.key_delete': 'Delete the shape', 'shapes.key_delete_whole_pose': 'Delete the pose', 'shapes.key_delete_whole_polygon': 'Delete the polygon', 'annotator.duplicate_named': 'Copy (Ctrl+D)', 'annotator.delete_named': 'Delete (Delete)',
  'annotator.save_saved': 'Saved', 'annotator.save_saving': 'Saving…', 'annotator.save_failed': 'Not saved', 'annotator.retry': 'Try again',
  'annotator.done_one': '{n} of {total} labeled', 'annotator.done_other': '{n} of {total} labeled', 'annotator.back': 'Back', 'annotator.conflict': 'This image changed somewhere else.',
  'annotator.reload': 'Reload the image', 'annotator.filter_todo': 'Not annotated', 'annotator.row_done': 'Annotated', 'annotator.row_todo': 'Not annotated', 'annotator.row_failed': 'Not saved',
  'annotator.unsent_one': '{n} not sent', 'annotator.unsent_other': '{n} not sent', 'annotator.tab_classes': 'Classes', 'annotator.tab_info': 'Info', 'annotator.tab_shapes': 'Shapes', 'annotator.tab_boxes': 'Boxes', 'annotator.undo': 'Undo', 'annotator.redo': 'Redo', 'annotator.fill_button': 'Fill {value}%', 'annotator.fill_named': 'How much the shapes are filled (O)', 'annotator.undo_named': 'Undo (Ctrl+Z)', 'annotator.redo_named': 'Redo (Ctrl+Shift+Z or Ctrl+Y)', 'annotator.scope': 'Queue scope',
}, 'en');

test('#1419: the top bar shows the progress and the save state, with Try again only after a failure', () => {
  globalThis.fetch = async () => { throw new Error('offline'); };   // the task keeps the name the bar gives it
  let retried = 0;
  const scopes = [];
  const bar = v.topBar({ compare: '/projects/1#annotations', project: 'Cats', projectId: 1, scope: { task: 2, job: null }, scopeName: (s) => (s.task === null ? 'All' : s.job === null ? `Task ${s.task}` : `Task ${s.task} · Job ${s.job}`), onScope: (s) => scopes.push(s), onQueue: () => {}, onHelp: () => {}, onRetry: () => { retried += 1; } });
  bar.setProgress(36, 120, 31);
  assert.doesNotMatch(bar.element.textContent, /37/, 'the place is said once, in the floating bar (#2081)');
  assert.equal(bar.element.querySelector('.annot-queue-btn'), null, 'the queue button sits in the floating bar, also in full screen');
  assert.match(bar.element.textContent, /31 of 120 labeled/, 'the count says of how many');
  assert.equal(bar.element.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '26');
  assert.equal(bar.element.querySelector('.annot-back'), null, 'the way back is the project crumb of the shell (#1669)');
  assert.equal(bar.element.querySelector('.lang-switch'), null, 'the language is in the top bar of the shell');
  bar.setSave('saved');
  assert.equal(bar.element.querySelector('.annot-save').textContent, 'Saved');
  assert.equal(bar.element.querySelector('.annot-retry').hidden, true);
  bar.setSave('failed');
  assert.equal(bar.element.querySelector('.annot-retry').hidden, false);
  bar.element.querySelector('.annot-retry').click();
  assert.equal(retried, 1);
  assert.equal(v.saveText('idle'), '');
  const scope = bar.element.querySelector('.annot-crumb .annot-scope');
  assert.equal(scope.querySelector('#annot-task .ipk-value').textContent, 'Task 2', 'the queue is a task picker (#1701)');
  bar.setScope({ task: 9, job: 3 });
  assert.equal(scope.querySelector('#annot-task .ipk-value').textContent, 'Task 9');
  assert.equal(scope.querySelector('#annot-job').hidden, false);
  assert.deepEqual(scopes, []);
  const unsent = bar.element.querySelector('.annot-unsent');
  assert.equal(unsent.hidden, true);
  bar.setUnsent(4);
  assert.equal(unsent.hidden, false);
  assert.equal(unsent.textContent, '4 not sent');
  bar.setUnsent(0);
  assert.equal(unsent.hidden, true);
  bar.setUnsent(null);
  assert.equal(unsent.hidden, true);
});

test('#1419: the queue marks the image now, the labeled ones and the failed ones, and a tile opens its image', () => {
  const picked = [];
  const list = v.queueList({ thumb: (id) => `/t/${id}`, onPick: (at) => picked.push(at), onFilter: () => {} });
  const items = [{ id: 'a', name: 'a', classes: ['x'] }, { id: 'b', name: 'b' }, { id: 'c', name: 'c' }];
  list.render(items, [0, 1, 2], 1, new Set(['c']));
  const rows = list.element.querySelectorAll('.annot-tile');
  assert.equal(rows.length, 3);
  assert.equal(rows[1].getAttribute('aria-current'), 'true');
  assert.deepEqual([...list.element.querySelectorAll('.annot-tile .annot-dot')].map((d) => d.className.trim()), ['annot-dot is-done', 'annot-dot', 'annot-dot is-failed']);
  assert.equal(rows[2].getAttribute('aria-label'), '3. c, Not saved', 'the place, the name and the state are said');
  rows[2].click();
  assert.deepEqual(picked, [2]);
  list.render(items, [1], 1, new Set());
  assert.equal(list.element.querySelectorAll('.annot-tile').length, 1);
});

test('#3469: the queue draws only the lines of tiles in sight, two per line, and scrolls to the image now in a queue of 20,000', () => {
  const list = v.queueList({ thumb: (id) => `/t/${id}`, onPick: () => {}, onFilter: () => {} });
  const ol = list.element.querySelector('.annot-rows');
  let top = 0;
  Object.defineProperty(ol, 'scrollTop', { get: () => top, set: (value) => { top = value; }, configurable: true });
  Object.defineProperty(ol, 'clientHeight', { get: () => 540, configurable: true });
  const items = Array.from({ length: 20000 }, (_, i) => ({ id: `i${i}`, name: `i${i}`, classes: i % 2 ? ['x'] : [] }));
  const rows = items.map((_, i) => i);
  list.render(items, rows, 0, new Set());
  assert.equal(ol.querySelectorAll('.annot-tile').length, 40, 'a grid 540 px high needs its 6 lines and 6 more on each side: at least 20 lines of 2 tiles');
  const gaps = ol.querySelectorAll('.annot-rows-gap');
  assert.equal(gaps[0].style.height, '0px');
  assert.equal(gaps[1].style.height, `${(10000 - 20) * 90}px`, 'the spacer keeps the height of the lines not drawn');
  list.render(items, rows, 15000, new Set());
  assert.equal(top, 7501 * 90 - 540, 'the grid scrolls so the line of the image now is the last line in sight');
  const current = ol.querySelector('.annot-tile.is-current');
  assert.equal(current.querySelector('.annot-tile-n').textContent, '15,001');
  assert.equal(current.closest('li').getAttribute('aria-posinset'), '15001');
  assert.equal(current.closest('li').getAttribute('aria-setsize'), '20000');
  top = 0;
  ol.dispatchEvent(new window.Event('scroll'));
  assert.equal(ol.querySelector('.annot-tile-n').textContent, '1', 'a scroll draws the tiles it brings in sight');
  top = 7501 * 90 - 540;
  list.render(items, [3, 5, 7], 15000, new Set());
  assert.equal(ol.querySelectorAll('.annot-tile').length, 3, 'a filter that keeps three tiles draws them, wherever the grid was scrolled');
  assert.deepEqual([...ol.querySelectorAll('.annot-rows-gap')].map((g) => g.style.height), ['0px', '0px']);
});

/** Stands for the browser's ResizeObserver: the test calls the observers when the queue opens. */
class FakeResizeObserver {
  static made = [];

  constructor(callback) { this.callback = callback; FakeResizeObserver.made.push(this); }

  observe() {}
}

test('a queue opened after the image changed scrolls to the image now', () => {
  globalThis.ResizeObserver = FakeResizeObserver;
  const list = v.queueList({ thumb: (id) => `/t/${id}`, onPick: () => {}, onFilter: () => {} });
  delete globalThis.ResizeObserver;
  const ol = list.element.querySelector('.annot-rows');
  let top = 0;
  let height = 0;   // closed: no height
  Object.defineProperty(ol, 'scrollTop', { get: () => top, set: (value) => { top = value; }, configurable: true });
  Object.defineProperty(ol, 'clientHeight', { get: () => height, configurable: true });
  const items = Array.from({ length: 20000 }, (_, i) => ({ id: `i${i}`, name: `i${i}` }));
  list.render(items, items.map((_, i) => i), 15000, new Set());
  assert.equal(ol.querySelector('.annot-tile.is-current'), null, 'a closed queue cannot scroll');
  height = 540;
  FakeResizeObserver.made.at(-1).callback();
  assert.equal(top, 7501 * 90 - 540);
  assert.equal(ol.querySelector('.annot-tile.is-current .annot-tile-n').textContent, '15,001');
});

test('#1419: the floating bar shows the place and the zoom, and Undo is off with nothing to undo', () => {
  const went = [];
  const bar = v.floatBar({ go: (w) => went.push(w), zoom: (d) => went.push(d), fit: () => went.push('fit'), undo: () => went.push('undo'), redo: () => went.push('redo') });
  bar.setPosition(0, 5);
  bar.setZoom(1.4);
  bar.setUndo(false, false);
  assert.equal(bar.element.querySelector('.annot-pos-input').value, '1');
  assert.match(bar.element.textContent, /\/ 5/);
  assert.match(bar.element.textContent, /1\.4×/, 'times the fitted size, not a percent of the pixels');
  assert.equal(bar.element.querySelector('.annot-undo').disabled, true);
  assert.equal(bar.element.querySelector('.annot-undo').title, 'Undo (Ctrl+Z)');
  assert.equal(bar.element.querySelector('.annot-redo').getAttribute('aria-keyshortcuts'), 'Control+Shift+Z Control+Y');
  for (const b of bar.element.querySelectorAll('button:not(.annot-full)')) b.click();
  assert.deepEqual(went, ['first', 'prev', 'next', 'last', -1, 1, 'fit']);
  assert.equal(bar.element.querySelector('.annot-queue-btn'), null, 'no queue button without onQueue');
});

test('area8 r2: at fit, zoom out and Fit are off and the zoom reads 1×; at the maximum, zoom in is off', () => {
  const bar = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {} });
  const button = (name) => bar.element.querySelector(`[aria-label="${name}"]`);
  assert.match(bar.element.querySelector('.annot-float-zoom').textContent, /^1×$/);
  assert.equal(button('annotator.zoom_out').disabled, true);
  assert.equal(button('annotator.fit_named').disabled, true);
  assert.equal(button('annotator.zoom_in').disabled, false);
  bar.setZoom(12, 12);
  assert.equal(button('annotator.zoom_out').disabled, false);
  assert.equal(button('annotator.fit_named').disabled, false);
  assert.equal(button('annotator.zoom_in').disabled, true);
});

test('#3697: the zoom says on hover how much of the image\'s own pixels it shows', () => {
  assert.equal(v.realPixels(1, 8), 100);
  assert.equal(v.realPixels(12, 12), 800);
  assert.equal(v.realPixels(2, 32), 50);
  assert.equal(v.realPixels(1, 1), null);
  assert.equal(v.realPixels(1, Infinity), null);
  const bar = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {} });
  const zoom = bar.element.querySelector('.annot-float-zoom');
  assert.match(zoom.title, /^annotator\.zoom_level$/);
  bar.setZoom(2, 16);
  assert.match(zoom.title, /^annotator\.zoom_level_px/);
});

test('#1661, #2081: the floating bar has the queue button (pressed while the queue is open) and the full screen button', () => {
  let toggled = 0;
  const bar = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {}, onQueue: () => { toggled += 1; } });
  const queue = bar.element.querySelector('.annot-queue-btn');
  queue.click();
  assert.equal(toggled, 1);
  bar.setQueueOpen(false);
  assert.equal(queue.getAttribute('aria-pressed'), 'false');
  assert.equal(queue.getAttribute('aria-controls'), 'annot-queue');
  assert.equal(bar.full.closest('.annot-float'), bar.element);
});

test('the queue button goes on top of the tool column; copy and delete of the selected shape end the bar, off without a selection', () => {
  const went = [];
  const rail = document.createElement('nav');
  rail.append(document.createElement('button'));
  const bar = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {}, onQueue: () => went.push('queue'), rail, edit: { duplicate: () => went.push('copy'), remove: () => went.push('delete') } });
  assert.equal(rail.firstElementChild.classList.contains('annot-queue-btn'), true, 'the queue switch heads the tool column');
  assert.equal(bar.element.querySelector('.annot-queue-btn'), null, 'and leaves the row');
  const copy = bar.element.querySelector('.annot-duplicate');
  const remove = bar.element.querySelector('.annot-delete');
  assert.equal(bar.element.lastElementChild.lastElementChild, remove, 'delete ends the edit group, the last of the bar');
  assert.deepEqual([copy.disabled, remove.disabled], [true, true], 'nothing selected yet');
  assert.equal(copy.title, 'Copy (Ctrl+D)');
  assert.equal(remove.getAttribute('aria-label'), 'Delete the shape');
  bar.setSelection(true);
  copy.click();
  remove.click();
  rail.firstElementChild.click();
  assert.deepEqual(went, ['copy', 'delete', 'queue']);
  const pose = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {}, edit: { duplicate: () => {}, remove: () => {}, whole: 'pose' } });
  assert.equal(pose.element.querySelector('.annot-delete').getAttribute('aria-label'), 'Delete the pose', 'in keypoints the button takes the whole pose');
  const poly = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {}, edit: { duplicate: () => {}, remove: () => {}, whole: 'polygon' } });
  assert.equal(poly.element.querySelector('.annot-delete').getAttribute('aria-label'), 'Delete the polygon', 'in segmentation the tip does not speak of poses');
  assert.equal(v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {} }).element.querySelector('.annot-delete'), null, 'no shapes, no such buttons');
});

test('#1630: the floating bar has a Redo button, on only when there is something to redo', () => {
  const went = [];
  const bar = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => went.push('undo'), redo: () => went.push('redo') });
  const redo = bar.element.querySelector('.annot-redo');
  assert.equal(redo.getAttribute('aria-label'), 'Redo');   // an icon button, as in Continuous Learning
  assert.equal(redo.disabled, true);
  bar.setUndo(true, true);
  assert.equal(redo.disabled, false);
  bar.element.querySelector('.annot-undo').click();
  redo.click();
  assert.deepEqual(went, ['undo', 'redo']);
  bar.setUndo(true, false);
  assert.equal(redo.disabled, true);
});

test('#1419: the panel switches between Classes and Info and keeps the "next after labeling" choice', () => {
  localStorage.clear();
  const choices = [];
  const panel = v.sidePanel({ picker: document.createElement('div'), advance: true, onAdvance: (on) => choices.push(on) });
  const [classes, info] = panel.element.querySelectorAll('[role="tab"]');
  assert.equal(classes.getAttribute('aria-selected'), 'true');
  assert.equal(panel.element.querySelectorAll('[role="tab"]').length, 2, 'no Shapes tab without shapes');
  info.click();
  assert.equal(info.getAttribute('aria-selected'), 'true');
  assert.equal(panel.element.querySelector('#annot-tab-classes').hidden, true);
  panel.setInfo([['File', 'a.png']]);
  assert.match(panel.element.querySelector('.annot-info').textContent, /Filea\.png/);
  const box = panel.element.querySelector('#annot-advance');
  assert.equal(box.closest('[role="tabpanel"]'), null, 'the choice sits under the tabs, in every tab, as in Continuous Learning');
  assert.equal(panel.element.lastElementChild, box.closest('label'));
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.deepEqual(choices, [false]);
  localStorage.clear();
});

test('#1661: with a shape list the panel has Classes | Shapes (with its count) | Info, and no "next" choice without onAdvance', () => {
  localStorage.clear();
  let count = 0;
  const list = { element: document.createElement('ul'), count: () => count };
  const panel = v.sidePanel({ picker: document.createElement('div'), shapes: list });
  const tabs = [...panel.element.querySelectorAll('[role="tab"]')];
  assert.deepEqual(tabs.map((b) => b.textContent), ['Classes', 'Shapes', 'Info']);
  assert.equal(panel.element.querySelector('#annot-advance'), null);
  count = 4;
  panel.refresh();
  assert.equal(tabs[1].textContent, 'Shapes4');
  tabs[1].click();
  assert.equal(panel.element.querySelector('#annot-tab-shapes').hidden, false);
  assert.ok(panel.element.querySelector('#annot-tab-shapes').contains(list.element));
  localStorage.clear();
});

test('#4085: in detection the tab of the shapes is called Boxes, as in Continuous Learning', () => {
  localStorage.clear();
  const panel = v.sidePanel({ picker: document.createElement('div'), shapes: { element: document.createElement('ul'), count: () => 0 }, shapesText: 'annotator.tab_boxes' });
  assert.deepEqual([...panel.element.querySelectorAll('[role="tab"]')].map((b) => b.textContent), ['Classes', 'Boxes', 'Info']);
});

test('#4078: with notes the panel has a Notes tab after Info, with the count of the open notes, and showNotes opens it', () => {
  localStorage.clear();
  const notes = { element: document.createElement('section'), count: () => 2 };
  const panel = v.sidePanel({ picker: document.createElement('div'), notes });
  const tabs = [...panel.element.querySelectorAll('[role="tab"]')];
  assert.equal(tabs.length, 3);
  assert.match(tabs[2].textContent, /2$/);
  panel.showNotes();
  assert.equal(tabs[2].getAttribute('aria-selected'), 'true');
  assert.ok(panel.element.querySelector('#annot-tab-notes').contains(notes.element));
  assert.equal(panel.element.querySelector('#annot-tab-notes').hidden, false);
  localStorage.clear();
});

test('#1419: the conflict notice offers to read the image again', () => {
  let reloaded = 0;
  const notice = v.conflictNotice(() => { reloaded += 1; });
  assert.equal(notice.hidden, true);
  assert.match(notice.textContent, /changed somewhere else/);
  notice.querySelector('.annot-reload').click();
  assert.equal(reloaded, 1);
});

test('#1428, #3960: the top bar has the one extra action of the project type as a plain button, read when drawn and pressed; no "Label | Review" switch', () => {
  const base = { compare: '/c', project: 'Cats', scope: { task: null, job: null }, scopeName: () => 'All', onScope: () => {}, onHelp: () => {}, onRetry: () => {} };
  assert.equal(v.topBar(base).element.querySelector('.annot-action'), null);
  assert.equal(v.topBar({ ...base, action: () => null }).element.querySelector('.annot-action'), null);
  let clicked = 0;
  const one = v.topBar({ ...base, action: () => ({ label: 'Edit in FiftyOne', onclick: () => { clicked += 1; } }) });
  document.body.append(one.element);
  assert.equal(one.element.querySelector('.menu-wrap'), null, 'a button, never a menu of one item');
  assert.equal(one.element.querySelector('.annot-mode'), null, 'the status chips are the one switch');
  one.element.querySelector('.annot-action').click();
  assert.equal(clicked, 1);
  assert.equal(one.element.querySelector('.annot-action').textContent, 'Edit in FiftyOne');
  one.element.remove();
});

test('#3422: the action shows whether it is on and why, again on refreshAction', () => {
  const base = { compare: '/c', project: 'Cats', scope: { task: null, job: null }, scopeName: () => 'All', onScope: () => {}, onHelp: () => {}, onRetry: () => {} };
  let off = false;
  const bar = v.topBar({ ...base, action: () => ({ label: 'Suggest', reason: off ? 'Nothing left' : 'Hint', disabled: off, onclick: () => {} }) });
  const button = bar.element.querySelector('.annot-action');
  assert.equal(button.getAttribute('aria-disabled'), 'false');
  assert.equal(button.title, 'Hint');
  off = true;
  bar.refreshAction();
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  assert.equal(button.disabled, false, '#3697: it stays focusable, so its hint shows on hover and focus');
  assert.equal(button.title, 'Nothing left');
  assert.equal(button.getAttribute('aria-label'), 'Suggest. Nothing left', 'a screen reader hears why');
  assert.equal(button.textContent, 'Suggest');
});

test('#3697: the action does nothing while it is off', () => {
  const base = { compare: '/c', project: 'Cats', scope: { task: null, job: null }, scopeName: () => 'All', onScope: () => {}, onHelp: () => {}, onRetry: () => {} };
  let clicked = 0;
  const bar = v.topBar({ ...base, action: () => ({ label: 'Suggest', reason: 'Nothing left', disabled: true, onclick: () => { clicked += 1; } }) });
  bar.element.querySelector('.annot-action').click();
  assert.equal(clicked, 0);
});

test('#2058: the shortcuts dialog has the switch of the one-key shortcuts and it changes the page keys', () => {
  setMessages({ 'annotator.help': 'Shortcuts', 'hotkeys.one_key': 'One-key shortcuts', 'hotkeys.on': 'on', 'hotkeys.off': 'off', 'hotkeys.one_key_help': 'Hint' }, 'en');
  let enabled = true;
  const dialog = v.helpDialog([{ label: 'D', description: 'Next' }], { isEnabled: () => enabled, setEnabled: (on) => { enabled = on; } });
  const box = dialog.querySelector('#help-one-key');
  assert.equal(box.getAttribute('role'), 'switch');
  assert.equal(box.checked, true);
  assert.match(dialog.textContent, /One-key shortcuts:\s?on/);
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.equal(enabled, false);
  assert.match(dialog.textContent, /One-key shortcuts:\s?off/);
});

test('#4400: the header button is the keyboard icon named Keyboard shortcuts (?), and the dialog links to change the keys', () => {
  setMessages({ 'annotator.help': 'Shortcuts', 'annotator.keyboard': 'Keyboard shortcuts (?)', 'annotator.change_keys': 'Change keys', 'hotkeys.one_key': 'One', 'hotkeys.on': 'on', 'hotkeys.off': 'off', 'hotkeys.one_key_help': 'Hint' }, 'en');
  let opened = 0;
  const bar = v.topBar({ compare: '/c', project: 'Cats', scope: { task: null, job: null }, scopeName: () => 'All', onScope: () => {}, onHelp: () => { opened += 1; }, onRetry: () => {} });
  const button = bar.element.querySelector('.annot-help-btn');
  assert.equal(button.getAttribute('aria-label'), 'Keyboard shortcuts (?)');
  assert.equal(button.getAttribute('title'), 'Keyboard shortcuts (?)');
  assert.ok(button.querySelector('svg'));
  assert.notEqual(button.textContent.trim(), '?');
  button.click();
  assert.equal(opened, 1);
  const dialog = v.helpDialog([{ label: 'D', description: 'Next' }], { isEnabled: () => true, setEnabled: () => {} });
  const link = dialog.querySelector('a.annot-change-keys');
  assert.equal(link.getAttribute('href'), '/settings#shortcuts');
  assert.equal(link.textContent, 'Change keys');
});

test('the help lists the shortcuts in the groups of Continuous Learning, each keeping the order of the list (#4091)', () => {
  setMessages({ 'annotator.keys_general': 'General', 'annotator.keys_images': 'Images', 'annotator.keys_classes': 'Classes', 'annotator.keys_tools': 'Tools', 'annotator.keys_shapes': 'Shapes', 'annotator.keys_boxes': 'Boxes', 'annotator.keys_brush': 'Brush and eraser', 'annotator.keys_segment': 'Segment by click', 'annotator.keys_suggestions': 'Suggestions', 'annotator.keys_view': 'View', 'annotator.keys_other': 'Other' }, 'en');
  const rows = [
    { id: 'annotator.fit', label: 'F', description: 'Fit' }, { id: 'annotator.next', label: 'D', description: 'Next' },
    { id: 'annotator.undo', label: 'Ctrl+Z', description: 'Undo' }, { id: 'shapes.delete', label: 'Del', description: 'Delete' },
    { id: 'digit.1', label: '1–3', description: 'Class' }, { id: 'shapes.tool.box', label: 'B', description: 'Box' },
    { id: 'shapes.key_click', label: 'Enter', description: 'Click' }, { id: 'review.accept', label: 'A', description: 'Accept' },
    { id: 'x', label: 'X', description: 'Else' }, { id: 'annotator.nudge', label: '←', description: 'Move' },
    { id: 'annotator.resize', label: 'Ctrl+←', description: 'Resize' }, { id: 'annotator.duplicate', label: 'Ctrl+D', description: 'Copy' },
    { id: 'shapes.help_brush_size', label: '[ / ]', description: 'Size' }, { id: 'shapes.help_sam_box', label: 'Drag', description: 'Box' },
    { id: 'shapes.copy_prev', label: 'Shift + D', description: 'Copy previous' }, { id: 'annotator.tool_back', label: 'Esc', description: 'Select' },
    { id: 'annotator.not_here', label: 'N', description: 'Not here' },
  ];  // the keys on the shape keep their own order (#3172): move, resize, copy, delete
  assert.deepEqual(v.helpGroups(rows, 'segmentation').map((g) => [g.title, g.rows.map((r) => r.label)]), [
    ['General', ['Ctrl+Z', 'Esc']], ['Images', ['D', 'Shift + D']], ['Classes', ['1–3', 'N']], ['Tools', ['B']], ['Shapes', ['←', 'Ctrl+←', 'Ctrl+D', 'Del', 'Enter']],
    ['Brush and eraser', ['[ / ]']], ['Segment by click', ['Drag']], ['Suggestions', ['A']], ['View', ['F']], ['Other', ['X']],
  ]);
  assert.equal(v.helpGroups(rows, 'detection')[4].title, 'Boxes', 'detection names the group as its tab');
  const dialog = v.helpDialog(rows.slice(0, 2), { isEnabled: () => true, setEnabled() {} }, 'detection');
  assert.deepEqual([...dialog.querySelectorAll('.annot-keys-group h3')].map((h) => h.textContent), ['Images', 'View']);
});

test('#2961: a shortcut with alternatives gets one key cap each, the comma between them', () => {
  const dialog = v.helpDialog([{ label: 'Ctrl+Shift+Z, Ctrl+Y', description: 'Redo' }], { isEnabled: () => true, setEnabled() {} });
  const dt = dialog.querySelector('.annot-keys dt');
  assert.deepEqual([...dt.querySelectorAll('kbd')].map((k) => k.textContent), ['Ctrl+Shift+Z', 'Ctrl+Y']);
  assert.equal(dt.textContent, 'Ctrl+Shift+Z, Ctrl+Y');
});

test('#2061: the save state is not a live region; only a failure or a conflict is said, in an alert', () => {
  setMessages({ 'annotator.save_failed': 'Not saved' }, 'en');
  const bar = v.topBar({ compare: '/', project: 'Cats', projectId: 1, scope: { task: null, job: null }, scopeName: () => 'All', onScope() {}, onQueue() {}, onHelp() {}, onRetry() {} });
  const alert = bar.element.querySelector('[role="alert"]');
  assert.equal(bar.element.querySelector('.annot-save').getAttribute('aria-live'), null);
  bar.setSave('saving');
  bar.setSave('saved');
  assert.equal(alert.textContent, '');
  bar.setSave('failed');
  assert.equal(alert.textContent, 'Not saved');
  bar.setSave('saved');
  assert.equal(alert.textContent, '', 'the alert goes away with the failure');
});

test('#2064, #1669: the annotator has one heading, the step, as the title of Continuous Learning (the project is in the breadcrumb)', () => {
  setMessages({ 'step.annotations': 'Annotate' }, 'en');
  const bar = v.topBar({ compare: '/', project: 'Cats', projectId: 1, scope: { task: null, job: null }, scopeName: () => 'All', onScope() {}, onQueue() {}, onHelp() {}, onRetry() {} });
  const headings = bar.element.querySelectorAll('h1');
  assert.equal(headings.length, 1);
  assert.equal(headings[0].textContent, 'Annotate');
  assert.equal(headings[0].className, 'annot-title', 'a visible title');
});

test('#1669: the header row does not repeat the name of the project, which the breadcrumb and the sidebar show', () => {
  const bar = v.topBar({ compare: '/', project: 'Explore', projectId: 1, scope: { task: null, job: null }, scopeName: () => 'All', onScope() {}, onQueue() {}, onHelp() {}, onRetry() {} });
  assert.doesNotMatch(bar.element.textContent, /Explore/);
  assert.equal(bar.element.querySelector('h1').hasAttribute('translate'), false);
});

test('#1668: the conflict dialog says both sides and gives the choice; closing it keeps the saved labels', async () => {
  setMessages({
    'annotator.conflict_title': 'This image changed elsewhere', 'annotator.conflict_text': '"{name}" was saved elsewhere.', 'annotator.conflict_saved_one': 'Saved now: {n} label',
    'annotator.conflict_saved_other': 'Saved now: {n} labels', 'annotator.conflict_mine_one': 'On this screen: {n} label', 'annotator.conflict_mine_other': 'On this screen: {n} labels',
    'annotator.conflict_keep_saved': 'Keep the saved one', 'annotator.conflict_use_mine': 'Use mine', 'common.close': 'Close',
  }, 'en');
  const asked = v.conflictDialog({ name: 'a.png', saved: 1, mine: 3 });
  let dlg = document.querySelector('dialog.annot-conflict');
  assert.match(dlg.textContent, /"a\.png" was saved elsewhere/);
  assert.match(dlg.textContent, /Saved now: 1 label(?!s)/);
  assert.match(dlg.textContent, /On this screen: 3 labels/);
  assert.equal(document.activeElement, dlg.querySelector('[data-act="saved"]'));
  dlg.querySelector('[data-act="mine"]').click();
  assert.equal(await asked, 'mine');
  assert.equal(document.querySelector('dialog.annot-conflict'), null);
  const closed = v.conflictDialog({ name: 'a.png', saved: 0, mine: 1 });
  dlg = document.querySelector('dialog.annot-conflict');
  dlg.querySelector('[data-act="close"]').click();
  assert.equal(await closed, 'saved');
});

test('the stage is laid out as in Continuous Learning: name line, rail and canvas, then the toolbar as a row under the canvas', () => {
  const canvas = document.createElement('div');
  const rail = document.createElement('nav');
  const bar = document.createElement('div');
  const name = document.createElement('div');
  const stage = v.stageSection({ head: [name], rail, canvas: [canvas, null], bar: [bar] });
  assert.deepEqual([...stage.children].map((c) => c.className), ['annot-stage-head', 'annot-work', 'annot-toolbar']);
  assert.equal(stage.querySelector('.annot-work').firstElementChild, rail);
  assert.equal(stage.querySelector('.annot-canvas').firstElementChild, canvas);
  assert.equal(stage.querySelector('.annot-toolbar').firstElementChild, bar);   // the bar is not inside the canvas, so it never covers the image
  assert.equal(canvas.closest('.annot-toolbar'), null);
});

test('#3334: the hint of the drawing tool is a line between the image and the toolbar, never over the image', () => {
  const canvas = document.createElement('div');
  const hint = document.createElement('p');
  const stage = v.stageSection({ head: [], canvas: [canvas], hint, bar: [] });
  assert.deepEqual([...stage.children].map((c) => c.className), ['annot-stage-head', 'annot-work', 'annot-hint', 'annot-toolbar']);
  assert.equal(hint.closest('.annot-canvas'), null);
  assert.equal(v.stageSection({ head: [], canvas: [canvas], bar: [] }).querySelector('.annot-hint'), null, 'detection has no hint line');
});

test('the name line of the stage shows the file name and the size in pixels', () => {
  const node = document.createElement('div');
  v.showImageName(node, { name: 'a.jpg', width: 640, height: 480 });
  assert.equal(node.querySelector('.annot-name').textContent, 'a.jpg');
  assert.equal(node.querySelector('.annot-name').dataset.tip, 'a.jpg', 'a name the style sheet cuts shows whole in the focus tip (#3856)');
  assert.match(node.querySelector('.annot-dims').textContent, /640 × 480 px/);
  v.showImageName(node, { name: 'b.jpg' });
  assert.equal(node.querySelector('.annot-dims'), null);
});

test('#4084: the name line says the place in the list, the list and the size, as in Continuous Learning', () => {
  setMessages({ 'annotator.place_of': '{at} of {total}' }, 'en');
  const node = document.createElement('div');
  v.showImageName(node, { name: 'a.jpg', width: 640, height: 480 }, { at: 0, total: 40, list: 'Annotated' });
  assert.equal(node.querySelector('.annot-dims').textContent, '1 of 40 · Annotated · 640 × 480 px');
  v.showImageName(node, { name: 'a.jpg' }, { at: 1, total: 0, list: 'All' });
  assert.equal(node.querySelector('.annot-dims').textContent, 'All', 'no total yet: no place');
});

test('#4084: with saveInLine the save state and Retry leave the top bar for the line of the name', () => {
  setMessages({ 'annotator.save_failed': 'Not saved', 'annotator.retry': 'Try again' }, 'en');
  const bar = v.topBar({ compare: '', project: 'P', projectId: 1, scope: { task: null, job: null }, scopeName: () => 'All', onScope: () => {}, onHelp: () => {}, onRetry: () => {}, saveInLine: true });
  assert.equal(bar.element.querySelector('.annot-save'), null);
  assert.equal(bar.element.querySelector('.annot-retry'), null);
  bar.setSave('failed');
  assert.equal(bar.saveGroup?.querySelector('.annot-retry')?.hidden, false);
  assert.equal(bar.saveGroup?.querySelector('.annot-save')?.className, 'annot-save is-failed');
  assert.equal(v.topBar({ compare: '', project: 'P', projectId: 1, scope: { task: null, job: null }, scopeName: () => 'All', onScope: () => {}, onHelp: () => {}, onRetry: () => {} }).saveGroup, null, 'the review keeps them in its bar');
});

test('a tile of the queue shows its place, has the file name as its tooltip, and the queue has its title and legend (#3420, #3469)', () => {
  const queue = v.queueList({ thumb: () => '', onPick: () => {}, onFilter: () => {} });
  queue.render([{ id: 'a', name: '000000000009.jpg', classes: [] }], [0], 0, new Set());
  const tile = queue.element.querySelector('.annot-tile');
  assert.equal(tile.querySelector('.annot-tile-n').textContent, '1');
  assert.equal(tile.title, '000000000009.jpg', 'the whole name, in the tooltip');
  assert.equal(tile.getAttribute('aria-label'), '1. 000000000009.jpg, annotator.row_todo');
  assert.equal(tile.querySelector('img').getAttribute('loading'), 'lazy');
  assert.equal(queue.element.querySelector('.annot-queue-title').textContent, 'annotator.queue');
  queue.setTitle('Images to annotate');
  assert.equal(queue.element.getAttribute('aria-labelledby'), 'annot-queue-title');
  assert.equal(queue.element.querySelector('.annot-queue-title').textContent, 'Images to annotate');
  assert.equal(queue.element.querySelectorAll('.annot-queue-legend .annot-legend-item').length, 2, 'the legend of the dots');
});

test('#1669: a status chip that keeps no image says so in the queue, and the note goes once rows come back', () => {
  const list = v.queueList({ thumb: (id) => `/t/${id}`, onPick: () => {} });
  const none = list.element.querySelector('.annot-queue-none');
  assert.equal(list.element.querySelector('select'), null, 'the status chips filter it: no menu of its own');
  const items = [{ id: 'a', name: 'a', classes: [] }];
  list.render(items, [], -1, new Set());
  assert.equal(none.hidden, false);
  list.render(items, [0], 0, new Set());
  assert.equal(none.hidden, true);
});

test('#2966: a classification conflict names the classes of both sides, since two counts of 1 cannot tell them apart', async () => {
  setMessages({
    'annotator.conflict_title': 'This image changed elsewhere', 'annotator.conflict_text': '"{name}" was saved elsewhere.', 'annotator.conflict_saved_class': 'Saved now: {name}',
    'annotator.conflict_mine_class': 'On this screen: {name}', 'annotator.conflict_no_class': 'no class', 'annotator.conflict_keep_saved': 'Keep the saved one',
    'annotator.conflict_use_mine': 'Use mine', 'common.close': 'Close',
  }, 'en');
  const asked = v.conflictDialog({ name: 'a.png', saved: 1, mine: 0, savedClasses: ['rose'], mineClasses: [] });
  const dlg = document.querySelector('dialog.annot-conflict');
  assert.match(dlg.textContent, /Saved now: rose/);
  assert.match(dlg.textContent, /On this screen: no class/);
  dlg.querySelector('[data-act="saved"]').click();
  assert.equal(await asked, 'saved');
});

test('#3337: with merge the bar has a Merge button, off until two polygons are selected; without it there is none', () => {
  const merged = [];
  const bar = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {}, edit: { duplicate: () => {}, remove: () => {}, whole: 'polygon', merge: () => merged.push(1) } });
  const button = bar.element.querySelector('.annot-merge');
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  assert.equal(button.getAttribute('aria-keyshortcuts'), 'J');
  bar.setMerge(true);
  button.click();
  assert.deepEqual(merged, [1]);
  const plain = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {}, edit: { duplicate: () => {}, remove: () => {} } });
  assert.equal(plain.element.querySelector('.annot-merge'), null);
  plain.setMerge(true);
});

test('#4082: the bar groups go, view and edit as in Continuous Learning, and the Fill button shows the step and steps it', () => {
  setMessages({ 'annotator.fill_button': 'Fill {value}%', 'annotator.fill_named': 'How much the shapes are filled (O)' }, 'en');
  let pressed = 0;
  const bar = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {}, fill: () => { pressed += 1; } });
  const groups = [...bar.element.children].map((group) => group.className);
  assert.deepEqual(groups, ['annot-float-group annot-float-nav', 'annot-float-group annot-float-view', 'annot-float-group annot-float-edit']);
  assert.equal(bar.element.querySelector('.annot-float-sep'), null, 'no separators: the groups keep apart');
  const fill = bar.element.querySelector('.annot-fill');
  assert.equal(fill.closest('.annot-float-view') !== null, true, 'Fill sits with zoom and fit');
  assert.equal(fill.getAttribute('aria-keyshortcuts'), 'O');
  bar.setFill(20);
  assert.equal(fill.querySelector('.annot-fill-words').textContent, 'Fill 20%');
  assert.equal(fill.querySelector('.annot-fill-value').textContent, '20%');
  assert.equal(fill.getAttribute('aria-label'), 'Fill 20%');
  fill.click();
  assert.equal(pressed, 1);
  assert.equal(v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {} }).element.querySelector('.annot-fill'), null, 'no shapes to fill, no button');
});

test('#4092: the queue of the annotate screen has the class filter, frames a person label solid and a suggestion dashed, counts the shapes and fades an image that left the list', () => {
  setMessages({ 'annotator.queue_class': 'Class', 'annotator.queue_class_all': 'All classes', 'annotator.legend_person': 'Labeled by a person', 'annotator.legend_suggestion': 'Suggestion, not a label yet', 'annotator.state_done': 'Complete', 'annotator.row_progress': 'In progress', 'annotator.state_empty': 'No object', 'annotator.state_shapes_one': '{n} shape', 'annotator.state_shapes_other': '{n} shapes' }, 'en');
  const classes = ['cat'];
  const chosen = [];
  const list = v.queueList({ thumb: (id) => `/t/${id}`, onPick: () => {}, classes, shapes: true, onClass: (name) => chosen.push(name) });
  const select = list.element.querySelector('#annot-queue-class');
  assert.deepEqual([...select.options].map((o) => o.textContent), ['All classes', 'cat']);
  assert.deepEqual([...list.element.querySelectorAll('.annot-legend-item')].map((i) => i.textContent), ['Labeled by a person', 'Suggestion, not a label yet', 'Complete', 'In progress', 'No object']);
  const items = [{ id: 'a', name: 'a.png', classes: ['cat'], labels: 2 }, { id: 'b', name: 'b.png', classes: [], labels: 0, suggestions: 1 }, { id: 'c', name: 'c.png', classes: [], labels: 0 }];
  classes.push('dog');   // a class made while annotating joins the filter at the next redraw
  list.render(items, [0, 1, 2], 0, new Set(), (item) => item.id !== 'b');
  const tiles = [...list.element.querySelectorAll('.annot-tile')];
  assert.deepEqual(tiles.map((tile) => ['is-person', 'is-suggested', 'is-stale'].filter((c) => tile.classList.contains(c))), [['is-person'], ['is-suggested', 'is-stale'], []]);
  assert.equal(tiles[0].querySelector('.annot-tile-count').textContent, '2');
  assert.match(tiles[0].getAttribute('aria-label'), /, 2 shapes$/);
  assert.equal(tiles[2].querySelector('.annot-tile-count'), null, 'nothing drawn: no count');
  assert.deepEqual([...select.options].map((o) => o.value), ['', 'cat', 'dog']);
  select.value = 'dog';
  select.dispatchEvent(new window.Event('change'));
  select.value = '';
  select.dispatchEvent(new window.Event('change'));
  assert.deepEqual(chosen, ['dog', null]);
});

test('#4092: the marks of a tile: a person label wins over a suggestion, and a classification tile has no count', () => {
  assert.deepEqual(v.tileMarks({ id: 'a', name: 'a', labels: 1, suggestions: 2 }, true), { frame: ' is-person', count: 1 });
  assert.deepEqual(v.tileMarks({ id: 'a', name: 'a', labels: 0, reviewed: true, classes: [] }, true), { frame: ' is-person', count: 0 }, 'marked No object by a person');
  assert.deepEqual(v.tileMarks({ id: 'a', name: 'a', labels: 1, classes: ['cat'] }, false), { frame: ' is-person', count: 0 });
  assert.deepEqual(v.tileMarks({ id: 'a', name: 'a' }, true), { frame: '', count: 0 });
});

test('#4089: "Next image ready" shows beside the position only while it is said, as a status', () => {
  const bar = v.floatBar({ go: () => {}, zoom: () => {}, fit: () => {}, undo: () => {}, redo: () => {} });
  const mark = bar.element.querySelector('.annot-float-nav .annot-next-ready');
  assert.equal(mark.getAttribute('role'), 'status');
  assert.equal(mark.hidden, true);
  bar.setNextReady(true);
  assert.equal(mark.hidden, false);
  assert.equal(mark.querySelector('.annot-next-ready-text').textContent, 'shapes.sam_next_ready');
  bar.setNextReady(false);
  assert.equal(mark.hidden, true);
  assert.equal(mark.textContent, '');
});

test('#4075: under "Most useful first" a tile marks why its image is useful, in words for a screen reader', () => {
  setMessages({ 'annotator.reason_unsure': 'Unsure', 'annotator.reason_looks_new': 'Looks new' }, 'en');
  const reasons = { a: 'unsure', b: 'looks_new' };
  const list = v.queueList({ thumb: (id) => `/t/${id}`, onPick: () => {}, classes: [], reasonOf: (item) => reasons[item.id] ?? null });
  list.render([{ id: 'a', name: 'a.png' }, { id: 'b', name: 'b.png' }, { id: 'c', name: 'c.png' }], [1, 0, 2], 1, new Set());
  const tiles = [...list.element.querySelectorAll('.annot-tile')];
  assert.deepEqual(tiles.map((tile) => tile.querySelector('.annot-tile-reason')?.className ?? null), ['annot-tile-reason is-looks_new', 'annot-tile-reason is-unsure', null]);
  assert.match(tiles[0].getAttribute('aria-label'), /, Looks new$/);
  assert.equal(tiles[1].querySelector('.annot-tile-reason').title, 'Unsure');
});
