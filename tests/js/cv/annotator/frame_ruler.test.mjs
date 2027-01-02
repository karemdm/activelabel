import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/5/annotate' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createFrameRuler, frameCells, frameOrder, framesOf, neighbour, rulerText, widestText } = await import('../../../../src/activelabel/web/static/js/cv/annotator/frame_ruler.js');

setMessages({ 'video.as_frame': 'frame {n}', 'annotator.frame_place': '{index} of {total} in the list', 'annotator.frames_track': 'Frames of this video', 'annotator.key_frame': 'Previous or next frame', 'tracks.ruler_keys': 'the taller marks are the keyframes of the selected track' });

const done = (item) => Boolean(item.done);

test('#4296: the frames of one video come in the order of the frames, and the marks share long runs', () => {
  const items = [
    { id: 'c', video: 'v1', frame: 20, time: 2, done: true },
    { id: 'p', name: 'photo.jpg' },
    { id: 'a', video: 'v1', frame: 0, time: 0, done: true },
    { id: 'x', video: 'v2', frame: 5, time: 1 },
    { id: 'b', video: 'v1', frame: 10, time: 1 },
  ];
  const frames = framesOf(items, 'v1', done);
  assert.deepEqual(frames.map((f) => f.id), ['a', 'b', 'c'], 'an image that is not a frame of that video is never on the ruler');
  assert.deepEqual(frames.map((f) => f.labelled), [true, false, true]);
  assert.deepEqual(frameCells(frames, 'b').map((c) => [c.from, c.state, c.current]), [[0, 'done', false], [1, 'todo', true], [2, 'done', false]]);
  assert.deepEqual(frameCells(frames, 'c', 2).map((c) => [c.from, c.state, c.current]), [[0, 'done', false], [1, 'some', true]]);
  assert.equal(neighbour(frames, 'a', 1)?.id, 'b');
  assert.equal(neighbour(frames, 'a', -1), null);
  assert.equal(neighbour(frames, 'p', 1), null);
  assert.equal(rulerText({ id: 'c', frame: 20, time: 65 }, frames), 'frame 20 · 1:05 · 3 of 3 in the list', 'the frame and the clock as Continuous Learning writes them (#4499)');
});

test('#4466: the ruler puts an unknown frame or time at 0 and frames at the same place by id, as frame_order of the server', () => {
  const items = [
    { id: 'd', video: 'v', frame: 1, time: 0.5 },
    { id: 'b', video: 'v', frame: null, time: null },
    { id: 'c', video: 'v', frame: 1, time: 0.5 },
    { id: 'a', video: 'v', frame: 0, time: 0 },
    { id: 'e', video: 'v', frame: 1 },
  ];
  assert.deepEqual(framesOf(items, 'v', done).map((f) => f.id), ['a', 'b', 'e', 'c', 'd'], 'the same order as frames_of of images/manifest.py');
  assert.equal(frameOrder({ id: 'a', frame: 1, time: 0 }, { id: 'a', frame: 1, time: 0 }), 0);
});

