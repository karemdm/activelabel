import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { blockedState, chipsInput, fieldError, classList, dropZone, problemRow, progressBar, emptyState, errorState, statusBadge } = await import(
  '../../../src/activelabel/web/static/js/shell/widgets.js'
);

setMessages({ 'field.classes': 'Classes', 'classes.repeated': 'Not added, already in the list: {names}', 'classes.too_long': 'Too long (max {max}): {names}', 'classes.less': 'Less', 'common.progress': 'Progress' }, 'en');

const key = (input, name) => input.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true }));

test('chipsInput adds names on Enter or comma, once each, and Backspace removes the last one', () => {
  const chips = chipsInput('c-test', ['cat']);
  document.body.appendChild(chips.node);
  const input = chips.node.querySelector('input');
  input.value = 'dog, Cat, bird';
  key(input, 'Enter');
  assert.deepEqual(chips.get(), ['cat', 'dog', 'bird']);
  key(input, 'Backspace');
  assert.deepEqual(chips.get(), ['cat', 'dog']);
  input.value = 'fish';  // typed and not confirmed: get() still takes it
  assert.deepEqual(chips.get(), ['cat', 'dog', 'fish']);
  chips.node.querySelector('.chip-x').click();
  assert.deepEqual(chips.get(), ['dog', 'fish']);
  chips.node.remove();
});

test('chipsInput says which names it left out as repeated, and hides the example once there is a chip (#637)', () => {
  const chips = chipsInput('c-note', []);
  document.body.appendChild(chips.node);
  const input = chips.node.querySelector('input');
  const note = () => chips.node.querySelector('[role="status"]').textContent;
  const paste = (text) => {
    const event = new window.Event('paste', { cancelable: true, bubbles: true });
    event.clipboardData = { getData: () => text };
    input.dispatchEvent(event);
  };
  chips.setPlaceholder('e.g. crack');
  chips.setHelp('Adds the target typed.');
  assert.equal(chips.node.querySelector('.sr-only').textContent, 'Adds the target typed.', 'the help read with the field follows the wording on screen');
  assert.equal(input.placeholder, 'e.g. crack');
  paste('gato\n\ncachorro; Gato\tgato,\nave');
  assert.deepEqual(chips.get(), ['gato', 'cachorro', 'ave']);
  assert.equal(note(), 'Not added, already in the list: Gato');
  assert.equal(input.placeholder, '');
  input.value = 'rato';
  key(input, 'Enter');
  assert.equal(note(), '');
  chips.node.querySelector('.chip-x').click();
  chips.node.querySelector('.chip-x').click();
  chips.node.querySelector('.chip-x').click();
  chips.node.querySelector('.chip-x').click();
  assert.equal(input.placeholder, 'e.g. crack');
  chips.node.remove();
});

test('chipsInput ignores Enter while an IME is composing (#637)', () => {
  const chips = chipsInput('c-ime', []);
  document.body.appendChild(chips.node);
  const input = chips.node.querySelector('input');
  input.value = 'ね';
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
  assert.equal(input.value, 'ね');
  assert.deepEqual([...chips.node.querySelectorAll('.chip')], []);
  key(input, 'Enter');
  assert.deepEqual(chips.get(), ['ね']);
  chips.node.remove();
});

test('classList shows the first 12 classes and a button for the rest', () => {
  const names = Array.from({ length: 15 }, (_, i) => `c${i}`);
  const box = classList(names);
  const hidden = [...box.querySelectorAll('.chip')].filter((c) => c.hidden);
  assert.equal(hidden.length, 3);
  const toggle = box.querySelector('button');
  assert.equal(toggle.textContent, '+3');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.textContent, 'Less');
  assert.equal([...box.querySelectorAll('.chip')].filter((c) => c.hidden).length, 0);
  assert.equal(classList(['a']).querySelector('button'), null);
});

test('progressBar rounds and caps the percentage; emptyState shows its actions', () => {
  const bar = progressBar(1, 3);
  assert.equal(bar.getAttribute('aria-valuenow'), '33');
  assert.equal(bar.getAttribute('aria-label'), 'Progress');
  assert.equal(progressBar(5, 3, 'Upload').getAttribute('aria-valuenow'), '100');
  assert.equal(progressBar(0, 0).getAttribute('aria-valuenow'), '0');
  const empty = emptyState('info', 'Nothing here', document.createElement('button'));
  assert.equal(empty.querySelector('p').textContent, 'Nothing here');
  assert.ok(empty.querySelector('.ds-empty-actions button'));
  assert.equal(emptyState('info', 'Nothing').querySelector('.ds-empty-actions'), null);
});

