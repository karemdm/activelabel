import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createClassPicker, filterClasses, readRecent, rememberClass, RECENT_MAX } = await import('../../../../src/activelabel/web/static/js/cv/annotator/class_picker.js');

setMessages({
  'picker.search': 'Search class', 'picker.label': 'Classes', 'picker.recent': 'Recent classes', 'picker.none': 'No class matches.', 'picker.none_first': 'No classes yet. Type a name to create the first.', 'picker.create': 'Create class "{name}"',
  'picker.matches_one': '{n} class matches', 'picker.matches_other': '{n} classes match',
  'picker.option_one': '{name}, {n} label', 'picker.option_other': '{name}, {n} labels', 'picker.count': '{n} img',
}, 'en');

const names = (picker) => [...picker.element.querySelectorAll('.picker-option')].map((li) => li.getAttribute('data-name'));
const type = (picker, text) => {
  const input = picker.element.querySelector('input');
  input.value = text;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
};
const key = (picker, k) => picker.element.querySelector('input').dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const make = (classes, extra = {}) => {
  const picks = [];
  const picker = createClassPicker({ classes, onPick: (name, how) => picks.push([name, how]), ...extra });
  document.body.replaceChildren(picker.element);
  return { picker, picks };
};
const many = Array.from({ length: 14 }, (_, i) => `class ${i + 1}`);

test('the chips use the colour the project gave a class, the dark variant on the canvas', () => {
  const { picker } = make(['a', 'b'], { colors: { a: '#aabbcc', b: 'cat-7' }, dark: true });
  const chips = [...picker.element.querySelectorAll('.picker-list .picker-chip')].map((c) => c.getAttribute('style'));
  assert.deepEqual(chips, ['--c: #aabbcc;', '--c: var(--cat-7-dark);']);
});

test('filtering ignores case and accents and puts the names that start with the text first', () => {
  const classes = ['Gato preto', 'Pássaro', 'Pato', 'Cão'];
  assert.deepEqual(filterClasses(classes, 'pa'), ['Pássaro', 'Pato']);
  assert.deepEqual(filterClasses(classes, 'ATO'), ['Gato preto', 'Pato']);
  assert.deepEqual(filterClasses(classes, 'pato'), ['Pato']);
  assert.deepEqual(filterClasses(classes, 'cao'), ['Cão']);
  assert.deepEqual(filterClasses(classes, ''), classes);
});

test('the list shows the number keys of the first nine classes, the counts and the current class', () => {
  const { picker } = make(many, { counts: { 'class 2': 1500 }, current: 'class 2' });
  const rows = [...picker.element.querySelectorAll('.picker-option')];
  assert.equal(rows.length, 14);
  assert.equal(rows[0].querySelector('kbd').textContent, '1');
  assert.equal(rows[9].querySelector('kbd').textContent, '');
  assert.equal(rows[1].getAttribute('aria-selected'), 'true');
  assert.equal(rows[1].querySelector('.picker-count').textContent, '1,500 img');
  assert.equal(rows[1].getAttribute('aria-label'), 'class 2, 1,500 labels');
  assert.equal(rows[12].querySelector('.picker-chip').classList.contains('is-dashed'), true);
  assert.equal(rows[0].querySelector('.picker-chip').style.getPropertyValue('--c'), 'var(--cat-1)');
});

test('typing filters, says how many match, and shows a message when none does', () => {
  const { picker } = make(['cat', 'dog', 'cattle']);
  type(picker, 'cat');
  assert.deepEqual(names(picker), ['cat', 'cattle']);
  assert.equal(picker.element.querySelector('[role=status]').textContent, '2 classes match');
  type(picker, 'zzz');
  assert.deepEqual(names(picker), []);
  assert.equal(picker.element.querySelector('.picker-empty').hidden, false);
  assert.deepEqual(picker.visible(), []);
});

