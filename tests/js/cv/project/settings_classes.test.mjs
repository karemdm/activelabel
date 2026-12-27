import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');

const { SEARCH_FROM, classesSection, takenBy } = await import('../../../../src/activelabel/web/static/js/cv/project/settings_classes.js');

setMessages({ 'ps.classes_heading_one': '{n} class', 'ps.classes_heading_other': '{n} classes', 'ps.new_class': 'New class', 'ps.add': 'Add', 'ps.search': 'Search', 'ps.none': 'None', 'ps.no_match': 'No match', 'ps.showing': 'Showing {n} of {total}', 'ps.show_more': 'Show more',
  'error.class_exists': '{name} exists', 'ps.classes_title': 'Classes', 'ps.color_of': 'Color of {name}', 'ps.name_of': 'Name {name}', 'ps.handle': 'H {name}', 'ps.menu': 'M {name}' }, 'en');

test('a name is taken when another class has it, letter case ignored', () => {
  assert.equal(takenBy(['Cat', 'dog'], 'cat'), 'Cat');
  assert.equal(takenBy(['Cat', 'dog'], 'cat', 'Cat'), undefined, 'the class being renamed does not count');
  assert.equal(takenBy(['Pug', 'dog'], 'pug'), 'Pug', 'the error names the class that exists, not the text typed');
  assert.equal(takenBy(['Pug'], 'cat'), undefined);
});

test('the section counts the classes, reads the counts and adds a class with one PATCH', async () => {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method === 'PATCH') { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, text: async () => JSON.stringify({ classes: ['cat', 'dog', 'bird'] }) }; }
    return { ok: true, status: 200, text: async () => JSON.stringify({ loaded: true, images_per_class: { cat: 2 }, labels_per_class: { cat: 4 } }) };
  };
  try {
    const ctx = { project: { id: 1, classes: ['cat', 'dog'], class_colors: {} }, panels: {} };
    const section = classesSection({ ctx, refreshProject: async () => true }, 'settings/classes');
    document.body.replaceChildren(section.node);
    await section.load();
    assert.equal(section.node.querySelector('h2').textContent, '2 classes');
    assert.equal(section.node.querySelector('.ps-search').hidden, true);
    assert.equal(section.node.querySelectorAll('tbody tr')[0].querySelectorAll('td.num')[1].textContent, '4');
    const input = section.node.querySelector('#ps-new-class');
    input.value = 'CAT';
    section.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(sent.length, 0, 'a repeated name is not sent');
    assert.equal(document.querySelector('#ps-new-class-error').hidden, false);
    assert.equal(document.querySelector('#ps-new-class-error').textContent, 'cat exists', 'it names the existing class');
    input.value = 'bird';
    section.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    assert.deepEqual(sent, [{ classes: ['cat', 'dog', 'bird'] }]);
    assert.equal(ctx.project.classes.length, 3);
  } finally { globalThis.fetch = real; }
});

test('the search box shows from ' + 'SEARCH_FROM classes on', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ loaded: false }) });
  try {
    const classes = Array.from({ length: SEARCH_FROM }, (_, i) => 'c' + i);
    const ctx = { project: { id: 1, classes, class_colors: {} }, panels: {} };
    const section = classesSection({ ctx, refreshProject: async () => true }, 'settings/classes');
    await section.load();
    assert.equal(section.node.querySelector('.ps-search').hidden, false);
  } finally { globalThis.fetch = real; }
});

test('a refused rename is said beside the name, with the typed text kept, and goes away when the name changes (#1690)', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ loaded: false }) });
  try {
    const ctx = { project: { id: 1, classes: ['Pug', 'dog'], class_colors: {} }, panels: {} };
    const section = classesSection({ ctx, refreshProject: async () => true }, 'settings/classes');
    const toasts = document.createElement('div');
    toasts.id = 'toasts';
    document.body.replaceChildren(toasts, section.node);
    await section.load();
    const input = section.node.querySelectorAll('.ps-name-input')[1];
    input.value = 'pug';
    input.dispatchEvent(new window.Event('change'));
    await settle();
    const note = input.parentElement.querySelector('.field-error');
    assert.equal(note.hidden, false);
    assert.equal(note.textContent, 'Pug exists');
    assert.equal(input.value, 'pug', 'what was typed stays to be fixed');
    assert.equal(document.getElementById('toasts').children.length, 0, 'no toast for a form error');
    input.value = 'puppy';
    input.dispatchEvent(new window.Event('input'));
    assert.equal(note.hidden, true);
  } finally { globalThis.fetch = real; }
});

