import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><head></head><body><div id="toasts"></div></body></html>', { url: 'http://localhost/projects/5' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { COMMANDS, NEEDS, STEP_MODULES, lazyPanel, preloadStep } = await import('../../../../src/activelabel/web/static/js/cv/project/lazy_steps.js');
const { OVERVIEW, SETTINGS, STEPS } = await import('../../../../src/activelabel/web/static/js/cv/project/stepper.js');

setMessages({}, 'en');

/** A page with one step: the stand-in in ctx.panels and in a box, and a module that counts its loads. */
function pageWith(step, real, { fail = 0 } = {}) {
  const page = { projectId: 5, ctx: { panels: {}, subtabs: {} }, renderStepper: () => {} };
  const loads = { n: 0 };
  const load = async () => {
    loads.n += 1;
    if (loads.n <= fail) throw new Error('the connection dropped');
    return () => real;
  };
  const stub = lazyPanel(step, page, load);
  page.ctx.panels[step] = stub;
  const box = document.createElement('div');
  box.appendChild(stub.node);
  return { page, stub, box, loads };
}

/** A real panel that records the calls it gets. */
function realPanel() {
  const calls = [];
  const node = document.createElement('section');
  return { calls, node, mounted: false, mount: () => { calls.push('mount'); return 'read'; }, showIds: (...args) => { calls.push(['showIds', ...args]); } };
}

test('#2463: every step of the page has a module, and the stand-in starts hidden with nothing loaded', () => {
  assert.deepEqual(Object.keys(STEP_MODULES).sort(), [OVERVIEW, ...STEPS, SETTINGS].sort());
  const { stub, loads } = pageWith('images', realPanel());
  assert.equal(stub.node.hidden, true);
  assert.equal(stub.mounted, false);
  stub.show();
  stub.refresh();
  assert.equal(loads.n, 0, 'showing again or refreshing a step that was never opened loads nothing');
});

test('#2463: a command from another step waits for the module, then reaches the real panel, which takes the stand-in\'s place', async () => {
  const real = realPanel();
  const { page, stub, box, loads } = pageWith('images', real);
  stub.node.hidden = false;
  const reached = stub.showIds([1, 2], null, 'two');
  assert.deepEqual(real.calls, [], 'not before the module arrives');
  await reached;
  assert.deepEqual(real.calls, [['showIds', [1, 2], null, 'two']]);
  assert.equal(page.ctx.panels.images, real, 'the page now holds the real panel');
  assert.equal(box.firstChild, real.node, 'and shows its node where the stand-in was');
  assert.equal(real.node.hidden, false, 'with the same visibility');
  assert.equal(real.mounted, false, 'a command does not mount the step');
  await stub.openFiles();   // a command the panel does not have is ignored
  assert.equal(loads.n, 1, 'the module is loaded once');
  assert.ok(COMMANDS.includes('reveal') && COMMANDS.includes('startWith') && COMMANDS.includes('showLeaks'));
});

test('#2463: mounting the stand-in mounts the real panel with its open tab, and the busy mark follows the node', async () => {
  const real = realPanel();
  const { page, stub } = pageWith('training', real);
  const activated = [];
  page.ctx.subtabs.training = { activate: () => activated.push('tab') };
  stub.mounted = true;   // as the stepper does
  stub.node.setAttribute('aria-busy', 'true');
  assert.equal(await stub.mount(), 'read', 'the mount gives back the read of the real panel');
  assert.equal(real.mounted, true);
  assert.deepEqual(real.calls, ['mount']);
  assert.deepEqual(activated, ['tab']);
  assert.equal(stub.node, real.node, 'the stepper clears the busy mark on the node that is shown');
  assert.equal(real.node.getAttribute('aria-busy'), 'true');
});

test('#2463: a module that cannot be loaded says so, and the step asks again the next time', async () => {
  const real = realPanel();
  const { page, stub, loads } = pageWith('models', real, { fail: 1 });
  stub.mounted = true;
  await assert.rejects(stub.mount());
  assert.equal(stub.mounted, false, 'the stepper mounts it again when the step is shown again');
  assert.match(document.getElementById('toasts').textContent, /connection dropped/);
  assert.equal(await stub.showIds([3]), undefined, 'a command sent meanwhile fails quietly');
  assert.equal(loads.n, 2);
  assert.equal(page.ctx.panels.models, real, 'the second try loaded it');
  assert.deepEqual(real.calls, [['showIds', [3]]]);
});

test('#2463, #3973: Annotations is built after Curation, whose map it reads while it is built, and the build errors are said', async () => {
  assert.deepEqual(NEEDS, { annotations: ['curation'] });
  const order = [];
  const page = { projectId: 5, ctx: { panels: {}, subtabs: {} }, renderStepper: () => {} };
  const curation = { node: document.createElement('section'), mapRead: () => false };
  page.ctx.panels.curation = lazyPanel('curation', page, async () => () => { order.push('curation'); return curation; });
  page.ctx.panels.annotations = lazyPanel('annotations', page, async () => (p) => {
    order.push(`annotations sees ${typeof p.ctx.panels.curation.mapRead}`);
    return { node: document.createElement('section') };
  });
  document.body.append(page.ctx.panels.curation.node, page.ctx.panels.annotations.node);
  await page.ctx.panels.annotations.ready();
  assert.deepEqual(order, ['curation', 'annotations sees function']);
  const broken = lazyPanel('images', page, async () => () => { throw new Error('cannot build'); });
  await assert.rejects(broken.ready());
  assert.match(document.getElementById('toasts').textContent, /cannot build/);
});

test('#2463: the counts of Datasets, Training and Models are read without their modules', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => { asked.push(String(url)); return { ok: true, status: 200, text: async () => JSON.stringify({ versions: [{}, {}], runs: [{}], total: 4, models: [], current: null }) }; };
  try {
    for (const step of ['datasets', 'training', 'models']) {
      const { page, stub, loads } = pageWith(step, realPanel());
      await stub.count();
      assert.equal(loads.n, 0, `${step}: no module`);
      if (step === 'datasets') assert.equal(page.ctx.datasetCount, 4, '#3688: the count is the total of the project, not the page read');
      if (step === 'training') assert.equal(page.ctx.runCount, 4);
      if (step === 'models') assert.equal(page.ctx.modelCount, 0);
    }
  } finally { globalThis.fetch = real; }
  assert.deepEqual(asked.map((u) => u.split('?')[0]), ['/api/projects/5/datasets', '/api/projects/5/runs', '/api/projects/5/models']);
  assert.equal(pageWith('images', realPanel()).stub.count, undefined, 'the other steps have no count');
});

test('#2463: a step\'s modules are named to the browser at once, from the list the server wrote, once per step', () => {
  window.AL = { stepModules: { curation: ['cv/explore/explore.js', 'cv/map/map.js'] } };
  try {
    preloadStep('curation');
    preloadStep('curation');
    preloadStep('settings');   // a step the list does not name adds nothing
    const links = [...document.head.querySelectorAll('link[rel="modulepreload"]')].map((l) => l.getAttribute('href'));
    assert.equal(links.length, 2);
    assert.ok(links.every((href) => /\/static\/js\/cv\/(explore\/explore|map\/map)\.js$/.test(href)), links.join(' '));
  } finally { delete window.AL; }
});
