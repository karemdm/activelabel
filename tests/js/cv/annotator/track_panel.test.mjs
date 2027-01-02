import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/projects/4/annotate' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createTrackPanel, refreshItems, waitSaves } = await import('../../../../src/activelabel/web/static/js/cv/annotator/track_panel.js');
const { createBulkSteps } = await import('../../../../src/activelabel/web/static/js/cv/annotator/bulk_steps.js');
setMessages({
  'tracks.title': 'Track', 'tracks.object': 'Object', 'tracks.none': 'No track', 'tracks.option': '{track} · {name}', 'tracks.new': 'New track', 'tracks.local': 'new {n}',
  'tracks.mark': 'ID {track}', 'tracks.named': 'track {track}', 'tracks.filled': 'filled between keyframes', 'tracks.filled_note': 'It does not teach until you confirm it.',
  'tracks.legend_key': 'Keyframe', 'tracks.legend_filled': 'Filled between keyframes', 'tracks.confirm': 'Confirm', 'tracks.confirm_hint': 'Keep it as it is',
  'tracks.fill': 'Fill between keyframes', 'tracks.fill_hint': 'Puts a box on every frame between two keyframes',
  'tracks.fill_title': 'Fill track {track} between keyframes?', 'tracks.fill_body': 'The frames between the keyframes of {name} ({track}) get a box.', 'tracks.fill_action': 'Fill',
  'tracks.done_one': '{n} box filled between keyframes.', 'tracks.done_other': '{n} boxes filled between keyframes.', 'tracks.nothing': 'Nothing to fill.',
  'tracks.skipped_one': '{n} frame left out.', 'tracks.skipped_other': '{n} frames left out.', 'annotator.undo': 'Undo',
  'tracks.follow_back': 'Follow back', 'tracks.follow_ahead': 'Follow ahead', 'tracks.follow_hint': 'Follows this box', 'tracks.key_follow': 'Follow the track',
  'tracks.followed_one': '{n} box followed.', 'tracks.followed_other': '{n} boxes followed.', 'tracks.follow_lost': 'The object was lost.',
  'tracks.follow_lost_here': 'Not found on the next frame.', 'tracks.follow_nothing': 'Nothing to follow.',
  'annotator.bulk_undone_one': '{n} frame put back.', 'annotator.bulk_undone_other': '{n} frames put back.', 'common.cancel': 'Cancel', 'common.close': 'Close',
}, 'en');

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });

const SUMMARY = { tracks: [{ track: 1, label: 'cat', keyframes: [0, 40], filled: 3 }, { track: 6, label: 'dog', keyframes: [10], filled: 0 }], next_track: 7 };

/** A panel over the frame on screen, its boxes, the ruler and the calls sent to the server. */
function screen(answers = {}) {
  const s = { item: { id: 'f20', video: 'v 1', frame: 20 }, selected: 0, editable: true, keys: [], calls: [], changed: [], replaced: [],
    labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2], track: 1, interpolated: true }, { label: 'dog', bbox: [0, 0, 0.1, 0.1] }] };
  globalThis.fetch = async (url, init) => {
    s.calls.push([init.method, url, init.body ? JSON.parse(init.body) : null]);
    const answer = Object.entries(answers).find(([part]) => url.includes(part))?.[1] ?? (url.includes('/tracks?') ? SUMMARY : {});
    const status = answer.status ?? 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(answer.body ?? answer) };
  };
  s.panel = createTrackPanel({
    projectId: 4, scope: () => ({ task: 3, job: null }), current: () => s.item, labels: () => s.labels, selected: () => s.selected, editable: () => s.editable,
    replace: (labels) => { s.replaced.push(labels); s.labels = labels; return true; }, ruler: { keys: (frames) => s.keys.push(frames) },
    beforeFill: async () => { s.calls.push(['flush']); }, onChanged: async (ids) => { s.changed.push(ids); },
    steps: createBulkSteps({ projectId: 4, depth: () => 0, onUndone: (ids) => { s.changed.push(ids); } }),
  });
  document.body.append(s.panel.element);
  return s;
}

