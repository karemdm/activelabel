import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage, KeyboardEvent: window.KeyboardEvent, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const tune = await import('../../../../src/activelabel/web/static/js/cv/annotator/image_tune.js');

setMessages({ 'annotator.tune_title': 'Adjust the view', 'annotator.tune_note': 'Only on screen', 'annotator.tune_brightness': 'Brightness', 'annotator.tune_contrast': 'Contrast', 'annotator.tune_gamma': 'Gamma', 'annotator.tune_reset': 'Back to the original', 'annotator.tune_close': 'Close', 'annotator.tune_badge': 'View adjusted. Show the original' }, 'en');

test('the values are kept per project inside their ranges; the original ones leave nothing behind', () => {
  localStorage.clear();
  assert.deepEqual(tune.readTune(1), tune.ORIGINAL);
  tune.writeTune(1, { brightness: 130, contrast: 90, gamma: 1 });
  assert.deepEqual(tune.readTune(1), { brightness: 130, contrast: 90, gamma: 1 });
  assert.deepEqual(tune.readTune(2), tune.ORIGINAL, 'another project keeps its own');
  localStorage.setItem('al-annotator-tune-3', JSON.stringify({ brightness: 999, contrast: 'x' }));
  assert.deepEqual(tune.readTune(3), { brightness: 250, contrast: 100, gamma: 1 }, 'a gamma kept before #4090 is 1');
  localStorage.setItem('al-annotator-tune-4', '{not json');
  assert.deepEqual(tune.readTune(4), tune.ORIGINAL);
  tune.writeTune(1, { ...tune.ORIGINAL });
  assert.equal(localStorage.getItem('al-annotator-tune-1'), null);
  assert.equal(tune.filterOf(tune.ORIGINAL), 'none');
  assert.equal(tune.filterOf({ brightness: 120, contrast: 80, gamma: 1 }), 'brightness(120%) contrast(80%)');
  assert.equal(tune.filterOf({ brightness: 100, contrast: 100, gamma: 2 }), 'url(#annot-tune-gamma-filter) brightness(100%) contrast(100%)', '#4090: the SVG filter of the gamma first');
  localStorage.setItem('al-annotator-tune-5', JSON.stringify({ gamma: 9 }));
  assert.equal(tune.readTune(5).gamma, 3, '#4090: gamma from 0.4 to 3');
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
  assert.deepEqual(tune.readTune(7), { brightness: 150, contrast: 100, gamma: 1 }, 'kept for the next visit');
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

test('#4090: the gamma slider sets the exponent of the SVG filter in the target, its value has two decimals, and the Close button closes', () => {
  localStorage.clear();
  const target = document.createElement('div');
  const panel = tune.createImageTune({ projectId: 9, target });
  document.body.append(target, panel.element, panel.badge);
  const svg = target.querySelector('svg.tune-defs');
  assert.ok(svg.querySelector('filter#annot-tune-gamma-filter feComponentTransfer'), 'a hidden SVG filter in the canvas');
  assert.deepEqual([...svg.querySelectorAll('feFuncR, feFuncG, feFuncB')].map((f) => f.getAttribute('exponent')), ['1', '1', '1']);
  panel.toggle();
  const rows = [...panel.element.querySelectorAll('.tune-range')].map((input) => input.id);
  assert.deepEqual(rows, ['annot-tune-brightness', 'annot-tune-contrast', 'annot-tune-gamma']);
  const gamma = panel.element.querySelector('#annot-tune-gamma');
  assert.deepEqual([gamma.min, gamma.max, gamma.step], ['0.4', '3', '0.05']);
  assert.notEqual(svg.querySelector('filter').id, gamma.id, 'the slider and the filter never share an id');
  gamma.value = '2';
  gamma.dispatchEvent(new Event('input'));
  assert.equal(svg.querySelector('feFuncG').getAttribute('exponent'), '0.5');
  assert.match(target.style.getPropertyValue('--tune-filter'), /^url\(#annot-tune-gamma-filter\)/);
  assert.equal(panel.element.querySelectorAll('.tune-value')[2].textContent, '2.00');
  assert.equal(panel.badge.hidden, false, 'a gamma other than 1 is an adjusted view');
  assert.deepEqual(tune.readTune(9), { brightness: 100, contrast: 100, gamma: 2 });
  const close = panel.element.querySelector('.tune-bar .tune-close');
  assert.equal(close.getAttribute('aria-label'), 'Close', 'one Close, drawn as a button');
  assert.equal(panel.element.querySelectorAll('button[aria-label="Close"], button').length, 2, 'Close and Back to the original, nothing twice');
  close.click();
  assert.equal(panel.isOpen(), false);
  panel.badge.click();
  assert.equal(svg.querySelector('feFuncB').getAttribute('exponent'), '1');
  target.remove(); panel.element.remove(); panel.badge.remove();
});
