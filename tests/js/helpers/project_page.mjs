/**
 * The project page over a stand-in API, for the tests of its behaviour: the globals of a browser (one jsdom window),
 * the page opened by `initProject`, and the project it reads.
 *
 * `initProject` adds listeners to `window` that nothing removes, so a test file opens the page for its own tests
 * only and counts only its own reads (node runs each test file in its own process).
 */
import { JSDOM } from 'jsdom';
import { settle } from './wait.mjs';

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
const JS = '../../../src/activelabel/web/static/js/';
const { setMessages } = await import(`${JS}shell/i18n.js`);
const { initProject } = await import(`${JS}pages/project.js`);
setMessages({}, 'en');

export { window };
export { guardDialog } from '../../../src/activelabel/web/static/js/shell/dialogs.js';
export { RECENT_KEY } from '../../../src/activelabel/web/static/js/shell/project_switcher.js';

/** What the stand-in API answers for the project; a test changes it to act as another tab or a sync would. */
export const project = { id: 5, name: 'P', task: 'detection', classes: [], counts: { active: 3 } };
const ACTIVE_LEARNING = { runs: [], rounds: [], methods: ['none'], pool: 0, annotated: 0, review: 0, max_count: 1, default_count: 1 };

/**
 * Opens the project page on `#images`, everything but the project answering empty.
 * @param {(url: string) => Promise<void>|void} [onAsk] Called with each URL asked, before it answers.
 * @returns {Promise<{root: HTMLElement, restore: () => void}>} The page and the way to put the document back.
 */
export async function openPage(onAsk = () => {}) {
  history.replaceState(null, '', '/projects/5#images');
  const root = document.createElement('div');
  root.id = 'project-root';
  document.body.appendChild(root);
  window.AL = { ...(window.AL || {}), projectId: 5 };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    await onAsk(String(url));
    const body = String(url).endsWith('/projects/5') ? project : String(url).endsWith('/active-learning') ? ACTIVE_LEARNING : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  initProject();
  await settle();
  return { root, restore: () => { globalThis.fetch = real; root.remove(); document.querySelectorAll('dialog').forEach((d) => d.remove()); } };
}

/** The step the page shows, by the name of its step button in the sidebar. */
export function shownStep(root) {
  return root.querySelector('.step[aria-current="step"]').dataset.step;
}

/**
 * Moves the page to another address without a reload, as a link or Back does.
 * @param {string} hash The new address (`#curation`).
 */
export async function goTo(hash) {
  location.hash = hash;
  window.dispatchEvent(new window.Event('hashchange'));
  await settle();
}

export { initProject, settle };
