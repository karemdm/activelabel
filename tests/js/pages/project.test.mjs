import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/9' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event,
  location: window.location, history: window.history, requestAnimationFrame: (fn) => setTimeout(fn, 0),
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { diffView, initProject, planIsEmpty } = await import('../../../src/activelabel/web/static/js/pages/project.js');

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
  const crumbs = document.createElement('nav');
  crumbs.id = 'crumbs';
  document.body.appendChild(crumbs);
  window.AL = { ...(window.AL || {}), projectId: 999 };
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => JSON.stringify({ code: 'project_not_found', detail: 'x', params: {} }) });
  try {
    initProject();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(root.querySelector('h1').textContent, 'This project no longer exists');
  assert.ok(root.querySelector('.ds-empty.card a.btn.primary'));
  assert.equal(crumbs.querySelector('.crumb-switch'), null);   // no empty project switcher in the path (#2280)
  crumbs.remove();
  root.remove();
  if (page) page.id = 'project-root';
});

/* the project page with a stand-in API: the project answers, everything else is empty */
async function openSettingsPage(project, sent, posts = []) {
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
    if (method === 'POST') posts.push(String(url));
    const rounds = { runs: [], rounds: [], methods: ['none'], pool: 0, annotated: 0, review: 0, max_count: 1, default_count: 1 };   // the first tab of Annotations reads it
    const body = url === `/api/projects/${project.id}` ? { ...project, counts: {}, steps: {} } : String(url).endsWith('/active-learning') ? rounds : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  initProject();
  await settle();
  root.querySelector('[data-act="edit-project"]').click();   // the settings page
  await settle();
  return { root, restore: () => { globalThis.fetch = real; root.remove(); document.querySelectorAll('dialog').forEach((d) => d.remove()); if (page) page.id = 'project-root'; } };
}

const KEYPOINT_TEXTS = {
  'project.edit': 'Edit', 'common.save': 'Save', 'common.cancel': 'Cancel', 'field.name': 'Name', 'field.description': 'Description', 'field.classes': 'Classes',
  'field.task': 'Type', 'project.saved': 'Saved', 'kp.title': 'Keypoints', 'kp.names': 'Point names', 'kp.pairs_title': 'Pairs', 'kp.skeleton_title': 'Skeleton',
  'task.keypoints': 'Keypoints', 'task.detection': 'Detection', 'task.classification': 'Classification', 'task.segmentation': 'Segmentation', 'task.regression': 'Regression',
};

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

test('#3496: a segmentation project starts loading click-to-segment once as it opens; other types do not', async () => {
  setMessages(KEYPOINT_TEXTS, 'en');
  for (const [task, expected] of [['segmentation', ['/api/projects/31/sam/warm']], ['detection', []]]) {
    const posts = [];
    const { restore } = await openSettingsPage({ id: 31, name: 'Cells', description: '', task, classes: ['cell'] }, [], posts);
    assert.deepEqual(posts.filter((u) => u.includes('/sam/')), expected, task);
    restore();
  }
});

const ATTRIBUTE_TEXTS = { ...KEYPOINT_TEXTS, 'attr.title': 'Attributes', 'attr.add': 'Add attribute', 'attr.name_of': 'Name of attribute {n}' };

