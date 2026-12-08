import test from 'node:test';
import assert from 'node:assert/strict';
import { isActiveJob, poll } from '../../../src/activelabel/web/static/js/shell/poll.js';
import { setConnected } from '../../../src/activelabel/web/static/js/shell/online.js';

const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, document: globalThis.document };
const tick = async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); };

/* a fake clock and a fake document: the loop is checked step by step, with no real waiting */
function setup() {
  const timers = [];
  const listeners = [];
  const doc = {
    hidden: false,
    addEventListener: (name, fn) => listeners.push(fn),
    removeEventListener: (name, fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
  };
  globalThis.document = doc;
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  globalThis.clearTimeout = (id) => { if (id && timers[id - 1]) timers[id - 1].fn = null; };
  const due = () => timers.filter((x) => x.fn);
  const fire = async () => { const x = due()[0]; const fn = x.fn; x.fn = null; fn(); await tick(); };
  const show = async (hidden) => { doc.hidden = hidden; if (!hidden) listeners.slice().forEach((fn) => fn()); await tick(); };
  return { listeners, due, fire, show };
}

test.afterEach(() => Object.assign(globalThis, real));

test('start reads at once and then again after the interval, until the read says false', async () => {
  const env = setup();
  let n = 0;
  const p = poll(async () => { n += 1; return n < 3; }, { every: 1500 });
  await p.start();
  assert.equal(n, 1);
  assert.equal(env.due()[0].ms, 1500);
  await env.fire();
  await env.fire();
  assert.equal(n, 3);
  assert.equal(p.running, false);
  assert.equal(env.due().length, 0);
  assert.equal(env.listeners.length, 0);
});

test('start with a delay waits first, and stop ends the loop and its timer', async () => {
  const env = setup();
  let n = 0;
  const p = poll(async () => { n += 1; }, { every: 2000 });
  await p.start(800);
  assert.equal(n, 0);
  assert.equal(env.due()[0].ms, 800);
  p.stop();
  assert.equal(env.due().length, 0);
  assert.equal(p.running, false);
});

test('the interval may depend on what the read returned', async () => {
  const env = setup();
  const p = poll(async () => 'slow', { every: (r) => (r === 'slow' ? 15000 : 3000) });
  await p.start();
  assert.equal(env.due()[0].ms, 15000);
});

test('a hidden tab pauses the loop, and one read happens when it is shown again', async () => {
  const env = setup();
  let n = 0;
  const p = poll(async () => { n += 1; }, { every: 2000 });
  await p.start();
  await env.show(true);
  await env.fire();
  assert.equal(n, 1);
  assert.equal(env.due().length, 0);
  await env.show(false);
  assert.equal(n, 2);
});

test('there are never two reads in flight: a start during a read asks for one more after it', async () => {
  setup();
  let open = 0;
  let max = 0;
  let n = 0;
  const gates = [];
  const p = poll(() => new Promise((resolve) => {
    open += 1;
    max = Math.max(max, open);
    n += 1;
    gates.push(() => { open -= 1; resolve(false); });
  }));
  const first = p.start();
  const second = p.start();
  const third = p.start();
  assert.equal(n, 1);
  gates.shift()();
  await tick();
  assert.equal(n, 2);
  gates.shift()();
  await Promise.all([first, second, third]);
  assert.equal(max, 1);
  assert.equal(n, 2);
});

test('failed reads are retried and the loop ends after the tries in a row', async () => {
  const env = setup();
  let n = 0;
  const p = poll(async () => { n += 1; throw new Error('down'); }, { every: 2000, retry: 5000, tries: 3 });
  await p.start();
  assert.equal(env.due()[0].ms, 5000);
  await env.fire();
  await env.fire();
  assert.equal(n, 3);
  assert.equal(p.running, false);
});

test('a good read resets the count of failed tries', async () => {
  const env = setup();
  const bad = [true, true, false, true, true, false];
  let n = 0;
  const p = poll(async () => { const fail = bad[n]; n += 1; if (fail) throw new Error('x'); return n < 6; }, { tries: 3 });
  await p.start();
  while (env.due().length) await env.fire();
  assert.equal(n, 6);
});

test('onError sees each failure and false ends the loop at once', async () => {
  const env = setup();
  const errors = [];
  const p = poll(async () => { throw Object.assign(new Error('gone'), { status: 404 }); }, {
    tries: Infinity,
    onError: (err, fails) => { errors.push(fails); return err.status === 404 ? false : undefined; },
  });
  await p.start();
  assert.deepEqual(errors, [1]);
  assert.equal(p.running, false);
  assert.equal(env.due().length, 0);
});

test('tries: Infinity keeps going after many failures', async () => {
  const env = setup();
  let n = 0;
  const p = poll(async () => { n += 1; throw new Error('x'); }, { tries: Infinity, retry: 5000 });
  await p.start();
  for (let i = 0; i < 6; i += 1) await env.fire();
  assert.equal(n, 7);
  assert.equal(p.running, true);
});

test('the loop ends when its node has left the page', async () => {
  const env = setup();
  const node = { isConnected: true };
  const p = poll(async () => true, { node });
  await p.start();
  node.isConnected = false;
  await env.fire();
  assert.equal(p.running, false);
  assert.equal(env.due().length, 0);
});

test('stop during a read keeps the loop from scheduling another', async () => {
  const env = setup();
  let release;
  const p = poll(() => new Promise((resolve) => { release = resolve; }));
  const started = p.start();
  p.stop();
  release(true);
  await started;
  assert.equal(env.due().length, 0);
});

test('#868: a loop waiting after failed reads reads at once when the server is back, and a stopped one does not', async () => {
  const env = setup();
  let n = 0;
  let up = false;
  const p = poll(async () => { n += 1; if (!up) throw new Error('down'); return true; }, { every: 2000, retry: 5000, tries: Infinity });
  setConnected(false);
  await p.start();
  assert.equal(n, 1);
  assert.equal(env.due()[0].ms, 5000);
  up = true;
  setConnected(true);
  await tick();
  assert.equal(n, 2);   // no wait for the retry timer
  assert.ok(env.due().some((x) => x.ms === 2000));   // the next read in the usual interval (loops of other tests may wake too)
  p.stop();
  setConnected(false);
  setConnected(true);
  await tick();
  assert.equal(n, 2);
});

test('isActiveJob: queued and running are active, anything else (and nothing) is not', () => {
  assert.equal(isActiveJob({ status: 'queued' }), true);
  assert.equal(isActiveJob({ status: 'running' }), true);
  assert.equal(isActiveJob({ status: 'done' }), false);
  assert.equal(isActiveJob({}), false);
  assert.equal(isActiveJob(null), false);
  assert.equal(isActiveJob(undefined), false);
});
