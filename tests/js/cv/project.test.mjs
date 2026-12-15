import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/9' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event,
  location: window.location, history: window.history, requestAnimationFrame: (fn) => setTimeout(fn, 0),
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { diffView, initProject } = await import('../../../src/activelabel/web/static/js/cv/project.js');

setMessages({ 'project.gone_title': 'This project no longer exists', 'annotate.diff_class': 'Class' }, 'en');

test('diffView lists the classes that changed, and only those', () => {
  const view = diffView(3, { per_class: { cat: { added: 2, removed: 0, edited: 1 }, dog: { added: 0, removed: 0, edited: 0 } } });
  const rows = [...view.querySelectorAll('.diff-table tbody tr')];
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /cat/);
});

test('diffView shows the tags gained and lost, in the totals and on the image that changed them', () => {
  const view = diffView(3, {
    images_changed: 1, tags: { added: 2, removed: 1 },
    examples: [{ image_id: 'a', name: 'a.png', added: 0, edited: 0, removed: 0, tags_added: 2, tags_removed: 1 }],
  });
  assert.match(view.querySelector('.stat.tags').textContent, /\+2.*−1/);
  assert.match(view.querySelector('.diff-examples .tags-chip').textContent, /\+2.*−1/);
  const none = diffView(3, { images_changed: 1, tags: { added: 0, removed: 0 }, examples: [{ image_id: 'a', name: 'a.png' }] });
  assert.equal(none.querySelector('.stat.tags'), null);
  assert.equal(none.querySelector('.tags-chip'), null);
});

test('diffView counts the accepted pre-annotations only when there are some (#701)', () => {
  const view = diffView(3, {
    images_changed: 1, accepted: 2,
    per_class: { cat: { added: 0, removed: 0, edited: 0, accepted: 2 } },
    examples: [{ image_id: 'a', name: 'a.png', added: 0, edited: 0, removed: 0, accepted: 2 }],
  });
  assert.match(view.querySelector('.stat.accept').textContent, /2/);
  const rows = [...view.querySelectorAll('.diff-table tbody tr')];
  assert.equal(rows.length, 1);  // a class whose only change is an acceptance is listed
  assert.equal(rows[0].querySelector('td.accept').textContent, '2');
  assert.match(view.querySelector('.diff-examples .accept').textContent, /✓2/);
  const none = diffView(3, { images_changed: 1, added: 1, per_class: { cat: { added: 1, removed: 0, edited: 0 } } });
  assert.equal(none.querySelector('.stat.accept'), null);
  assert.equal(none.querySelector('td.accept'), null);
});

test('a project that does not exist (404) shows the "no longer exists" card', async () => {
  const page = document.getElementById('project-root');  // a page that already has one (a browser run)
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'project-root';
  document.body.appendChild(root);
  window.AL = { ...(window.AL || {}), projectId: 999 };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => JSON.stringify({ code: 'project_not_found', detail: 'x', params: {} }) });
  try {
    initProject();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(root.querySelector('h1').textContent, 'This project no longer exists');
  assert.ok(root.querySelector('.ds-empty.card a.btn.primary'));
  root.remove();
  if (page) page.id = 'project-root';
});

/* the project page with a stand-in API: the project answers, everything else is empty */
async function openEditDialog(project, sent) {
  const page = document.getElementById('project-root');
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'project-root';
  document.body.appendChild(root);
  window.AL = { ...(window.AL || {}), projectId: project.id };
  window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
  for (const name of ['ResizeObserver', 'IntersectionObserver']) {
    if (!globalThis[name]) globalThis[name] = class { observe() {} unobserve() {} disconnect() {} };
  }
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method === 'PATCH') sent.push(JSON.parse(init.body));
    const rounds = { runs: [], rounds: [], methods: ['none'], pool: 0, annotated: 0, review: 0, max_count: 1, default_count: 1 };   // the first tab of Annotations reads it
    const body = url === `/api/projects/${project.id}` ? { ...project, counts: {}, steps: {} } : String(url).endsWith('/active-learning') ? rounds : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  initProject();
  await new Promise((resolve) => setTimeout(resolve, 80));
  const edit = root.querySelector('[data-act="edit-project"]');
  edit.click();   // the settings page; its "more options" button opens the window with the points, attributes, storage and delete
  await new Promise((resolve) => setTimeout(resolve, 30));
  root.querySelector('[data-act="more-options"]').click();
  return { root, restore: () => { globalThis.fetch = real; root.remove(); document.querySelectorAll('dialog').forEach((d) => d.remove()); if (page) page.id = 'project-root'; } };
}