const parts = (s) => {
  const q = (name) => s.panel.element.querySelector(name);
  return { select: q('select'), confirm: q('.annot-track-confirm'), fill: q('.annot-track-fill'), note: q('.annot-track-note'), legend: q('.annot-track-legend') };
};

test('#4362: the group shows for a box on a frame of a video, reads the tracks once per video and queue, and marks the keyframes on the ruler', async () => {
  const s = screen();
  s.panel.show();
  await tick();
  await tick();
  assert.deepEqual(s.calls, [['GET', '/api/projects/4/videos/v%201/tracks?task=3', null]]);
  const { select, confirm, fill, note, legend } = parts(s);
  assert.equal(s.panel.element.hidden, false);
  assert.deepEqual([...select.options].map((o) => [o.value, o.textContent]), [['', 'No track'], ['1', 'ID 1 · cat'], ['new', 'New track']], 'only the tracks of its class (#4493)');
  assert.equal(select.value, '1');
  assert.deepEqual([note.hidden, confirm.hidden, fill.hidden], [false, false, false], 'a filled box: its note and Confirm');
  assert.equal(confirm.title, 'It does not teach until you confirm it.');
  assert.match(legend.textContent, /Keyframe.*Filled between keyframes/);
  assert.deepEqual(s.keys.at(-1), [0, 40], 'the frame on screen holds a filled box: not a keyframe');
  s.selected = 1;
  s.panel.show();
  assert.equal(select.value, '');
  assert.deepEqual([note.hidden, confirm.hidden, fill.hidden], [true, true, true], 'a box without a track: nothing to fill');
  assert.deepEqual(s.keys.at(-1), []);
  s.selected = null;
  s.panel.show();
  assert.equal(s.panel.element.hidden, true, 'no box selected');
  s.selected = 0;
  s.item = { id: 'photo' };
  s.panel.show();
  assert.equal(s.panel.element.hidden, true, 'not a frame of a video');
  assert.equal(s.calls.length, 1, 'the tracks are read once for the video');
  s.item = { id: 'f20', video: 'v 1', frame: 20 };
  s.editable = false;
  s.panel.show();
  assert.deepEqual([select.disabled, confirm.disabled, fill.disabled], [true, true, true], 'read only on a narrow screen');
  s.panel.element.remove();
});

test('#4362: choosing a track, a new track or none changes the box; Confirm makes a filled box a keyframe', async () => {
  const s = screen();
  s.panel.show();
  await tick();
  await tick();
  const { select, confirm } = parts(s);
  s.selected = 1;
  s.panel.show();
  select.value = 'new';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(s.labels[1].track, 7);
  select.value = '6';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(s.labels[1].track, 6);
  select.value = '';
  select.dispatchEvent(new window.Event('change'));
  assert.equal('track' in s.labels[1], false);
  s.selected = 0;
  s.panel.show();
  confirm.click();
  assert.deepEqual(s.labels[0], { label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2], track: 1 }, 'confirmed as it is');
  assert.equal(s.replaced.length, 4);
  s.panel.element.remove();
});