test('the arrows move through the matches, Enter picks the highlighted one or else the first, and the search is cleared', () => {
  const { picker, picks } = make(['cat', 'dog', 'cattle']);
  const input = picker.element.querySelector('input');
  type(picker, 'cat');
  key(picker, 'ArrowDown');
  key(picker, 'ArrowDown');
  assert.equal(input.getAttribute('aria-activedescendant'), `${picker.element.querySelectorAll('.picker-option')[1].id}`);
  key(picker, 'Enter');
  assert.deepEqual(picks, [['cattle', 'key']]);
  assert.equal(input.value, '');
  assert.equal(names(picker).length, 3);
  type(picker, 'do');
  key(picker, 'Enter');
  assert.deepEqual(picks.at(-1), ['dog', 'key']);
  key(picker, 'ArrowUp');
  assert.equal(input.hasAttribute('aria-activedescendant'), true);
});

test('Esc clears the text first and calls onEscape only when nothing is typed', () => {
  let escapes = 0;
  const { picker } = make(['cat', 'dog'], { onEscape: () => { escapes += 1; } });
  type(picker, 'c');
  key(picker, 'Escape');
  assert.equal(escapes, 0);
  assert.equal(names(picker).length, 2);
  key(picker, 'Escape');
  assert.equal(escapes, 1);
});

test('a click picks a class; the number keys pick the n-th class of the project, filtered or not', () => {
  const { picker, picks } = make(many);
  picker.element.querySelectorAll('.picker-option')[3].click();
  type(picker, 'class 9');
  assert.equal(picker.pickByNumber(2), true);
  assert.equal(picker.pickByNumber(10), false);
  assert.equal(picker.pickByNumber(0), false);
  assert.deepEqual(picks, [['class 4', 'click'], ['class 2', 'number']]);
  assert.equal(picker.element.querySelector('input').value, '');
});

test('the recent row, titled, shows only once a class was used: no empty band before that (#3495)', () => {
  const { picker } = make(many, { recent: [] });
  const row = picker.element.querySelector('.picker-recent');
  assert.equal(row.hidden, true);
  picker.setRecent(['class 3']);
  assert.equal(row.hidden, false);
  assert.equal(row.querySelector('.picker-section').textContent, 'item_picker.recent');
});

test('the recent classes show only with more than nine classes and no text typed, and Shift plus a number picks one', () => {
  const { picker, picks } = make(many, { recent: ['class 14', 'gone', 'class 3'] });
  const items = () => [...picker.element.querySelectorAll('.picker-recent-item')].map((b) => b.getAttribute('data-name'));
  assert.deepEqual(items(), ['class 14', 'class 3']);
  assert.equal(picker.element.querySelector('.picker-recent').hidden, false);
  type(picker, 'class');
  assert.deepEqual(items(), []);
  assert.equal(picker.element.querySelector('.picker-recent').hidden, true); // nothing to show while searching (#3495)
  type(picker, '');
  assert.equal(picker.pickRecent(2), true);
  assert.equal(picker.pickRecent(3), false);
  picker.element.querySelector('.picker-recent-item').click();
  assert.deepEqual(picks, [['class 3', 'recent'], ['class 14', 'recent']]);
  picker.setClasses(['a', 'b']);
  assert.equal(picker.element.querySelector('.picker-recent').hidden, true);
});

test('the counts, the current class and the classes can change without rebuilding the picker', () => {
  const { picker } = make(['cat', 'dog']);
  picker.setCounts({ dog: 7 });
  picker.setCurrent('dog');
  const dog = picker.element.querySelectorAll('.picker-option')[1];
  assert.equal(dog.querySelector('.picker-count').textContent, '7 img');   // images, as in Continuous Learning
  assert.equal(dog.classList.contains('is-current'), true);
  picker.setClasses(['dog', 'cat', 'bird']);
  assert.deepEqual(names(picker), ['dog', 'cat', 'bird']);
  picker.clearSearch();
  picker.setRecent([]);
});

test('the recent classes are kept per project, newest first, at most three, and a bad saved text is ignored', () => {
  localStorage.clear();
  assert.deepEqual(readRecent('7'), []);
  for (const n of ['a', 'b', 'c', 'a', 'd']) rememberClass('7', n);
  assert.deepEqual(readRecent('7'), ['d', 'a', 'c']);
  assert.equal(RECENT_MAX, 3);
  assert.deepEqual(readRecent('8'), []);
  localStorage.setItem('al-recent-classes:9', '{not json');
  assert.deepEqual(readRecent('9'), []);
  localStorage.setItem('al-recent-classes:9', '{"a": 1}');
  assert.deepEqual(readRecent('9'), []);
});

