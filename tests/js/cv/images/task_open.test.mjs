import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { CAPABILITIES, TASKS } = await import('../../helpers/capabilities.mjs');
const { taskOpening } = await import('../../../../src/activelabel/web/static/js/cv/images/task_open.js');

/** A page for `task` kind with the calls it receives recorded. */
function makePage(kind, links = []) {
  const calls = [];
  const ctx = { project: { id: 2, task: kind, capabilities: CAPABILITIES[kind] }, links, panels: { annotations: { focusCvatTask: (id) => calls.push(['focus', id]), reveal: (w) => calls.push(['reveal', w]) } }, openWhenDone: new Map(), quickEditJobs: new Set() };
  const page = { ctx, projectId: 2, jobStarted: async (job) => calls.push(['started', job && job.id]), showTab: (step) => calls.push(['tab', step]) };
  return { page, calls };
}

test('a keypoints project cannot be edited in the App, and a regression project has no CVAT item (#619)', () => {
  const keypoints = taskOpening(makePage('keypoints').page);
  assert.equal(keypoints.canEditInApp(), false);
  assert.equal(keypoints.canAnnotate(), true);
  const items = keypoints.openItems({ id: 1, cvat: 'ready' }, null);
  assert.equal(items[0].disabled, true);
  assert.equal(items[0].reason, 'tasks.fo_no_keypoints');
  assert.ok(items.some((i) => i.label === 'tasks.menu_view_fo'));
  const regression = taskOpening(makePage('regression').page).openItems({ id: 1 }, null);
  assert.deepEqual(regression.map((i) => i.label), ['tasks.menu_edit_fo', 'tasks.menu_view_fo']);
  assert.equal(regression[0].reason, 'tasks.fo_no_regression');
});

test('#1915: for the 5 tasks, the menu and the edit buttons follow what the server accepts', () => {
  const editable = { classification: true, detection: true, segmentation: true, keypoints: false, regression: false };
  for (const task of TASKS) {
    const opening = taskOpening(makePage(task).page);
    const items = opening.openItems({ id: 1, cvat: 'ready' }, null);
    assert.equal(opening.canEditInApp(), editable[task], task);   // a regression project no longer offers an edit the server refuses
    assert.equal(opening.canAnnotate(), task !== 'regression', task);   // the annotator labels every type but regression (#1678)
    assert.equal(!items[0].disabled, editable[task], task);
    assert.equal(items.some((i) => i.label.startsWith('tasks.menu_cvat')), task !== 'regression', task);
  }
});

test('a task that is not in CVAT yet leads to the CVAT tab with that task chosen', () => {
  const { page, calls } = makePage('detection', [{ tool: 'cvat', url: 'https://cvat.example/projects/3' }]);
  const items = taskOpening(page).openItems({ id: 7, cvat: 'not_linked' }, null);
  const go = items.find((i) => i.label === 'tasks.menu_cvat_go');
  go.onclick();
  assert.deepEqual(calls, [['tab', 'annotations'], ['focus', 7], ['reveal', 'sync']]);
});

test('#863: editImages starts one edit session on the images selected', async () => {
  const { page } = makePage('detection');
  const real = globalThis.fetch;
  let body = null;
  globalThis.fetch = async (url, init) => {
    body = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 13 }) };
  };
  try {
    globalThis.window.open = () => ({ closed: false, close() {}, document: { title: '' }, location: {} });
    await taskOpening(page).editImages(['a', 'b']);
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(body, { tool: 'fiftyone', scope: 'selected', ids: ['a', 'b'] });
});

test('editImage starts one edit session on the image and remembers the job for the quick apply', async () => {
  const { page, calls } = makePage('detection');
  const real = globalThis.fetch;
  let body = null;
  globalThis.fetch = async (url, init) => {
    body = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 12 }) };
  };
  try {
    globalThis.window.open = () => ({ closed: false, close() {}, document: { title: '' }, location: {} });
    await taskOpening(page).editImage({ id: 'img-1' });
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(body, { tool: 'fiftyone', scope: 'selected', ids: ['img-1'] });
  assert.ok(page.ctx.quickEditJobs.has(12));
  assert.deepEqual(calls.at(-1), ['started', 12]);
});

test('"Edit in FiftyOne" of a task or of one of its jobs starts one edit session on that scope (#2093)', async () => {
  const real = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 20 + bodies.length }) };
  };
  try {
    globalThis.window.open = () => ({ closed: false, close() {}, document: { title: '' }, location: {} });
    const { page, calls } = makePage('detection');
    const opening = taskOpening(page);
    const edit = (task, job) => opening.openItems(task, job).find((i) => i.label === 'tasks.menu_edit_fo');
    await edit({ id: 7 }, null).onclick();
    await edit({ id: 7 }, 3).onclick();
    assert.deepEqual(bodies, [{ tool: 'fiftyone', scope: 'task', task: 7 }, { tool: 'fiftyone', scope: 'task', task: 7, job: 3 }]);
    assert.deepEqual(calls.filter((c) => c[0] === 'started'), [['started', 21], ['started', 22]]);
  } finally {
    globalThis.fetch = real;
  }
});
