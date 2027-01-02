import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/5/annotate?task=2&job=1&filter=all' });
class FakeImage { addEventListener() {} }
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, KeyboardEvent: window.KeyboardEvent,
  history: window.history, location: window.location, localStorage: window.localStorage, Image: FakeImage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { initAnnotator, scopeName, ADVANCE_KEY, NAMES_KEY } = await import('../../../src/activelabel/web/static/js/pages/annotator.js');
const { saveShapes } = await import('../../../src/activelabel/web/static/js/cv/annotator/annotator_complete.js');

setMessages({
  'annotator.state_class_is': 'Annotated as', 'annotator.state_class_none': 'No class yet. Pick one.', 'annotator.state_class_pick': 'Pick the class to confirm',
  'tasks.job_name': 'Job {n}',
  'annotator.end_todo_one': 'End of this list. {n} image is still not annotated.', 'annotator.end_todo_other': 'End of this list. {n} images are still not annotated.', 'annotator.end_done': 'Every image is annotated. Good work.', 'annotator.end_show_todo': 'Show the not annotated images', 'review.end_back': 'Back',
  'annotator.scope_all': 'All images', 'annotator.scope_ids_one': '{n} selected image', 'annotator.scope_ids_other': '{n} selected images', 'annotator.scope_task': 'Task {n}', 'annotator.scope_job': 'Job {n}', 'annotator.done_one': '{n} labeled', 'annotator.done_other': '{n} labeled',
  'annotator.save_saved': 'Saved', 'annotator.only_types': 'Classification, detection, polygon and keypoints only.', 'annotator.only_regression': 'Set the values in Images.', 'annotator.open_images': 'Open Images', 'annotator.empty': 'This queue has no images.', 'annotator.conflict': 'Changed elsewhere.', 'annotator.conflict_text': '"{name}" was saved elsewhere.', 'annotator.conflict_named': '{name} changed elsewhere and was not saved.',
  'shapes.point_next': 'Place {name} ({n} of {total})', 'kpedit.point_n': 'Point {n}', 'shapes.poly_vertex': 'Vertex {n} of {total}', 'shapes.poly_start': 'Start a {label}',
  'annotator.announce_place': '{n} of {total}', 'annotator.announce_class': 'class {name}', 'annotator.announce_no_class': 'no class', 'app.name': 'ActiveLabel',
  'annotator.mode_label': 'Annotate', 'annotator.mode_review': 'Review ({n})', 'annotator.mode': 'Mode', 'annotator.chip_review': 'Review', 'annotator.status': 'Image status', 'annotator.filter_all': 'Show all', 'annotator.state_all': 'All', 'annotator.state_complete': 'Complete', 'annotator.state_empty': 'No object', 'annotator.state_live_one': '{state}, {n} image.', 'annotator.state_live_other': '{state}, {n} images.', 'annotator.state_live_zero': '{state}, no image.', 'annotator.filter_todo': 'Not annotated', 'annotator.filter_done': 'Annotated', 'annotator.filter_empty': 'No objects', 'annotator.filter_issues': 'Problems',
  'annotator.state_done': 'Complete', 'annotator.state_todo': 'Not annotated', 'annotator.state_review_one': '{n} suggestion to review', 'annotator.state_review_other': '{n} suggestions to review', 'annotator.complete': 'Mark as complete', 'annotator.complete_on': 'Complete', 'annotator.state_shapes_one': '{n} shape', 'annotator.state_shapes_other': '{n} shapes',
  'annotator.unsent_one': '{n} changed here, not sent to CVAT', 'annotator.unsent_other': '{n} changed here, not sent to CVAT',
}, 'en');
const ITEMS = ['a', 'b', 'c'].map((id) => ({ id, name: `${id}.png`, width: 40, height: 30, classes: [], labels: 0 }));

/** A stand-in server: the project, the queue and the labels of each image (PUT checks the revision). */
function serve(project = { id: 5, name: 'Pets', task: 'classification', classes: ['cat', 'dog'] }, items = ITEMS) {
  const calls = [];
  const unsent = { linked: false, count: 0 };
  const queues = {}; // 'task.job' -> the items of that queue
  const tasks = [];
  const reviewItems = [];
  const labels = Object.fromEntries(items.map((i) => [i.id, { labels: [], revision: 'r0' }]));
  const puts = [];
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push(`${method} ${url}`);
    let body = {};
    if (url.startsWith('/api/projects/5/images?')) {
      const q = new URL(url, 'http://x').searchParams;
      const queue = queues[[q.get('task'), q.get('job')].filter(Boolean).join('.')] || items;
      const offset = Number(q.get('offset') || 0);
      body = { total: queue.length, items: structuredClone(queue.slice(offset, offset + Number(q.get('limit') || queue.length))) };
    } else if (url.startsWith('/api/projects/5/review')) body = { items: structuredClone(reviewItems).slice(0, 1), total: reviewItems.length };   // a page of one: only the total is read
    else if (url.startsWith('/api/projects/5/tasks?')) {   // the task pickers read by id or a page at a time (#1701)
      const ids = new URL(url, 'http://x').searchParams.get('ids');
      const found = ids ? tasks.filter((x) => ids.split(',').includes(String(x.id))) : tasks;
      body = { tasks: found, total: found.length };
    } else if (/^\/api\/projects\/5\/tasks\/\d+\/jobs\?/.test(url)) {
      const jobs = (tasks.find((x) => x.id === Number(url.split('/')[5])) || { jobs: [] }).jobs;
      body = { jobs, total: jobs.length };
    }
    else if (url === '/api/projects/5') body = project;
    else if (url === '/api/projects/5/sync/cvat/unsent') body = unsent;
    else if (url.split('?')[0].endsWith('/labels')) {
      const id = url.split('/')[5];
      if (method === 'PUT') {
        const sent = JSON.parse(options.body);
        puts.push(sent);
        if (sent.revision !== labels[id].revision) return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'labels_changed', detail: 'changed' }) };
        labels[id] = { labels: sent.labels, revision: `${labels[id].revision}+` };
      }
      body = labels[id];
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls, labels, unsent, queues, tasks, reviewItems, puts };
}

const press = (code, extra = {}) => document.dispatchEvent(new window.KeyboardEvent('keydown', { code, key: code.replace('Digit', ''), bubbles: true, cancelable: true, ...extra }));
const mount = () => {
  document.body.innerHTML = '<div id="annotator-root" data-project-id="5"></div><div id="toasts"></div>';
  return document.getElementById('annotator-root');
};

/** The place of the image (said once, in the floating bar, #2081) and the progress of the top bar. */
const pos = (root) => `${root.querySelector('.annot-pos-input').value}${root.querySelector('.annot-pos-total').textContent}`;   // the field and "/total" (#1662)
const place = (root) => `${pos(root)} ${root.querySelector('.annot-progress').textContent}`;

test('#1419: the queue name says the task and the job', () => {
  assert.equal(scopeName({ task: null, job: null }), 'All images');
  assert.equal(scopeName({ task: 2, job: null }), 'Task 2');
  assert.equal(scopeName({ task: 2, job: 3 }), 'Task 2 · Job 3');
  assert.equal(scopeName({ task: null, job: null, ids: ['a', 'b', 'c'] }), '3 selected images');   // #1678
});

