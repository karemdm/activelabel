import test from 'node:test';
import assert from 'node:assert/strict';

const { createSession } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_session.js');

/** A stand-in API that keeps labels and revisions per image and can refuse the next PUT. */
function fakeApi() {
  const store = { a: { labels: [], annotated: false, revision: 'r0' }, b: { labels: [{ label: 'dog' }], revision: 'r0' } };
  const calls = [];
  const fake = {
    store, calls, refuse: null,
    call: async (method, path, options = {}) => {
      const id = decodeURIComponent(path.split('/')[4]);
      calls.push(`${method} ${id}${options.json ? ` ${options.json.revision}` : ''}`);
      if (method === 'GET') return { ...store[id] };
      if (fake.refuse) { const err = fake.refuse; fake.refuse = null; throw err; }
      if (options.json.revision !== store[id].revision) throw Object.assign(new Error('changed'), { status: 409, code: 'labels_changed' });
      const drawn = options.json.complete === undefined ? store[id].in_progress : !options.json.complete;
      store[id] = { labels: options.json.labels, annotated: options.json.annotated ?? true, revision: `${store[id].revision}+`, ...(drawn === undefined ? {} : { in_progress: drawn }) };
      return { ...store[id] };
    },
  };
  return fake;
}

const make = (fake) => {
  const states = [];
  const saved = [];
  const session = createSession({ projectId: 3, call: fake.call, onState: (st, id) => states.push(`${st}:${id}`), onSaved: (id, d) => saved.push([id, d.labels]) });
  return { session, states, saved };
};

test('#1419: a save sends the revision read and keeps the new one for the next save', async () => {
  const fake = fakeApi();
  const { session, states, saved } = make(fake);
  assert.equal(await session.save('a', [{ label: 'cat' }]), true);
  assert.equal(await session.save('a', [{ label: 'dog' }]), true);
  assert.deepEqual(fake.calls, ['GET a', 'PUT a r0', 'PUT a r0+']);
  assert.deepEqual(fake.store.a.labels, [{ label: 'dog' }]);
  assert.equal(session.state(), 'saved');
  assert.deepEqual(states, ['saving:a', 'saved:a', 'saving:a', 'saved:a']);
  assert.equal(saved.length, 2);
});

test('#1419: quick saves run one after the other, never with an old revision', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  const all = await Promise.all([session.save('a', [{ label: 'x' }]), session.save('a', [{ label: 'y' }]), session.save('a', [{ label: 'z' }])]);
  assert.deepEqual(all, [true, true, true]);
  assert.deepEqual(fake.store.a, { labels: [{ label: 'z' }], annotated: true, revision: 'r0+++' });
});

test('#1419: undo and redo put back the labels before and after, also of another image', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  await session.save('b', [{ label: 'cat' }]);
  await session.save('a', [{ label: 'cat' }]);
  assert.equal(await session.undo(), 'a');
  assert.deepEqual(fake.store.a.labels, []);
  assert.equal(await session.undo(), 'b');
  assert.deepEqual(fake.store.b.labels, [{ label: 'dog' }]);
  assert.equal(await session.undo(), null);
  assert.equal(session.canRedo(), true);
  assert.equal(await session.redo(), 'b');
  assert.deepEqual(fake.store.b.labels, [{ label: 'cat' }]);
  await session.save('a', [{ label: 'dog' }]);
  assert.equal(session.canRedo(), false, 'a new change clears what could be redone');
});

test('#3171: Undo and Redo pressed quickly, before the writes come back, each count and in order', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  await session.save('a', [{ label: 'cat' }]);
  await session.save('b', [{ label: 'cow' }]);
  const all = await Promise.all([session.undo(), session.undo(), session.redo(), session.redo()]);
  assert.deepEqual(all, ['b', 'a', 'a', 'b']);
  assert.deepEqual(fake.store.a.labels, [{ label: 'cat' }]);
  assert.deepEqual(fake.store.b.labels, [{ label: 'cow' }]);
  assert.equal(session.canRedo(), false);
  assert.equal(session.canUndo(), true);
});

