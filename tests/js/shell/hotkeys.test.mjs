import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><input id="field"><button id="btn"></button></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { createHotkeys, digitBindings, pressesControl, isTypingTarget, keyName, labelOf, matches, STORAGE_KEY } = await import('../../../src/activelabel/web/static/js/shell/hotkeys.js');

/** Presses a key on `target` (the body by default); returns the event. */
function press(init, target = document.body) {
  const event = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}
const bind = (codes, calls, extra = {}) => ({ id: codes[0], codes, description: () => codes[0], handler: () => calls.push(codes[0]), ...extra });
const fresh = () => { localStorage.clear(); return createHotkeys(); };

test('a shortcut fires by its physical key and the event is handled', () => {
  const keys = fresh();
  const calls = [];
  keys.register('annotator', [bind(['KeyD', 'ArrowRight'], calls)]);
  keys.activate('annotator');
  assert.equal(press({ code: 'KeyD', key: 'd' }).defaultPrevented, true);
  press({ code: 'ArrowRight', key: 'ArrowRight' });
  press({ code: 'KeyX', key: 'x' });
  assert.deepEqual(calls, ['KeyD', 'KeyD']);
  keys.destroy();
});

test('only the active scopes fire and the global one always does', () => {
  const keys = fresh();
  const calls = [];
  keys.register('annotator', [bind(['KeyA'], calls, { id: 'a' })]);
  keys.register('review', [bind(['KeyR'], calls, { id: 'r' })]);
  keys.register('global', [bind(['KeyG'], calls, { id: 'g' })]);
  const leave = keys.activate('annotator');
  press({ code: 'KeyA' }); press({ code: 'KeyR' }); press({ code: 'KeyG' });
  leave();
  press({ code: 'KeyA' }); press({ code: 'KeyG' });
  assert.deepEqual(calls, ['KeyA', 'KeyG', 'KeyG']);
  keys.destroy();
});

test('the scope activated last wins on a shared key, and the help lists the key once', () => {
  const keys = fresh();
  const calls = [];
  keys.register('annotator', [{ ...bind(['Digit1'], calls), handler: () => calls.push('label') }]);
  keys.register('picker', [{ ...bind(['Digit1'], calls), id: 'p', handler: () => calls.push('pick') }]);
  keys.activate('annotator');
  const leave = keys.activate('picker');
  press({ code: 'Digit1' });
  assert.deepEqual(calls, ['pick']);
  assert.deepEqual(keys.list().map((i) => [i.scope, i.label]), [['picker', '1']]);
  leave();
  press({ code: 'Digit1' });
  assert.deepEqual(calls, ['pick', 'label']);
  keys.destroy();
});

test('nothing fires in a text field, in a dialog, or with Alt, Ctrl or Command held; a held key fires once', () => {
  const keys = fresh();
  const calls = [];
  keys.register('global', [bind(['KeyD'], calls), bind(['ArrowRight'], calls, { id: 'next', repeat: true })]);
  press({ code: 'KeyD' }, document.getElementById('field'));
  assert.equal(isTypingTarget(document.getElementById('field')), true);
  assert.equal(isTypingTarget(document.getElementById('btn')), false);
  press({ code: 'KeyD', altKey: true }); press({ code: 'KeyD', ctrlKey: true }); press({ code: 'KeyD', metaKey: true });
  press({ code: 'KeyD', repeat: true });
  assert.deepEqual(calls, []);
  press({ code: 'ArrowRight', repeat: true });
  assert.deepEqual(calls, ['ArrowRight']);
  const dialog = document.body.appendChild(document.createElement('div'));
  dialog.setAttribute('aria-modal', 'true');
  press({ code: 'KeyD' });
  dialog.remove();
  assert.deepEqual(calls, ['ArrowRight']);
  press({ code: 'KeyD' });
  assert.deepEqual(calls, ['ArrowRight', 'KeyD']);
  keys.destroy();
});

