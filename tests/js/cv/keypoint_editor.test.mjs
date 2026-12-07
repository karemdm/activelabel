import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const {
  VISIBILITY, posed, movePoint, placeFor, setVisibility, pointAt, forSave, pointName, keypointEditor,
} = await import('../../../src/activelabel/web/static/js/cv/keypoint_editor.js');

setMessages({
  'kpedit.title': 'Editing the points', 'kpedit.hint': 'Drag a point.', 'kpedit.done': 'Done', 'kpedit.undo': 'Undo',
  'kpedit.v2': 'Visible', 'kpedit.v1': 'Hidden', 'kpedit.v0': 'Not labeled', 'kpedit.point_n': 'Point {n}',
  'kpedit.none': 'No points.', 'kpedit.changed': 'Changed elsewhere.', 'common.loading': 'Loading', 'common.close': 'Close',
  'lightbox.annot_error': 'Could not load.',
}, 'en');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const POSE = { label: 'person', bbox: [0.2, 0.2, 0.4, 0.6], keypoints: [[0.3, 0.3, 2], [0.5, 0.5, 1], [0, 0, 0]], track: 4, tags: ['x'] };

test('#807: only the objects with points are edited, at their place in the list', () => {
  const labels = [{ label: 'box', bbox: [0, 0, 1, 1] }, POSE];
  assert.deepEqual(posed(labels).map((o) => o.at), [1]);
  assert.deepEqual(posed(null), []);
});

test('#807: moving a point keeps it inside the image, keeps a hidden one hidden and labels one that was not', () => {
  const labels = [POSE];
  const moved = movePoint(labels, 0, 0, 1.4, -0.2);
  assert.deepEqual(moved[0].keypoints[0], [1, 0, 2]);
  assert.deepEqual(labels[0].keypoints[0], [0.3, 0.3, 2]);   // a copy: the labels read stay as they were (Undo)
  assert.deepEqual(movePoint(labels, 0, 1, 0.6, 0.6)[0].keypoints[1], [0.6, 0.6, 1]);
  assert.deepEqual(movePoint(labels, 0, 2, 0.1, 0.9)[0].keypoints[2], [0.1, 0.9, 2]);
  assert.equal(moved[0].track, 4);
});

test('#807: a point given a state is placed in the middle of its object; "not labeled" clears it', () => {
  assert.deepEqual(placeFor(POSE), [0.4, 0.5]);
  assert.deepEqual(placeFor({ label: 'p' }), [0.5, 0.5]);
  const labels = [POSE];
  assert.deepEqual(setVisibility(labels, 0, 2, 2)[0].keypoints[2], [0.4, 0.5, 2]);
  assert.deepEqual(setVisibility(labels, 0, 0, 1)[0].keypoints[0], [0.3, 0.3, 1]);
  assert.deepEqual(setVisibility(labels, 0, 1, 0)[0].keypoints[1], [0, 0, 0]);
  assert.deepEqual(VISIBILITY, [2, 1, 0]);
});

test('#807: the pointer is read relative to the drawn image', () => {
  const rect = { left: 100, top: 50, width: 200, height: 100 };
  assert.deepEqual(pointAt(rect, 150, 75), [0.25, 0.25]);
  assert.deepEqual(pointAt(rect, 0, 500), [0, 1]);
  assert.deepEqual(pointAt({ width: 0, height: 0 }, 1, 1), [0, 0]);
});

test('#807: a save sends every label with the fields the API takes, nothing empty', () => {
  const sent = forSave([{ ...POSE, score: null, extra: 1 }, { label: 'cat', bbox: [0, 0, 1, 1] }]);
  assert.deepEqual(sent[0], { label: 'person', bbox: POSE.bbox, keypoints: POSE.keypoints, track: 4, tags: ['x'] });
  assert.deepEqual(sent[1], { label: 'cat', bbox: [0, 0, 1, 1] });
  assert.equal(pointName(['head'], 0), 'head');
  assert.equal(pointName([], 1), 'Point 2');
});

/** A fake server: GET gives `labels` at revision r<n>; PUT stores them (or answers `putStatus`). */
function fakeServer(labels, { putStatus = 200 } = {}) {
  const calls = [];
  let rev = 1;
  let stored = labels;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method, url, body });
    if (method === 'PUT') {
      if (putStatus !== 200) return { ok: false, status: putStatus, text: async () => JSON.stringify({ detail: 'changed', code: 'labels_changed' }) };
      stored = body.labels;
      rev += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify({ labels: stored, revision: `r${rev}`, classes: ['person'] }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ labels: stored, revision: `r${rev}`, classes: ['person'], keypoints: { names: ['head', 'hand', 'foot'], skeleton: [[0, 1]] }, tags: [] }) };
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

