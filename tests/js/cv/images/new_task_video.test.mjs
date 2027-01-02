import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { POLL_LOST, buildVideoForm, createFromVideo, discardVideo, formProblems, loadSavedVideos, resetVideo, showNamePlaceholder, stripLabel } = await import('../../../../src/activelabel/web/static/js/cv/images/new_task_video.js');

/** The part of the dialog the Video tab needs, with the redraws of the Create button counted. */
function makeDialog() {
  const dialog = {
    projectId: 2, videoBox: document.createElement('div'), modeTabs: document.createElement('div'),
    fieldsBox: document.createElement('div'), nameInput: document.createElement('input'), mode: 'video', defaultName: 'Task 3', synced: 0,
  };
  dialog.syncCreate = () => { dialog.synced += 1; };
  buildVideoForm(dialog);
  return dialog;
}

test('the Video tab has its picker, drop zone and frame fields', () => {
  const dialog = makeDialog();
  assert.ok(dialog.videoBox.querySelector('#video-input'));
  assert.ok(dialog.videoBox.querySelector('#video-dropzone'));
  assert.ok(dialog.vSel.querySelector('#video-start'));
  assert.equal(dialog.vSel.hidden, true);
  assert.equal(dialog.vid.unit, 'frames');
  assert.ok(POLL_LOST > 0);
});

test('resetVideo goes back to the drop zone and shows the form fields', () => {
  const dialog = makeDialog();
  dialog.vRun.hidden = false;
  dialog.fieldsBox.hidden = true;
  dialog.vid.busy = true;
  resetVideo(dialog);
  assert.equal(dialog.vRun.hidden, true);
  assert.equal(dialog.fieldsBox.hidden, false);
  assert.equal(dialog.vDrop.hidden, false);
  assert.equal(dialog.vid.busy, false);
  assert.ok(dialog.synced > 0);
});

test('#3699: the name hint is the name the video gives the task, and "Task N" without a video or on the Images tab', () => {
  const dialog = makeDialog();
  showNamePlaceholder(dialog);
  assert.equal(dialog.nameInput.placeholder, 'Task 3');
  dialog.vid.video = { name: 'rua.mp4' };
  showNamePlaceholder(dialog);
  assert.equal(dialog.nameInput.placeholder, 'rua');
  dialog.vid.video = { name: 'my.street.walk.mov' };
  showNamePlaceholder(dialog);
  assert.equal(dialog.nameInput.placeholder, 'my.street.walk');
  dialog.mode = 'images';
  showNamePlaceholder(dialog);
  assert.equal(dialog.nameInput.placeholder, 'Task 3');
});

test('discardVideo without a video only clears the choice', async () => {
  const dialog = makeDialog();
  dialog.vSummary.textContent = 'x';
  await discardVideo(dialog, true);
  assert.equal(dialog.vid.video, null);
  assert.equal(dialog.vSummary.textContent, '');
  assert.equal(dialog.vSel.hidden, true);
});

test('formProblems: each wrong field says what is wrong and the last frame of the video (#1685)', () => {
  setMessages({
    'video.invalid_start': 'Start up to {last}', 'video.invalid_end': 'End up to {last}', 'video.invalid_order': 'End before Start',
    'video.invalid_step_frames': 'Whole frames', 'video.invalid_step_seconds': 'Seconds above 0',
  }, 'en');
  const dialog = makeDialog();
  dialog.vid.video = { frames: 180, fps: 30 };   // 6 s: the last frame is the 179th, at 00:05.9
  dialog.vStart.value = '0'; dialog.vStop.value = '00:06'; dialog.vEvery.value = '1';
  let found = formProblems(dialog);
  assert.deepEqual(found.bad, [dialog.vStop]);
  assert.deepEqual(found.why, ['End up to 179 (00:05.9)']);
  dialog.vStart.value = '100'; dialog.vStop.value = '50'; dialog.vEvery.value = '1.5';
  found = formProblems(dialog);
  assert.deepEqual(found.why, ['End before Start', 'Whole frames']);
  dialog.vStop.value = '179'; dialog.vEvery.value = '2';
  assert.deepEqual(formProblems(dialog).bad, []);
});

test('typing in one frame field clears the mark of the others, which the plan marks again if still wrong (#1686)', () => {
  const dialog = makeDialog();
  for (const field of [dialog.vStart, dialog.vStop, dialog.vEvery]) field.setAttribute('aria-invalid', 'true');
  dialog.vStart.dispatchEvent(new window.Event('input'));
  for (const field of [dialog.vStart, dialog.vStop, dialog.vEvery]) assert.equal(field.hasAttribute('aria-invalid'), false);
});

test('#3585: the Video tab lists the videos no task was made from, and none when there are none', async () => {
  const real = globalThis.fetch;
  const calls = [];
  let videos = [{ id: 'v1', name: 'clip.mp4', duration: 3, frames: 90 }];
  globalThis.fetch = async (url) => { calls.push(url); return { ok: true, status: 200, text: async () => JSON.stringify({ videos }) }; };
  try {
    const dialog = makeDialog();
    await loadSavedVideos(dialog);
    assert.deepEqual(calls, ['/api/projects/2/videos?unused=true']);
    assert.equal(dialog.vSaved.hidden, false);
    assert.equal(dialog.vSaved.querySelectorAll('.video-saved-row').length, 1);
    assert.match(dialog.vSaved.textContent, /clip\.mp4/);
    videos = [];
    await loadSavedVideos(dialog);
    assert.equal(dialog.vSaved.hidden, true);
  } finally { globalThis.fetch = real; }
});

test('#4294: Skip nearly equal frames is on, its hint shows only while it is on, and the request carries it', async () => {
  const real = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, opts) => {
    if (opts && opts.body) bodies.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'j1', status: 'queued', frames: 4, step: 1, first: 0, last: 3, videos: [] }) };
  };
  try {
    const dialog = makeDialog();
    Object.assign(dialog, { readJobSize: () => '', closeBtn: document.createElement('button'), closeX: document.createElement('button'), poller: { start() {}, stop() {} } });
    const box = dialog.vSel.querySelector('#video-similar');
    assert.equal(box, dialog.vSimilar);
    assert.equal(box.checked, true);
    assert.equal(box.getAttribute('aria-describedby'), dialog.vSimilarHint.id);
    box.checked = false;
    box.dispatchEvent(new window.Event('change'));
    assert.equal(dialog.vSimilarHint.hidden, true);
    dialog.vid.video = { id: 'v1', frames: 4, fps: 10, name: 'a.mp4' };
    dialog.vStart.value = '0'; dialog.vStop.value = '3'; dialog.vEvery.value = '1';
    await createFromVideo(dialog);
    const sent = bodies.find((b) => b.url.endsWith('/tasks/from-video'));
    assert.equal(sent.body.skip_similar, false);
  } finally { globalThis.fetch = real; }
});

test('#4505: each thumbnail of the strip says its frame and time, so frames close in time read differently', () => {
  setMessages({ 'video.as_frame': 'frame {n}' }, 'en');
  assert.equal(stripLabel(20, 10), 'frame 20 · 00:02');
  assert.notEqual(stripLabel(16, 10), stripLabel(24, 10));
});
