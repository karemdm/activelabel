import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { POLL_LOST, buildVideoForm, discardVideo, resetVideo } = await import('../../../../src/activelabel/web/static/js/cv/images/new_task_video.js');

/** The part of the dialog the Video tab needs, with the redraws of the Create button counted. */
function makeDialog() {
  const dialog = {
    projectId: 2, videoBox: document.createElement('div'), modeTabs: document.createElement('div'),
    fieldsBox: document.createElement('div'), synced: 0,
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

test('discardVideo without a video only clears the choice', async () => {
  const dialog = makeDialog();
  dialog.vSummary.textContent = 'x';
  await discardVideo(dialog, true);
  assert.equal(dialog.vid.video, null);
  assert.equal(dialog.vSummary.textContent, '');
  assert.equal(dialog.vSel.hidden, true);
});
