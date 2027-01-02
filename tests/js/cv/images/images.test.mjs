import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, wait } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { imagesPanel } = await import('../../../../src/activelabel/web/static/js/cv/images/images.js');

setMessages({ 'step.images': 'Images' }, 'en');

/** The page object with a tabs stand-in that records what is selected. */
function makePage(hasImages) {
  const selected = [];
  const ctx = { project: { id: 2, task: 'detection', capabilities: CAPABILITIES.detection, classes: [], counts: {} }, jobs: [], panels: {}, watchers: [], busy: new Set() };
  const page = {
    ctx, projectId: 2, hasImages: () => hasImages, jobStarted: async () => {}, refreshCounts: async () => {},
    refreshProject: async () => true, showTab: () => {},
    tabsView: () => ({ node: document.createElement('div'), remembered: false, select: (id) => selected.push(id), setCount: () => {}, current: () => 'gallery' }),
  };
  return { page, selected };
}


/** A POST of the image list with its ids in the body, written as the GET it replaces (`/images?...&ids=a%2Cb`, #4533). */
function asGet(url, init) {
  if (!String(url).includes('/images/list?') || !init || !init.body) return url;
  const ids = JSON.parse(init.body).ids.join(',');
  return `${String(url).replace('/images/list?', '/images?')}&${new URLSearchParams({ ids })}&post=1`;
}

test('the Images step opens on its tasks when the project has no images, and loads tasks and images', async () => {
  const { page, selected } = makePage(false);
  const panel = imagesPanel(page);
  assert.equal(panel.node.id, 'panel-images');
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url.split('?')[0]);
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  window.history.replaceState(null, '', '#images/gallery');
  try {
    panel.mount();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(selected, ['tasks']);
  assert.equal(window.location.hash, '#images/tasks', 'the address names the tab that opened (#1630)');
  window.history.replaceState(null, '', '#');
  assert.ok(asked.includes('/api/projects/2/tasks'));
  assert.ok(asked.includes('/api/projects/2/images'));
});

test('the first load of the gallery reads the dataset versions, so their parts are a group of the filters at once', async () => {
  const { page } = makePage(true);
  const panel = imagesPanel(page);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url.split('?')[0]);
    const body = url.includes('/tasks') ? { tasks: [] } : url.includes('/datasets') ? { versions: [] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  window.history.replaceState(null, '', '#images/gallery');
  try {
    panel.mount();
    await settle();
  } finally {
    globalThis.fetch = real;
    window.history.replaceState(null, '', '#');
  }
  assert.ok(asked.includes('/api/projects/2/datasets'), 'a link or a reload of the gallery offers the parts of the dataset versions');
});

test('#4394: the part of a dataset version in the address filters the gallery and stays in the address', async () => {
  const { page } = makePage(true);
  const panel = imagesPanel(page);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = url.includes('/tasks') ? { tasks: [] } : url.includes('/datasets') ? { versions: [{ version: 3, sizes: { folds: [2, 2, 2], test: 1 } }] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  window.history.replaceState(null, '', '/projects/2?split=3%3Afold2#images/gallery');
  try {
    panel.mount();
    await settle();
    const images = asked.filter((u) => u.includes('/images?'));
    assert.ok(images.length > 0 && images.every((u) => u.includes('dataset=3') && u.includes('fold=1')), 'the grid asks for the fold of the address');
    assert.equal(new URLSearchParams(window.location.search).get('split'), '3:fold2', 'and the address keeps it');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    window.history.replaceState(null, '', '/projects/2');
  }
});

test('#4532: the part of a version deleted since the address or saved filter was made leaves the filter, with a notice, before the grid is read', async () => {
  const { page } = makePage(true);
  const panel = imagesPanel(page);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = url.includes('/tasks') ? { tasks: [] } : url.includes('/datasets') ? { versions: [{ version: 2, sizes: { train: 3 } }] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  window.history.replaceState(null, '', '/projects/2?split=9%3Atrain#images/gallery');
  try {
    panel.mount();
    await settle();
    const images = asked.filter((u) => u.includes('/images?'));
    assert.ok(images.length > 0 && images.every((u) => !u.includes('dataset=')), 'no request names the deleted version');
    assert.equal(new URLSearchParams(window.location.search).get('split'), null, 'the address lets it go');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    window.history.replaceState(null, '', '/projects/2');
  }
});

test('a deleted dataset version stops filtering the gallery', () => {
  const { page, selected } = makePage(true);
  const panel = imagesPanel(page);
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 0, items: [] }) });
  try {
    panel.showDataset(4, 'train');
    assert.deepEqual(selected, ['gallery']);
    panel.forgetDataset(4);
  } finally {
    globalThis.fetch = real;
  }
});

