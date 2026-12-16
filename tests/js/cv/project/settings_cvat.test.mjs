import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.requestAnimationFrame = (f) => f();
globalThis.requestAnimationFrame = window.requestAnimationFrame;
window.HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
window.HTMLDialogElement.prototype.close = function close(value) { if (value !== undefined) this.returnValue = value; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { COMPARE_ADDRESS, INTEGRATIONS_URL, cvatLink, cvatSection, cvatState } = await import('../../../../src/activelabel/web/static/js/cv/project/settings_cvat.js');

setMessages({ 'annotate.tool.cvat': 'CVAT', 'ps.nav_cvat': 'CVAT', 'ps.cvat_connect': 'No connection to {tool}.', 'ps.cvat_connect_button': 'Set up in Integrations',
  'ps.cvat_not_linked': 'Not linked to {tool}.', 'ps.cvat_link': 'Link to {tool}', 'ps.cvat_compare': 'Compare now', 'ps.cvat_menu': 'More', 'ps.cvat_unsent': 'Not sent',
  'sync.remote_project': '{tool} project', 'sync.images_linked': 'Images linked', 'sync.last': 'Last sync', 'sync.never': 'never', 'sync.unlink': 'Unlink',
  'sync.unlink_title': 'Unlink?', 'sync.unlink_text': 'Untouched.', 'sync.unlinked': 'Unlinked', 'common.loading': 'Loading', 'annotator.unsent_one': '{n} not sent', 'annotator.unsent_other': '{n} not sent' }, 'en');

/** Answers the reads of the section with `tools` and `unsent`, records what else was sent. */
function stubFetch(tools, unsent, sent) {
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method !== 'GET') { sent.push(`${method} ${url}`); return { ok: true, status: 200, text: async () => '{}' }; }
    const body = String(url).endsWith('/annotation-tools') ? tools : unsent;
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
}

test('the state: no connection leads to the app settings, a connection without link offers to link, a link is shown', () => {
  assert.equal(cvatState(false, false), 'connect');
  assert.equal(cvatState(true, false), 'link');
  assert.equal(cvatState(true, true), 'linked');
  assert.equal(cvatState(false, true), 'linked');
  assert.equal(cvatLink({ links: [{ tool: 'x' }, { tool: 'cvat', remote_id: '3' }] }).remote_id, '3');
  assert.equal(cvatLink({}), undefined);
});

test('without a connection the section says so and links to Integrations, nothing more', async () => {
  const real = globalThis.fetch;
  stubFetch([{ tool: 'cvat', configured: false }], {}, []);
  try {
    const section = cvatSection({ ctx: { links: [] }, projectId: 5 }, 'settings/cvat');
    await section.load();
    assert.match(section.node.textContent, /No connection to CVAT/);
    assert.equal(section.node.querySelector('#ps-cvat-connect').getAttribute('href'), INTEGRATIONS_URL);
    assert.equal(section.node.querySelector('button.primary'), null);
  } finally { globalThis.fetch = real; }
});

test('a linked project shows the CVAT project, the last sync and the images not sent; Compare now starts the comparison and opens its place', async () => {
  const real = globalThis.fetch;
  stubFetch([{ tool: 'cvat', configured: true }], { linked: true, count: 2 }, []);
  const started = [];
  try {
    const links = [{ tool: 'cvat', remote_name: 'Birds', url: 'http://cvat.test/projects/3', images: 40, last_sync: '' }];
    const section = cvatSection({ ctx: { links }, projectId: 5, startSync: async (tool, body) => { started.push([tool, body]); } }, 'settings/cvat');
    await section.load();
    const text = section.node.textContent;
    assert.match(text, /Birds/);
    assert.match(text, /40/);
    assert.match(text, /never/);
    assert.match(text, /2 not sent/);
    section.node.querySelector('#ps-cvat-compare').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(started, [['cvat', {}]]);
    assert.equal(location.hash, COMPARE_ADDRESS);
  } finally { globalThis.fetch = real; }
});

test('a connection without a link offers to link, and Unlink in the menu asks first and sends one DELETE', async () => {
  const real = globalThis.fetch;
  const sent = [];
  stubFetch([{ tool: 'cvat', configured: true }], { linked: true, count: 0 }, sent);
  const started = [];
  try {
    const ctx = { links: [] };
    const page = { ctx, projectId: 5, startSync: async (tool, body) => { started.push([tool, body]); }, refreshProject: async () => { ctx.links = []; return true; } };
    const section = cvatSection(page, 'settings/cvat');
    await section.load();
    section.node.querySelector('#ps-cvat-link').click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(started, [['cvat', { create: true }]], 'linking asks for the comparison that creates or finds the project');
    ctx.links = [{ tool: 'cvat', remote_name: 'Birds', url: '', images: 1, last_sync: '' }];
    await section.load();
    section.node.querySelector('.menu-wrap button').click();
    const item = [...section.node.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === 'Unlink');
    assert.ok(item, 'the menu has Unlink');
    item.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const dialog = document.querySelector('dialog');
    assert.ok(dialog, 'it asks first');
    assert.deepEqual(sent, []);
    dialog.close('ok');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(sent, ['DELETE /api/projects/5/links/cvat']);
  } finally { globalThis.fetch = real; document.querySelectorAll('dialog').forEach((d) => d.remove()); }
});
