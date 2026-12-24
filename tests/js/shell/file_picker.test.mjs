import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { filePicker } = await import('../../../src/activelabel/web/static/js/shell/file_picker.js');

setMessages({ 'common.choose_file': 'Choose file', 'common.no_file_chosen': 'No file chosen' }, 'en');

test('the button and the name are in the words of the interface, and the native input stays out of sight', () => {
  const picker = filePicker({ id: 'f', accept: '.zip' });
  document.body.replaceChildren(picker.node);
  assert.equal(picker.button.textContent, 'Choose file');
  assert.equal(picker.button.id, 'f');
  assert.equal(picker.node.querySelector('.file-picker-name').textContent, 'No file chosen');
  assert.equal(picker.input.accept, '.zip');
  assert.equal(picker.input.classList.contains('sr-only'), true);
  assert.equal(picker.input.tabIndex, -1);
  assert.equal(picker.file(), null);
});

test('the button opens the native chooser; a chosen file shows its name and is reported', () => {
  const seen = [];
  const picker = filePicker({ id: 'g', onChange: (file) => seen.push(file && file.name) });
  let opened = 0;
  picker.input.click = () => { opened += 1; };
  picker.button.click();
  assert.equal(opened, 1);
  Object.defineProperty(picker.input, 'files', { value: [new window.File(['x'], 'pacote.zip')], configurable: true });
  picker.input.dispatchEvent(new window.Event('change'));
  assert.equal(picker.node.querySelector('.file-picker-name').textContent, 'pacote.zip');
  assert.equal(picker.file().name, 'pacote.zip');
  Object.defineProperty(picker.input, 'files', { value: [], configurable: true });
  picker.input.dispatchEvent(new window.Event('change'));
  assert.equal(picker.node.querySelector('.file-picker-name').textContent, 'No file chosen');
  assert.deepEqual(seen, ['pacote.zip', null]);
});

test('several files show how many were chosen; reset and setDisabled act on the input and the button', () => {
  setMessages({ 'common.choose_file': 'Choose file', 'common.no_file_chosen': 'No file chosen', 'common.files_chosen_one': '{n} file chosen', 'common.files_chosen_other': '{n} files chosen' }, 'en');
  const picker = filePicker({ id: 'h', multiple: true });
  assert.equal(picker.input.multiple, true);
  const name = () => picker.node.querySelector('.file-picker-name').textContent;
  Object.defineProperty(picker.input, 'files', { value: [new window.File(['x'], 'a.png'), new window.File(['y'], 'b.png')], configurable: true });
  picker.input.dispatchEvent(new window.Event('change'));
  assert.equal(name(), '2 files chosen');
  picker.setDisabled(true);
  assert.equal(picker.button.disabled && picker.input.disabled, true);
  Object.defineProperty(picker.input, 'files', { value: [], configurable: true });
  picker.reset();
  assert.equal(name(), 'No file chosen');
});
