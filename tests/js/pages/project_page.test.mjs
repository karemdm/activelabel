import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

/* The project page as a person meets it: reading, following the address and leaving (moved from the contract test, #2093). */
const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/5' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, Event: window.Event,
  location: window.location, history: window.history, requestAnimationFrame: (fn) => setTimeout(fn, 0),
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
for (const name of ['ResizeObserver', 'IntersectionObserver']) {
  if (!globalThis[name]) globalThis[name] = class { observe() {} unobserve() {} disconnect() {} };
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { guardDialog } = await import('../../../src/activelabel/web/static/js/shell/dialogs.js');
const { RECENT_KEY } = await import('../../../src/activelabel/web/static/js/shell/project_switcher.js');
const { initProject } = await import('../../../src/activelabel/web/static/js/pages/project.js');
setMessages({}, 'en');

const PROJECT = { id: 5, name: 'P', task: 'detection', classes: [], counts: { active: 3 } };
const RAW = { runs: [], rounds: [], methods: ['none'], pool: 0, annotated: 0, review: 0, max_count: 1, default_count: 1 };

/**
 * Opens the project page over a stand-in API.
 * @param {(url: string) => Promise<void>|void} [onAsk] Called with each URL asked, before it answers.
 * @returns {Promise<{root: HTMLElement, restore: () => void}>} The page and the way to put the document back.
 */
async function openPage(onAsk = () => {}) {
  history.replaceState(null, '', '/projects/5#images');
  const root = document.createElement('div');
  root.id = 'project-root';
  document.body.appendChild(root);
  window.AL = { ...(window.AL || {}), projectId: 5 };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    await onAsk(String(url));
    const body = String(url).endsWith('/projects/5') ? PROJECT : String(url).endsWith('/active-learning') ? RAW : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  initProject();
  await settle();
  return { root, restore: () => { globalThis.fetch = real; root.remove(); document.querySelectorAll('dialog').forEach((d) => d.remove()); } };
}

/** The step panel that shows, by the `id` of its step button in the sidebar. */
function shownStep(root) {
  return root.querySelector('.step[aria-current="step"]').dataset.step;
}

test('the links to the tools are asked together with the project, not after it', async () => {
  const asked = [];
  let release = () => {};
  const held = new Promise((resolve) => { release = resolve; });
  const root = document.createElement('div');
  root.id = 'project-root';
  document.body.appendChild(root);
  window.AL = { ...(window.AL || {}), projectId: 5 };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    await held;
    return { ok: true, status: 200, text: async () => JSON.stringify(String(url).endsWith('/projects/5') ? PROJECT : {}) };
  };
  try {
    initProject();
    await settle();
    assert.ok(asked.includes('/api/projects/5'), 'the project is being read');
    assert.ok(asked.includes('/api/projects/5/links'), 'the links are being read while the project has not answered');
    release();
    await settle();
  } finally {
    release();
    globalThis.fetch = real;
    root.remove();
  }
});

test('an address that changes without a reload moves the page to that step and closes the open window', async () => {
  const { root, restore } = await openPage();
  try {
    assert.equal(shownStep(root), 'images');
    const dlg = document.createElement('dialog');
    document.body.appendChild(dlg);
    dlg.showModal();
    location.hash = '#curation';
    window.dispatchEvent(new window.Event('hashchange'));
    await settle();
    assert.equal(shownStep(root), 'curation');
    assert.equal(dlg.hasAttribute('open'), false, 'the window of the old step is closed');
  } finally {
    restore();
  }
});

test('leaving the page asks only while a window with changes is open', async () => {
  const { restore } = await openPage();
  try {
    const free = new window.Event('beforeunload', { cancelable: true });
    window.dispatchEvent(free);
    assert.equal(free.defaultPrevented, false, 'nothing to lose: no question');
    const dlg = document.createElement('dialog');
    document.body.appendChild(dlg);
    dlg.showModal();
    guardDialog(dlg, () => true);
    const dirty = new window.Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    assert.equal(dirty.defaultPrevented, true, 'a form with changes would be lost');
  } finally {
    restore();
  }
});

test('opening a project puts it among the recent ones the breadcrumb switcher offers', async () => {
  localStorage.removeItem(RECENT_KEY);
  const { restore } = await openPage();
  try {
    assert.deepEqual(JSON.parse(localStorage.getItem(RECENT_KEY)), ['5']);
  } finally {
    restore();
  }
});