test('#817, #1392, #4066: the header has no Delete button; the Danger zone is the last section of the settings and asks for the name', async () => {
  setMessages({ ...KEYPOINT_TEXTS, 'ps.danger_title': 'Danger zone', 'ps.danger_button': 'Delete project…', 'delete.type_to_confirm': 'Type {name}.', 'project.danger_text': 'Deleting removes it.', 'delete.title': 'Delete this project?', 'delete.confirm': 'Delete project' }, 'en');
  const project = { id: 22, name: 'Birds', description: '', task: 'detection', classes: ['bird'] };
  const { root, restore } = await openSettingsPage(project, []);
  try {
    assert.equal(root.querySelector('.step-head [data-act="delete-project"]'), null);
    assert.equal(document.querySelector('dialog[aria-label="Edit"]'), null, 'the old window is gone');
    assert.equal(root.querySelector('[data-act="more-options"]'), null);
    const button = root.querySelector('#settings\\/delete [data-act="delete-project"]');
    assert.ok(button, 'the Delete section has the button');
    button.click();
    await settle();
    const confirm = [...document.querySelectorAll('dialog')].find((d) => d.textContent.includes('Delete this project?'));
    assert.ok(confirm, 'the confirmation dialog opens');
    assert.ok(confirm.querySelector('input'), 'the Danger zone asks to type the name (#4066); the project still goes to the Trash');
    /* Cancel gives the focus back to the button, not to the page body */
    [...confirm.querySelectorAll('button')].find((b) => b.textContent === 'Cancel').click();
    await settle();
    assert.equal(document.activeElement, button);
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
    await settle();
    assert.equal(root.querySelector('.panels > [role="status"]'), null);
    const now = [...root.querySelectorAll('.panels > section')];   // the open step's module arrived and took its place (#2463)
    assert.equal(now.length, panels.length);
    assert.equal(now.filter((p) => !p.hidden).length, 1, 'only the current step shows');
  } finally {
    globalThis.fetch = real;
    root.remove();
    if (page) page.id = 'project-root';
  }
});

test('#2055, #3973: a project with a map says so in the overview on any entry, without opening Curation first', async () => {
  history.replaceState(null, '', '#');   // the overview, as /projects/N opens it
  const page = document.getElementById('project-root');
  if (page) page.id = '';
  const root = document.createElement('div');
  root.id = 'project-root';
  document.body.appendChild(root);
  window.AL = { ...(window.AL || {}), projectId: 5 };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = url.endsWith('/projects/5') ? { id: 5, name: 'P', task: 'detection', classes: [], counts: { active: 40 } }
      : String(url).includes('/curation/similarity') ? { points_count: 40, groups: [{ group: 1, size: 25 }, { group: 2, size: 15 }] }
        : url.endsWith('/active-learning') ? { runs: [], rounds: [], methods: ['none'], pool: 0, annotated: 0, review: 0, max_count: 1, default_count: 1 } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    initProject();
    await settle();
    assert.equal(root.querySelector('.step[data-step="explore"]'), null, 'the map is a part of Curation');
    const row = root.querySelector('.ov-check[data-item="explore"]');
    assert.ok(row.classList.contains('is-done'), 'the map row of the overview is done');
    assert.equal(row.querySelector('.ov-check-link').getAttribute('href'), '#curation');
  } finally {
    globalThis.fetch = real;
    root.remove();
    if (page) page.id = 'project-root';
  }
});

test('diffView names the per-class table once, as its heading and not also as a caption (#459)', () => {
  const view = diffView(3, { images_changed: 1, per_class: { cat: { added: 2, removed: 0, edited: 1 } } });
  const named = [...view.querySelectorAll('h4, caption')].filter((node) => node.textContent === 'annotate.diff_per_class');
  assert.deepEqual(named.map((node) => node.tagName), ['H4'], 'the same text read twice in a card is noise');
  assert.equal(view.querySelector('table').getAttribute('aria-label'), 'annotate.diff_per_class', 'the table is still named for screen readers');
});

test('planIsEmpty: a comparison with only renames (a task, a class or the project) is not empty, so Apply shows (#587)', () => {
  assert.equal(planIsEmpty({}), true);
  assert.equal(planIsEmpty({ pull: [], push: 0, conflicts: [], tasks_rename: [] }), true);
  for (const key of ['pull', 'push', 'add', 'conflicts', 'remove_remote', 'remove_local', 'restore_remote', 'restore_local', 'tasks_create', 'tasks_new', 'tasks_delete', 'tasks_half_made']) {
    assert.equal(planIsEmpty({ [key]: [{ id: 1 }] }), false, key);
  }
  assert.equal(planIsEmpty({ tasks_rename: [{ id: 1, name: 'B' }] }), false, 'a task renamed');
  assert.equal(planIsEmpty({ renamed_classes: [['a', 'b']] }), false, 'a class renamed');
  assert.equal(planIsEmpty({ project_rename: { local: 'A', remote: 'B' } }), false, 'the project renamed');
});