/** The tasks panel with `task` listed, `links` linked and a CVAT tab stand-in that records what it is asked. */
async function panelWithTask(task, links, calls) {
  const { page } = makePage(true);
  page.ctx.links = links;
  page.ctx.panels = { annotations: { focusCvatTask: (id) => calls.push(['focus', id]), reveal: (what) => calls.push(['reveal', what]) } };
  page.showTab = (step) => calls.push(['tab', step]);
  page.tabsView = (id, label, tabs) => {  // the tab contents are shown, so the task list is in the panel
    const node = document.createElement('div');
    for (const tab of tabs) node.append(...tab.nodes);
    return { node, remembered: true, select: () => {}, setCount: () => {}, current: () => 'tasks' };
  };
  const panel = imagesPanel(page);
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = url.includes('/tasks') ? { tasks: [task] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    panel.mount();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  return panel;
}

const TASK = { id: 7, name: 'T7', images: 2, jobs: [], open: false, incomplete: false, annotated: 0 };

test('#863: the gallery has a tab per task with its images, every task first; a tab filters the grid', async () => {
  const { page } = makePage(true);
  setMessages({ 'step.images': 'Images', 'tasks.filter_all_tasks': 'All tasks' }, 'en');
  page.tabsView = (id, label, tabs) => {
    const node = document.createElement('div');
    for (const tab of tabs) node.append(...tab.nodes);
    return { node, remembered: true, select: () => {}, setCount: () => {}, current: () => 'gallery' };
  };
  const panel = imagesPanel(page);
  document.body.append(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = url.includes('/tasks') ? { tasks: [{ ...TASK, id: 7, name: 'Morning', images: 3 }, { ...TASK, id: 8, name: 'Night', images: 5 }] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    panel.mount();
    await settle();
    assert.equal(panel.node.querySelectorAll('.task-tab').length, 0, 'a picker, not one tab per task (#1701)');
    panel.node.querySelector('#filter-task-btn').click();
    await settle();
    const options = [...panel.node.querySelectorAll('#filter-task [role=option]')];
    assert.deepEqual(options.map((o) => o.querySelector('.ipk-name').textContent), ['All tasks', 'Morning', 'Night']);
    options[2].click();
    await settle();
    assert.equal(panel.node.querySelector('#filter-task .ipk-value').textContent, 'Night');
    assert.ok(asked.some((u) => u.includes('/images?') && u.includes('task=8')));
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});
const CVAT_LINK = { tool: 'cvat', url: 'https://cvat.example/projects/3' };

/** The CVAT item of the open menu of the task card. */
function cvatItem(panel) {
  document.body.appendChild(panel.node);
  panel.node.querySelector('.tasks-table .task-menu').click();
  const items = [...panel.node.querySelectorAll('.menu [role="menuitem"]')];
  const item = items.find((x) => /menu_cvat/.test(x.textContent));
  panel.node.remove();
  return item;
}

test('what a comparison can fix leads from the open menu to the CVAT tab, with its reason', async () => {
  for (const cvat of ['not_linked', 'not_synchronised', 'removed_remote', 'remote_gone']) {
    const calls = [];
    const panel = await panelWithTask({ ...TASK, cvat }, [CVAT_LINK], calls);
    const item = cvatItem(panel);
    assert.ok(item, cvat);
    assert.equal(item.tagName, 'BUTTON', cvat);
    assert.match(item.textContent, /tasks\.menu_cvat_go/);
    assert.match(item.textContent, new RegExp(cvat === 'not_synchronised' ? 'tasks.cvat_not_synced' : `tasks.cvat_${cvat}`));
    item.click();
    assert.deepEqual(calls, [['tab', 'annotations'], ['focus', 7], ['reveal', 'sync']], cvat);
  }
});

test('a connection not set up, or a CVAT that does not answer, stay disabled with the reason', async () => {
  const reasons = { not_configured: 'tasks.cvat_not_configured', unreachable: 'tasks.cvat_unreachable' };
  for (const cvat of ['not_configured', 'unreachable']) {
    const calls = [];
    const item = cvatItem(await panelWithTask({ ...TASK, cvat }, cvat === 'unreachable' ? [CVAT_LINK] : [], calls));
    assert.equal(item.tagName, 'SPAN', cvat);
    assert.equal(item.getAttribute('aria-disabled'), 'true');
    assert.match(item.textContent, new RegExp(reasons[cvat]));
    assert.deepEqual(calls, []);
  }
});

test('a task that is in CVAT opens there with a link', async () => {
  const task = { ...TASK, cvat: 'ready', remote: { task: 40, url: 'https://cvat.example/tasks/40', jobs: [] } };
  const item = cvatItem(await panelWithTask(task, [CVAT_LINK], []));
  assert.equal(item.tagName, 'A');
  assert.equal(item.getAttribute('href'), 'https://cvat.example/tasks/40');
});

test('a project not linked yet still leads to the CVAT tab', async () => {
  const calls = [];
  const item = cvatItem(await panelWithTask({ ...TASK, cvat: 'not_linked' }, [], calls));
  assert.equal(item.tagName, 'BUTTON');
  assert.match(item.textContent, /tasks.cvat_not_linked/);  // the task's own reason, not the project's
  item.click();
  assert.deepEqual(calls, [['tab', 'annotations'], ['focus', 7], ['reveal', 'sync']]);
});

test('deleting a task that is in CVAT says that it stays there (#684)', async () => {
  const proto = window.HTMLDialogElement.prototype;
  if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
  setMessages({ 'tasks.delete': 'Delete', 'tasks.delete_text_other': 'The task and its {n} images go.', 'tasks.delete_text_cvat': 'In CVAT the task stays.' }, 'en');
  const texts = [];
  for (const task of [{ ...TASK, cvat: 'not_linked' }, { ...TASK, cvat: 'ready', remote: { task: 40, url: 'https://cvat.example/tasks/40', jobs: [] } }]) {
    const panel = await panelWithTask(task, [CVAT_LINK], []);
    document.body.appendChild(panel.node);
    panel.node.querySelector('.tasks-table .task-menu').click();
    [...panel.node.querySelectorAll('.menu [role="menuitem"]')].at(-1).click();   // Delete, the last item of the menu
    await settle();   // the question comes after the check that no activity runs (#1826)
    const confirm = document.querySelector('dialog[aria-label="tasks.delete_title"]');
    texts.push(confirm.querySelector('p').textContent);
    confirm.remove();
    panel.node.remove();
  }
  assert.doesNotMatch(texts[0], /CVAT/);
  assert.match(texts[1], /In CVAT the task stays\./);
});

/** Confirms a confirmation dialog the way its button does: the request runs inside it. */
const submitDialog = (dlg) => dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));

/** Runs "Delete" on the one task of a panel with `fetch` answering the impact and the deletion, and returns what was sent. */
async function deleteTheTask({ impact, refuse = null, tick = false }) {
  window.HTMLDialogElement.prototype.close = function close(value) {
    this.returnValue = value || '';
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
  setMessages({
    'tasks.delete_title': 'Delete task?',
    'tasks.delete_text_other': 'The task and its {n} images go.',
    'tasks.delete_confirm': 'Delete task',
    'tasks.delete_versions_title': 'Used by versions',
    'tasks.delete_versions_text_other': 'Versions {versions} use {n} images.',
    'tasks.delete_versions_runs_one': 'Run {runs} stays.',
    'tasks.delete_versions_models_one': 'Model {models} stays.',
    'tasks.delete_versions_confirm': 'Delete both',
    'tasks.delete_video_kept': 'The video stays.',
    'tasks.delete_video_option': 'Also delete the video ({name}, {size})',
  }, 'en');
  const panel = await panelWithTask({ ...TASK, cvat: 'not_linked' }, [CVAT_LINK], []);
  const calls = [];
  const dialogs = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init && init.method === 'DELETE') {
      calls.push(['DELETE', JSON.parse(init.body)]);
      return refuse && calls.filter((c) => c[0] === 'DELETE').length === 1
        ? { ok: false, status: 409, text: async () => JSON.stringify(refuse) }
        : { ok: true, status: 200, text: async () => JSON.stringify({ deleted: 2 }) };
    }
    if (url.endsWith('/delete-impact')) {
      calls.push(['IMPACT']);
      return { ok: true, status: 200, text: async () => JSON.stringify(impact) };
    }
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    document.body.appendChild(panel.node);
    panel.node.querySelector('.tasks-table .task-menu').click();
    [...panel.node.querySelectorAll('.menu [role="menuitem"]')].at(-1).click();   // Delete, the last item of the menu
    await settle();   // the question comes after the check that no activity runs and the impact is read (#1826)
    for (let step = 0; step < 2; step += 1) {
      const dlg = document.querySelector('dialog[open]');
      if (!dlg) break;
      dialogs.push([dlg.getAttribute('aria-label'), [dlg.querySelector('p').textContent, ...[...dlg.querySelectorAll('li')].map((li) => li.textContent), ...[...dlg.querySelectorAll('label.confirm-option')].map((l) => `[ ] ${l.textContent}`)].join(' | '), dlg.querySelector('button[type="submit"]').textContent]);
      const box = dlg.querySelector('input[type="checkbox"]');
      if (tick && box) box.click();
      submitDialog(dlg);
      await settle();
    }
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
  return { calls, dialogs };
}

test('#1826: a task used by split versions is asked once, with the versions, runs and models named', async () => {
  const { calls, dialogs } = await deleteTheTask({ impact: { versions: [1, 2], images: 5, runs: [3], models: [4] } });
  assert.deepEqual(dialogs, [['Used by versions', 'The task and its 2 images go. | Versions v1, v2 use 5 images. | Run #3 stays. | Model m4 stays.', 'Delete both']]);
  assert.deepEqual(calls, [['IMPACT'], ['DELETE', { confirm: true, delete_versions: true }]]);   // one answer, one deletion
});

test('#1826: a task no version holds is asked with its plain question and deleted without the versions', async () => {
  const { calls, dialogs } = await deleteTheTask({ impact: { versions: [], images: 0, runs: [], models: [] } });
  assert.deepEqual(dialogs, [['Delete task?', 'The task and its 2 images go.', 'Delete task']]);
  assert.deepEqual(calls, [['IMPACT'], ['DELETE', { confirm: true }]]);
});

test('#3114: a task made from a video that no other task uses offers an unticked box to delete the video too', async () => {
  const impact = { versions: [], images: 0, runs: [], models: [], video: { id: 'v1', name: 'clip.mp4', bytes: 2048 } };
  const plain = await deleteTheTask({ impact });
  assert.deepEqual(plain.dialogs, [['Delete task?', 'The task and its 2 images go. | The video stays. | [ ] Also delete the video (clip.mp4, 2.0 kB)', 'Delete task']]);
  assert.deepEqual(plain.calls, [['IMPACT'], ['DELETE', { confirm: true }]]);   // the video stays unless the box is ticked
  const ticked = await deleteTheTask({ impact, tick: true });
  assert.deepEqual(ticked.calls, [['IMPACT'], ['DELETE', { confirm: true, delete_video: true }]]);
  const shared = await deleteTheTask({ impact: { ...impact, video: null }, tick: true });   // another task uses it: no box
  assert.deepEqual(shared.dialogs, [['Delete task?', 'The task and its 2 images go.', 'Delete task']]);
  const withVersions = await deleteTheTask({ impact: { ...impact, versions: [1], images: 5 }, tick: true });
  assert.match(withVersions.dialogs[0][1], /The video stays\. \| \[ \] Also delete the video/);
  assert.deepEqual(withVersions.calls, [['IMPACT'], ['DELETE', { confirm: true, delete_video: true, delete_versions: true }]]);
});

test('deleting a task that versions took meanwhile is refused, then asked again naming them (#875)', async () => {
  const used = { code: 'task_used_by_versions', detail: 'used', params: { versions: [1], images: 3, runs: [], models: [] } };
  const { calls, dialogs } = await deleteTheTask({ impact: { versions: [] }, refuse: used });
  assert.deepEqual(dialogs.map((d) => d[0]), ['Delete task?', 'Used by versions']);
  assert.deepEqual(calls, [['IMPACT'], ['DELETE', { confirm: true }], ['DELETE', { confirm: true, delete_versions: true }]]);
});

test('a task card shows the last edit session: tool, when and state (#526)', async () => {
  setMessages({ 'tasks.last_session': 'Last session: {tool}, {when} ({status})', 'annotate.tool.fiftyone': 'FiftyOne', 'annotate.status.applied': 'Applied' }, 'en');
  const task = { ...TASK, last_session: { tool: 'fiftyone', at: '2026-11-26T10:20:00', status: 'applied' } };
  const panel = await panelWithTask(task, [], []);
  assert.match(panel.node.querySelector('.tasks-table .dt-date').title, /Last session: FiftyOne, .*2026.* \(applied\)/);
  const plain = await panelWithTask(TASK, [], []);
  assert.equal(plain.node.querySelector('.tasks-table .dt-date'), null);
});

/** The page with a tabs stand-in that puts the tab contents in its node (so the gallery is in the DOM). */
function withTabs(made) {
  made.page.tabsView = (id, label, tabs) => {
    const node = document.createElement('div');
    tabs.forEach((tab) => tab.nodes.forEach((n) => n && node.append(n)));
    return { node, remembered: false, select: () => {}, setCount: () => {}, current: () => 'gallery' };
  };
  return made;
}

test('#706: "Edit in FiftyOne" in the lightbox sends that one image and opens the App when the job ends', async () => {
  const { page } = withTabs(makePage(true));
  page.ctx.openWhenDone = new Map();
  page.ctx.project.counts = { active: 1 };
  const posted = [];
  const real = globalThis.fetch;
  const realOpen = window.open;
  window.open = () => ({ document: { write: () => {}, close: () => {} }, close: () => {}, location: {} });
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === 'POST') {
      posted.push([url, JSON.parse(options.body)]);
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'job1', status: 'queued' }) };
    }
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 1, items: [{ id: 'i0', name: 'a.png', status: 'active' }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const panel = imagesPanel(page);
    document.body.append(panel.node);
    panel.mount();
    await settle();
    panel.node.querySelector('.thumb-btn').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));   // a click selects (#4118)
    const edit = document.querySelector('dialog.lightbox [data-action="edit-fo"]');
    assert.ok(edit, 'the lightbox offers Edit in FiftyOne');
    edit.click();
    await settle();
    assert.deepEqual(posted, [['/api/projects/2/annotate', { tool: 'fiftyone', scope: 'selected', ids: ['i0'] }]]);
    assert.ok(page.ctx.openWhenDone.has('job1'));  // the App opens in the reserved tab when the job ends
  } finally {
    globalThis.fetch = real;
    window.open = realOpen;
    document.querySelectorAll('section.panel').forEach((n) => n.remove());
  }
});