const KEYPOINT_TEXTS = {
  'project.edit': 'Edit', 'common.save': 'Save', 'common.cancel': 'Cancel', 'field.name': 'Name', 'field.description': 'Description', 'field.classes': 'Classes',
  'field.task': 'Type', 'project.saved': 'Saved', 'kp.title': 'Keypoints', 'kp.names': 'Point names', 'kp.pairs_title': 'Pairs', 'kp.skeleton_title': 'Skeleton',
  'task.keypoints': 'Keypoints', 'task.detection': 'Detection', 'task.classification': 'Classification', 'task.segmentation': 'Segmentation', 'task.regression': 'Regression',
};

test('#315: the project dialog of a keypoints project shows the names, pairs and skeleton and sends them on save', async () => {
  setMessages(KEYPOINT_TEXTS, 'en');
  const project = { id: 21, name: 'Faces', description: '', task: 'keypoints', classes: ['face'], keypoint_names: ['nose', 'left_eye', 'right_eye'], keypoint_flip_pairs: [[1, 2]], keypoint_skeleton: [[0, 1]] };
  const sent = [];
  const { root, restore } = await openEditDialog(project, sent);
  try {
    const dialog = document.querySelector('dialog[aria-label="Edit"]');
    const editor = dialog.querySelector('#e-kp');
    assert.equal(editor.hidden, false);
    assert.equal(dialog.querySelector('#e-kp-names').value, 'nose\nleft_eye\nright_eye');
    dialog.querySelector('#e-kp-names').value = 'nose\nleft_eye\nright_eye\nmouth';
    dialog.querySelector('#e-kp-names').dispatchEvent(new window.Event('input'));
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].keypoint_names, sent[0].keypoint_flip_pairs, sent[0].keypoint_skeleton], [['nose', 'left_eye', 'right_eye', 'mouth'], [[1, 2]], [[0, 1]]]);
  } finally { restore(); }
  assert.ok(root);
});

test('#315: the keypoint editor is hidden for other types, and nothing about it is sent', async () => {
  setMessages(KEYPOINT_TEXTS, 'en');
  const project = { id: 22, name: 'Cars', description: '', task: 'detection', classes: ['car'], keypoint_names: [], keypoint_flip_pairs: null, keypoint_skeleton: [] };
  const sent = [];
  const { restore } = await openEditDialog(project, sent);
  try {
    const dialog = document.querySelector('dialog[aria-label="Edit"]');
    assert.equal(dialog.querySelector('#e-kp').hidden, true);
    const keypoints = dialog.querySelector('#e-task-keypoints');   // choosing the type shows the editor
    keypoints.checked = true;
    keypoints.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(dialog.querySelector('#e-kp').hidden, false);
    dialog.querySelector('#e-task-detection').checked = true;
    dialog.querySelector('#e-task-detection').dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(dialog.querySelector('#e-kp').hidden, true);
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sent.length, 1);
    assert.equal('keypoint_names' in sent[0], false);
  } finally { restore(); }
});

test('diffView counts the label attributes changed only when there are some, in the totals and on the image (#702)', () => {
  setMessages({ 'annotate.diff_attributes': 'Attributes changed' }, 'en');
  const view = diffView(3, {
    images_changed: 1, attributes: 3,
    examples: [{ image_id: 'a', name: 'a.png', added: 0, edited: 0, removed: 0, attributes: 3 }],
  });
  assert.match(view.querySelector('.stat.attrs').textContent, /3.*Attributes changed/);
  assert.match(view.querySelector('.diff-examples .attrs').textContent, /≈3/);
  const none = diffView(3, { images_changed: 1, attributes: 0, examples: [{ image_id: 'a', name: 'a.png', attributes: 0 }] });
  assert.equal(none.querySelector('.stat.attrs'), null);
  assert.equal(none.querySelector('.diff-examples .attrs'), null);
  assert.equal(diffView(3, { images_changed: 1 }).querySelector('.stat.attrs'), null);
});

const ATTRIBUTE_TEXTS = { ...KEYPOINT_TEXTS, 'attr.title': 'Attributes', 'attr.add': 'Add attribute', 'attr.name_of': 'Name of attribute {n}' };