test('#3171: an undo whose write fails goes back to the list it came from', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  await session.save('a', [{ label: 'cat' }]);
  fake.refuse = Object.assign(new Error('down'), { status: 500 });
  assert.equal(await session.undo(), null);
  assert.equal(session.canUndo(), true);
  assert.equal(session.canRedo(), false);
});

test('#1419: a 409 labels_changed overwrites nothing and waits for the image to be read again', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  await session.read('a');
  fake.store.a = { labels: [{ label: 'other' }], revision: 'elsewhere' };
  assert.equal(await session.save('a', [{ label: 'cat' }]), false);
  assert.equal(session.state(), 'conflict');
  assert.deepEqual(fake.store.a.labels, [{ label: 'other' }]);
  assert.equal(await session.retry(), false, 'a conflict is not sent again');
  const data = await session.read('a', true);
  assert.deepEqual(data.labels, [{ label: 'other' }]);
  assert.equal(session.state(), 'conflict', 'reading the saved labels does not settle the conflict (#1668)');
  assert.deepEqual(session.refused(), { id: 'a', labels: [{ label: 'cat' }] });
  assert.equal(session.unsaved(), true);
  const kept = await session.keepSaved();
  assert.deepEqual(kept, { id: 'a', data: { labels: [{ label: 'other' }], annotated: true, in_progress: false, revision: 'elsewhere' } });
  assert.equal(session.refused(), null);
  assert.equal(session.state(), 'idle');
  assert.equal(session.unsaved(), false);
  assert.equal(await session.save('a', [{ label: 'cat' }]), true);
});

test('#1419: a failed call keeps what was not saved, and Try again sends it', async () => {
  const fake = fakeApi();
  const { session, states } = make(fake);
  fake.refuse = Object.assign(new Error('down'), { offline: true });
  assert.equal(await session.save('a', [{ label: 'cat' }]), false);
  assert.equal(session.state(), 'failed');
  assert.equal(states.at(-1), 'failed:a');
  assert.equal(session.canUndo(), false);
  assert.equal(await session.retry(), true);
  assert.deepEqual(fake.store.a.labels, [{ label: 'cat' }]);
  assert.equal(session.canUndo(), true);
  assert.equal(await session.retry(), false);
});

test('#1425: `queued` counts the saves waiting or running, the one just done still counting while it is told', async () => {
  const fake = fakeApi();
  const seen = [];
  let session;
  session = createSession({ projectId: 3, call: fake.call, onSaved: () => seen.push(session.queued()) });
  const first = session.save('a', [{ label: 'cat' }]);
  const second = session.save('a', [{ label: 'dog' }]);
  assert.equal(session.queued(), 2);
  await Promise.all([first, second]);
  assert.deepEqual(seen, [2, 1], 'only the last one finds nothing newer behind it');
  assert.equal(session.queued(), 0);
});

test('#1427: forget drops what was read, so the next read asks the server again', async () => {
  let reads = 0;
  const s = (await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_session.js')).createSession({ projectId: 1, call: async () => ({ labels: [], revision: `r${(reads += 1)}` }) });
  assert.equal((await s.read('a')).revision, 'r1');
  assert.equal((await s.read('a')).revision, 'r1');
  s.forget();
  assert.equal((await s.read('a')).revision, 'r2');
});

test('#1668: Use mine sends the refused labels with the revision saved now, as a change Undo takes back', async () => {
  const fake = fakeApi();
  const { session, states } = make(fake);
  await session.read('a');
  fake.store.a = { labels: [{ label: 'other' }], revision: 'elsewhere' };
  assert.equal(await session.save('a', [{ label: 'cat' }]), false);
  assert.equal(await session.keepMine(), true);
  assert.deepEqual(fake.store.a.labels, [{ label: 'cat' }]);
  assert.equal(fake.calls.at(-1), 'PUT a elsewhere');
  assert.deepEqual(states.slice(-2), ['saving:a', 'saved:a']);
  assert.equal(session.refused(), null);
  assert.equal(await session.keepMine(), false, 'nothing refused: nothing sent');
  assert.equal(await session.keepSaved(), null);
  assert.equal(await session.undo(), 'a');
  assert.deepEqual(fake.store.a.labels, [{ label: 'other' }], 'Undo puts back what the other place saved');
});

test('#1668: when the page is left the saves are sent with keepalive (a small body), and a running save counts as unsaved', async () => {
  const fake = fakeApi();
  const sent = [];
  const call = (method, path, options = {}) => { sent.push(options.keepalive ?? null); return fake.call(method, path, options); };
  const session = createSession({ projectId: 3, call });
  const running = session.save('a', [{ label: 'cat' }]);
  assert.equal(session.unsaved(), true);
  await running;
  assert.equal(session.unsaved(), false);
  session.leave();
  await session.save('a', [{ label: 'dog' }]);
  await session.save('a', [{ label: 'x'.repeat(70000) }]);
  assert.deepEqual(sent, [null, false, true, false], 'GET, a save before leaving, one after, one too large for keepalive');
});

test('#3522: the "No objects" mark is saved, taken off and undone like any change; an image never annotated goes back to it', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  await session.save('a', []);
  assert.equal(fake.store.a.annotated, true);
  await session.save('a', [], false);
  assert.equal(fake.store.a.annotated, false);
  assert.equal(await session.undo(), 'a');
  assert.equal(fake.store.a.annotated, true, 'Ctrl+Z puts the mark back');
  assert.equal(await session.undo(), 'a');
  assert.equal(fake.store.a.annotated, false, 'and before it the image was not annotated');
  assert.equal(await session.redo(), 'a');
  assert.equal(fake.store.a.annotated, true);
});