test('a mod shortcut needs Ctrl or Command, and works in a field only when it asks', () => {
  const keys = fresh();
  const calls = [];
  keys.register('global', [bind(['KeyZ'], calls, { mod: true, id: 'undo' }), bind(['KeyZ'], calls, { mod: true, shift: true, id: 'redo' }), bind(['KeyS'], calls, { mod: true, inField: true, id: 'save' })]);
  press({ code: 'KeyZ' });
  press({ code: 'KeyZ', ctrlKey: true });
  press({ code: 'KeyZ', metaKey: true, shiftKey: true });
  press({ code: 'KeyZ', ctrlKey: true }, document.getElementById('field'));
  press({ code: 'KeyS', ctrlKey: true }, document.getElementById('field'));
  assert.deepEqual(calls, ['KeyZ', 'KeyZ', 'KeyS']);
  assert.equal(calls.length, 3);
  keys.destroy();
});

test('a byKey shortcut also matches the character, whatever the key and Shift', () => {
  const b = { codes: ['Slash'], shift: true, byKey: true, label: '?', description: () => '', handler: () => {} };
  assert.equal(matches(b, new window.KeyboardEvent('keydown', { code: 'Slash', key: '?', shiftKey: true })), true);
  assert.equal(matches(b, new window.KeyboardEvent('keydown', { code: 'Minus', key: '?', shiftKey: false })), true);
  assert.equal(matches(b, new window.KeyboardEvent('keydown', { code: 'Slash', key: '/', shiftKey: false })), false);
});

test('turning the one-key shortcuts off is kept and leaves the mod ones working (WCAG 2.1.4)', () => {
  const keys = fresh();
  const calls = [];
  keys.register('global', [bind(['KeyD'], calls), bind(['KeyZ'], calls, { mod: true, id: 'undo' })]);
  keys.setEnabled(false);
  assert.equal(localStorage.getItem(STORAGE_KEY), 'off');
  press({ code: 'KeyD' }); press({ code: 'KeyZ', ctrlKey: true });
  assert.deepEqual(calls, ['KeyZ']);
  assert.equal(createHotkeys().isEnabled(), false);
  keys.setEnabled(true);
  assert.equal(localStorage.getItem(STORAGE_KEY), null);
  press({ code: 'KeyD' });
  assert.deepEqual(calls, ['KeyZ', 'KeyD']);
  keys.destroy();
});

test('shortcuts go away with the abort signal or the returned function, and destroy stops listening', () => {
  const keys = fresh();
  const calls = [];
  const abort = new AbortController();
  keys.register('global', [bind(['KeyA'], calls)], abort.signal);
  const remove = keys.register('global', [bind(['KeyB'], calls)]);
  abort.abort();
  press({ code: 'KeyA' });
  press({ code: 'KeyB' });
  remove();
  press({ code: 'KeyB' });
  assert.deepEqual(calls, ['KeyB']);
  keys.register('global', [bind(['KeyC'], calls)]);
  keys.destroy();
  press({ code: 'KeyC' });
  assert.deepEqual(calls, ['KeyB']);
});

test('the digit bindings cover 1 to 9 on both rows of keys, with Shift for the recent classes', () => {
  const keys = fresh();
  const seen = [];
  keys.register('annotator', [...digitBindings((n) => seen.push(`d${n}`), () => 'Class'), ...digitBindings((n) => seen.push(`s${n}`), () => 'Recent', true).slice(0, 3)]);
  keys.activate('annotator');
  press({ code: 'Digit3' }); press({ code: 'Numpad9' }); press({ code: 'Digit2', shiftKey: true }); press({ code: 'Digit0' });
  assert.deepEqual(seen, ['d3', 'd9', 's2']);
  assert.deepEqual(keys.list().map((i) => i.label).slice(0, 2), ['1–9', 'Shift + 1–9']);
  assert.equal(keys.list().filter((i) => i.label === '1–9').length, 1, 'one line for the nine digits');
  keys.destroy();
});

test('key names and labels are made for people', () => {
  assert.equal(keyName('KeyD'), 'D');
  assert.equal(keyName('Digit1'), '1');
  assert.equal(keyName('ArrowLeft'), '←');
  assert.equal(labelOf({ codes: ['KeyZ'], mod: true, shift: true, description: () => '', handler: () => {} }), 'Ctrl / ⌘ + Shift + Z');
  assert.equal(labelOf({ codes: ['Escape'], label: 'Esc', description: () => '', handler: () => {} }), 'Esc');
});

