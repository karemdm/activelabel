import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/projects/4/annotate' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createFrameRange, rangeClass, rangeEnds, rangeReport } = await import('../../../../src/activelabel/web/static/js/cv/annotator/frame_range.js');
const { createBulkSteps } = await import('../../../../src/activelabel/web/static/js/cv/annotator/bulk_steps.js');
setMessages({
  'annotator.range_start': 'Start a range here', 'annotator.range_move': 'Move the start here', 'annotator.range_cancel': 'Cancel the range',
  'annotator.range_apply': 'Give {name} to frames {from}–{to}', 'annotator.range_title': 'Give {name} to a range of frames?',
  'annotator.range_body': 'Frames {from} to {to}.', 'annotator.range_action': 'Give {name}',
  'annotator.range_done_one': '{n} frame took {name}.', 'annotator.range_done_other': '{n} frames took {name}.',
  'annotator.range_kept_one': '{n} frame kept its label.', 'annotator.range_kept_other': '{n} frames kept their label.',
  'common.cancel': 'Cancel', 'annotator.undo': 'Undo', 'annotator.bulk_undone_one': '{n} frame put back.', 'annotator.bulk_undone_other': '{n} frames put back.',
}, 'en');

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

test('#4361: a range takes the only class of a frame, its ends in the order of the video, and says what it did', () => {
  assert.equal(rangeClass({ id: 'a', classes: ['cat'] }), 'cat');
  assert.equal(rangeClass({ id: 'a', classes: ['cat', 'dog'] }), null, 'several classes: nothing to give');
  assert.equal(rangeClass({ id: 'a' }), null);
  assert.equal(rangeClass(null), null);
  assert.deepEqual(rangeEnds({ frame: 40 }, { frame: 10 }), { from: 10, to: 40 });
  assert.equal(rangeReport({ changed: 2, labelled: 0, ids: [] }, 'cat'), '2 frames took cat.');
  assert.equal(rangeReport({ changed: 1, labelled: 1, ids: [] }, 'cat'), '1 frame took cat. 1 frame kept its label.');
});

/** A ruler, a queue of frames and the calls sent to the server. */
function screen() {
  const s = { at: 0, marks: [], calls: [], given: [], undone: [], items: [
    { id: 'a', video: 'v', frame: 2 }, { id: 'b', video: 'v', frame: 7, classes: ['cat'] }, { id: 'c', video: 'v', frame: 9 },
    { id: 'o', video: 'w', frame: 0, classes: ['cat'] }, { id: 'photo' },
  ] };
  s.ruler = { node: null, append(node) { this.node = node; }, mark: (id) => s.marks.push(id) };
  globalThis.fetch = async (url, init) => {
    s.calls.push([url, JSON.parse(init.body)]);
    const answer = url.endsWith('/bulk/undo') ? { restored: 2, revisions: { a: 'r1', c: 'r2' } } : { changed: 2, labelled: 1, ids: ['a', 'c'], undo: 'u' };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  s.steps = createBulkSteps({ projectId: 4, depth: () => 0, onUndone: (ids) => { s.undone.push(ids); } });
  s.range = createFrameRange({ ruler: s.ruler, projectId: 4, scope: () => ({ task: 3, job: null }), current: () => s.items[s.at], onDone: (done, name) => s.given.push([done.ids, name]), steps: s.steps });
  return s;
}

test('#4361: the start marks its frame, the range shows from another frame with a class, another video drops it', () => {
  const s = screen();
  const [start, apply] = s.ruler.node.children;
  const look = () => [start.textContent, start.getAttribute('aria-pressed'), apply.hidden];
  s.at = 4;
  s.range.show();
  assert.equal(s.ruler.node.hidden, true, 'nothing for an image that is not a frame');
  s.at = 0;
  s.range.show();
  assert.deepEqual(look(), ['Start a range here', 'false', true]);
  start.click();
  assert.deepEqual(look(), ['Cancel the range', 'true', true], 'on the start frame the same button cancels');
  s.at = 1;
  s.range.show();
  assert.deepEqual(look(), ['Move the start here', 'false', false]);
  assert.equal(apply.textContent, 'Give cat to frames 2–7');
  s.at = 2;
  s.range.show();
  assert.equal(apply.hidden, true, 'a frame without a class has nothing to give');
  s.at = 3;
  s.range.show();
  assert.deepEqual(look(), ['Start a range here', 'false', true], 'another video drops the start');
  assert.deepEqual(s.marks, ['a', null]);
});

test('#4361: the range asks, then sends the video, both ends, the class and the queue', async () => {
  const s = screen();
  const [start, apply] = s.ruler.node.children;
  s.range.show();
  start.click();
  s.at = 1;
  s.range.show();
  apply.click();
  await tick();
  document.querySelector('dialog[aria-label="Give cat to a range of frames?"]').close('cancel');
  await tick();
  assert.deepEqual(s.calls, [], 'no is no');
  apply.click();
  await tick();
  document.querySelector('dialog[aria-label="Give cat to a range of frames?"]').close('ok');
  await tick();
  await tick();
  assert.deepEqual(s.calls, [['/api/projects/4/labels/frame-range', { video: 'v', first: 'a', last: 'b', label: 'cat', task: 3, job: null }]]);
  assert.deepEqual(s.given, [[['a', 'c'], 'cat']]);
  assert.deepEqual(s.marks, ['a', null], 'the start goes once the range is given');
  const toasts = document.getElementById('toasts');
  assert.match(toasts.textContent, /2 frames took cat\. 1 frame kept its label\./);
  assert.equal(s.steps.canUndo(), true, '#4496: the range is one step of Undo');
  toasts.querySelector('.frame-range-undo').click();
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(s.calls.at(-1), ['/api/projects/4/labels/bulk/undo', { token: 'u' }]);
  assert.deepEqual(s.undone, [['a', 'c']]);
  assert.match(toasts.textContent, /2 frames put back\./);
  assert.equal(toasts.querySelector('.frame-range-undo'), null, 'its Undo is spent');
  assert.equal(s.steps.canUndo(), false, 'and Ctrl+Z has nothing of it left');
  toasts.replaceChildren();
});