test('#3563: a save says whether the image is in progress, and undo puts the mark of before back', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  await session.save('a', [{ label: 'cat' }], true, false);
  assert.equal(fake.store.a.in_progress, true);
  await session.save('a', [{ label: 'cat' }], true, true);
  assert.equal(fake.store.a.in_progress, false);
  assert.equal(await session.undo(), 'a');
  assert.equal(fake.store.a.in_progress, true, 'undoing Finish puts the image back in progress');
  assert.equal(await session.redo(), 'a');
  assert.equal(fake.store.a.in_progress, false);
});

test('#3567: after a conflict, keepMine with labels sends them (both versions joined) over the revision saved now', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  await session.read('a');
  fake.store.a = { labels: [{ label: 'other' }], revision: 'elsewhere' };
  assert.equal(await session.save('a', [{ label: 'cat' }]), false);
  assert.equal(await session.keepMine([{ label: 'other' }, { label: 'cat' }]), true);
  assert.deepEqual(fake.store.a.labels, [{ label: 'other' }, { label: 'cat' }]);
  assert.equal(session.refused(), null);
});

test('#4364: Ctrl+Z before the save of the last change comes back undoes that change, and Redo brings it back', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  await session.save('a', [{ label: 'A' }]);
  const slow = fake.call;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  fake.call = async (method, path, options) => { if (method === 'PUT' && options.json.labels[0]?.label === 'B') await held; return slow(method, path, options); };
  const saving = session.save('a', [{ label: 'B' }]);
  assert.equal(session.canUndo(), true);
  const undoing = session.undo();
  release();
  assert.equal(await saving, true);
  assert.equal(await undoing, 'a');
  assert.deepEqual(fake.store.a.labels, [{ label: 'A' }], 'the screen and the server hold B.before');
  assert.equal(session.canRedo(), true, 'a save coming back after the undo does not clear the redo');
  assert.equal(await session.redo(), 'a');
  assert.deepEqual(fake.store.a.labels, [{ label: 'B' }]);
  assert.equal(await session.undo(), 'a');
  assert.equal(await session.undo(), 'a');
  assert.deepEqual(fake.store.a.labels, [], 'the next undo takes back A, not B');
});

test('#4364: a change whose save fails leaves the undo list as it was, so a quick Ctrl+Z writes nothing wrong', async () => {
  const fake = fakeApi();
  const { session } = make(fake);
  await session.save('a', [{ label: 'A' }]);
  fake.refuse = Object.assign(new Error('down'), { status: 500 });
  const saving = session.save('a', [{ label: 'B' }]);
  const undoing = session.undo();
  assert.equal(await saving, false);
  assert.equal(await undoing, null);
  assert.equal(session.depth(), 1);
  assert.equal(session.canRedo(), false);
  assert.deepEqual(fake.store.a.labels, [{ label: 'A' }]);
});