test('#4296: the ruler shows only for a frame; the keys , and . and a click on a mark open the neighbour', () => {
  const items = [{ id: 'f0', video: 'v', frame: 0, time: 0, done: true }, { id: 'f5', video: 'v', frame: 5, time: 0.5 }, { id: 'f9', video: 'v', frame: 9, time: 0.9 }, { id: 'photo' }];
  let at = 1;
  const opened = [];
  const ruler = createFrameRuler({ list: () => items, current: () => items[at], labelled: done, open: (id) => { opened.push(id); at = items.findIndex((i) => i.id === id); } });
  ruler.show();
  assert.equal(ruler.element.hidden, false);
  assert.equal(ruler.active(), true);
  assert.equal(ruler.element.querySelector('.frame-ruler-now').textContent, 'frame 5 · 0:00 · 2 of 3 in the list');
  assert.equal(ruler.element.querySelector('.frame-ruler-widest').textContent, 'frame 9 · 0:00 · 3 of 3 in the list', 'the room of the longest text');
  assert.equal(ruler.element.querySelector('.frame-ruler-widest').getAttribute('aria-hidden'), 'true');
  assert.deepEqual([...ruler.element.querySelectorAll('.frame-ruler-cell')].map((c) => [c.dataset.state, c.dataset.current ?? null]), [['done', null], ['todo', 'true'], ['todo', null]]);
  const [binding] = ruler.bindings;
  assert.deepEqual(binding.codes, ['Comma', 'Period']);
  assert.equal(binding.listLabel(), ', / .', 'the help lists the keys while the list holds frames of a video');
  assert.equal(binding.when(), true);
  binding.handler(/** @type {any} */ ({ code: 'Period' }));
  ruler.show();
  binding.handler(/** @type {any} */ ({ code: 'Comma' }));
  ruler.show();
  ruler.element.querySelectorAll('.frame-ruler-cell')[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  ruler.element.querySelectorAll('.frame-ruler-cell')[2].dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.deepEqual(opened, ['f9', 'f5', 'f9'], 'a click on the mark of the frame on screen opens nothing');
  ruler.show();
  assert.equal(ruler.step(1), false, 'the last frame has no next one');
  at = 3;
  ruler.show();
  assert.equal(ruler.element.hidden, true, 'an image that is not a frame of a video has no ruler');
  assert.equal(ruler.active(), false);
  assert.equal(binding.when(), false, ', and . are left to the rest of the page');
  items.splice(0, 3);
  assert.equal(binding.listLabel(), '', 'a list with no frame of a video leaves the keys out of the help');
});

test('#4361: a screen marks one frame of the strip and adds its controls at the end of the ruler', () => {
  const items = [{ id: 'f0', video: 'v', frame: 0, time: 0 }, { id: 'f5', video: 'v', frame: 5, time: 0.5 }];
  const ruler = createFrameRuler({ list: () => items, current: () => items[1], labelled: done, open: () => {} });
  ruler.mark('f0');
  assert.deepEqual([...ruler.element.querySelectorAll('.frame-ruler-cell')].map((c) => c.dataset.marked ?? null), ['true', null]);
  assert.deepEqual(frameCells([{ id: 'f0', frame: 0, time: 0, labelled: false }], null, 200, 'f0').map((c) => c.marked), [true]);
  ruler.mark(null);
  assert.deepEqual([...ruler.element.querySelectorAll('.frame-ruler-cell')].map((c) => c.dataset.marked ?? null), [null, null]);
  const extra = document.createElement('span');
  ruler.append(extra);
  assert.equal(ruler.element.lastElementChild, extra);
});

test('#4362: the keyframes of the track of the selected box are marked on the strip, and go with another track or none', () => {
  const items = [0, 10, 20, 30].map((frame) => ({ id: `f${frame}`, video: 'v', frame, time: frame / 10 }));
  const ruler = createFrameRuler({ list: () => items, current: () => items[1], labelled: done, open: () => {} });
  assert.deepEqual(frameCells(framesOf(items, 'v', done), 'f10', 200, null, new Set([0, 30])).map((c) => c.key), [true, false, false, true]);
  assert.deepEqual(frameCells(framesOf(items, 'v', done), 'f10', 2, null, new Set([30])).map((c) => c.key), [false, true], 'a mark holds a keyframe among its frames');
  ruler.keys([0, 20]);
  const keyed = () => [...ruler.element.querySelectorAll('.frame-ruler-cell')].map((cell) => cell.dataset.key === 'true');
  assert.deepEqual(keyed(), [true, false, true, false]);
  assert.match(ruler.element.querySelector('.frame-ruler-track').title, /keyframe/i);
  ruler.keys([]);
  assert.deepEqual(keyed(), [false, false, false, false]);
  assert.doesNotMatch(ruler.element.querySelector('.frame-ruler-track').title, /keyframe/i);
});

test('#4499: the longest text of a video is the last frame at the latest time, last in the list', () => {
  const frames = [{ id: 'a', frame: 2, time: 0, labelled: false }, { id: 'b', frame: 10, time: 75, labelled: false }, { id: 'c', frame: 250, time: 10, labelled: false }];
  assert.equal(widestText(frames), 'frame 250 · 1:15 · 3 of 3 in the list');
  assert.equal(widestText([]), '');
});