test('#2111: the tooltip of a row says what the number beside the name counts, the same words as its label', () => {
  const { picker } = make(['cat', 'dog'], { counts: { cat: 1, dog: 4 } });
  const row = picker.element.querySelector('.picker-option[data-name="dog"]');
  assert.equal(row.getAttribute('title'), 'dog, 4 labels');
  assert.equal(row.getAttribute('title'), row.getAttribute('aria-label'));
});

test('#2201: the name of a class in the list is marked as the person\'s', () => {
  const { picker } = make(['Save', 'Images']);
  const marks = [...picker.element.querySelectorAll('.picker-name')].map((n) => n.getAttribute('translate'));
  assert.deepEqual(marks, ['no', 'no']);
});

test('a digit typed first in the search box picks the class with that number; after some text it is typed', () => {
  const { picker, picks } = make(['cat', 'dog', 'bird']);
  key(picker, '2');
  assert.deepEqual(picks, [['dog', 'number']]);
  key(picker, '7');   // no seventh class: nothing is picked
  assert.equal(picks.length, 1);
  type(picker, 'b');
  key(picker, '1');
  assert.equal(picks.length, 1);
});

test('#3551: with onCreate, a name that is no class yet gets a row "Create class" and Enter makes it when nothing matches', () => {
  const made = [];
  const { picker, picks } = make(['gato', 'Pássaro'], { onCreate: (name) => made.push(name) });
  const input = picker.element.querySelector('input');
  type(picker, 'gato');
  assert.equal(picker.element.querySelector('.picker-create'), null, 'an existing name (case and accents ignored) is not offered again');
  type(picker, 'passaro');
  assert.equal(picker.element.querySelector('.picker-create'), null);
  type(picker, 'margarida');
  const row = picker.element.querySelector('.picker-create');
  assert.equal(row.getAttribute('data-create'), 'margarida');
  assert.match(row.textContent, /Create class "margarida"/);
  key(picker, 'Enter');
  assert.deepEqual(made, ['margarida'], 'Enter with no match creates');
  assert.equal(input.value, '', 'the search is cleared');
  type(picker, 'ga');
  key(picker, 'Enter');
  assert.deepEqual(picks, [['gato', 'key']], 'a partial match still picks the first match');
  type(picker, 'nova');
  picker.element.querySelector('.picker-create').click();
  assert.deepEqual(made, ['margarida', 'nova'], 'a click on the row creates too');
});

test('#3551: without classes the empty line says how to make the first, and without onCreate nothing changes', () => {
  const { picker } = make([], { onCreate: () => {} });
  assert.equal(picker.element.querySelector('.picker-empty').textContent, 'No classes yet. Type a name to create the first.');
  assert.equal(picker.element.querySelector('.picker-empty').hidden, false);
  type(picker, 'x');
  assert.equal(picker.element.querySelector('.picker-empty').hidden, true, 'the create row is there instead');
  const plain = make([]).picker;
  assert.equal(plain.element.querySelector('.picker-empty').textContent, 'No class matches.');
  type(plain, 'x');
  assert.equal(plain.element.querySelector('.picker-create'), null);
  type(picker, '');
  picker.setClasses(['a'], { a: '#abcdef' });
  assert.deepEqual(names(picker), ['a']);
  assert.match(picker.element.querySelector('.picker-chip').getAttribute('style'), /#abcdef/, 'the colors of the new list');
});

test('#4087: the same current class again leaves the list as it is; the keys 1 to 9 have a badge, the 10th class keeps an empty slot, a recent class a wider badge', () => {
  const { picker } = make(many, { recent: ['class 12'] });
  picker.setCurrent('class 2');
  const row = picker.element.querySelectorAll('.picker-option')[1];
  picker.setCurrent('class 2');
  assert.equal(picker.element.querySelectorAll('.picker-option')[1], row, 'no redraw for the same class');
  const keys = [...picker.element.querySelectorAll('.picker-list .picker-key')].map((k) => k.textContent);
  assert.deepEqual(keys.slice(8, 10), ['9', '']);
  assert.ok(picker.element.querySelector('.picker-recent-item .picker-key').classList.contains('picker-key-shift'));
});