test('#4362: Fill asks, saves what waits, fills the track in the queue, says what it did and Undo puts the frames back (#4496: the step of Ctrl+Z)', async () => {
  const s = screen({ '/interpolate': { filled: 3, frames: 3, skipped: 1, ids: ['f10', 'f20', 'f30'], undo: 'tok' }, '/bulk/undo': { restored: 3, revisions: { f10: 'a', f20: 'b', f30: 'c' } } });
  s.panel.show();
  await tick();
  await tick();
  const { fill } = parts(s);
  fill.click();
  await tick();
  document.querySelector('dialog[aria-label="Fill track ID 1 between keyframes?"]').close('cancel');
  await tick();
  assert.equal(s.calls.length, 1, 'no is no');
  fill.click();
  await tick();
  assert.match(document.querySelector('dialog[open]').textContent, /The frames between the keyframes of cat \(ID 1\) get a box\./);
  document.querySelector('dialog[open]').close('ok');
  for (let i = 0; i < 6; i += 1) await tick();
  assert.deepEqual(s.calls.slice(1, 3), [['flush'], ['POST', '/api/projects/4/videos/v%201/tracks/1/interpolate', { task: 3, job: null }]]);
  assert.deepEqual(s.calls[3], ['GET', '/api/projects/4/videos/v%201/tracks?task=3', null], 'the tracks are read again');
  assert.deepEqual(s.changed, [['f10', 'f20', 'f30']]);
  const toasts = document.getElementById('toasts');
  assert.match(toasts.textContent, /3 boxes filled between keyframes\. 1 frame left out\./);
  toasts.querySelector('.annot-track-undo').click();
  for (let i = 0; i < 6; i += 1) await tick();
  assert.deepEqual(s.calls[4], ['POST', '/api/projects/4/labels/bulk/undo', { token: 'tok' }]);
  assert.deepEqual(s.changed[1], ['f10', 'f20', 'f30']);
  assert.match(toasts.textContent, /3 frames put back\./);
  assert.equal(toasts.querySelector('.annot-track-undo'), null, 'its Undo is spent');
  s.panel.element.remove();
  toasts.replaceChildren();
});

test('#4362: a fill with nothing to fill has no Undo, and a refused fill says why and keeps the group working', async () => {
  const s = screen({ '/interpolate': { filled: 0, frames: 0, skipped: 0, ids: [], undo: '' } });
  s.panel.show();
  await tick();
  await tick();
  const { fill } = parts(s);
  fill.click();
  await tick();
  document.querySelector('dialog[open]').close('ok');
  for (let i = 0; i < 6; i += 1) await tick();
  const toasts = document.getElementById('toasts');
  assert.match(toasts.textContent, /Nothing to fill\./);
  assert.equal(toasts.querySelector('.annot-track-undo'), null);
  assert.deepEqual(s.changed, [], 'nothing changed');
  toasts.replaceChildren();
  const bad = screen({ '/interpolate': { status: 400, body: { detail: 'Tracks and interpolation are for the boxes of a detection.', code: 'tracks_need_boxes' } } });
  bad.panel.show();
  await tick();
  await tick();
  parts(bad).fill.click();
  await tick();
  document.querySelector('dialog[open]').close('ok');
  for (let i = 0; i < 6; i += 1) await tick();
  assert.equal(parts(bad).fill.disabled, false);
  assert.match(toasts.querySelector('.toast-error').textContent, /detection/);
  s.panel.element.remove();
  bad.panel.element.remove();
  toasts.replaceChildren();
});

test('#4362: the images of the queue a fill changed are read again in pages, and a fill waits for the saves on their way', async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    const ids = new URL(url, 'http://localhost').searchParams.get('ids').split(',');
    return { ok: true, status: 200, text: async () => JSON.stringify({ items: ids.map((id) => ({ id, labels: 1, classes: ['cat'] })), total: ids.length }) };
  };
  const items = [{ id: 'a', labels: 0 }, { id: 'b', labels: 0 }, { id: 'c', labels: 0 }];
  await refreshItems(4, items, ['a', 'c'], 1);
  assert.equal(calls.length, 2, 'one page per part');
  assert.match(calls[0], /^\/api\/projects\/4\/images\?status=active&limit=1&offset=0&ids=a$/);
  assert.deepEqual(items.map((i) => i.labels), [1, 0, 1]);
  let left = 3;
  await waitSaves(() => (left -= 1) > 0, 1);
  assert.equal(left, 0);
});