test('problemRow shows the translated problem, its count and up to five examples', () => {
  setMessages({ 'problem.bad_box': 'Box outside the image' }, 'en');
  const row = problemRow({ code: 'bad_box', level: 'error', count: 7, examples: ['a', 'b', 'c', 'd', 'e', 'f'] });
  assert.equal(row.querySelector('.problem-msg').textContent, 'Box outside the image');
  assert.ok(row.querySelector('.problem-head.bad'));
  assert.equal(row.querySelector('.count').textContent, '×7');
  assert.equal(row.querySelectorAll('.examples li').length, 5);
  const plain = problemRow({ code: 'unknown', message: 'Server words', level: 'warning' });
  assert.equal(plain.querySelector('details'), null);
  assert.equal(plain.querySelector('.problem-msg').textContent, 'Server words');
  assert.ok(plain.querySelector('.problem-head.warn'));
});

test('Enter adds the class without submitting the form, and a pasted list becomes one class per name (#586)', () => {
  const chips = chipsInput('c-paste', []);
  document.body.appendChild(chips.node);
  const input = chips.node.querySelector('input');
  input.value = 'cat';
  const enter = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  input.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, true);  // a form around it is not submitted
  const paste = new window.Event('paste', { bubbles: true, cancelable: true });
  paste.clipboardData = { getData: () => 'dog\nbird; fish\tcat' };
  input.dispatchEvent(paste);
  assert.equal(paste.defaultPrevented, true);
  assert.deepEqual(chips.get(), ['cat', 'dog', 'bird', 'fish']);
  const one = new window.Event('paste', { bubbles: true, cancelable: true });
  one.clipboardData = { getData: () => 'single name' };
  input.dispatchEvent(one);
  assert.equal(one.defaultPrevented, false);  // one name is pasted as text, as usual
  chips.node.remove();
});

test('emptyState takes a title, a card and a compact layout', () => {
  const full = emptyState('info', { title: 'No projects', text: 'Create one', level: 1, card: true }, document.createElement('a'));
  assert.equal(full.querySelector('h1.ds-empty-title').textContent, 'No projects');
  assert.ok(full.classList.contains('card'));
  assert.equal(full.querySelector('p').textContent, 'Create one');
  const note = emptyState('info', { text: 'Nothing', compact: true });
  assert.ok(note.classList.contains('compact'));
  assert.equal(note.querySelector('h2'), null);
});

test('errorState is an alert with the message, an optional title and its actions', () => {
  const bare = errorState('Could not load');
  assert.equal(bare.getAttribute('role'), 'alert');
  assert.equal(bare.querySelector('p').textContent, 'Could not load');
  assert.equal(bare.querySelector('h2'), null);
  assert.equal(bare.querySelector('.ds-empty-actions'), null);
  const full = errorState({ title: 'Failed', text: 'Boom', card: true }, document.createElement('button'));
  assert.equal(full.querySelector('h2').textContent, 'Failed');
  assert.ok(full.classList.contains('card'));
  assert.ok(full.querySelector('.ds-empty-actions button'));
});

test('statusBadge maps a job status or a tone to a tone class, neutral otherwise', () => {
  assert.ok(statusBadge('done', 'Done').classList.contains('tone-ok'));
  assert.ok(statusBadge('failed', 'Failed').classList.contains('tone-bad'));
  assert.ok(statusBadge('warn', 'Careful').classList.contains('tone-warn'));
  for (const status of ['running', 'queued', 'cancelled', 'whatever']) assert.ok(statusBadge(status, 'x').classList.contains('tone-neutral'));
  assert.equal(statusBadge('done', 'Done').textContent, 'Done');
});

test('dropZone builds the one drop zone, marks a drag over it and hands the drop to its handler', () => {
  const dropped = [];
  const zone = dropZone({ id: 'dz-test', iconName: 'upload', title: 'Drop here', help: 'or choose', className: 'extra' },
    (dt) => dropped.push(dt), document.createElement('button'));
  assert.equal(zone.id, 'dz-test');
  assert.ok(zone.classList.contains('dropzone') && zone.classList.contains('extra'));
  assert.equal(zone.querySelector('.drop-title').textContent, 'Drop here');
  assert.equal(zone.querySelector('.muted').textContent, 'or choose');
  assert.equal(zone.querySelectorAll('.drop-actions button').length, 1);
  zone.dispatchEvent(new window.Event('dragover', { cancelable: true }));
  assert.ok(zone.classList.contains('over'));
  const drop = new window.Event('drop', { cancelable: true });
  drop.dataTransfer = { files: [] };
  zone.dispatchEvent(drop);
  assert.ok(!zone.classList.contains('over'));
  assert.equal(dropped.length, 1);
  const bare = dropZone({ iconName: 'images', title: 'Nothing yet' }, () => {});
  assert.ok(!bare.hasAttribute('id') && !bare.querySelector('.muted') && !bare.querySelector('.drop-actions'));
});

