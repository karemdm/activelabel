import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until, wait } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.requestAnimationFrame = (f) => f();
globalThis.requestAnimationFrame = window.requestAnimationFrame;
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');

const { attributesSection, editorSection, keypointsSection } = await import('../../../../src/activelabel/web/static/js/cv/project/settings_editors.js');

setMessages({ 'ps.save': 'Save', 'project.saved': 'Saved', 'kp.title': 'Keypoints', 'kp.names': 'Point names', 'kp.pairs_title': 'Pairs', 'kp.skeleton_title': 'Skeleton',
  'attr.title': 'Attributes', 'attr.add': 'Add attribute', 'attr.name_of': 'Name of attribute {n}', 'attr.none': 'None' }, 'en');


/** A page stand-in whose PATCH is recorded (and answered with `reply`, or the error `fail`). */
function stubPage(project, sent, fail = null) {
  const page = { projectId: project.id, ctx: { project }, refreshProject: async () => true };
  globalThis.fetch = async (url, init = {}) => {
    if ((init.method || 'GET') === 'PATCH') {
      sent.push(JSON.parse(init.body));
      if (fail) return { ok: false, status: 400, text: async () => JSON.stringify(fail) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ...project }) };
  };
  return page;
}
/** The page's one Save is not in the section: a stand-in that calls `save()` and reports whether the section has a change. */
const saveOf = (section) => ({ get disabled() { return !section.dirty(); }, click: () => section.save() });

test('the Keypoints section holds the schema, saves with one PATCH only after a change, and names the group by the heading, not by a second legend', async () => {
  const real = globalThis.fetch;
  const project = { id: 21, task: 'keypoints', keypoint_names: ['nose', 'left_eye', 'right_eye'], keypoint_flip_pairs: [[1, 2]], keypoint_skeleton: [[0, 1]] };
  const sent = [];
  try {
    const section = keypointsSection(stubPage(project, sent), 'settings/keypoints');
    document.body.replaceChildren(section.node);
    assert.equal(section.node.id, 'settings/keypoints');
    assert.equal(section.node.querySelector('h2').textContent, 'Keypoints');
    assert.equal(section.node.querySelector('legend'), null, 'the heading says it once');
    assert.equal(section.node.querySelector('[aria-labelledby="settings/keypoints-title"]') !== null, true);
    assert.equal(section.node.querySelector('#e-kp-names').value, 'nose\nleft_eye\nright_eye');
    assert.equal(saveOf(section).disabled, true, 'nothing changed: nothing to save');
    const names = section.node.querySelector('#e-kp-names');
    names.value = 'nose\nleft_eye\nright_eye\nmouth';
    names.dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait();
    assert.equal(saveOf(section).disabled, false);
    assert.equal(section.dirty(), true);
    saveOf(section).click();
    await wait();
    assert.deepEqual(sent, [{ keypoint_names: ['nose', 'left_eye', 'right_eye', 'mouth'], keypoint_flip_pairs: [[1, 2]], keypoint_skeleton: [[0, 1]] }]);
    assert.equal(saveOf(section).disabled, true, 'saved: nothing to save again');
  } finally { globalThis.fetch = real; }
});

test('the Attributes section carries the attributes of the project in the save', async () => {
  const real = globalThis.fetch;
  const attributes = [{ name: 'color', type: 'choice', options: ['red', 'blue'], default: 'blue', classes: ['car'], mutable: true }];
  const project = { id: 23, task: 'detection', classes: ['car'], attributes };
  const sent = [];
  try {
    const section = attributesSection(stubPage(project, sent), 'settings/attributes');
    document.body.replaceChildren(section.node);
    assert.equal(section.node.querySelector('[aria-label="Name of attribute 1"]').value, 'color');
    const name = section.node.querySelector('[aria-label="Name of attribute 1"]');
    name.value = 'colour';
    name.dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait();
    saveOf(section).click();
    await wait();
    assert.deepEqual(sent[0].attributes, [{ name: 'colour', type: 'choice', classes: ['car'], mutable: true, options: ['red', 'blue'], default: 'blue' }]);
  } finally { globalThis.fetch = real; }
});

test('a refused save puts the message under the editor and keeps what was typed; reset takes the saved project again', async () => {
  const real = globalThis.fetch;
  const project = { id: 5, task: 'detection', classes: ['a'], attributes: [] };
  const sent = [];
  try {
    const section = attributesSection(stubPage(project, sent, { code: 'bad_attribute', detail: 'Attribute names must be unique.', params: {} }), 'settings/attributes');
    document.body.replaceChildren(section.node, Object.assign(document.createElement('div'), { id: 'toasts' }));
    section.node.querySelector('#e-attr-add').click();
    await wait();
    const name = section.node.querySelector('[aria-label="Name of attribute 1"]');
    name.value = 'dup';
    name.dispatchEvent(new window.Event('input', { bubbles: true }));
    await wait();
    saveOf(section).click();
    await until(() => section.node.querySelector('.field-error')?.hidden === false, { message: 'the refusal is shown under the editor' });
    const failure = section.node.querySelector('.field-error');
    assert.equal(failure.hidden, false);
    assert.ok(failure.textContent.length > 0);
    assert.equal(section.node.querySelector('[aria-label="Name of attribute 1"]').value, 'dup', 'what was typed stays');
    assert.equal(document.querySelectorAll('.toast').length, 0, '#1690: the error is under the editor, not also in a toast');
    name.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(failure.hidden, true, 'it goes away when the person edits again');
    section.reset();
    assert.equal(section.node.querySelector('[aria-label="Name of attribute 1"]'), null, 'reset draws the saved project');
    assert.equal(section.dirty(), false);
  } finally { globalThis.fetch = real; }
});

test('editorSection gives its own heading and anchor to any editor', () => {
  const page = { projectId: 1, ctx: { project: {} }, refreshProject: async () => true };
  const section = editorSection(page, 'settings/x', 'Title', () => ({ node: document.createElement('div'), get: () => ({}) }));
  assert.equal(section.node.id, 'settings/x');
  assert.equal(section.node.querySelector('h2').textContent, 'Title');
});