test('#1419: a number key saves the class through PUT with the revision, the progress follows and the next image opens', async () => {
  localStorage.removeItem(ADVANCE_KEY);
  const server = serve();
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  assert.ok(server.calls.includes('GET /api/projects/5/images?status=active&limit=100&offset=0&task=2&job=1'));
  assert.match(place(root), /1\/ 3.*0 labeled/);
  assert.match(root.querySelector('.annot-info').textContent, /40 × 30 px/, 'the size in Info says its unit, as the header');
  press('Digit2');
  await settle();
  assert.deepEqual(server.labels.a, { labels: [{ label: 'dog' }], revision: 'r0+' });
  assert.ok(server.calls.some((c) => c.startsWith('PUT /api/projects/5/images/a/labels')));
  assert.match(place(root), /2\/ 3.*1 labeled/);
  assert.equal(root.querySelector('.annot-save').textContent, 'Saved');
  assert.match(location.search, /image=b/);
  assert.equal(server.calls.filter((c) => c.includes('cvat') && !c.startsWith('GET ')).length, 0, 'nothing is sent to CVAT');
  press('ArrowLeft');
  await settle();
  assert.match(root.querySelector('.annot-state').textContent, /dog/);
  press('KeyZ', { ctrlKey: true, key: 'z' });
  await settle();
  assert.deepEqual(server.labels.a.labels, [], 'Undo puts the labels back');
  assert.match(place(root), /0 labeled/);
  screen.keys.destroy();
});

test('#4296: the frame ruler shows over the buttons for a frame of a video, and , and . open the previous and the next frame of that video', async () => {
  localStorage.setItem(ADVANCE_KEY, 'off');
  const frames = [{ ...ITEMS[0], video: 'v1', frame: 0, time: 0 }, ITEMS[1], { ...ITEMS[2], video: 'v1', frame: 10, time: 0.4 }];
  serve(undefined, frames);
  const before = location.href;
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const ruler = root.querySelector('.annot-toolbar > .frame-ruler');
  assert.equal(ruler.hidden, false);
  assert.equal(ruler.querySelectorAll('.frame-ruler-cell').length, 2, 'one mark per frame of the video; the photo has none');
  assert.ok(screen.keys.list().some((line) => line.label === ', / .'), 'the help lists the keys');
  press('Period', { key: '.' });
  await settle();
  assert.match(location.search, /image=c/, '. skips the image that is not a frame of the video');
  press('Comma', { key: ',' });
  await settle();
  assert.match(location.search, /image=a/);
  press('ArrowRight');
  await settle();
  assert.equal(ruler.hidden, true, 'an image that is not a frame of a video has no ruler');
  screen.keys.destroy();
  localStorage.removeItem(ADVANCE_KEY);
  history.replaceState(null, '', before);
});

test('#3418: in classification the trash of the bar and Delete take the class off the image, and Undo puts it back', async () => {
  localStorage.setItem(ADVANCE_KEY, 'off');
  const server = serve(undefined, ITEMS.map((i) => (i.id === 'a' ? { ...i, classes: ['cat'], labels: 1 } : i)));
  server.labels.a = { labels: [{ label: 'cat' }], revision: 'r0' };
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const trash = /** @type {HTMLButtonElement} */ (root.querySelector('.annot-clear'));
  assert.equal(trash.disabled, false, 'an image with a class has one to remove');
  assert.equal(trash.getAttribute('aria-keyshortcuts'), 'Delete');
  trash.click();
  await settle();
  assert.deepEqual(server.labels.a, { labels: [], revision: 'r0+' });
  assert.match(root.querySelector('.annot-state').textContent, /No class yet/);
  assert.equal(trash.disabled, true, 'nothing left to remove');
  assert.match(location.search, /image=a/, 'the screen stays on the image');
  press('KeyZ', { ctrlKey: true, key: 'z' });
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'cat' }], 'Undo puts the class back');
  assert.equal(trash.disabled, false);
  press('Delete');
  await settle();
  assert.deepEqual(server.labels.a.labels, [], 'Delete does the same');
  assert.ok(screen.keys.list().some((k) => k.id === 'annotator.clear_class'), 'the help lists it');
  screen.keys.destroy();
  localStorage.removeItem(ADVANCE_KEY);
});

test('#4081: in classification N says the class shown is not here: the class or the suggested class goes, Undo puts it back', async () => {
  const before = location.href;
  localStorage.setItem(ADVANCE_KEY, 'off');
  const server = serve(undefined, ITEMS.map((i) => (i.id === 'a' ? { ...i, classes: ['cat'], labels: 1 } : i.id === 'b' ? { ...i, suggestions: 1 } : i)));
  server.labels.a = { labels: [{ label: 'cat' }], revision: 'r0' };
  server.labels.b = { labels: [{ label: 'dog', score: 0.6, model: 'm1' }], revision: 'r0' };
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  press('KeyN');
  await settle();
  assert.deepEqual(server.labels.a.labels, [], 'the class of the image is not here');
  assert.match(root.querySelector('.annot-state').textContent, /No class yet/);
  press('KeyZ', { ctrlKey: true, key: 'z' });
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'cat' }], 'Undo puts it back');
  press('ArrowRight');
  await settle();
  press('KeyN');
  await settle();
  assert.deepEqual(server.labels.b.labels, [], 'the suggested class is not here either');
  assert.equal(root.querySelector('.annot-state').dataset.state, 'todo');
  assert.ok(screen.keys.list().some((k) => k.id === 'annotator.not_here' && k.label === 'N'), 'the help lists N');
  screen.keys.destroy();
  localStorage.removeItem(ADVANCE_KEY);
  history.replaceState(null, '', before);
});

test('#1662: End and Home go to the last and first image, the position field jumps to a typed number, and the help lists Space', async () => {
  const before = location.href;
  serve();
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  press('End', { key: 'End' });
  await settle();
  assert.match(place(root), /^3\/ 3/);
  press('Home', { key: 'Home' });
  await settle();
  assert.match(place(root), /^1\/ 3/);
  const input = root.querySelector('.annot-pos-input');
  input.focus();
  input.value = '2';
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await settle();
  assert.match(place(root), /^2\/ 3/);
  assert.match(location.search, /image=b/);
  const ids = screen.keys.list().map((k) => k.id);
  assert.ok(ids.includes('annotator.pan') && ids.includes('annotator.first'));
  assert.equal(ids.includes('annotator.last'), false, 'Home / End is one line');
  assert.equal(ids.includes('annotator.hide'), false, 'classification: no shapes to hide');
  screen.view.destroy();
  screen.keys.destroy();
  history.replaceState(null, '', before);
});

test('#2061: a new image is announced once with its name, place and class; the save state is not a live region and the title follows the image', async () => {
  localStorage.setItem(ADVANCE_KEY, 'on');
  const server = serve();
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const live = root.querySelector('.annot-stage p[role="status"]');
  assert.equal(live.textContent, 'a.png, 1 of 3, no class');
  assert.equal(document.title, 'a.png · Pets · ActiveLabel');
  assert.equal(root.querySelector('.annot-state').getAttribute('aria-live'), null);
  assert.equal(root.querySelector('.annot-save').getAttribute('aria-live'), null);
  press('Digit2');
  await settle();
  assert.equal(live.textContent, 'b.png, 2 of 3, no class', 'one sentence for the new image, not Saving/Saved or the class apart');
  assert.equal(root.querySelector('[role="alert"].sr-only').textContent, '', 'a save that worked says nothing');
  press('ArrowLeft');   // back on the first image: the address is where the next test starts
  await settle();
  localStorage.removeItem(ADVANCE_KEY);
  screen.keys.destroy();
});