test('the blocked state is the empty state: the step title, the sentence and the way there (#868, #2084)', () => {
  const go = document.createElement('button');
  go.className = 'btn primary';
  const node = blockedState({ title: 'Training', text: 'Make a dataset version first.' }, go, null);
  assert.equal(node.querySelector('h2.blocked-title').textContent, 'Training');
  assert.ok(node.classList.contains('ds-empty'));
  assert.equal(node.querySelector('p').textContent, 'Make a dataset version first.');
  assert.equal(node.querySelector('.ds-empty-actions').children.length, 1);   // a null way is left out
  assert.ok(node.querySelector(':scope > svg, :scope > .icon'));
  const small = blockedState({ title: 'CVAT', text: 'Connect CVAT.', level: 4 });
  assert.ok(small.querySelector('h4.blocked-title'));
  assert.equal(small.querySelector('.ds-empty-actions'), null);
});

test('chipsInput refuses a name longer than the server accepts and says so, like for a repeated one (#1053)', () => {
  setMessages({ 'classes.repeated': 'Not added, already in the list: {names}', 'classes.too_long': 'Too long (max {max}): {names}' }, 'en');
  const chips = chipsInput('c-long', ['gato']);
  document.body.appendChild(chips.node);
  const input = chips.node.querySelector('input');
  input.value = `${'x'.repeat(101)},Gato,ave`;
  key(input, 'Enter');
  assert.deepEqual(chips.get(), ['gato', 'ave']);
  const note = chips.node.querySelector('[role="status"]').textContent;
  assert.match(note, /^Too long \(max 100\): x{20}…/);
  assert.match(note, /Not added, already in the list: Gato$/);
  input.value = 'y'.repeat(100);
  key(input, 'Enter');
  assert.equal(chips.get().length, 3);
  chips.node.remove();
});

test('fieldError marks the field and keeps its own description until the field changes (#1053)', () => {
  const box = document.createElement('div');
  box.innerHTML = '<input id="fe" aria-describedby="fe-hint"><p id="fe-hint">hint</p>';
  document.body.appendChild(box);
  const field = box.querySelector('#fe');
  const error = fieldError(field, 'fe-error');
  error.show('Bad value');
  const note = document.getElementById('fe-error');
  assert.equal(field.getAttribute('aria-invalid'), 'true');
  assert.equal(field.getAttribute('aria-describedby'), 'fe-hint fe-error');
  assert.equal(note.textContent, 'Bad value');
  assert.equal(note.hidden, false);
  field.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(field.hasAttribute('aria-invalid'), false);
  assert.equal(field.getAttribute('aria-describedby'), 'fe-hint');
  assert.equal(note.hidden, true);
  box.remove();
});

test('fieldError scrolls its message into view, so a bar stuck to the bottom of the page does not hide it', () => {
  const box = document.createElement('div');
  box.innerHTML = '<input id="fs">';
  document.body.appendChild(box);
  const seen = [];
  window.HTMLElement.prototype.scrollIntoView = function scroll(options) { seen.push([this.id, options.block]); };
  try {
    fieldError(box.querySelector('#fs'), 'fs-error').show('Bad value');
    assert.deepEqual(seen, [['fs-error', 'nearest']]);
  } finally { delete window.HTMLElement.prototype.scrollIntoView; box.remove(); }
});

test('#2201: the class names in the chips and in the list of classes are marked as the person\'s', () => {
  setMessages({ 'field.classes': 'Classes', 'common.remove': 'Remove {name}' }, 'en');
  const chips = chipsInput('c-mark', ['Save', 'Images']);
  assert.deepEqual([...chips.node.querySelectorAll('li.chip > span')].map((s) => s.getAttribute('translate')), ['no', 'no']);
  const list = classList(['Save', 'Images']);
  assert.deepEqual([...list.querySelectorAll('.chip')].map((s) => s.getAttribute('translate')), ['no', 'no']);
});

test('#4064: an empty page is aligned to the start, in a card of the full width', () => {
  const page = emptyState('warning', { title: 'Project not found', text: 'No project here', level: 1, card: true, start: true }, document.createElement('a'));
  assert.ok(page.classList.contains('start') && page.classList.contains('card'));
  assert.equal(emptyState('info', { title: 'x', text: 'y' }).classList.contains('start'), false, 'the others stay as they are');
});