test('#4432: a new track is saved and the tracks read again; the next frame of the video lists it, marks its keyframe and offers the next number', async () => {
  const server = { tracks: [], next_track: 7 };
  const s = screen({ '/tracks?': server });
  s.item = { id: 'f10', video: 'v 1', frame: 10 };
  s.labels = [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2] }];
  s.panel.show();
  await tick();
  await tick();
  const { select } = parts(s);
  select.value = 'new';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(s.labels[0].track, 7);
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(s.calls.slice(1).map((c) => c[0]), ['flush', 'GET'], 'saved, then the tracks read again');
  s.item = { id: 'f11', video: 'v 1', frame: 11 };
  s.labels = [{ label: 'cat', bbox: [0.5, 0.5, 0.2, 0.2] }];
  s.panel.show();
  const options = () => [...select.options].map((o) => [o.value, o.textContent]);
  assert.deepEqual(options(), [['', 'No track'], ['7', 'ID 7 · cat'], ['new', 'New track']], 'before the server has it, the track made here still counts');
  for (let i = 0; i < 4; i += 1) await tick();
  assert.equal(s.calls.at(-1)[1], '/api/projects/4/videos/v%201/tracks?task=3', 'another frame of the same video reads the tracks again');
  server.tracks = [{ track: 7, label: 'cat', keyframes: [10], filled: 0 }];
  server.next_track = 8;
  s.item = { id: 'f12', video: 'v 1', frame: 12 };
  s.panel.show();
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(options(), [['', 'No track'], ['7', 'ID 7 · cat'], ['new', 'New track']]);
  select.value = '7';
  select.dispatchEvent(new window.Event('change'));
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(s.keys.at(-1), [10, 12], 'the ruler marks the keyframe saved on frame 10');
  s.panel.element.remove();
});

test('#4435: a track made here, not pushed yet, is listed as "new 1", never by its local number', async () => {
  const base = 2 ** 31;
  const s = screen({ '/tracks?': { tracks: [{ track: base, label: 'cat', keyframes: [10], filled: 0 }], next_track: base + 1 } });
  s.item = { id: 'f11', video: 'v 1', frame: 11 };
  s.labels = [{ label: 'cat', bbox: [0.5, 0.5, 0.2, 0.2] }];
  s.panel.show();
  for (let i = 0; i < 4; i += 1) await tick();
  const { select } = parts(s);
  assert.deepEqual([...select.options].map((o) => [o.value, o.textContent]), [['', 'No track'], [String(base), 'new 1 · cat'], ['new', 'New track']]);
  select.value = 'new';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(s.labels[0].track, base + 1, 'the stored number is not changed');
});

test('#4501: a track made here and given back, or whose box is deleted, leaves the list; one made on another frame stays', async () => {
  const s = screen({ '/tracks?': { tracks: [], next_track: 7 } });
  s.item = { id: 'f10', video: 'v 1', frame: 10 };
  s.labels = [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2] }, { label: 'dog', bbox: [0.5, 0.5, 0.2, 0.2] }];
  s.panel.show();
  for (let i = 0; i < 4; i += 1) await tick();
  const { select } = parts(s);
  const options = () => [...select.options].map((o) => o.value);
  select.value = 'new';
  select.dispatchEvent(new window.Event('change'));
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(options(), ['', '7', 'new']);
  select.value = '';
  select.dispatchEvent(new window.Event('change'));
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(options(), ['', 'new'], 'given back: no box holds track 7');
  select.value = 'new';
  select.dispatchEvent(new window.Event('change'));
  assert.equal(s.labels[0].track, 8, 'the number given back is not offered again');
  for (let i = 0; i < 4; i += 1) await tick();
  s.item = { id: 'f11', video: 'v 1', frame: 11 };
  s.labels = [{ label: 'cat', bbox: [0.5, 0.5, 0.2, 0.2] }];
  s.panel.show();
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(options(), ['', '8', 'new'], 'made on frame 10: still listed on frame 11');
  s.item = { id: 'f10', video: 'v 1', frame: 10 };
  s.labels = [{ label: 'dog', bbox: [0.5, 0.5, 0.2, 0.2] }];
  s.panel.show();
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(options(), ['', 'new'], 'its box deleted on frame 10: track 8 leaves the list');
  s.panel.element.remove();
});