test('#1419: a revision conflict shows the notice and overwrites nothing', async () => {
  localStorage.setItem(ADVANCE_KEY, 'off');
  const server = serve();
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  server.labels.a = { labels: [{ label: 'cat' }], revision: 'other' };
  press('Digit2');
  await settle();
  assert.equal(root.querySelector('.annot-notice').hidden, true, 'the question is the one message, not the notice as well (#3765)');
  assert.deepEqual(server.labels.a.labels, [{ label: 'cat' }]);
  document.querySelector('dialog.annot-conflict [data-act="saved"]').click();
  await settle();
  assert.equal(document.querySelector('dialog.annot-conflict'), null);
  assert.match(root.querySelector('.annot-state').textContent, /cat/);
  screen.keys.destroy();
});

test('#1668: a conflict asks what stays: Use mine sends this screen over the saved labels, Keep the saved one shows them', async () => {
  localStorage.setItem(ADVANCE_KEY, 'off');
  const server = serve();
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  server.labels.a = { labels: [{ label: 'cat' }], revision: 'other' };
  press('Digit2');
  await settle();
  let dlg = document.querySelector('dialog.annot-conflict');
  assert.ok(dlg, 'the dialog is open');
  assert.deepEqual([...dlg.querySelectorAll('.annot-conflict-sides li')].map((li) => li.textContent), ['annotator.conflict_saved_class', 'annotator.conflict_mine_class']);
  assert.equal(document.activeElement, dlg.querySelector('[data-act="saved"]'), 'Enter keeps the saved one');
  dlg.querySelector('[data-act="mine"]').click();
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'dog' }]);
  assert.equal(root.querySelector('.annot-notice').hidden, true);
  assert.equal(document.querySelector('dialog.annot-conflict'), null);
  server.labels.a = { labels: [{ label: 'cat' }], revision: 'again' };
  press('Digit2');
  await settle();
  dlg = document.querySelector('dialog.annot-conflict');
  dlg.querySelector('[data-act="saved"]').click();
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'cat' }], 'nothing was overwritten');
  assert.match(root.querySelector('.annot-state').textContent, /cat/);
  assert.equal(root.querySelector('.annot-notice').hidden, true);
  screen.keys.destroy();
});

test('#1423: in detection the boxes are edited: a class key changes the selected box (its CVAT track kept), Delete takes it away', async () => {
  const server = serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] });
  server.labels.a = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3], track: 7 }, { label: 'dog', bbox: [0.5, 0.5, 0.2, 0.2] }], revision: 'r0' };
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  assert.equal(root.querySelectorAll('.shape-box').length, 2);
  assert.equal(root.querySelector('.annot-float .annot-duplicate').disabled, true, 'copy and delete in the bar wait for a selected box');
  assert.equal(root.querySelector('.shape-tool').getAttribute('aria-pressed'), 'true');
  assert.equal(root.querySelector('.annot-stage-head .annot-state'), null, 'the class line is gone: the strip says the state');
  press('Digit2');
  await settle();
  assert.equal(server.calls.filter((c) => c.startsWith('PUT')).length, 0, 'with no box selected a class key saves nothing');
  assert.match(location.search, /image=a/, 'and does not go on to the next image');
  root.querySelector('.shape-box[data-place="0"]').focus();
  press('Digit2');
  await settle();
  assert.deepEqual(server.labels.a.labels[0], { label: 'dog', bbox: [0.1, 0.1, 0.3, 0.3], track: 7 });
  press('Delete');
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'dog', bbox: [0.5, 0.5, 0.2, 0.2] }]);
  assert.equal(root.querySelectorAll('.shape-box').length, 1);
  press('KeyZ', { ctrlKey: true });
  await settle();
  assert.equal(server.labels.a.labels.length, 2, 'Undo puts the box back');
  const copy = root.querySelector('.annot-float .annot-duplicate');
  root.querySelector('.shape-box[data-place="1"]').focus();
  assert.equal(copy.disabled, false);
  copy.click();
  await settle();
  assert.equal(server.labels.a.labels.length, 3, 'the bar copies the selected box');
  root.querySelector('.annot-float .annot-delete').click();
  await settle();
  assert.equal(server.labels.a.labels.length, 2, 'and deletes it');
  assert.equal(root.querySelector('.shape-tools').firstElementChild.classList.contains('annot-queue-btn'), true, 'the queue switch heads the tool column');
  press('ArrowRight');
  await settle();
  assert.match(location.search, /image=b/, 'with nothing selected the arrows go through the queue');
  assert.equal(root.querySelectorAll('.shape-box').length, 0);
  screen.keys.destroy();
});

test('#1669: the strip over the image says its state; Ctrl+Enter and the last button mark an image with no objects complete (the empty list saved) and open the next', async () => {
  localStorage.removeItem(ADVANCE_KEY);   // "go to the next image" on, as by default
  const items = ITEMS.map((i) => ({ ...i }));
  const server = serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] }, items);
  server.labels.c = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3], score: 0.4, model: 'm1' }], revision: 'r0' };
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');   // the test before left another image in the address
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const strip = root.querySelector('.annot-stage > .annot-state');
  const done = root.querySelector('.annot-toolbar > .annot-complete');
  assert.equal(root.querySelector('.annot-toolbar').lastElementChild, done, 'the main action ends the row under the image');
  assert.equal(strip.dataset.state, 'todo');
  assert.match(strip.textContent, /^Not annotated/);
  assert.equal(strip.querySelector('.annot-state-how').textContent, 'annotator.how_pick_tool', 'with Select on, the strip names the tool that draws (#3524)');
  press('KeyB');
  await settle();
  assert.deepEqual([...strip.querySelectorAll('.annot-state-how')].map((x) => x.textContent), ['annotator.how_box', 'annotator.new_box_getscat'], 'with Box on: what to do and the class of the new box');
  press('Digit2');
  await settle();
  assert.equal(strip.querySelector('.annot-state-new').textContent, 'annotator.new_box_getsdog', 'the class follows the choice');
  press('KeyV');
  await settle();
  assert.equal(done.disabled, false);
  press('Enter', { ctrlKey: true });
  await settle();
  assert.deepEqual(server.labels.a, { labels: [], revision: 'r0+' }, 'the empty list is saved: annotated with no objects');
  assert.match(location.search, /image=b/);
  assert.match(root.querySelector('.annot-progress').textContent, /^1/);
  done.click();
  await settle();
  assert.match(location.search, /image=c/);
  assert.equal(strip.dataset.state, 'review');
  assert.equal(strip.textContent, '1 suggestion to review1 shape');
  assert.equal(done.disabled, true, 'a suggestion waits: nothing to mark');
  press('Enter', { ctrlKey: true });
  await settle();
  assert.equal(server.labels.c.labels.length, 1, 'Ctrl+Enter does nothing over a suggestion');
  press('ArrowLeft');
  await settle();
  assert.equal(strip.dataset.state, 'done');
  assert.equal(done.querySelector('.annot-complete-text').textContent, 'Complete', 'pressed, the button names the state (#4081)');
  assert.equal(done.disabled, false, 'complete with nothing to mark: the button stays pressed and takes the mark off (#3522)');
  assert.equal(done.getAttribute('aria-pressed'), 'true');
  press('Enter', { ctrlKey: true });
  await settle();
  assert.equal(server.puts.at(-1).annotated, false, 'saved as not annotated');
  assert.equal(strip.dataset.state, 'todo');
  assert.match(location.search, /image=b/, 'the screen stays on the image');
  press('KeyZ', { ctrlKey: true });
  await settle();
  assert.equal(strip.dataset.state, 'done', 'Ctrl+Z puts the mark back');
  screen.keys.destroy();
});

