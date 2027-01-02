import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, until } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { newTaskDialog, uploadText } = await import('../../../../src/activelabel/web/static/js/cv/images/new_task.js');

/** The dialog on a page of a detection project; `hooks` records what the page is asked to redraw. */
function makeDialog() {
  const hooks = { tasks: 0, classes: 0 };
  const ctx = { project: { id: 2, task: 'detection', capabilities: CAPABILITIES.detection, classes: [] }, panels: {}, busy: new Set() };
  const page = { ctx, projectId: 2, showTab: () => {} };
  const dialog = newTaskDialog(page, { onTasksChanged: async () => { hooks.tasks += 1; }, onClassesApplied: async () => { hooks.classes += 1; } });
  document.body.append(...dialog.nodes);
  return { dialog, hooks };
}

const choose = (name) => {
  const input = document.getElementById('file-input');
  Object.defineProperty(input, 'files', { value: [Object.assign(new Blob(['x'], { type: 'image/png' }), { name })], configurable: true });
  input.dispatchEvent(new window.Event('change'));
};
const clean = () => document.body.replaceChildren();

test('the dialog opens empty, with the name hint the page gives, and Create is off until files are chosen (#868)', () => {
  const { dialog } = makeDialog();
  try {
    dialog.setNamePlaceholder('Task 4');
    dialog.open();
    assert.equal(document.querySelector('dialog.new-task-dialog').open, true);
    assert.equal(document.getElementById('task-name').placeholder, 'Task 4');
    assert.equal(document.getElementById('new-task-create').disabled, true);
    choose('a.png');
    assert.equal(document.getElementById('new-task-create').disabled, false);
  } finally { clean(); }
});

test('#3957: Cancel closes like the X: with a name typed it asks before closing, and with nothing typed it just closes', async () => {
  const { dialog } = makeDialog();
  try {
    dialog.open();
    const form = document.querySelector('dialog.new-task-dialog');
    document.getElementById('new-task-close').click();
    assert.equal(form.open, false, 'nothing typed: Cancel closes at once');
    dialog.open();
    const name = /** @type {HTMLInputElement} */ (document.getElementById('task-name'));
    name.value = 'x';
    name.dispatchEvent(new window.Event('input', { bubbles: true }));
    document.getElementById('new-task-close').click();
    assert.equal(form.open, true, 'a name typed: Cancel asks first, as the X does');
    assert.equal(document.querySelectorAll('dialog[open]').length, 2, 'the question is open over the form');
  } finally { clean(); }
});

test('#3699: on the Video tab "Add images" reads "Add video" and the name hint is the one the video gives the task', () => {
  const { dialog } = makeDialog();
  try {
    dialog.setNamePlaceholder('Task 4');
    dialog.open(undefined, 'images.add');
    const heading = document.querySelector('.new-task-dialog h2');
    assert.equal(heading.textContent, 'images.add');
    document.getElementById('nt-mode-video').click();
    assert.equal(heading.textContent, 'video.add');
    assert.equal(document.getElementById('task-name').placeholder, 'Task 4', 'no video yet: the hint stays');
    document.getElementById('nt-mode-images').click();
    assert.equal(heading.textContent, 'images.add');
    dialog.open(undefined, 'tasks.new_title');
    document.getElementById('nt-mode-video').click();
    assert.equal(heading.textContent, 'tasks.new_title', 'a neutral title stays');
  } finally { clean(); }
});

test('#4499: the Video tab says what a task of a video is, and "Import a video" opens the dialog on it', () => {
  const { dialog } = makeDialog();
  try {
    dialog.open();
    const hint = document.getElementById('task-job-size-hint');
    assert.equal(hint.textContent, 'tasks.job_size_hint');
    document.getElementById('nt-mode-video').click();
    assert.equal(hint.textContent, 'tasks.job_size_hint_video', 'a video task is frames, not a batch of images sent');
    document.getElementById('nt-mode-images').click();
    assert.equal(hint.textContent, 'tasks.job_size_hint');
    dialog.open(undefined, 'tasks.new_title', 'video');
    assert.equal(document.getElementById('nt-mode-video').getAttribute('aria-pressed'), 'true');
    assert.equal(hint.textContent, 'tasks.job_size_hint_video');
  } finally { clean(); }
});