const followButtons = (s) => [...s.panel.element.querySelectorAll('.annot-track-follow')];

test('#4497: Follow back and Follow ahead show on a keyframe only, follow in the queue, say what they did and Undo puts the frames back', async () => {
  const s = screen({ '/follow': { filled: 2, frames: 2, skipped: 0, lost: true, ids: ['f30', 'f40'], undo: 'tok2' }, '/bulk/undo': { restored: 2, revisions: { f30: 'a', f40: 'b' } } });
  s.panel.show();
  await tick();
  await tick();
  const [back, ahead] = followButtons(s);
  assert.deepEqual([back.hidden, ahead.hidden], [true, true], 'a filled box is no keyframe');
  s.labels = [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2], track: 1 }];
  s.panel.show();
  assert.deepEqual([back.hidden, ahead.hidden, back.textContent, ahead.textContent], [false, false, 'Follow back', 'Follow ahead']);
  assert.equal(ahead.getAttribute('aria-keyshortcuts'), 'Shift+Period');
  ahead.click();
  for (let i = 0; i < 8; i += 1) await tick();
  assert.deepEqual(s.calls.slice(1, 3), [['flush'], ['POST', '/api/projects/4/videos/v%201/tracks/1/follow', { image_id: 'f20', direction: 'forward', task: 3, job: null }]]);
  assert.deepEqual(s.changed, [['f30', 'f40']]);
  const toasts = document.getElementById('toasts');
  assert.match(toasts.textContent, /2 boxes followed\. The object was lost\./);
  toasts.querySelector('.annot-track-undo').click();
  for (let i = 0; i < 6; i += 1) await tick();
  assert.ok(s.calls.some((c) => c[1] === '/api/projects/4/labels/bulk/undo' && c[2].token === 'tok2'));
  assert.deepEqual(s.changed[1], ['f30', 'f40']);
  s.panel.element.remove();
  toasts.replaceChildren();
});

test('#4497: Shift + , and Shift + . follow while a keyframe is selected; nothing for a box without a track or a read-only queue', async () => {
  const s = screen({ '/follow': { filled: 0, frames: 0, skipped: 0, lost: false, ids: [], undo: '' } });
  s.labels = [{ label: 'cat', bbox: [0.1, 0.1, 0.2, 0.2], track: 1 }, { label: 'dog', bbox: [0, 0, 0.1, 0.1] }];
  s.panel.show();
  await tick();
  await tick();
  const [key] = s.panel.bindings;
  assert.deepEqual([key.codes, key.shift, key.listLabel(), key.description()], [['Comma', 'Period'], true, 'Shift + , / .', 'Follow the track']);
  assert.equal(key.when(), true);
  key.handler({ code: 'Comma' });
  for (let i = 0; i < 8; i += 1) await tick();
  assert.deepEqual(s.calls.find((c) => c[1]?.endsWith('/follow'))[2].direction, 'backward');
  const toasts = document.getElementById('toasts');
  assert.match(toasts.textContent, /Nothing to follow\./);
  assert.equal(toasts.querySelector('.annot-track-undo'), null, 'nothing changed: no Undo');
  s.selected = 1;
  s.panel.show();
  assert.equal(key.when(), false, 'a box without a track');
  s.selected = 0;
  s.editable = false;
  s.panel.show();
  assert.equal(key.when(), false, 'a queue that cannot change');
  s.item = { id: 'img', video: null, frame: null };
  assert.equal(key.listLabel(), '', 'not listed for an image that is no frame of a video');
  s.panel.element.remove();
  toasts.replaceChildren();
});