test('the "next image" choice is offered for every type: turned off, Mark as complete stays on the image', async () => {
  const items = ITEMS.map((i) => ({ ...i }));
  const server = serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] }, items);
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const box = root.querySelector('#annot-advance');
  assert.ok(box, 'detection has the choice too');
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  root.querySelector('.annot-complete').click();
  await settle();
  assert.deepEqual(server.labels.a.labels, [], 'the image is saved complete');
  assert.match(location.search, /image=a/, 'and stays on screen');
  assert.equal(localStorage.getItem(ADVANCE_KEY), 'off');
  localStorage.removeItem(ADVANCE_KEY);
  screen.keys.destroy();
});

test('/ puts the focus on the class search also with the Shapes or Info tab open: it opens the Classes tab first', async () => {
  serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] }).labels.a = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] }], revision: 'r0' };
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  for (const tab of ['shapes', 'info']) {
    root.querySelector(`#annot-tabbtn-${tab}`).click();
    document.body.focus();
    press('Slash', { key: '/' });
    assert.equal(root.querySelector('#annot-tabbtn-classes').getAttribute('aria-selected'), 'true', `from ${tab}`);
    assert.equal(document.activeElement, root.querySelector('.annot-panel input[type="search"], .annot-panel .picker-search input, .annot-panel input'), `from ${tab}`);
  }
  screen.keys.destroy();
});

test('#1630: in detection the shortcut list names Delete before any box is selected, and the Redo button puts back what Undo took', async () => {
  const server = serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] });
  server.labels.a = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] }, { label: 'dog', bbox: [0.5, 0.5, 0.2, 0.2] }], revision: 'r0' };
  const before = location.href;
  history.replaceState(null, '', '/projects/5/annotate?image=a');
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  assert.ok(screen.keys.list().some((k) => k.label === 'Del / Backspace'), 'Delete is in the list with nothing selected, and Backspace with it (#3960)');
  const listed = screen.keys.list().map((k) => k.id);
  for (const id of ['annotator.nudge', 'annotator.resize', 'annotator.duplicate']) assert.ok(listed.includes(id), `${id} is listed with nothing selected (#2792)`);
  assert.equal(screen.keys.list().filter((k) => k.label === '← ↑ → ↓').length, 1, 'the arrows are one line: moving the selected shape');
  const redo = root.querySelector('.annot-redo');
  assert.equal(redo.disabled, true);
  root.querySelector('.shape-box[data-place="0"]').focus();
  press('Delete');
  await settle();
  root.querySelector('.annot-undo').click();
  await settle();
  assert.equal(server.labels.a.labels.length, 2);
  assert.equal(redo.disabled, false);
  redo.click();
  await settle();
  assert.equal(server.labels.a.labels.length, 1, 'Redo takes the box away again');
  history.replaceState(null, '', before);
  screen.keys.destroy();
});

test('#1957: L hides the class names on the boxes (an image with many boxes) and the choice is kept for the next visit', async () => {
  localStorage.removeItem(NAMES_KEY);
  const server = serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] });
  server.labels.a = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] }], revision: 'r0' };
  const before = location.href;
  history.replaceState(null, '', '/projects/5/annotate?image=a');
  let root = mount();
  let screen = await initAnnotator();
  try {
    await settle();
    assert.ok(root.querySelector('.shape-box'));
    assert.equal(root.querySelector('.names-off'), null);
    assert.ok(screen.keys.list().some((k) => k.label === 'L'), 'the shortcut is in the help');
    press('KeyL');
    assert.ok(root.querySelector('.names-off .shape-box'), 'the boxes are drawn without their names');
    assert.equal(document.querySelectorAll('.toast').length, 0, 'no notice over the buttons (#3165)');
    assert.match(root.querySelector('p.sr-only[role="status"]').textContent, /names_off|hidden/, 'said to a screen reader, as H and O');
    assert.equal(localStorage.getItem(NAMES_KEY), 'off');
    assert.equal(server.calls.filter((c) => c.startsWith('PUT')).length, 0, 'nothing is saved');
    screen.keys.destroy();
    root = mount();
    screen = await initAnnotator();
    await settle();
    assert.ok(root.querySelector('.names-off .shape-box'), 'hidden again on the next visit');
    press('KeyL');
    assert.equal(root.querySelector('.names-off'), null);
    assert.equal(localStorage.getItem(NAMES_KEY), 'on');
  } finally {
    screen.keys.destroy();
    history.replaceState(null, '', before);
  }
});

test('#1425: in keypoints the poses are edited: H hides the selected point, Delete takes it off, Undo puts it back, P places a point', async () => {
  const server = serve({ id: 5, name: 'Poses', task: 'keypoints', classes: ['person'], keypoint_names: ['nose', 'eye', 'ear'], keypoint_skeleton: [[0, 1]] });
  const pose = { label: 'person', keypoints: [[0.1, 0.1, 2], [0.5, 0.5, 2], [0, 0, 0]], track: 7 };
  server.labels.a = { labels: [pose], revision: 'r0' };
  const before = location.href;
  history.replaceState(null, '', '/projects/5/annotate?image=a');
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  assert.equal(root.querySelectorAll('.shape-point').length, 2);
  assert.deepEqual([...root.querySelectorAll('.shape-tool[data-tool]')].map((b) => b.dataset.tool), ['select', 'point', 'pan']);
  root.querySelector('.shape-point[data-point="1"]').focus();
  press('KeyH', { shiftKey: true });   // Shift + H: H alone hides every shape (#1662)
  await settle();
  assert.deepEqual(server.labels.a.labels[0], { ...pose, keypoints: [[0.1, 0.1, 2], [0.5, 0.5, 1], [0, 0, 0]], bbox: [0.06, 0.06, 0.48, 0.48] }, 'the box follows the points (#3300)');
  press('Delete');
  await settle();
  assert.deepEqual(server.labels.a.labels[0].keypoints[1], [0, 0, 0]);
  assert.equal(root.querySelectorAll('.shape-point').length, 1);
  press('KeyZ', { ctrlKey: true });
  await settle();
  assert.deepEqual(server.labels.a.labels[0].keypoints[1], [0.5, 0.5, 1], 'Undo puts the point back');
  press('KeyP');
  assert.equal(root.querySelector('.shape-tool[data-tool="point"]').getAttribute('aria-pressed'), 'true');
  assert.equal(root.querySelector('.shape-status').textContent, 'Place ear (3 of 3)');
  history.replaceState(null, '', before);
  screen.keys.destroy();
});

