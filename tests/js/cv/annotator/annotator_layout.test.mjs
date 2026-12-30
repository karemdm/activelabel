import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const l = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_layout.js');

setMessages({ 'annotator.fit_named': 'Fit (0)', 'annotator.key_fit': 'Fit the image', 'annotator.key_full': 'Full screen' }, 'en');

test('#1661, #1669: the queue starts closed as in Continuous Learning, and opens at the start on a wide screen where the person opened it', () => {
  localStorage.clear();
  assert.equal(l.queueOpenAtStart(true), false);
  assert.equal(l.queueOpenAtStart(false), false, 'closed by default: the image gets the width');
  assert.equal(l.queueOpenAtStart(false, undefined, true), true, '#3420: open by default from 1600 px, as in Continuous Learning');
  assert.equal(l.queueOpenAtStart(true, undefined, true), false);
  l.setQueueOpen({ element: document.createElement('aside') }, { setQueueOpen() {} }, true, { remember: true });
  assert.equal(l.queueOpenAtStart(false), true, 'opened on a wide screen: open at the next visit');
  assert.equal(l.queueOpenAtStart(true), false, 'a narrow screen still starts closed');
  const queue = { element: document.createElement('aside') };
  const states = [];
  const float = { setQueueOpen: (open) => states.push(open) };
  l.setQueueOpen(queue, float, false, { remember: true });
  assert.equal(queue.element.hidden, true);
  assert.equal(l.queueOpenAtStart(false), false, 'closed on a wide screen: closed at the next visit');
  l.setQueueOpen(queue, float, true);
  assert.equal(l.queueOpenAtStart(false), false, 'a narrow screen does not change the choice');
  l.setQueueOpen(queue, float, true, { remember: true });
  assert.equal(l.queueOpenAtStart(false), true);
  assert.deepEqual(states, [false, true, true]);
  localStorage.clear();
});

test('#1661: 0 fits the image and F enters full screen, as in Continuous Learning', () => {
  const done = [];
  const keys = l.viewBindings({ fit: () => done.push('fit'), full: () => done.push('full') });
  assert.deepEqual(keys.map((b) => [b.label, b.codes]), [['0', ['Digit0', 'Numpad0']], ['F', ['KeyF']]]);
  for (const b of keys) b.handler(new window.KeyboardEvent('keydown'));
  assert.deepEqual(done, ['fit', 'full']);
  assert.equal(keys[0].description(), 'Fit the image', 'the help row does not repeat the key in its text');
});

test('#1662: Home goes to the first image and End to the last; the help lists them on one line', () => {
  setMessages({ 'annotator.key_ends': 'First / last image' }, 'en');
  const went = [];
  const [home, end] = l.endBindings((where) => went.push(where));
  home.handler();
  end.handler();
  assert.deepEqual(went, ['first', 'last']);
  assert.deepEqual([home.codes, home.label, end.codes, end.listLabel()], [['Home'], 'Home / End', ['End'], ''], 'End has no line of its own');
  assert.equal(home.description(), 'First / last image');
});

test('area8 r2: undo and the two redo keys share one help row; + and − zoom', () => {
  const done = [];
  const history = l.historyBindings((way) => done.push(way));
  assert.deepEqual(history.map((b) => b.listLabel ?? null), [null, l.REDO_LIST, '']);
  for (const b of history) b.handler(new window.KeyboardEvent('keydown'));
  const zoom = l.zoomBindings((d) => done.push(d));
  for (const b of zoom) b.handler(new window.KeyboardEvent('keydown'));
  assert.deepEqual(done, ['undo', 'redo', 'redo', 1, -1]);
});

test('area8 r2: narrowing the window closes the queue that would cover the canvas; widening opens it again where the person opened it', () => {
  localStorage.setItem('al-annotator-queue', 'on');
  const media = new window.EventTarget();
  const queue = { element: document.createElement('aside') };
  const float = { setQueueOpen: () => {} };
  l.followWidth(queue, float, /** @type {any} */ (media));
  media.dispatchEvent(Object.assign(new window.Event('change'), { matches: true }));
  assert.equal(queue.element.hidden, true);
  media.dispatchEvent(Object.assign(new window.Event('change'), { matches: false }));
  assert.equal(queue.element.hidden, false);
  localStorage.clear();
});

test('#4001: on a phone the main action moves between previous and next in the bottom bar, and back wider: one button, never two', () => {
  const toolbar = document.createElement('div');
  toolbar.append(document.createElement('span'));
  const bar = document.createElement('nav');
  const prev = document.createElement('button');
  const next = document.createElement('button');
  bar.append(prev, next);
  const button = document.createElement('button');
  toolbar.append(button);
  const media = Object.assign(new window.EventTarget(), { matches: true });
  l.followPhone(button, toolbar, bar, /** @type {any} */ (media));
  assert.deepEqual([...bar.children], [prev, button, next]);
  assert.equal(toolbar.contains(button), false);
  media.dispatchEvent(Object.assign(new window.Event('change'), { matches: false }));
  assert.equal(toolbar.lastElementChild, button);
  assert.deepEqual([...bar.children], [prev, next]);
  media.dispatchEvent(Object.assign(new window.Event('change'), { matches: true }));
  assert.deepEqual([...bar.children], [prev, button, next]);
  l.followPhone(null, toolbar, bar, /** @type {any} */ (media));   // a classification screen has no main action
  assert.equal(document.querySelectorAll('button').length, 0);
});

test('area8 r2: → / D and ← / A step through the queue and repeat when held', () => {
  const went = [];
  const [next, prev] = l.stepBindings((where) => went.push(where));
  next.handler();
  prev.handler();
  assert.deepEqual(went, ['next', 'prev']);
  assert.deepEqual([next.codes, prev.codes, next.repeat, prev.repeat], [['ArrowRight', 'KeyD'], ['ArrowLeft', 'KeyA'], true, true]);
});