test('#2516: an image named in the address opens in the window that turns through the page of the grid', async () => {
  const { page } = withTabs(makePage(true));
  page.ctx.project.counts = { active: 3 };
  const real = globalThis.fetch;
  const items = ['i0', 'i1', 'i2'].map((id) => ({ id, name: `${id}.png`, status: 'active' }));
  globalThis.fetch = async (url) => {
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 3, items };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  window.history.replaceState(null, '', '/projects/2?image=i1#images');
  try {
    const panel = imagesPanel(page);
    document.body.append(panel.node);
    panel.mount();
    await wait(() => document.querySelector('dialog.lightbox[open]'));
    const box = () => document.querySelector('dialog.lightbox');
    assert.match(box().textContent, /i1\.png/);
    [...box().querySelectorAll('button')].find((b) => b.textContent === '›').click();   // the window turns to the next image of the grid page
    await wait(() => /i2\.png/.test(box().textContent));
  } finally {
    globalThis.fetch = real;
    window.history.replaceState(null, '', '/');
    document.querySelectorAll('dialog.lightbox').forEach((n) => n.close());   // the window is one element the tests share: closed, not removed
    document.querySelectorAll('section.panel').forEach((n) => n.remove());
  }
});

test('#706: a keypoints project gets no "Edit in FiftyOne" in the lightbox (the App cannot edit keypoints)', async () => {
  const { page } = withTabs(makePage(true));
  Object.assign(page.ctx.project, { task: 'keypoints', capabilities: CAPABILITIES.keypoints });
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 1, items: [{ id: 'i0', name: 'a.png', status: 'active' }] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const panel = imagesPanel(page);
    document.body.append(panel.node);
    panel.mount();
    await settle();
    panel.node.querySelector('.thumb-btn').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));   // a click selects (#4118)
    const box = document.querySelector('dialog.lightbox');
    assert.ok(box.hasAttribute('open'));
    assert.equal(box.querySelector('[data-action="edit-fo"]'), null);
    box.close();
  } finally {
    globalThis.fetch = real;
    document.querySelectorAll('section.panel').forEach((n) => n.remove());
  }
});