test('#1426: in segmentation the polygons are edited: a vertex is deleted and saved with the revision, Undo puts it back, G picks the Polygon tool', async () => {
  const server = serve({ id: 5, name: 'Shapes', task: 'segmentation', classes: ['cat', 'dog'], segmentation_mode: 'instance' });
  const square = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.1, 0.5]];
  const label = { label: 'cat', bbox: [0.1, 0.1, 0.4, 0.4], polygons: [square], track: 7 };
  server.labels.a = { labels: [label], revision: 'r0' };
  const before = location.href;
  history.replaceState(null, '', '/projects/5/annotate?image=a');
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  assert.equal(root.querySelectorAll('.shape-poly').length, 1);
  assert.deepEqual([...root.querySelectorAll('.shape-tool[data-tool]')].map((b) => b.dataset.tool), ['select', 'polygon', 'brush', 'eraser', 'sam', 'pan'], '#4088: tools only, Hole is in the options of Polygon');
  assert.equal(root.querySelector('.shape-tool[data-tool="polygon"]').getAttribute('aria-pressed'), 'true', '#4088: Polygon is the first tool');
  assert.equal(root.querySelector('.annot-stage-head .tool-options').hidden, false, '#4088: its options show in the line over the image');
  press('KeyV');
  root.querySelector('.shape-poly').focus();
  assert.equal(root.querySelectorAll('.shape-vertex').length, 4);
  root.querySelector('.shape-vertex[data-index="3"]').focus();
  press('Delete');
  await settle();
  assert.deepEqual(server.labels.a.labels[0], { ...label, bbox: [0.1, 0.1, 0.4, 0.4], polygons: [square.slice(0, 3)] });
  assert.ok(server.calls.includes('PUT /api/projects/5/images/a/labels'));
  press('KeyZ', { ctrlKey: true });
  await settle();
  assert.equal(server.labels.a.labels[0].polygons[0].length, 4, 'Undo puts the vertex back');
  press('KeyP');
  assert.equal(root.querySelector('.shape-tool[data-tool="polygon"]').getAttribute('aria-pressed'), 'true');
  assert.equal(root.querySelector('.shape-status').textContent, 'Start a cat');
  press('KeyM');
  assert.equal(root.querySelector('.tool-mode[data-tool="hole"]').getAttribute('aria-pressed'), 'true', '#1663: M picks the Hole tool, Cut a hole in the options (#4088)');
  assert.equal(root.querySelector('.shape-tool[data-tool="polygon"]').getAttribute('aria-pressed'), 'true', '#4088: the Polygon button stays pressed while cutting a hole');
  press('KeyM');
  assert.equal(root.querySelector('.tool-mode[data-tool="polygon"]').getAttribute('aria-pressed'), 'true', 'M again goes back to Polygon (New shape)');
  root.querySelector('.tool-mode[data-tool="hole"]').click();
  assert.equal(root.querySelector('.tool-mode[data-tool="hole"]').getAttribute('aria-pressed'), 'true', '#4088: a click on Cut a hole picks the Hole tool');
  press('KeyR');
  assert.ok(root.querySelector('.annot-stage-head .tool-options > .brush-panel:not([hidden])'), '#4088: the options of the brush show in the line over the image');
  assert.equal(root.querySelector('.annot-panel .brush-panel'), null, '#4088: not in the side panel');
  press('KeyS');
  assert.equal(root.querySelector('.shape-tool[data-tool="sam"]').getAttribute('aria-pressed'), 'true', '#1666: S picks Segment by click');
  assert.equal(root.querySelector('.sam-panel').hidden, false, 'its panel shows at the top of the side panel');
  assert.equal(root.querySelector('.tool-options').classList.contains('is-empty'), true, '#4088: the options of Polygon go with another tool; #4491: the row stays, empty, so the image does not move');
  assert.ok(root.querySelector('.annot-panel > .sam-panel'), 'beside the image, not over it');
  assert.ok(root.querySelector('.canvas').classList.contains('is-sam'), 'with the crosshair cursor');
  await settle();
  press('KeyP');
  assert.equal(root.querySelector('.sam-panel').hidden, true, 'another tool hides the panel');
  history.replaceState(null, '', before);
  screen.keys.destroy();
});

test('#1419: another project type and an empty queue get a message with the way back', async () => {
  serve({ id: 5, name: 'Values', task: 'regression', classes: ['car'] });
  let root = mount();
  await initAnnotator();
  assert.match(root.textContent, /Set the values in Images\./);   // #2083: it says where the value is set, not "use this step"
  assert.equal(root.querySelector('a.btn.primary').getAttribute('href'), '/projects/5#images');
  assert.equal(root.querySelector('a.btn.primary').textContent, 'Open Images');
  assert.ok(root.querySelector('.annot-message .ds-empty.card'), 'the same empty state as the app');
  assert.ok(root.querySelector('section.annot-message h1.sr-only'), 'one heading, inside the <main> of the shell (a11y round 2, #1669)');
  serve(undefined, []);
  root = mount();
  await initAnnotator();
  assert.match(root.textContent, /This queue has no images\./);
});

test('#1421: the top bar says how many images changed here are not sent to CVAT, only in a linked project, and never sends them', async () => {
  localStorage.setItem(ADVANCE_KEY, 'off');
  const server = serve();
  let root = mount();
  let screen = await initAnnotator();
  await settle();
  assert.equal(root.querySelector('.annot-unsent').hidden, true, 'a project without a link shows no badge');
  screen.keys.destroy();
  server.unsent.linked = true;
  server.unsent.count = 2;
  root = mount();
  screen = await initAnnotator();
  await settle();
  const badge = root.querySelector('.annot-unsent');
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, '2 changed here, not sent to CVAT');
  assert.equal(badge.getAttribute('href'), '/projects/5#annotations');
  server.unsent.count = 3;
  press('Digit1');
  await settle();
  assert.equal(root.querySelector('.annot-unsent').textContent, '3 changed here, not sent to CVAT', 'a save reads the count again');
  assert.equal(server.calls.filter((c) => c.includes('/sync/') && !c.startsWith('GET ')).length, 0, 'nothing is pushed');
  screen.keys.destroy();
});

test('#1463: the progress ignores a model guess, and the scope selector changes the queue without leaving the screen', async () => {
  localStorage.setItem(ADVANCE_KEY, 'off');
  const guessed = { id: 'p', name: 'p.png', width: 40, height: 30, classes: [], labels: 1 };
  const confirmed = { id: 'q', name: 'q.png', width: 40, height: 30, classes: ['cat'], labels: 1 };
  const server = serve(undefined, [guessed, confirmed, ...ITEMS]);
  server.queues['2.1'] = [guessed, confirmed, ITEMS[0]];
  server.queues['2.2'] = [ITEMS[1], ITEMS[2]];
  server.tasks.push({ id: 2, name: 'B', images: 5, jobs: [{ n: 1 }, { n: 2 }] });
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  assert.match(place(root), /\/ 3.*1 labeled/, 'the guess is not counted');
  assert.ok(!server.calls.some((c) => c.includes('/tasks?remote_state=false')), 'no list of every task and job (#1701)');
  assert.ok(server.calls.some((c) => c.startsWith('GET /api/projects/5/tasks?ids=2&')), 'the task of the address is read by its id');
  assert.equal(root.querySelector('#annot-task .ipk-value').textContent, 'B');
  assert.equal(root.querySelector('#annot-job .ipk-value').textContent, 'Job 1');
  root.querySelector('#annot-job-btn').click();
  await settle();
  const jobOption = [...root.querySelectorAll('#annot-job .ipk-option')].find((o) => o.querySelector('.ipk-name').textContent === 'Job 2');
  jobOption.click();
  await settle();
  assert.match(place(root), /1\/ 2.*0 labeled/);
  assert.match(location.search, /task=2&job=2/);
  assert.doesNotMatch(location.search, /image=a|image=p/);
  assert.equal(root.querySelectorAll('.annot-tile').length, 2);
  assert.equal(root.querySelector('#annot-job .ipk-value').textContent, 'Job 2');
  screen.keys.destroy();
});