test('#702: the project dialog carries the attributes in the save, and the editor is gone for a regression project', async () => {
  setMessages(ATTRIBUTE_TEXTS, 'en');
  const attributes = [{ name: 'color', type: 'choice', options: ['red', 'blue'], default: 'blue', classes: ['car'], mutable: true }];
  const project = { id: 23, name: 'Cars', description: '', task: 'detection', classes: ['car'], attributes };
  const sent = [];
  const { restore } = await openEditDialog(project, sent);
  try {
    const dialog = document.querySelector('dialog[aria-label="Edit"]');
    assert.equal(dialog.querySelector('#e-attr').hidden, false);
    assert.equal(dialog.querySelector('[aria-label="Name of attribute 1"]').value, 'color');
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].attributes, [{ name: 'color', type: 'choice', classes: ['car'], mutable: true, options: ['red', 'blue'], default: 'blue' }]);
  } finally { restore(); }
});

test('#702: a regression project hides the attribute editor and sends no attributes', async () => {
  setMessages(ATTRIBUTE_TEXTS, 'en');
  const project = { id: 24, name: 'Ages', description: '', task: 'regression', classes: ['age'], attributes: [] };
  const sent = [];
  const { restore } = await openEditDialog(project, sent);
  try {
    const dialog = document.querySelector('dialog[aria-label="Edit"]');
    assert.equal(dialog.querySelector('#e-attr').hidden, true);
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sent.length, 1);
    assert.equal('attributes' in sent[0], false);
    dialog.querySelector('#e-task-detection').checked = true;   // another type shows it again
    dialog.querySelector('#e-task-detection').dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(dialog.querySelector('#e-attr').hidden, false);
  } finally { restore(); }
});

test('#817: the header has no Delete button; Delete is in the danger zone of the edit dialog and asks for the name', async () => {
  setMessages({ ...KEYPOINT_TEXTS, 'project.delete': 'Delete', 'project.danger_title': 'Danger zone', 'delete.title': 'Delete this project?', 'delete.confirm': 'Delete project' }, 'en');
  const project = { id: 22, name: 'Birds', description: '', task: 'detection', classes: ['bird'] };
  const { root, restore } = await openEditDialog(project, []);
  try {
    assert.equal(root.querySelector('.step-head [data-act="delete-project"]'), null);
    assert.ok(![...root.querySelectorAll('.step-head .btn, .sidebar .side-link')].some((b) => b.textContent === 'Delete'));
    const dialog = document.querySelector('dialog[aria-label="Edit"]');
    assert.equal(dialog.querySelector('.danger-zone h3').textContent, 'Danger zone');
    dialog.querySelector('.danger-zone [data-act="delete-project"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(dialog.hasAttribute('open'), false);
    const confirm = [...document.querySelectorAll('dialog')].find((d) => d.textContent.includes('Delete this project?'));
    assert.ok(confirm, 'the confirmation dialog opens');
    assert.ok(confirm.querySelector('input'), 'it asks to type the project name');
    /* Cancel gives the focus back to Edit, not to the page body */
    [...confirm.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(document.activeElement, root.querySelector('[data-act="edit-project"]'));
  } finally { restore(); }
});

test('#986: Edit switches the segmentation mode, shows the 409 under the cards and the overlap warning after saving', async () => {
  setMessages({
    ...KEYPOINT_TEXTS, 'segmode.field': 'Mode', 'segmode.instance': 'Objects', 'segmode.semantic': 'Regions',
    'error.segmentation_mode_has_instance_models': 'Delete the {count} instance models first.',
    'error.segmentation_mode_overlap': 'Overlapping objects: check them.',
  }, 'en');
  if (!document.getElementById('toasts')) document.body.append(Object.assign(document.createElement('div'), { id: 'toasts' }));
  const project = { id: 23, name: 'Roads', description: '', task: 'segmentation', segmentation_mode: 'semantic', classes: ['road'] };
  const sent = [];
  const { restore } = await openEditDialog(project, sent);
  const real = globalThis.fetch;
  try {
    const dialog = document.querySelector('dialog[aria-label="Edit"]');
    const field = dialog.querySelector('#e-segmode-field');
    assert.equal(field.hidden, false);
    assert.equal(dialog.querySelector('#e-segmode-semantic').checked, true);
    assert.equal(dialog.querySelector('#e-segmode-note').hidden, true);
    const instance = dialog.querySelector('#e-segmode-instance');
    instance.checked = true;
    instance.dispatchEvent(new window.Event('change'));
    assert.equal(dialog.querySelector('#e-segmode-note').hidden, false);   // going back to instance warns before saving
    const semantic = dialog.querySelector('#e-segmode-semantic');
    semantic.checked = true;
    semantic.dispatchEvent(new window.Event('change'));
    globalThis.fetch = async (url, init = {}) => {
      if ((init.method || 'GET') === 'PATCH') {
        sent.push(JSON.parse(init.body));
        return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'segmentation_mode_has_instance_models', detail: 'x', params: { count: 2 } }) };
      }
      return real(url, init);
    };
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sent[0].segmentation_mode, 'semantic');
    const error = dialog.querySelector('#e-segmode-error');
    assert.equal(error.hidden, false);
    assert.equal(error.textContent, 'Delete the 2 instance models first.');
    assert.equal(dialog.hasAttribute('open'), true);   // the dialog stays open to choose again
    instance.checked = true;
    instance.dispatchEvent(new window.Event('change'));
    assert.equal(error.hidden, true);
    globalThis.fetch = async (url, init = {}) => {
      if ((init.method || 'GET') === 'PATCH') {
        sent.push(JSON.parse(init.body));
        return { ok: true, status: 200, text: async () => JSON.stringify({ ...project, segmentation_mode: 'instance', warnings: [{ code: 'segmentation_mode_overlap', params: {} }] }) };
      }
      return real(url, init);
    };
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sent[1].segmentation_mode, 'instance');
    assert.ok([...document.querySelectorAll('#toasts > *')].some((n) => n.dataset.text === 'Overlapping objects: check them.'));
  } finally { globalThis.fetch = real; restore(); }
});