test('the worst images of a model filter the gallery by id, with a chip that clears the filter (#611)', async () => {
  const { page, selected } = makePage(true);
  setMessages({ 'md.eval_worst_chip': 'Worst of m{n} · {count}', 'md.eval_worst_clear': 'Show all' }, 'en');
  page.tabsView = (id, label, tabs) => {  // the tab contents are shown, so the filter is in the panel
    const node = document.createElement('div');
    for (const tab of tabs) node.append(...tab.nodes);
    return { node, remembered: true, select: (tab) => selected.push(tab), setCount: () => {}, current: () => 'gallery' };
  };
  const panel = imagesPanel(page);
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    asked.push(asGet(url, init));   // #4533: a list of ids goes in the body of POST /images/list
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    panel.showIds(['a', 'b'], 3);
    await settle();
    assert.deepEqual(selected, ['gallery']);
    assert.ok(asked.some((u) => u.includes('/images?') && u.includes('ids=a%2Cb') && u.includes('post=1')), '#4533: the ids go in the body of a POST');
    const chip = document.getElementById('filter-ids-chip');
    assert.equal(chip.textContent, 'Worst of m3 · 2');
    document.getElementById('filter-ids-clear').click();
    await settle();
    assert.equal(document.getElementById('filter-ids-chip'), null);
    assert.ok(!asked.at(-1).includes('ids='));
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('a list of ids named by its own text (a round of the next images, #149) shows that text on the chip', async () => {
  const { page, selected } = makePage(true);
  page.tabsView = (id, label, tabs) => {
    const node = document.createElement('div');
    for (const tab of tabs) node.append(...tab.nodes);
    return { node, remembered: true, select: (tab) => selected.push(tab), setCount: () => {}, current: () => 'gallery' };
  };
  const panel = imagesPanel(page);
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    asked.push(asGet(url, init));   // #4533: a list of ids goes in the body of POST /images/list
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    panel.showIds(['b', 'a'], null, 'Round 2: 2 images');
    await settle();
    assert.ok(asked.some((u) => u.includes('ids=b%2Ca')));
    assert.equal(document.getElementById('filter-ids-chip').textContent, 'Round 2: 2 images');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#4590: a link with ids counts the images the gallery finds, and the chip says how many are gone', async () => {
  setMessages({ 'images.ids_chip_one': '{n} image from a link', 'images.ids_chip_other': '{n} images from a link', 'images.ids_missing_one': '{n} is gone', 'images.ids_missing_other': '{n} are gone' }, 'en');
  const { page } = makePage(true);
  page.tabsView = (id, label, tabs) => {
    const node = document.createElement('div');
    for (const tab of tabs) node.append(...tab.nodes);
    return { node, remembered: true, select: () => {}, setCount: () => {}, current: () => 'gallery' };
  };
  const panel = imagesPanel(page);
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    asked.push(asGet(url, init));
    let body = { total: 2, items: [] };
    if (url.includes('/tasks')) body = { tasks: [] };
    else if (url.includes('ids_only=true')) body = { total: 2, ids: ['a', 'b'] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    window.history.replaceState(null, '', '/projects/2?ids=a,b,x#images/gallery');
    panel.mount();
    await settle();
    assert.ok(asked.some((u) => u.includes('ids_only=true') && u.includes('ids=a%2Cb%2Cx')), 'the list is counted once');
    assert.equal(document.getElementById('filter-ids-chip').textContent, '2 images from a link · 1 is gone');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    window.history.replaceState(null, '', '/projects/2#images/gallery');
  }
});

test('#3984: the best matches of a search of Curation show with the chip of the search, kept in the address', async () => {
  const { page, selected } = makePage(true);
  page.tabsView = (id, label, tabs) => {
    const node = document.createElement('div');
    for (const tab of tabs) node.append(...tab.nodes);
    return { node, remembered: true, select: (tab) => selected.push(tab), setCount: () => {}, current: () => 'gallery' };
  };
  const panel = imagesPanel(page);
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    asked.push(asGet(url, init));   // #4533: a list of ids goes in the body of POST /images/list
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    window.history.replaceState(null, '', '/projects/2?task=4#images/gallery');
    panel.showSearch(['b', 'a'], 'dog');
    await settle();
    assert.ok(asked.some((u) => u.includes('ids=b%2Ca')));
    assert.equal(document.getElementById('filter-ids-chip').textContent, 'images.search_chip_other', 'the chip of a search (its text: task_filter.test.mjs)');
    assert.equal(new URLSearchParams(window.location.search).get('ids'), 'b,a');
    assert.equal(new URLSearchParams(window.location.search).get('text'), 'dog');
    assert.equal(new URLSearchParams(window.location.search).get('task'), null, 'the task of before no longer filters');
    document.getElementById('filter-ids-clear').click();
    await settle();
    assert.equal(new URLSearchParams(window.location.search).get('ids'), null, 'the × takes the search out of the address');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    window.history.replaceState(null, '', '/projects/2');
  }
});

test('#336: the gallery has its one primary action, "Add images", which opens the New task dialog', () => {
  const { page } = makePage(true);
  page.tabsView = (key, label, tabs) => {
    const node = document.createElement('div');
    for (const tab of tabs) node.append(...tab.nodes, ...(tab.primary || []));
    return { node, remembered: true, select: () => {}, setCount: () => {}, current: () => 'gallery' };
  };
  const panel = imagesPanel(page);
  document.body.appendChild(panel.node);
  const add = panel.node.querySelector('#gallery-add');   // at the right of the tab row, not in the grid head (#2086)
  assert.ok(add && add.classList.contains('primary'));
  assert.equal(panel.node.querySelectorAll('.grid-head .btn.primary').length, 0);
  const dialog = panel.node.querySelector('dialog.new-task-dialog');
  dialog.showModal = function showModal() { this.setAttribute('open', ''); };
  add.click();
  assert.equal(dialog.hasAttribute('open'), true);
  panel.node.remove();
});

test('#1049: with every image excluded the gallery says so and the button opens the Excluded tab of Curation', async () => {
  setMessages({ 'images.all_excluded_one': '{n} image is excluded.', 'images.all_excluded_other': '{n} images are excluded.', 'images.view_excluded': 'View excluded', 'images.none_active': 'No active image.', 'grid.no_images': 'No images yet.' }, 'en');
  const { page } = makePage(true);
  page.ctx.project.counts = { active: 0, excluded: 3 };
  const opened = [];
  page.showTab = (step, scroll, fromAddress) => opened.push([step, scroll, fromAddress]);
  page.ctx.panels.curation = { showExcluded: () => opened.push(['excluded']) };
  page.tabsView = (id, title, tabs) => {   // draws the nodes of every tab, which the stand-in above leaves out
    const tabsNode = document.createElement('div');
    tabs.forEach((tab) => tab.nodes.forEach((n) => tabsNode.appendChild(n)));
    return { node: tabsNode, remembered: false, select: () => {}, setCount: () => {}, current: () => 'gallery' };
  };
  const panel = imagesPanel(page);
  document.body.appendChild(panel.node);
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    panel.mount();
    await settle();
    const note = panel.node.querySelector('.callout');
    assert.equal(note.hidden, false);
    assert.match(note.textContent, /3 images are excluded\./);
    assert.match(panel.node.textContent, /No active image\./);   // the empty line of the grid
    assert.doesNotMatch(panel.node.textContent, /No images yet\./);
    note.querySelector('#gallery-view-excluded').click();
    assert.deepEqual(opened, [['curation', true, true], ['excluded']]);
    page.ctx.project.counts = { active: 2, excluded: 1 };   // some active again: a counter with the same button (#1628)
    panel.refresh();
    await settle();
    assert.equal(panel.node.querySelector('.callout').hidden, true, 'some excluded: no block above the grid (#2749)');
    const some = panel.node.querySelector('#gallery-view-excluded-some');
    assert.equal(some.hidden, false);
    assert.equal(some.textContent, 'View excluded (1)');
    assert.ok(some.closest('.gf-tools'), 'the button takes a place of the bar that already exists');
    window.history.replaceState(null, '', '?lang=en&page=2&class=cat&view=v001&task=2#images/gallery');
    const before = window.history.length;
    some.click();
    assert.deepEqual(opened.slice(2), [['curation', true, true], ['excluded']]);
    assert.equal(window.location.search, '?lang=en', '#4597: nothing of the gallery goes to Curation');
    window.history.replaceState(null, '', `${window.location.pathname}#`);
    assert.equal(window.history.length, before + 1, 'an entry of its own: Back returns to the gallery as it was');
    page.ctx.project.counts = { active: 3, excluded: 0 };   // nothing excluded: no note
    panel.refresh();
    await settle();
    assert.equal(panel.node.querySelector('.callout').hidden, true);
    assert.equal(panel.node.querySelector('#gallery-view-excluded-some').hidden, true);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

/* ---- the gallery bar, the task filters and renaming a task (#853) ---- */

window.HTMLElement.prototype.scrollIntoView = window.HTMLElement.prototype.scrollIntoView || function scrollIntoView() {};

/** An Images step whose API answers `tasks` and `items`; `seen` collects [method, path, body]. */
async function openStep({ tasks = [], items = [], total = items.length, answer = () => null } = {}) {
  const { page } = withTabs(makePage(true));
  page.ctx.panels = { curation: { mounted: false } };
  const seen = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const path = url.split('?')[0];
    seen.push([method, url, init.body ? JSON.parse(init.body) : null]);
    const custom = answer(method, url);
    if (custom) return { ok: true, status: 200, text: async () => JSON.stringify(custom) };
    let body = { total, items };
    const jobsOf = /\/tasks\/(\d+)\/jobs$/.exec(path);
    if (path.endsWith('/tasks')) body = { tasks, total: tasks.length, count: tasks.length };
    else if (jobsOf) { const jobs = (tasks.find((x) => x.id === Number(jobsOf[1])) || { jobs: [] }).jobs; body = { jobs, total: jobs.length }; }
    else if (new URL(url, 'http://localhost').searchParams.get('ids_only') === 'true') body = { total, ids: items.map((i) => i.id) };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const panel = imagesPanel(page);
  document.body.appendChild(panel.node);
  panel.mount();
  await settle();
  const done = () => { globalThis.fetch = real; panel.node.remove(); };
  return { panel, page, seen, done };
}

const PHOTOS = [{ id: 'a', name: 'a.png', issues: [] }, { id: 'b', name: 'b.png', issues: [] }, { id: 'c', name: 'c.png', issues: [] }];
const tick = (box) => { box.checked = true; box.dispatchEvent(new window.Event('change')); };

test('#853: selecting images shows the bar; Select all asks for the ids of the filter; Clear empties it', async () => {
  setMessages({ 'cur.select_all_n': 'Select all ({n})', 'gal.clear_n': 'Clear selection ({n})', 'cur.selected_one': '{n} selected', 'cur.selected_other': '{n} selected' }, 'en');
  const { panel, seen, done } = await openStep({ items: PHOTOS });
  try {
    const bar = panel.node.querySelector('#gallery-selection');
    assert.equal(bar.hidden, true);
    tick(panel.node.querySelectorAll('.thumb-check input')[0]);
    assert.equal(bar.hidden, false);
    assert.equal(bar.querySelector('.sel-count').textContent, '1 selected');
    const toggle = () => panel.node.querySelector('.gf-tools #gallery-select-toggle button');
    assert.equal(toggle().textContent, 'Select all (3)', 'the toggle sits at the top, in the controls row, and stays Select all while the selection is partial (#3569, #4399)');
    assert.ok(bar.querySelector('#gallery-clear'), 'the × of the bar clears the partial selection');
    bar.querySelector('#gallery-clear').click();
    await settle();
    assert.equal(bar.hidden, true);
    assert.equal(toggle().textContent, 'Select all (3)');
    toggle().click();
    await settle();
    assert.ok(seen.some(([, url]) => url.includes('ids_only=true')));
    assert.equal(bar.querySelector('.sel-count').textContent, '3 selected');
    assert.equal(toggle().textContent, 'Clear selection (3)', 'with everything selected the top button clears');
    assert.equal(bar.querySelector('#gallery-clear'), null, 'and the × of the bar is gone: one Clear at a time (#4399)');
    assert.ok(bar.compareDocumentPosition(panel.node.querySelector('.thumb-grid')) & window.Node.DOCUMENT_POSITION_PRECEDING, 'the bar comes after the grid, so a click that selects never moves the thumbnails (#4118)');
    toggle().click();
    await settle();
    assert.equal(bar.hidden, true);
  } finally { done(); }
});

test('#853, #1397, #1735: Exclude on the selection asks, posts the ids with the reason, tells the page and the open Curation step, and reads the gallery again', async () => {
  setMessages({ 'cur.exclude': 'Exclude', 'images.excluded_n_other': '{n} excluded, see View excluded', 'images.excluded_n_one': '{n} excluded' }, 'en');
  let refreshed = 0;
  const { panel, page, seen, done } = await openStep({ items: PHOTOS, answer: (method, url) => (method === 'POST' && url.endsWith('/images/exclude') ? { changed: 2, ids: ['a', 'c'] } : null) });
  page.refreshCounts = async () => { refreshed += 1; };
  const steps = [];
  page.ctx.panels.curation = { mounted: true, refresh: () => steps.push('curation') };
  try {
    document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
    const boxes = panel.node.querySelectorAll('.thumb-check input');
    tick(boxes[0]);
    tick(boxes[2]);
    panel.node.querySelector('#gallery-selection #gallery-more')?.click();   // Exclude is behind the menu when FiftyOne can edit (#3569)
    panel.node.querySelector('#gallery-selection #gallery-exclude').click();
    await settle();
    const dlg = document.querySelector('dialog:has([data-act="confirm-exclude"])');
    dlg.returnValue = 'ok';
    dlg.close('ok');
    dlg.dispatchEvent(new window.Event('close'));   // jsdom's dialog has no close event
    await settle();
    const post = seen.find(([method, url]) => method === 'POST' && url.endsWith('/images/exclude'));
    assert.deepEqual(post[2], { ids: ['a', 'c'], reason: 'manual' });
    assert.match(document.getElementById('toasts').textContent, /2 excluded, see View excluded/, '#4597: the toast points to the button of the gallery');
    assert.deepEqual(steps, ['curation']);
    assert.ok(seen.filter(([, url]) => /\/images\?/.test(url)).length >= 2, 'the gallery was read again');
  } finally { done(); document.getElementById('toasts')?.remove(); }
});

test('#853, #1701: two tasks give a task picker that filters the gallery, and a task with several jobs adds a job picker', async () => {
  const jobs = [{ n: 1, first: 1, last: 5, active: 5, images: 5, annotated: 2 }, { n: 2, first: 6, last: 9, active: 4, images: 4, annotated: 0 }];
  setMessages({ 'step.images': 'Images', 'tasks.filter_all_tasks': 'All tasks', 'tasks.job_option': 'Job {n} · {range}' }, 'en');
  const tasks = [{ id: 7, name: 'T7', images: 9, active: 9, annotated: 2, jobs, open: false }, { id: 8, name: 'T8', images: 3, active: 3, annotated: 0, jobs: [], open: false }];
  const { panel, seen, done } = await openStep({ tasks, items: PHOTOS });
  try {
    const asked = () => new URL(seen.filter(([, url]) => /\/images\?/.test(url)).at(-1)[1], 'http://localhost').searchParams;
    assert.equal(panel.node.querySelector('#filter-task .ipk-value').textContent, 'All tasks');
    const option = async (picker, name) => {
      panel.node.querySelector(`#${picker}-btn`).click();
      await settle();
      [...panel.node.querySelectorAll(`#${picker} [role=option]`)].find((o) => o.querySelector('.ipk-name').textContent.startsWith(name)).click();
      await settle();
    };
    await option('filter-task', 'T7');
    assert.equal(asked().get('task'), '7');
    assert.ok(panel.node.querySelector('#filter-job-btn'), 'a task with two jobs offers the job picker');
    await option('filter-job', 'Job 2');
    assert.deepEqual([asked().get('task'), asked().get('job')], ['7', '2']);
    await option('filter-task', 'All tasks');
    assert.equal(asked().get('task'), null);
    assert.equal(panel.node.querySelector('#filter-job-btn'), null);
  } finally { done(); }
});

test('#853, #1701: a job row of a task with several jobs filters the gallery by that job, and the toggle shows or hides the list', async () => {
  const jobs = [{ n: 1, first: 1, last: 5, active: 5, images: 5, annotated: 2 }, { n: 2, first: 6, last: 9, active: 4, images: 4, annotated: 0 }];
  const tasks = [{ id: 7, name: 'T7', images: 9, active: 9, annotated: 2, jobs, open: false }];
  const { panel, seen, done } = await openStep({ tasks, items: PHOTOS });
  try {
    assert.equal(panel.node.querySelector('tr.dt-sub'), null);
    const toggle = panel.node.querySelector('.task-toggle');
    toggle.click();
    assert.ok(panel.node.querySelector('tr.dt-sub'));
    await settle();   // the jobs are read when the task unfolds (#1701)
    assert.ok(seen.some(([, url]) => url.includes('/tasks/7/jobs')));
    assert.equal(panel.node.querySelector('.task-toggle').getAttribute('aria-expanded'), 'true');
    panel.node.querySelectorAll('.job-row')[1].click();
    await settle();
    const last = new URL(seen.filter(([, url]) => /\/images\?/.test(url)).at(-1)[1], 'http://localhost').searchParams;
    assert.deepEqual([last.get('task'), last.get('job')], ['7', '2']);
  } finally { done(); }
});

test('#853: renaming a task sends the new name, an unchanged or empty name sends nothing, and Escape cancels', async () => {
  setMessages({ 'tasks.renamed': 'Renamed', 'error.task_name_empty': 'Name it' }, 'en');
  const tasks = [{ id: 7, name: 'T7', images: 2, active: 2, annotated: 0, jobs: [], open: false }];
  const { panel, seen, done } = await openStep({ tasks, items: PHOTOS, answer: (method) => (method === 'PATCH' ? {} : null) });
  try {
    document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
    const patches = () => seen.filter(([method]) => method === 'PATCH');
    const open = () => {
      panel.node.querySelector('.tasks-table .task-menu').click();
      [...panel.node.querySelectorAll('.menu [role="menuitem"]')].at(-2).click();   // Rename, before Delete
    };
    open();
    const form = panel.node.querySelector('.tasks-table form.task-rename');
    const input = form.querySelector('input');
    input.value = '  ';
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    assert.equal(patches().length, 0, 'an empty name is not sent');
    input.value = 'T7';
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    assert.equal(patches().length, 0, 'the same name is not sent');
    assert.equal(panel.node.querySelector('.tasks-table form.task-rename'), null, 'it closes');
    open();
    panel.node.querySelector('.tasks-table form.task-rename input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(panel.node.querySelector('.tasks-table form.task-rename'), null, 'Escape cancels');
    open();
    const again = panel.node.querySelector('.tasks-table form.task-rename');
    again.querySelector('input').value = 'Roof';
    again.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    assert.deepEqual(patches()[0].slice(1), ['/api/projects/2/tasks/7', { name: 'Roof' }]);
  } finally { done(); document.getElementById('toasts')?.remove(); }
});

test('a rename or a delete refused with 404 or 409 (the task changed in another tab) reads the tasks again; any other error does not (#426)', async () => {
  setMessages({ 'tasks.delete_text_other': 'The task and its {n} images go.' }, 'en');
  window.HTMLDialogElement.prototype.close = function close(value) {
    this.returnValue = value || '';
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
  const tasks = [{ id: 7, name: 'T7', images: 2, active: 2, annotated: 0, jobs: [], open: false }];
  const listReads = (seen) => seen.filter(([method, url]) => method === 'GET' && url.split('?')[0].endsWith('/tasks')).length;
  const { panel, seen, done } = await openStep({ tasks });
  const real = globalThis.fetch;
  let status = 409;
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === 'PATCH' || init.method === 'DELETE') {
      seen.push([init.method, url, null]);
      return { ok: false, status, text: async () => JSON.stringify({ code: 'task_gone', detail: 'gone', params: {} }) };
    }
    return real(url, init);
  };
  try {
    document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
    const menu = (label) => {
      panel.node.querySelector('.tasks-table .task-menu').click();
      [...panel.node.querySelectorAll('.menu [role="menuitem"]')].find((x) => x.textContent === label).click();
    };
    const rename = async () => {
      menu('tasks.rename');
      const form = panel.node.querySelector('.tasks-table form.task-rename');
      form.querySelector('input').value = 'New name';
      form.dispatchEvent(new window.Event('submit', { cancelable: true }));
      await settle();
    };
    for (const code of [409, 404]) {
      status = code;
      const before = listReads(seen);
      await rename();
      assert.equal(listReads(seen), before + 1, `a ${code} on rename reads the tasks again`);
      assert.equal(panel.node.querySelector('.tasks-table form.task-rename'), null, 'the form of the task that changed is gone');
    }
    status = 409;
    const before = listReads(seen);
    menu('tasks.delete');
    await settle();
    submitDialog(document.querySelector('dialog[aria-label="tasks.delete_title"]'));
    await settle();
    assert.equal(listReads(seen), before + 1, 'a 409 on delete reads the tasks again');
    status = 500;
    const unchanged = listReads(seen);
    await rename();
    assert.equal(listReads(seen), unchanged, 'a server error is not a changed task: the form stays for another try');
    assert.ok(panel.node.querySelector('.tasks-table form.task-rename'));
  } finally { globalThis.fetch = real; done(); document.getElementById('toasts')?.remove(); }
});

/* jsdom has no layout: a wide grid, so the Columns slider offers its whole range (#1682) */
window.Element.prototype.getBoundingClientRect = () => ({ width: 1900, height: 0, top: 0, left: 0, right: 1900, bottom: 0, x: 0, y: 0, toJSON: () => ({}) });

test('#853, #4121: the label switch, the thumbnail size and the order of the gallery act on the grid and are remembered', async () => {
  localStorage.clear();
  const { panel, seen, done } = await openStep({ items: PHOTOS });
  try {
    const grid = panel.node.querySelector('.gallery-grid');
    const labels = panel.node.querySelector('[aria-pressed][class*="label"], #gallery-labels');
    if (labels) {
      const before = grid.classList.contains('no-labels');
      labels.click();
      assert.equal(grid.classList.contains('no-labels'), !before);
    }
    const list = grid.querySelector('.thumb-grid');
    assert.ok(list.classList.contains('size-m'), 'medium by default');
    const large = grid.querySelector('.grid-size input[value="l"]');
    large.checked = true;
    large.dispatchEvent(new window.Event('change'));
    assert.equal(localStorage.getItem('al-thumb-size'), 'l');
    assert.ok(list.classList.contains('size-l'));
    assert.equal(list.classList.contains('size-m'), false);
    const sort = panel.node.querySelector('.gallery-tools select, select[id*="sort"]');
    if (sort && sort.options.length > 1) {
      sort.value = sort.options[1].value;
      sort.dispatchEvent(new window.Event('change'));
      await settle();
      assert.ok(seen.some(([, url]) => url.includes('sort=')));
    }
  } finally { done(); localStorage.clear(); }
});

test('#1395, #4121: the gallery has one title (the panel heading is for screen readers) and S | M | L instead of a Columns slider', async () => {
  const { panel, done } = await openStep({ items: PHOTOS });
  try {
    assert.equal(panel.node.querySelector('h3#h-images-grid'), null, 'no second title over the grid');
    const heading = panel.node.querySelector('#h-images');
    assert.ok(heading.classList.contains('sr-only'));
    assert.equal(panel.node.querySelector('input[type="range"]'), null);
    assert.deepEqual([...panel.node.querySelectorAll('.grid-head .grid-size input')].map((i) => i.value), ['s', 'm', 'l']);
  } finally { done(); }
});

test('#1677: coming back to the gallery reads the grid again only when the counts differ from the ones it was drawn with', async () => {
  const { page } = makePage(true);
  page.ctx.project.counts = { annotated: 0, excluded: 3 };
  page.refreshCounts = async () => {};   // another step already refreshed ctx.project, as Curation does
  const panel = imagesPanel(page);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url.split('?')[0]);
    return { ok: true, status: 200, text: async () => JSON.stringify(url.includes('/tasks') ? { tasks: [] } : { total: 0, items: [] }) };
  };
  const loads = () => asked.filter((u) => u === '/api/projects/2/images').length;
  try {
    panel.mount();
    await wait();
    const first = loads();
    await panel.show();
    await wait();
    assert.equal(loads(), first, 'unchanged counts keep the grid as it is');
    page.ctx.project = { ...page.ctx.project, counts: { annotated: 20, excluded: 0 } };
    await panel.show();
    await wait();
    assert.equal(loads(), first + 1, 'an import or a restore reloads the grid and its facets');
  } finally {
    globalThis.fetch = real;
  }
});

test('#3224: the classes under the goal filter the gallery by class, also when the step opens for the first time', async () => {
  const { page, selected } = makePage(true);
  page.tabsView = (id, label, tabs) => {
    const node = document.createElement('div');
    for (const tab of tabs) node.append(...tab.nodes);
    return { node, remembered: true, select: (tab) => selected.push(tab), setCount: () => {}, current: () => 'gallery' };
  };
  const panel = imagesPanel(page);
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    asked.push(asGet(url, init));   // #4533: a list of ids goes in the body of POST /images/list
    const body = url.includes('/tasks') ? { tasks: [] } : { total: 0, items: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    panel.showClasses(['dog', 'bus']);   // before the first mount: the mount must not drop them
    panel.mount();
    await settle();
    assert.ok(asked.some((u) => u.includes('/images?') && u.includes('classes=dog%2Cbus')), asked.join('\n'));
    asked.length = 0;
    panel.showClasses(['cat']);   // already mounted: reloads at once
    await settle();
    assert.ok(asked.some((u) => u.includes('/images?') && u.includes('classes=cat') && !u.includes('dog')));
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});