test('#1420, #1669: the status chips have "Review N" with the images of the queue that wait for review, as a link to review mode', async () => {
  const server = serve();
  server.reviewItems.push({ id: 'b' }, { id: 'c' });
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  assert.ok(server.calls.some((c) => /^GET \/api\/projects\/5\/review\?offset=0&limit=1&task=2&job=\d$/.test(c)), 'asks for the queue now only');
  const chips = [...root.querySelectorAll('.annot-chip')];
  assert.deepEqual(chips.map((c) => c.dataset.chip), ['todo', 'review', 'done', 'all'], 'no Problems chip before the curation checks flagged an image');
  chips[2].click();
  assert.deepEqual([...root.querySelectorAll('.annot-chip')].map((c) => c.dataset.chip), ['todo', 'review', 'done', 'all'], '#4076: no states under Annotated in classification');
  root.querySelector('[data-chip="done"]').click();
  assert.equal(chips[1].textContent, 'Review2');
  assert.match(chips[1].getAttribute('href'), /^\/projects\/5\/annotate\?task=2&job=\d&mode=review$/, 'the review opens on its first image, not on the image of this screen');
  assert.equal(root.querySelector('.annot-mode'), null, 'the chips replace the "Label | Review" switch');
  assert.equal(root.querySelector('.annot-filter'), null, 'and the filter menu of the queue');
  chips[0].click();
  assert.equal(root.querySelector('[data-chip="todo"]').getAttribute('aria-pressed'), 'true');
  assert.equal(new URL(location.href).searchParams.get('filter'), 'todo', 'the address keeps the filter');
  root.querySelector('[data-chip="todo"]').click();
  assert.equal(root.querySelector('[data-chip="all"]').getAttribute('aria-pressed'), 'true', 'pressed again: all images');
  assert.equal(new URL(location.href).searchParams.get('filter'), 'all', 'All is kept (#3419)');
  screen.keys.destroy();
});

test('#4076: under Annotated the states All, Complete and No object count and filter, Problems the images the curation checks flagged, and Show all ends the row', async () => {
  const items = [
    { id: 'a', name: 'a.png', width: 40, height: 30, classes: [], labels: 0, reviewed: true },
    { id: 'b', name: 'b.png', width: 40, height: 30, classes: ['cat'], labels: 1, issues: ['blurry'] },
    { id: 'c', name: 'c.png', width: 40, height: 30, classes: [], labels: 0 },
  ];
  serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat'] }, items);
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const chip = (id) => root.querySelector(`[data-chip="${id}"]`);
  assert.deepEqual(['todo', 'done', 'issues', 'all'].map((id) => chip(id).textContent.replace(/\D/g, '')), ['1', '2', '1', '3']);
  assert.equal(chip('state-empty'), null, 'the states show under Annotated only');
  assert.equal(root.querySelector('.annot-chips > .annot-chip-group:last-of-type [data-chip="all"]').textContent, 'Show all3', 'Show all is the last chip');
  chip('done').click();
  assert.deepEqual(['state-done', 'state-complete', 'state-empty'].map((id) => chip(id).textContent), ['All2', 'Complete1', 'No object1'], 'the states add up to Annotated');
  assert.equal(chip('state-done').getAttribute('aria-pressed'), 'true');
  chip('state-complete').click();
  assert.deepEqual([...root.querySelectorAll('.annot-tile')].map((r) => r.title), ['b.png']);
  assert.equal(new URL(location.href).searchParams.get('filter'), 'complete');
  assert.equal(chip('done').getAttribute('aria-pressed'), 'true', 'Annotated stays on');
  assert.equal(root.querySelector('.annot-chips span[role="status"]').textContent, 'Complete, 1 image.', 'said to a screen reader');
  chip('state-complete').click();
  assert.equal(new URL(location.href).searchParams.get('filter'), 'complete', 'a state pressed again stays');
  chip('state-empty').click();
  assert.deepEqual([...root.querySelectorAll('.annot-tile')].map((r) => r.title), ['a.png']);
  chip('done').click();
  assert.equal(chip('all').getAttribute('aria-pressed'), 'true', 'Annotated pressed again shows all');
  assert.equal(chip('state-empty'), null);
  chip('issues').click();
  assert.deepEqual([...root.querySelectorAll('.annot-tile')].map((r) => r.title), ['b.png']);
  assert.equal(new URL(location.href).searchParams.get('filter'), 'issues');
  chip('issues').click();
  screen.keys.destroy();
});

test('#4092: a class chosen in the queue keeps only its images, with the chip pressed, and the arrows go through them', async () => {
  const items = [
    { id: 'a', name: 'a.png', width: 40, height: 30, classes: ['cat'], labels: 1 },
    { id: 'b', name: 'b.png', width: 40, height: 30, classes: ['dog'], labels: 1 },
    { id: 'c', name: 'c.png', width: 40, height: 30, classes: ['cat'], labels: 1 },
  ];
  serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] }, items);
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const select = root.querySelector('#annot-queue-class');
  select.value = 'cat';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  assert.deepEqual([...root.querySelectorAll('.annot-tile')].map((r) => r.title), ['a.png', 'c.png']);
  assert.equal(pos(root), '1/ 2');
  assert.equal(root.querySelector('[data-chip="all"]').getAttribute('aria-pressed'), 'true', 'the chip stays');
  press('ArrowRight');
  await settle();
  assert.match(location.search, /image=c/, 'the arrow skips the image of another class');
  select.value = '';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  assert.equal(root.querySelectorAll('.annot-tile').length, 3);
  screen.keys.destroy();
});

test('#3089: a chip pressed is the part of the queue the screen goes through: the image, the position, the arrows and the next image', async () => {
  localStorage.removeItem(ADVANCE_KEY);
  const items = [
    { id: 'a', name: 'a.png', width: 40, height: 30, classes: ['cat'], labels: 1 },
    { id: 'b', name: 'b.png', width: 40, height: 30, classes: [], labels: 0 },
    { id: 'c', name: 'c.png', width: 40, height: 30, classes: ['dog'], labels: 1 },
    { id: 'd', name: 'd.png', width: 40, height: 30, classes: [], labels: 0 },
  ];
  serve(undefined, items);
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  root.querySelector('[data-chip="todo"]').click();
  await settle();
  assert.match(location.search, /image=b/, 'the first image the chip keeps opens');
  assert.equal(pos(root), '1/ 2');
  press('ArrowRight');
  await settle();
  assert.match(location.search, /image=d/, 'the arrow skips the annotated image');
  assert.equal(pos(root), '2/ 2');
  press('ArrowRight');
  await settle();
  assert.match(location.search, /image=d/, 'the end of the chip is the end');
  const end = root.querySelector('.annot-end');
  assert.equal(end.hidden, false, '#3410: and the screen says so');
  assert.match(end.textContent, /End of this list\. 2 images are still not annotated\./);
  press('Home', { key: 'Home' });
  await settle();
  assert.match(location.search, /image=b/);
  assert.equal(end.hidden, true, 'another image hides the end');
  press('Digit1');
  await settle();
  assert.match(location.search, /image=d/, 'the next image after a class is the next one still to annotate');
  assert.equal(pos(root), '2/ 2', '#3440: the image annotated stays in the chip, the position does not shrink');
  assert.equal(end.hidden, true);
  press('ArrowLeft');
  await settle();
  assert.match(location.search, /image=b/, '#3440: ← goes back to the image just annotated');
  assert.equal(pos(root), '1/ 2');
  press('ArrowRight');
  await settle();
  press('Digit1');
  await settle();
  assert.equal(end.hidden, false, '#3410: the last image of the chip annotated ends the list');
  assert.match(end.textContent, /Every image is annotated\. Good work\.Back/);
  root.querySelector('[data-chip="todo"]').click();   // pressed again: every image
  await settle();
  assert.equal(pos(root), '4/ 4');
  assert.equal(end.hidden, true);
  root.querySelector('[data-chip="todo"]').click();   // pressed again: a new slice, with no image left
  await settle();
  assert.equal(end.hidden, false, '#3410: an empty chip says so over the image');
  assert.match(end.textContent, /Every image is annotated\./);
  screen.keys.destroy();
  screen.view.destroy();
});