test('#1807: Enter and Space on a focused button or link press it and fire no shortcut; other keys and other places still do', () => {
  const keys = fresh();
  const calls = [];
  keys.register('annotator', [bind(['Enter'], calls), bind(['KeyD'], calls)]);
  keys.activate('annotator');
  const button = document.getElementById('btn');
  const link = document.createElement('a');
  link.href = '#x';
  document.body.append(link);
  assert.equal(press({ code: 'Enter', key: 'Enter' }, button).defaultPrevented, false, 'the button keeps its own Enter');
  assert.equal(press({ code: 'Enter', key: 'Enter' }, link).defaultPrevented, false);
  assert.deepEqual(calls, []);
  press({ code: 'KeyD', key: 'd' }, button);
  press({ code: 'Enter', key: 'Enter' });
  assert.deepEqual(calls, ['KeyD', 'Enter']);
  assert.equal(pressesControl(new window.KeyboardEvent('keydown', { code: 'Space' })), false, 'no target, no control');
  link.remove();
  keys.destroy();
});

test('the help names only the digit keys that reach a class: 1–3 with three classes, 1 with one, no Shift line without recent classes', () => {
  const keys = fresh();
  let classes = 3;
  let recent = 0;
  keys.register('annotator', [...digitBindings(() => {}, () => 'Class', false, () => classes), ...digitBindings(() => {}, () => 'Recent', true, () => recent)]);
  keys.activate('annotator');
  assert.deepEqual(keys.list().map((i) => i.label), ['1–3']);
  classes = 1; recent = 3;
  assert.deepEqual(keys.list().map((i) => i.label), ['1', 'Shift + 1–3']);
  classes = 12;
  assert.equal(keys.list()[0].label, '1–9');
  keys.destroy();
});

test('a binding listed as an empty text is left out of the help (the Shift arrows share the line of the arrows)', () => {
  const keys = fresh();
  const binding = (id, code, shift, listLabel) => ({ id, codes: [code], shift, label: `${shift ? 'Shift + ' : ''}${code}`, listLabel, description: () => 'Move', handler: () => {} });
  keys.register('draw', [binding('l', 'ArrowLeft', false, '← →'), binding('L', 'ArrowLeft', true, ''), binding('r', 'ArrowRight', false, '← →'), binding('R', 'ArrowRight', true, '')]);
  keys.activate('draw');
  assert.deepEqual(keys.list().map((i) => i.label), ['← →']);
  keys.destroy();
});

test('#1662: a binding with `when` fires only when it answers true; otherwise the key goes on', () => {
  const keys = fresh();
  const calls = [];
  let on = false;
  keys.register('annotator', [bind(['Tab'], calls, { when: () => on })]);
  keys.activate('annotator');
  assert.equal(press({ code: 'Tab', key: 'Tab' }).defaultPrevented, false, 'Tab moves the focus as usual');
  on = true;
  assert.equal(press({ code: 'Tab', key: 'Tab' }).defaultPrevented, true);
  assert.deepEqual(calls, ['Tab']);
  keys.destroy();
});

test('a key with several meanings in one scope has one line with the meanings side by side; a scope above takes it alone (#4091)', () => {
  const keys = fresh();
  const esc = (id, text) => ({ id, codes: ['Escape'], label: 'Esc', description: () => text, handler: () => {} });
  keys.register('annotator', [esc('a', 'Drop the selection'), esc('b', 'Back to Select'), esc('c', 'Back to Select')]);
  keys.activate('annotator');
  assert.deepEqual(keys.list().map((i) => [i.id, i.label, i.description]), [['a', 'Esc', 'Drop the selection · Back to Select']]);
  keys.register('picker', [esc('p', 'Close the list')]);
  keys.activate('picker');
  assert.deepEqual(keys.list().map((i) => [i.scope, i.description]), [['picker', 'Close the list']]);
  keys.destroy();
});