test('the files waiting say their name and size (#2291)', () => {
  const { dialog } = makeDialog();
  try {
    dialog.open();
    choose('coco.png');
    assert.match(document.querySelector('.staged .staged-what').textContent, /^coco\.png · /);
  } finally { clean(); }
});

test('a task made from files redraws the page once, and the result card says it', async () => {
  const { dialog, hooks } = makeDialog();
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes('/import-folders')) return { ok: true, status: 200, text: async () => JSON.stringify({ enabled: false }) };
    calls.push(`${options.method} ${url}`);
    const body = options.method === 'POST' ? { task: { id: 5 }, report: { added: 1 } } : { closed: true };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    dialog.open();
    choose('a.png');
    document.getElementById('new-task-create').click();
    await settle();
    assert.deepEqual(calls, ['POST /api/projects/2/tasks', 'PATCH /api/projects/2/tasks/5']);
    assert.equal(hooks.tasks, 1);
    assert.ok(document.querySelector('.report-card'));
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

test('an upload that adds no image leaves no task: no success mark, the form again, and the card says why (#417, #2093)', async () => {
  const { dialog, hooks } = makeDialog();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const body = options.method === 'POST' ? { task: { id: 5 }, report: { added: 0, rejected: 1 } } : { removed: true };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    dialog.open();
    choose('a.png');
    document.getElementById('new-task-create').click();
    await settle();
    assert.equal(document.getElementById('new-task-close').textContent, 'common.cancel', 'back on the form, not on the done stage');
    assert.match(document.querySelector('.report-card').textContent, /images\.none_added/);
    assert.equal(document.querySelector('.report-card .report-line.ok'), null);
    assert.equal(hooks.tasks, 1);
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

test('the foot of the dialog says Cancel until something was done, and Close after the upload (#2093)', async () => {
  const { dialog } = makeDialog();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => ({ ok: true, status: 200, text: async () => JSON.stringify(options.method === 'POST' ? { task: { id: 5 }, report: { added: 1 } } : { closed: true }) });
  try {
    dialog.open();
    const foot = document.getElementById('new-task-close');
    const before = foot.textContent;
    choose('a.png');
    document.getElementById('new-task-create').click();
    await settle();
    assert.equal(before, 'common.cancel');
    assert.equal(foot.textContent, 'common.close');
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

test('#342: a name the server rejects is said once, under the field; the files wait; the cancelled form starts empty', async () => {
  const { dialog } = makeDialog();
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const body = { code: 'task_name_taken', params: { name: 'Task 1' } };
    return { ok: false, status: 409, text: async () => JSON.stringify(body) };
  };
  try {
    dialog.open();
    const name = document.getElementById('task-name');
    name.value = 'Task 1';
    choose('a.png');
    document.getElementById('new-task-create').click();   // chosen files wait for Create (#868)
    await settle();
    const said = document.getElementById('task-name-error');
    assert.equal(said.hidden, false);
    assert.equal(name.getAttribute('aria-invalid'), 'true');
    assert.equal(name.getAttribute('aria-describedby'), 'task-name-error');
    assert.equal(document.querySelectorAll('dialog.new-task-dialog .report-line').length, 0, 'no second and third message');
    const create = document.getElementById('new-task-create');
    assert.equal(create.disabled, false, 'the files wait for another name');
    assert.deepEqual([...create.parentElement.children].map((b) => b.id), ['new-task-close', 'new-task-create']);   // Cancel, then the primary (#868)
    name.value = 'Task 2';
    name.dispatchEvent(new window.Event('input'));
    assert.equal(said.hidden, true);                  // typing clears the message
    assert.equal(name.hasAttribute('aria-invalid'), false);
    document.querySelector('dialog.new-task-dialog').close();
    dialog.open();                                    // Cancel and open again
    assert.equal(name.value, '');
    assert.equal(document.getElementById('new-task-create').disabled, true);   // shown, off until files are chosen (#868)
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

test('a wrong number of images per job is said under its field and nothing is sent', async () => {
  const { dialog } = makeDialog();
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async (url) => { if (!String(url).includes('/import-folders')) sent += 1; return { ok: true, status: 200, text: async () => '{}' }; };
  try {
    dialog.open();
    document.getElementById('task-job-size').value = '0';
    choose('a.png');
    document.getElementById('new-task-create').click();
    await settle();
    assert.equal(sent, 0);
    assert.equal(document.getElementById('task-job-size-error').hidden, false);
    assert.equal(document.getElementById('task-job-size').getAttribute('aria-invalid'), 'true');
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

/* ---- canceling, class folders and the video tab (#853) ---- */

/** The dialog on a classification project (class folders are offered only there). */
function makeClassification() {
  const hooks = { tasks: 0, classes: 0 };
  const ctx = { project: { id: 2, task: 'classification', capabilities: CAPABILITIES.classification, classes: [] }, panels: {}, busy: new Set() };
  const dialog = newTaskDialog({ ctx, projectId: 2, showTab: () => {} }, { onTasksChanged: async () => { hooks.tasks += 1; }, onClassesApplied: async () => { hooks.classes += 1; } });
  document.body.append(...dialog.nodes);
  return { dialog, hooks, ctx };
}

test('Cancel during an upload stops it, keeps what was sent and redraws the page once', async () => {
  const { dialog, hooks, ctx } = makeClassification();
  const real = globalThis.fetch;
  globalThis.fetch = (url, options = {}) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  try {
    dialog.open();
    choose('a.png');
    document.getElementById('new-task-create').click();
    await settle();
    assert.ok(ctx.busy.has('upload'), 'leaving the page would lose it');
    document.getElementById('upload-cancel').click();
    await settle();
    assert.equal(ctx.busy.has('upload'), false);
    assert.equal(hooks.tasks, 1, 'the page redraws once');
    assert.equal(document.getElementById('new-task-create').disabled, true);
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

test('Esc while uploading does not hide the dialog', async () => {
  const { dialog } = makeDialog();
  const real = globalThis.fetch;
  globalThis.fetch = () => new Promise(() => {});
  try {
    dialog.open();
    choose('a.png');
    document.getElementById('new-task-create').click();
    await settle();
    const dlg = document.querySelector('dialog.new-task-dialog');
    const esc = new window.Event('cancel', { cancelable: true });
    dlg.dispatchEvent(esc);
    assert.equal(esc.defaultPrevented, true);
    assert.equal(dlg.open, true);
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

test('the dialog keeps the height of its form while the upload runs, and frees it for the next form (#2291)', async () => {
  const { dialog } = makeClassification();
  const real = globalThis.fetch;
  globalThis.fetch = (url, options = {}) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  try {
    dialog.open();
    const dlg = document.querySelector('dialog.new-task-dialog');
    Object.defineProperty(dlg, 'offsetHeight', { value: 431, configurable: true });
    choose('a.png');
    document.getElementById('new-task-create').click();
    await settle();
    assert.equal(dlg.style.minHeight, '431px');
    document.getElementById('upload-cancel').click();
    await settle();
    dialog.open();
    assert.equal(dlg.style.minHeight, '', 'a new form is as tall as its content');
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

test('images that came in class folders offer the folder names as classes', async () => {
  const { dialog } = makeClassification();
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    asked.push(`${options.method || 'GET'} ${url}`);
    let body = {};
    if (url.endsWith('/tasks')) body = { task: { id: 5 }, report: { added: 2 } };
    else if (url.endsWith('/class-folders')) body = { found: true, classes_found: ['cat', 'dog'], classes_new: ['cat', 'dog'], counts: { labels_per_class: { cat: 1, dog: 1 } }, split_folders: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    dialog.open();
    const input = document.getElementById('file-input');
    Object.defineProperty(input, 'files', { value: [Object.assign(new Blob(['x']), { name: 'cat/a.png' })], configurable: true });
    input.dispatchEvent(new window.Event('change'));
    document.getElementById('new-task-create').click();
    await settle();
    assert.ok(asked.includes('POST /api/projects/2/images/class-folders'));
    const card = document.getElementById('class-folders');
    assert.ok(card, 'the card with the classes found');
    assert.match(card.textContent, /cat/);
  } finally {
    globalThis.fetch = real;
    clean();
  }
});

/** A stand-in for XMLHttpRequest that answers the video upload with `answer`. */
function fakeXhr(answer) {
  return class FakeXhr {
    constructor() {
      this.listeners = {};
      this.status = 200;
      this.upload = { addEventListener: (name, fn) => { this.listeners[`up-${name}`] = fn; } };
    }

    addEventListener(name, fn) { this.listeners[name] = fn; }

    open(method, url) { this.url = url; }

    setRequestHeader() {}

    abort() { this.listeners.abort(); }

    send() {
      setTimeout(() => {
        this.responseText = JSON.stringify(answer);
        this.listeners['up-progress']({ lengthComputable: true, loaded: 1, total: 2 });
        this.listeners.load();
      }, 0);
    }
  };
}

const VIDEO = { id: 'v1', duration: 12, fps: 10, frames: 120, width: 640, height: 480 };

test('the video tab uploads a video, plans the frames, makes the task and follows the job to its end', async () => {
  const { dialog, hooks } = makeDialog();
  const realFetch = globalThis.fetch;
  const realXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = fakeXhr(VIDEO);
  const asked = [];
  globalThis.fetch = async (url, options = {}) => {
    asked.push(`${options.method || 'GET'} ${url}`);
    let body = {};
    if (url.endsWith('/plan')) body = { frames: 12, step: 10, first: 0 };
    else if (url.endsWith('/from-video')) body = { id: 'j1', status: 'queued', done: 0, total: 12 };
    else if (url.endsWith('/jobs/j1')) body = { id: 'j1', status: 'done', done: 12, total: 12, result: { frames: 12 } };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    dialog.open();
    document.getElementById('nt-mode-video').click();
    assert.equal(document.getElementById('nt-mode-video').getAttribute('aria-pressed'), 'true');
    assert.equal(document.getElementById('new-task-create').disabled, true, 'nothing to send yet');
    const picker = document.getElementById('video-input');
    Object.defineProperty(picker, 'files', { value: [Object.assign(new Blob(['x']), { name: 'clip.mp4' })], configurable: true });
    picker.dispatchEvent(new window.Event('change'));
    /* the fake upload answers from a timer, which `settle` (event-loop turns) does not cover on a busy machine */
    await until(() => document.querySelector('.video-sel:not([hidden])'), { message: 'the selection of frames shows' });
    assert.match(document.querySelector('.video-info').textContent, /640×480/);
    assert.equal(document.getElementById('video-stop').value, '119');
    assert.ok(asked.some((a) => a.endsWith('/videos/v1/plan')));
    assert.equal(document.getElementById('new-task-create').disabled, false);
    document.getElementById('task-name').value = 'Clip';
    document.getElementById('new-task-create').click();
    await until(() => hooks.tasks === 1, { message: 'the page redraws when the job ends' });
    assert.ok(asked.some((a) => a.endsWith('/tasks/from-video')));
    assert.equal(hooks.tasks, 1, 'the page redraws when the job ends');
    assert.equal(document.getElementById('task-name').value, '', 'the form is emptied for the next task');
    assert.ok(document.querySelector('.video-run .report-line.ok'));
  } finally {
    globalThis.fetch = realFetch;
    globalThis.XMLHttpRequest = realXhr;
    clean();
  }
});

test('a file that is not a video is refused before anything is uploaded', async () => {
  const { dialog } = makeDialog();
  const realXhr = globalThis.XMLHttpRequest;
  let uploads = 0;
  globalThis.XMLHttpRequest = class { constructor() { uploads += 1; } };
  try {
    if (!document.getElementById('toasts')) document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
    dialog.open();
    document.getElementById('nt-mode-video').click();
    const picker = document.getElementById('video-input');
    Object.defineProperty(picker, 'files', { value: [Object.assign(new Blob(['x']), { name: 'notes.txt' })], configurable: true });
    picker.dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(uploads, 0);
    assert.match(document.getElementById('toasts').textContent, /video\.bad_type/);
  } finally {
    globalThis.XMLHttpRequest = realXhr;
    clean();
  }
});

test('#2291: the upload says its bytes, and the time left once it has gone a while', async () => {
  const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
  setMessages({ 'images.upload_bytes': '{done} of {total}', 'images.upload_left': 'about {time} left', 'tr.est_min': '{m} min' }, 'en');
  const mb = 1000 * 1000;
  assert.equal(uploadText(0, 100 * mb, 0), '0 B of 100.0 MB');
  assert.equal(uploadText(10 * mb, 100 * mb, 1000), '10.0 MB of 100.0 MB', 'no estimate in the first seconds');
  assert.equal(uploadText(50 * mb, 100 * mb, 5 * 60 * 1000), '50.0 MB of 100.0 MB · about 5 min left');
  assert.equal(uploadText(100 * mb, 100 * mb, 60000), '100.0 MB of 100.0 MB');
});