test('#1485: the count of "Review (N)" is read again after each save in label mode', async () => {
  localStorage.setItem(ADVANCE_KEY, 'off');
  const server = serve();
  server.reviewItems.push({ id: 'b' }, { id: 'c' });
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const reads = () => server.calls.filter((c) => c.startsWith('GET /api/projects/5/review')).length;
  const before = reads();
  server.reviewItems.pop(); // a prediction was accepted elsewhere
  press('Digit1');
  await settle();
  assert.equal(reads(), before + 1);
  assert.equal(root.querySelector('[data-chip="review"] .annot-chip-n').textContent, '1');
  screen.keys.destroy();
});

test('#2108: with "go to the next" on, a refused save names its own image, not the one on screen', async () => {
  localStorage.setItem(ADVANCE_KEY, 'on');
  const server = serve();
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const first = new URL(location.href).searchParams.get('image') || 'a';   // earlier tests may have left an image in the address
  server.labels[first] = { labels: [{ label: 'cat' }], revision: 'other' };
  press('Digit2');
  await settle();
  assert.equal(root.querySelector('.annot-notice').hidden, true, 'the question is the one message (#3765)');
  const dlg = document.querySelector('dialog.annot-conflict');
  assert.equal(dlg.querySelector('p').textContent, `"${first}.png" was saved elsewhere.`);
  dlg.querySelector('[data-act="saved"]').click();
  await settle();
  localStorage.setItem(ADVANCE_KEY, 'off');
  screen.keys.destroy();
});

test('#2104: the screen opens with the first page and the rest of the queue is read after it; the count is the whole queue from the start', async () => {
  localStorage.removeItem(ADVANCE_KEY);
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');   // earlier tests leave an image in the address
  const many = Array.from({ length: 1300 }, (_, k) => ({ id: `i${k}`, name: `i${k}.png`, width: 40, height: 30, classes: [], labels: 0 }));
  const server = serve({ id: 5, name: 'Pets', task: 'classification', classes: ['cat', 'dog'] }, many);
  const root = mount();
  let open = () => {};
  const gate = new Promise((resolve) => { open = resolve; });   // the pages after the first wait here
  const served = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/images?') && !String(url).includes('offset=0')) await gate;
    return served(url, options);
  };
  const screen = await initAnnotator();
  const asked = () => server.calls.filter((c) => c.includes('/images?')).map((c) => new URL(c.split(' ')[1], 'http://x').searchParams.get('offset'));
  assert.deepEqual(asked(), ['0'], 'one request before the first image');
  assert.equal(screen.items.length, 100);
  assert.match(place(root), /^1\/ 1,300/);
  assert.match(pos(root), /^1\/ 1,300$/);
  open();
  await screen.rest;
  assert.deepEqual(asked(), ['0', '100', '600', '1100']);
  assert.equal(screen.items.length, 1300);
  assert.equal(root.querySelectorAll('.annot-tile').length, 40, 'only the tiles in sight are drawn');
  assert.equal(root.querySelector('.annot-rows li[aria-posinset]').getAttribute('aria-setsize'), '1300');
  press('ArrowRight');
  await settle();
  assert.match(place(root), /^2\/ 1,300/);
  [...root.querySelectorAll('.annot-float button')].find((b) => b.textContent === '›|').click();
  await settle();
  assert.match(place(root), /^1300\/ 1,300/);
  screen.keys.destroy();
});

test('#3471: inside Not annotated the position says the size of the chip from the start, not the pages read so far', async () => {
  localStorage.removeItem(ADVANCE_KEY);
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=todo');
  const many = Array.from({ length: 1300 }, (_, k) => ({ id: `i${k}`, name: `i${k}.png`, width: 40, height: 30, classes: [], labels: 0 }));
  serve({ id: 5, name: 'Pets', task: 'classification', classes: ['cat', 'dog'] }, many);
  const root = mount();
  let open = () => {};
  const gate = new Promise((resolve) => { open = resolve; });
  const served = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/images?') && !String(url).includes('offset=0')) await gate;
    return served(url, options);
  };
  const screen = await initAnnotator();
  assert.equal(screen.items.length, 100);
  assert.match(pos(root), /^1\/ 1,300$/, 'the whole chip, with 100 images read');
  open();
  await screen.rest;
  assert.match(pos(root), /^1\/ 1,300$/, 'and the same when the rest is read');
  screen.keys.destroy();
});

test('#3419: with no filter and no image in the address the screen opens on Not annotated, at its first image; All when every image is annotated', async () => {
  localStorage.removeItem(ADVANCE_KEY);
  const labelled = (i) => ({ ...i, classes: ['cat'], labels: 1 });
  serve(undefined, ITEMS.map((i) => (i.id === 'c' ? i : labelled(i))));
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1');
  let root = mount();
  let screen = await initAnnotator();
  await settle();
  assert.equal(screen.filter, 'todo');
  assert.match(location.search, /filter=todo/, 'a reload keeps it');
  assert.match(location.search, /image=c/, 'the first image to annotate');
  assert.equal(root.querySelector('[data-chip="todo"]').getAttribute('aria-pressed'), 'true');
  screen.keys.destroy();
  serve(undefined, ITEMS.map(labelled));
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1');
  root = mount();
  screen = await initAnnotator();
  await settle();
  assert.equal(screen.filter, 'all', 'nothing to annotate: All');
  assert.match(location.search, /image=a/);
  screen.keys.destroy();
  serve(undefined, ITEMS.map((i) => (i.id === 'c' ? i : labelled(i))));
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');
  root = mount();
  screen = await initAnnotator();
  await settle();
  assert.equal(screen.filter, 'all', 'a filter in the address wins');
  assert.match(location.search, /image=a/);
  screen.keys.destroy();
});

test('#3419: an image to annotate only on a later page opens once the queue is read, unless the person moved', async () => {
  localStorage.removeItem(ADVANCE_KEY);
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1');
  const many = Array.from({ length: 150 }, (_, k) => ({ id: `i${k}`, name: `i${k}.png`, width: 40, height: 30, classes: k === 120 ? [] : ['cat'], labels: k === 120 ? 0 : 1 }));
  serve({ id: 5, name: 'Pets', task: 'classification', classes: ['cat', 'dog'] }, many);
  mount();
  const screen = await initAnnotator();
  await screen.rest;
  await settle();
  assert.equal(screen.filter, 'todo');
  assert.match(location.search, /image=i120/);
  screen.keys.destroy();
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');
});