function mount(options = {}) {
  const host = document.createElement('div');
  const panel = document.createElement('div');
  document.body.append(host, panel);
  host.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
  const editor = keypointEditor(4, 'img 1', host, panel, options);
  return { host, panel, editor };
}

/** A drag of handle `node` to (x, y) in the 100 x 100 layer (pointer events, as a mouse or a finger sends them). */
function drag(node, x, y) {
  node.setPointerCapture = () => {};
  const ev = (type, init) => Object.assign(new window.MouseEvent(type, { bubbles: true, cancelable: true, ...init }), { pointerId: 1 });
  node.dispatchEvent(ev('pointerdown', { clientX: 30, clientY: 30 }));
  node.dispatchEvent(ev('pointermove', { clientX: x, clientY: y }));
  node.dispatchEvent(ev('pointerup', { clientX: x, clientY: y }));
}

test('#807: the editor draws a handle per labeled point and a row per point, and a drag saves at once', async () => {
  const server = fakeServer([POSE]);
  let saved = 0;
  try {
    const { host, panel, editor } = mount({ onSaved: () => { saved += 1; } });
    await tick(); await tick();
    assert.equal(server.calls[0].url, '/api/projects/4/images/img%201/labels');
    assert.ok(host.classList.contains('is-editing'));
    const handles = host.querySelectorAll('.kpe-handle');
    assert.equal(handles.length, 2);                       // the point not labeled has no handle
    assert.ok(handles[1].classList.contains('is-hidden'));
    assert.equal(host.querySelectorAll('line').length, 1);  // head-hand: both labeled
    assert.deepEqual([...panel.querySelectorAll('.kpe-row label')].map((n) => n.textContent), ['head', 'hand', 'foot']);
    assert.deepEqual([...panel.querySelectorAll('select')].map((s) => s.value), ['2', '1', '0']);
    assert.equal(panel.querySelector('[data-action="kp-undo"]').disabled, true);
    drag(handles[0], 80, 60);
    await editor.settled();
    const put = server.calls.find((c) => c.method === 'PUT');
    assert.equal(put.body.revision, 'r1');
    assert.deepEqual(put.body.labels[0].keypoints[0], [0.8, 0.6, 2]);
    assert.equal(put.body.labels[0].track, 4);              // the rest of the label is sent back as it was
    assert.equal(saved, 1);
    assert.equal(panel.querySelector('[data-action="kp-undo"]').disabled, false);
  } finally { server.restore(); }
});

test('#807: the state select saves, Undo puts the labels before back, and Done closes', async () => {
  const server = fakeServer([POSE]);
  let closed = 0;
  try {
    const { panel, editor } = mount({ onClose: () => { closed += 1; } });
    await tick(); await tick();
    const foot = panel.querySelectorAll('select')[2];
    foot.value = '2';
    foot.dispatchEvent(new window.Event('change'));
    await editor.settled();
    let puts = server.calls.filter((c) => c.method === 'PUT');
    assert.deepEqual(puts[0].body.labels[0].keypoints[2], [0.4, 0.5, 2]);
    panel.querySelector('[data-action="kp-undo"]').click();
    await editor.settled();
    puts = server.calls.filter((c) => c.method === 'PUT');
    assert.equal(puts.length, 2);
    assert.equal(puts[1].body.revision, 'r2');
    assert.deepEqual(puts[1].body.labels[0].keypoints, POSE.keypoints);
    assert.equal(panel.querySelector('[data-action="kp-undo"]').disabled, true);   // nothing more to undo
    panel.querySelector('[data-action="kp-done"]').click();
    assert.equal(closed, 1);
  } finally { server.restore(); }
});

test('#807: a save refused because the image changed elsewhere says so and loads the current labels', async () => {
  const server = fakeServer([POSE], { putStatus: 409 });
  try {
    const { host, editor } = mount();
    await tick(); await tick();
    drag(host.querySelector('.kpe-handle'), 10, 10);
    await editor.settled();
    await tick();
    assert.match(document.getElementById('toasts').textContent, /Changed elsewhere/);
    assert.equal(server.calls.filter((c) => c.method === 'GET').length, 2);
    assert.equal(host.querySelector('.kpe-handle').style.left, '30%');   // the labels of the server again
  } finally { server.restore(); }
});

test('#807: an image without points says so; stopping the editor gives the layer back', async () => {
  const server = fakeServer([{ label: 'person', bbox: [0, 0, 1, 1] }]);
  try {
    const { host, panel, editor } = mount();
    await tick(); await tick();
    assert.match(panel.textContent, /No points/);
    assert.doesNotMatch(panel.textContent, /Drag a point/);   // nothing to drag: no hint to (#1100)
    assert.ok(panel.querySelector('[data-empty="kpedit"]'));
    editor.abort();
    assert.equal(host.classList.contains('is-editing'), false);
  } finally { server.restore(); }
});