test('#1890: a project with many classes shows the first page, says how many, and Show more adds a page', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ loaded: false }) });
  try {
    const classes = Array.from({ length: 250 }, (_, i) => `k${i}`);
    const section = classesSection({ ctx: { project: { id: 1, classes, class_colors: {} }, panels: {} }, refreshProject: async () => true }, 'settings/classes');
    document.body.replaceChildren(section.node);
    await section.load();
    assert.equal(section.node.querySelectorAll('tbody tr').length, 100);
    assert.equal(section.node.querySelector('.ps-more span').textContent, 'Showing 100 of 250');
    section.node.querySelector('.ps-more button').click();
    assert.equal(section.node.querySelectorAll('tbody tr').length, 200);
    const search = section.node.querySelector('.ps-search');
    search.value = 'k24';
    search.dispatchEvent(new window.Event('input'));
    assert.equal(section.node.querySelectorAll('tbody tr').length, 11);   // k24 and k240..k249, found in the whole list
    assert.equal(section.node.querySelector('.ps-more'), null);
  } finally {
    globalThis.fetch = real;
  }
});

test('#2530 targets: a regression project edits its targets like classes, with no colour and no Merge, and a removal in use asks first', async () => {
  setMessages({ 'ps.targets_heading_one': '{n} target', 'ps.targets_heading_other': '{n} targets', 'ps.new_target': 'New target', 'ps.targets_title': 'Targets', 'ps.target_name_of': 'Target {name}',
    'targets.in_use_title_one': 'Delete the target?', 'targets.in_use_text_one': 'Values: {list}', 'targets.in_use_remove_one': 'Delete the target and its values', 'classes.in_use_item_one': '{name} ({n} image; {labels})', 'classes.in_use_item_other': '{name} ({n} images; {labels})', 'ps.merge': 'Merge', 'ps.delete': 'Delete', 'ps.delete_named': 'Delete {name}', 'ps.target_exists': 'Target {name} exists', 'common.cancel': 'Cancel' }, 'en');
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if ((init.method || 'GET') === 'PATCH') {
      const body = JSON.parse(init.body);
      sent.push(body);
      if (!body.classes_action) return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'classes_in_use', detail: 'in use', params: { classes: [{ name: 'age', labels: 3, images: 3 }] } }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ classes: ['height'] }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ loaded: false }) };
  };
  try {
    const ctx = { project: { id: 2, classes: ['age', 'height'], class_colors: {} }, panels: {} };
    const section = classesSection({ ctx, refreshProject: async () => true }, 'settings/targets', true);
    document.body.replaceChildren(section.node);
    await section.load();
    assert.equal(section.node.querySelector('h2').textContent, '2 targets');
    assert.equal(section.node.querySelector('#ps-new-class').placeholder, 'New target');
    assert.equal(section.node.querySelector('.ps-col-color .ps-color, .ps-col-color button, .ps-col-color input'), null, 'no colour for a target');
    assert.equal(section.node.querySelector('.ps-name-input').getAttribute('aria-label'), 'Target age');
    const del = section.node.querySelector('.ps-col-menu button');
    assert.equal(del.getAttribute('aria-label'), 'Delete age', 'a target has one action: its own delete button, not a menu with one entry');
    assert.equal(del.getAttribute('aria-haspopup'), null);
    assert.equal(document.querySelectorAll('.menu').length, 0);
    section.node.querySelector('#ps-new-class').value = 'AGE';
    section.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    assert.equal(section.node.querySelector('.field-error').textContent, 'Target age exists', 'a target says target, not class');
    section.node.querySelector('#ps-new-class').value = 'weight';
    section.node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    assert.deepEqual(sent.at(-1).classes, ['age', 'height', 'weight']);
  } finally { globalThis.fetch = real; }
});

test('after a target is removed the keyboard goes to the row that took its place, not to the page', async () => {
  setMessages({ 'ps.targets_heading_one': '{n} target', 'ps.targets_heading_other': '{n} targets', 'ps.new_target': 'New target', 'ps.targets_title': 'Targets', 'ps.target_name_of': 'Target {name}', 'ps.delete': 'Delete', 'ps.delete_named': 'Delete {name}' }, 'en');
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = (init.method || 'GET') === 'PATCH' ? JSON.parse(init.body) : null;
    return { ok: true, status: 200, text: async () => JSON.stringify(body ? { classes: body.classes } : { loaded: false }) };
  };
  try {
    const ctx = { project: { id: 2, classes: ['age', 'height', 'weight'], class_colors: {} }, panels: {} };
    const section = classesSection({ ctx, refreshProject: async () => true }, 'settings/targets', true);
    document.body.replaceChildren(section.node);
    await section.load();
    section.node.querySelector('tr[data-class="height"] .ps-col-menu button').click();
    await settle();
    assert.deepEqual(ctx.project.classes, ['age', 'weight']);
    assert.equal(document.activeElement.closest('tr').dataset.class, 'weight');
  } finally { globalThis.fetch = real; }
});