test('#2104: "last" waits for the pages still being read, and an image named in the address beyond the first page opens', async () => {
  const many = Array.from({ length: 700 }, (_, k) => ({ id: `j${k}`, name: `j${k}.png`, width: 40, height: 30, classes: [], labels: 0 }));
  const server = serve({ id: 5, name: 'Pets', task: 'classification', classes: ['cat', 'dog'] }, many);
  const root = mount();
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&image=j650');
  const screen = await initAnnotator();
  assert.match(place(root), /651\/ 700/, 'the pages were read until the image was in');
  assert.ok(server.calls.some((c) => c.includes('offset=100')));
  await screen.rest;
  assert.equal(screen.items.length, 700);
  history.replaceState(null, '', '/projects/5/annotate?task=2&job=1&filter=all');
  screen.keys.destroy();
});

test('#4080: Copy previous (Shift + D) puts the boxes of the previous image on an empty one, not saved until kept, as in Continuous Learning; Ctrl+Z takes them all', async () => {
  const before = location.href;
  history.replaceState(null, '', location.pathname);
  const items = ITEMS.map((i) => (i.id === 'a' ? { ...i, labels: 2 } : { ...i }));
  const server = serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] }, items);
  server.labels.a = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] }, { label: 'dog', bbox: [0.5, 0.5, 0.2, 0.2] }, { label: 'dog', bbox: [0.6, 0.1, 0.1, 0.1], score: 0.7, model: 'm' }], revision: 'r0' };
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const group = root.querySelector('.annot-float-edit .annot-copy-group');
  assert.ok(group, 'in the bar, after undo and redo');
  assert.equal(root.querySelector('.annot-copy-prev').getAttribute('aria-disabled'), 'true', 'the first image has nothing before it');
  press('KeyD');
  await settle();
  assert.match(location.search, /image=b/);
  assert.equal(root.querySelector('.annot-copy-prev').getAttribute('aria-disabled'), 'false');
  press('KeyD', { shiftKey: true });
  await settle();
  await settle();
  assert.equal(root.querySelectorAll('.shape-box').length, 2, 'the copy is on the image');
  assert.equal(server.labels.b?.labels?.length ?? 0, 0, 'and waits: nothing is saved yet');
  const strip = root.querySelector('.annot-state');
  assert.equal(strip.dataset.state, 'todo', 'the strip counts only the shapes kept: the copy that waits is not the image\'s yet');
  assert.doesNotMatch(strip.textContent, /2/);
  press('KeyZ', { ctrlKey: true });
  await settle();
  assert.equal(root.querySelectorAll('.shape-box').length, 0, 'Undo takes the whole copy back');
  assert.equal(server.labels.b?.labels?.length ?? 0, 0);
  press('KeyD', { shiftKey: true });
  await settle();
  await settle();
  document.querySelector('.toast [data-act="keep-copy"]').click();
  await settle();
  assert.equal(server.puts.at(-1).complete, false, 'the copy kept leaves the image in progress until it is marked complete, as in Continuous Learning');
  assert.deepEqual(server.labels.b.labels, [{ label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] }, { label: 'dog', bbox: [0.5, 0.5, 0.2, 0.2] }], 'Keep copy saves it; the suggestion stays behind');
  press('KeyZ', { ctrlKey: true });
  await settle();
  assert.deepEqual(server.labels.b.labels, [], 'one Undo takes the whole copy');
  screen.keys.destroy();
  history.replaceState(null, '', before);
});

test('#4079: the geometry checks show under the image of a detection project, with Fix selecting the object', async () => {
  const before = location.href;
  history.replaceState(null, '', location.pathname);
  const items = ITEMS.map((i) => (i.id === 'a' ? { ...i, labels: 2, geometry: 1 } : { ...i, geometry: 0 }));
  const server = serve({ id: 6, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] }, items);
  server.labels.a = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] }, { label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] }], revision: 'r0' };
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  const strip = root.querySelector('.annot-stage .geo-strip');
  assert.ok(strip && !strip.hidden);
  assert.equal(strip.previousElementSibling?.className, 'annot-work', 'under the image');
  assert.match(root.querySelector('.geo-text').textContent, /duplicate/, 'the second box is almost the same as the first');
  assert.equal(root.querySelectorAll('[data-layer="errors"] .geo-line').length, 2);
  root.querySelector('.geo-fix').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle();
  assert.equal(root.querySelectorAll('.shape-box.is-selected').length, 1);
  const chipOf = () => root.querySelector('[data-chip="geometry"]');
  assert.ok(chipOf(), 'the chip Geometry issues counts the image');
  press('Delete');
  await settle();
  await settle();
  assert.equal(chipOf(), null, 'the fix saved: counted again, no issue left, the chip goes');
  screen.keys.destroy();
  history.replaceState(null, '', before);
});

test('#4079: Ignore this is kept with the image on the server and leaves the count of the chip', async () => {
  const before = location.href;
  history.replaceState(null, '', location.pathname);
  const items = ITEMS.map((i) => (i.id === 'a' ? { ...i, labels: 2, geometry: 1 } : { ...i, geometry: 0 }));
  const server = serve({ id: 6, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] }, items);
  server.labels.a = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] }, { label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] }], revision: 'r0' };
  const served = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, options = {}) => {
    if (!url.endsWith('/geometry-ignored')) return served(url, options);
    const body = JSON.parse(options.body);
    sent.push(body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ ignored: [{ kind: body.kind, shape: body.shape, at: 'now' }] }) };
  };
  const root = mount();
  const screen = await initAnnotator();
  await settle();
  assert.ok(root.querySelector('[data-chip="geometry"]'), 'the chip counts the image');
  root.querySelector('.geo-ignore').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await settle();
  assert.deepEqual(sent, [{ id: 'a', kind: 'duplicate', shape: ['cat', [0.1, 0.1, 0.3, 0.3], null, null], on: true }]);
  assert.ok(root.querySelector('.geo-strip').hidden, 'no finding left on the strip');
  assert.equal(root.querySelector('[data-chip="geometry"]'), null, 'nor in the count of the queue');
  screen.keys.destroy();
  history.replaceState(null, '', before);
});

test('#4367: a shape drawn before the labels of the image are read is added to them: no PUT before the read, and the labels it had stay', async () => {
  const server = serve({ id: 5, name: 'Boxes', task: 'detection', classes: ['cat', 'dog'] });
  const had = [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2] }, { label: 'dog', bbox: [0.5, 0.5, 0.2, 0.2] }];
  server.labels.b = { labels: had, revision: 'r0' };
  const root = mount();
  const a = await initAnnotator();
  await settle();
  const serverFetch = globalThis.fetch;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (url, options = {}) => {
    if (url.includes('/images/b/labels') && (options.method || 'GET') === 'GET') await held;
    return serverFetch(url, options);
  };
  press('ArrowRight');
  await settle();
  const drawn = { label: 'dog', bbox: [0.7, 0.1, 0.1, 0.1] };
  saveShapes(a, a.items[a.at], 'b', [drawn]);   // what a commit of the editor does
  await settle();
  assert.equal(server.puts.length, 0, 'nothing is saved before the labels are read');
  release();
  await settle();
  assert.deepEqual(server.puts.at(-1).labels, [...had, drawn]);
  assert.deepEqual(server.labels.b.labels, [...had, drawn]);
  assert.equal(root.querySelectorAll('.shape-box').length, 3);
  globalThis.fetch = serverFetch;
  a.keys.destroy();
});
