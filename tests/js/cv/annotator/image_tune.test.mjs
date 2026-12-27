import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage, KeyboardEvent: window.KeyboardEvent, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const tune = await import('../../../../src/activelabel/web/static/js/cv/annotator/image_tune.js');

setMessages({ 'annotator.tune_title': 'Adjust the view', 'annotator.tune_note': 'Only on screen', 'annotator.tune_brightness': 'Brightness', 'annotator.tune_contrast': 'Contrast', 'annotator.tune_reset': 'Back to the original', 'annotator.tune_close': 'Close', 'annotator.tune_badge': 'View adjusted. Show the original' }, 'en');

test('the values are kept per project inside their ranges; the original ones leave nothing behind', () => {
  localStorage.clear();
  assert.deepEqual(tune.readTune(1), tune.ORIGINAL);
  tune.writeTune(1, { brightness: 130, contrast: 90 });
  assert.deepEqual(tune.readTune(1), { brightness: 130, contrast: 90 });
  assert.deepEqual(tune.readTune(2), tune.ORIGINAL, 'another project keeps its own');
  localStorage.setItem('al-annotator-tune-3', JSON.stringify({ brightness: 999, contrast: 'x' }));
  assert.deepEqual(tune.readTune(3), { brightness: 250, contrast: 100 });
  localStorage.setItem('al-annotator-tune-4', '{not json');
  assert.deepEqual(tune.readTune(4), tune.ORIGINAL);
  tune.writeTune(1, { ...tune.ORIGINAL });
  assert.equal(localStorage.getItem('al-annotator-tune-1'), null);
  assert.equal(tune.filterOf(tune.ORIGINAL), 'none');
  assert.equal(tune.filterOf({ brightness: 120, contrast: 80 }), 'brightness(120%) contrast(80%)');
});

test('the panel filters only the target, shows a badge while adjusted, and the badge or the reset bring the original back; Esc closes it', () => {
  localStorage.clear();
  const target = document.createElement('div');
  const opened = [];
  const adjusted = [];
  const panel = tune.createImageTune({ projectId: 7, target, onToggle: (open) => opened.push(open), onAdjusted: (on) => adjusted.push(on) });
  document.body.append(panel.element, panel.badge);
  assert.equal(panel.element.hidden, true);
  assert.equal(panel.badge.hidden, true);
  assert.equal(target.style.getPropertyValue('--tune-filter'), 'none');
  panel.toggle();
  assert.equal(panel.isOpen(), true);
  const brightness = panel.element.querySelector('#annot-tune-brightness');
  assert.equal(document.activeElement, brightness, 'the first slider takes the focus');
  brightness.value = '150';
  brightness.dispatchEvent(new Event('input'));
  assert.equal(target.style.getPropertyValue('--tune-filter'), 'brightness(150%) contrast(100%)');
  assert.equal(panel.badge.hidden, false);
  assert.match(panel.element.querySelector('.tune-value').textContent, /^150\s?%$/);
  assert.deepEqual(tune.readTune(7), { brightness: 150, contrast: 100 }, 'kept for the next visit');
  panel.badge.click();
  assert.equal(target.style.getPropertyValue('--tune-filter'), 'none');
  assert.equal(panel.badge.hidden, true);
  assert.equal(panel.element.querySelector('.tune-actions button').disabled, true, 'nothing to reset');
  brightness.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(panel.isOpen(), false);
  assert.deepEqual(opened, [true, false]);
  assert.deepEqual(adjusted, [false, true, false]);
});

test('#3109: closed with Esc or with its X, the panel gives the focus back to the button that opened it', () => {
  localStorage.clear();
  const panel = tune.createImageTune({ projectId: 8, target: document.createElement('div') });
  const opener = document.createElement('button');
  document.body.append(opener, panel.element);
  opener.focus();
  panel.toggle();
  assert.equal(document.activeElement.id, 'annot-tune-brightness');
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(panel.isOpen(), false);
  assert.equal(document.activeElement, opener, 'Esc');
  opener.focus();
  panel.toggle();
  panel.element.querySelector('.tune-bar button').click();
  assert.equal(document.activeElement, opener, 'the X');
  opener.remove();
  panel.element.remove();
});