test('#1079: switching the segmentation mode and cancelling asks before discarding', async () => {
  setMessages({
    ...KEYPOINT_TEXTS, 'segmode.field': 'Mode', 'segmode.instance': 'Objects', 'segmode.semantic': 'Regions',
    'discard.title': 'Discard your changes?', 'discard.text': 'Lost.', 'discard.confirm': 'Discard', 'discard.keep': 'Keep editing',
  }, 'en');
  const project = { id: 25, name: 'Roads', description: '', task: 'segmentation', segmentation_mode: 'semantic', classes: ['road'] };
  const { restore } = await openEditDialog(project, []);
  try {
    const dialog = document.querySelector('dialog[aria-label="Edit"]');
    const cancel = () => [...dialog.querySelectorAll('.form-actions .btn')].find((b) => b.textContent === 'Cancel');
    const question = () => document.querySelector('dialog[aria-label="Discard your changes?"]');
    const other = dialog.querySelector('#e-segmode-instance');
    other.checked = true;
    other.dispatchEvent(new window.Event('change'));
    cancel().click();
    assert.ok(question(), 'the question opens');
    assert.equal(dialog.hasAttribute('open'), true);
    question().remove();
  } finally { restore(); }
});

test('#986: another type hides the mode and sends none', async () => {
  setMessages({ ...KEYPOINT_TEXTS, 'segmode.field': 'Mode' }, 'en');
  const project = { id: 24, name: 'Cars', description: '', task: 'detection', classes: ['car'] };
  const sent = [];
  const { restore } = await openEditDialog(project, sent);
  try {
    const dialog = document.querySelector('dialog[aria-label="Edit"]');
    assert.equal(dialog.querySelector('#e-segmode-field').hidden, true);
    dialog.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal('segmentation_mode' in sent[0], false);
  } finally { restore(); }
});

test('#1103: before the project is read no step is stacked on screen: the panels are hidden and a loading line is shown', async () => {
  history.replaceState(null, '', '#');   // an earlier test left the settings page in the address
  const page = document.getElementById('project-root');
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'project-root';
  document.body.appendChild(root);
  window.AL = { ...(window.AL || {}), projectId: 5 };
  const real = globalThis.fetch;
  let release = () => {};
  const released = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (url) => {
    await released;   // nothing answers until the test says so
    return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith('/projects/5') ? { id: 5, name: 'P', task: 'detection', classes: [], counts: { active: 0 } } : url.endsWith('/active-learning') ? { runs: [], rounds: [], methods: ['none'], pool: 0, annotated: 0, review: 0, max_count: 1, default_count: 1 } : {}) };
  };
  try {
    initProject();
    const panels = [...root.querySelectorAll('.panels > section')];
    assert.ok(panels.length >= 7);
    assert.ok(panels.every((p) => p.hidden), 'no panel is shown yet');
    assert.ok(root.querySelector('.panels > [role="status"]'), 'a loading line instead');
    release();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(root.querySelector('.panels > [role="status"]'), null);
    assert.equal(panels.filter((p) => !p.hidden).length, 1, 'only the current step shows');
  } finally {
    globalThis.fetch = real;
    root.remove();
    if (page) page.id = 'project-root';
  }
});
