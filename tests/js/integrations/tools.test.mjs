import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const tools = await import('../../../src/activelabel/web/static/js/integrations/tools.js');

const { toolName, statusText, jobMessage, statusLabel, isHttp, serverName, imagesOf, originBadge, linkBadge, isUrlError } = tools;

/* the texts of the setup dialog that the #4046 tests read (the audit test replaces the texts, so they set these again) */
const SETUP_TEXTS = {
  'annotate.tool.cvat': 'CVAT', 'annotate.saved_test_failed': 'Connection saved; the test failed: {reason}',
  'sync.cta': 'Set up {tool} connection', 'settings.cvat_edit': 'Edit {tool} connection',
};
setMessages({
  'annotate.tool.cvat': 'CVAT', 'annotate.tool.fiftyone': 'FiftyOne', 'annotate.tool_removed': 'a discontinued tool',
  'job.status.running': 'Running', 'annotate.status.open': 'Open', 'jobmsg.reading': 'Reading {tool}', 'jobmsg.fiftyone_port': 'Starting the FiftyOne App on port {port}',
  'jobmsg.Saving': 'Saving…', 'jobmsg.train_env_create': 'Creating the training environment', 'md.installing': 'Installing {pkg}…', 'project.imported_from': 'Imported from {tool}', 'project.origin_removed': 'Imported',
  'project.linked_to': 'Linked to {tool}', 'project.link_removed': 'Linked to a discontinued tool',
  ...SETUP_TEXTS,
}, 'en');

test('tools are named; a tool this version no longer has is named generically', () => {
  assert.deepEqual(tools.TOOLS, ['fiftyone', 'cvat']);
  assert.deepEqual(tools.SESSION_TOOLS, ['fiftyone']);
  assert.equal(toolName('cvat'), 'CVAT');
  assert.equal(toolName('labelstudio'), 'a discontinued tool');
});

test('statuses and progress messages are translated, with the tool name matched by shape', () => {
  assert.equal(statusText('running'), 'Running');
  assert.equal(statusText('odd'), 'odd');
  assert.equal(statusLabel('open'), 'Open');
  assert.equal(statusLabel(undefined), '?');
  assert.equal(jobMessage({ message: 'Reading CVAT' }), 'Reading CVAT');
  assert.equal(jobMessage({ message: 'Starting the FiftyOne App on port 5162' }), 'Starting the FiftyOne App on port 5162');   // #3223: the port being tried
  assert.equal(jobMessage({ message: 'Reading fiftyone' }), 'Reading FiftyOne');
  assert.equal(jobMessage({ message: 'Saving' }), 'Saving…');
  assert.equal(jobMessage({ message: 'Reading annotations' }), 'Reading annotations');   // not "Reading <tool>"
  assert.equal(jobMessage({ message: 'Writing to nowhere' }), 'Writing to nowhere');
  assert.equal(jobMessage({ message: 'Something new' }), 'Something new');
  assert.equal(jobMessage(null), '');
});

test('addresses: only http(s) is a link, the host names the server', () => {
  assert.ok(isHttp('https://app.cvat.ai'));
  assert.ok(!isHttp('javascript:alert(1)'));
  assert.ok(!isHttp(null));
  assert.equal(serverName('https://cvat.example.org:8080/tasks'), 'cvat.example.org:8080');
  assert.equal(serverName('not a url'), 'not a url');
  assert.equal(imagesOf({ images: [1, 2] }), 2);
  assert.equal(imagesOf({ images: '3' }), 3);
  assert.equal(imagesOf({}), 0);
});

test('origin and link badges name the tool, and a removed one generically', () => {
  assert.equal(originBadge(null), null);
  const badge = originBadge({ tool: 'cvat', name: 'Remote cats' });
  assert.equal(badge.textContent, 'Imported from CVAT');
  assert.equal(badge.getAttribute('title'), 'Remote cats');
  assert.equal(badge.getAttribute('aria-label'), 'Imported from CVAT: Remote cats');
  assert.equal(originBadge({ tool: 'labelstudio' }).textContent, 'Imported');
  assert.equal(linkBadge({ tool: 'cvat' }).textContent, 'Linked to CVAT');
  assert.equal(linkBadge({ tool: 'gone', remote_name: 'x' }).textContent, 'Linked to a discontinued tool');
});

test('errors about the address are told apart, so they stay under the field (#634)', () => {
  for (const code of ['url_invalid', 'url_has_credentials', 'url_required', 'cvat_url_invalid']) assert.equal(isUrlError({ code }), true);
  assert.equal(isUrlError(Object.assign(new Error('x'), { urlField: true })), true);
  assert.equal(isUrlError({ code: 'cvat_login_failed' }), false);
  assert.equal(isUrlError(null), false);
});

/* a <dialog> that jsdom can open and close */
const dialogProto = window.HTMLDialogElement && window.HTMLDialogElement.prototype;
if (dialogProto && !dialogProto.showModal) dialogProto.showModal = function showModal() { this.setAttribute('open', ''); };
if (dialogProto && !dialogProto.close) dialogProto.close = function close() { this.removeAttribute('open'); };

test('a test that fails after the address was saved still refreshes the page with the new address (#634)', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    if (init.method === 'PUT') return { ok: true, status: 200, text: async () => JSON.stringify({ tool: 'cvat', url: 'http://b', configured: true }) };
    return { ok: false, status: 400, text: async () => JSON.stringify({ detail: 'Set up CVAT first.', code: 'tool_not_configured', params: {} }) };
  };
  let changed = 0;
  tools.openToolSetup('cvat', { url: 'http://a', username: 'u', configured: true }, async () => { changed += 1; });
  const dlg = document.querySelector('dialog[open]');
  dlg.querySelector('#tool-url').value = 'http://b';
  const testBtn = [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'annotate.test');
  testBtn.click();
  for (let i = 0; i < 20 && !changed; i += 1) await settle();
  assert.deepEqual(calls, ['PUT /api/annotation-tools/cvat', 'POST /api/annotation-tools/cvat/test']);
  assert.equal(changed, 1);
  assert.match(dlg.querySelector('#tool-result').className, /bad/);
  assert.equal(dlg.querySelector('#tool-result').textContent, 'Connection saved; the test failed: Set up CVAT first.', '#4046: saved, then the test failed');
  dlg.remove();
  delete globalThis.fetch;
});

test('an address problem is said under the address field, not at the foot of the dialog', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ detail: 'Not an address.', code: 'url_invalid', params: {} }) });
  tools.openToolSetup('cvat', {}, async () => {});
  const dlg = document.querySelector('dialog[open]');
  dlg.querySelector('#tool-url').value = 'x';
  dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  for (let i = 0; i < 20 && dlg.querySelector('#tool-url-error').hidden; i += 1) await settle();
  const error = dlg.querySelector('#tool-url-error');
  assert.equal(error.hidden, false);
  assert.equal(error.previousElementSibling.id, 'tool-url-help');
  assert.equal(dlg.querySelector('#tool-result').textContent, '');
  dlg.querySelector('#tool-url').dispatchEvent(new window.Event('input'));
  assert.equal(error.hidden, true);
  dlg.remove();
  delete globalThis.fetch;
});

test('a test the server stops at the address leaves no "Testing…" at the foot of the dialog', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ detail: 'Not an address.', code: 'url_invalid', params: {} }) });
  tools.openToolSetup('cvat', {}, async () => {});
  const dlg = document.querySelector('dialog[open]');
  dlg.querySelector('#tool-url').value = 'cvat.test';
  [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'annotate.test').click();
  for (let i = 0; i < 20 && dlg.querySelector('#tool-url-error').hidden; i += 1) await settle();
  assert.equal(dlg.querySelector('#tool-url-error').hidden, false);
  assert.equal(dlg.querySelector('#tool-result').textContent, '');
  dlg.remove();
  delete globalThis.fetch;
});

test('#1096: the steps of the training environment read as text, with the packages named', () => {
  assert.equal(jobMessage({ message: 'train_env_create' }), 'Creating the training environment');
  assert.equal(jobMessage({ message: 'train_env_install:ultralytics,pillow,numpy' }), 'Installing ultralytics, pillow, numpy…');
  assert.equal(jobMessage({ message: 'train_env_install:torch' }), 'Installing torch…');
});

test('editing any setup field clears the message of the last test (#465)', async () => {
  globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ detail: 'Wrong password.', code: 'auth_failed', params: {} }) });
  tools.openToolSetup('cvat', { url: 'http://a', username: 'u' }, async () => {});
  const dlg = document.querySelector('dialog[open]');
  const result = dlg.querySelector('#tool-result');
  for (const id of ['#tool-url', '#tool-user', '#tool-secret']) {
    const field = dlg.querySelector(id);
    assert.ok(field, id);
    dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    for (let i = 0; i < 20 && !/bad/.test(result.className); i += 1) await settle();   // "Testing…" first, then the answer
    assert.match(result.textContent, /Wrong password/, id);
    field.dispatchEvent(new window.Event('input'));
    assert.equal(result.textContent, '', id);
  }
  dlg.remove();
  delete globalThis.fetch;
});

test('the CVAT audit counts projects and tasks with the singular for one (#416, #2093)', async () => {
  setMessages({
    'audit.title': 'Audit', 'audit.intro': 'i', 'audit.loading': 'l', 'audit.projects': 'Projects', 'common.close': 'Close',
    'audit.summary_projects_one': '{n} project', 'audit.summary_projects_other': '{n} projects',
    'audit.summary_inprojects_one': '{n} task inside projects', 'audit.summary_inprojects_other': '{n} tasks inside projects',
    'audit.summary_loose_one': '{n} task outside any project', 'audit.summary_loose_other': '{n} tasks outside any project',
  }, 'en');
  const task = { id: 1, name: 't', size: 1, url: 'http://x/1' };
  const answer = (data) => { globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(data) }); };
  answer({ projects: [{ id: 1, name: 'p', tasks: [task] }], loose: [{ name: 'a', tasks: [task, task] }] });
  tools.openCvatAudit();
  const dlg = document.querySelector('dialog[open]');
  for (let i = 0; i < 20 && !dlg.querySelector('.audit-summary'); i += 1) await settle();
  assert.equal(dlg.querySelector('.audit-summary').textContent, '1 project · 1 task inside projects · 2 tasks outside any project');
  dlg.remove();
  answer({ projects: [{ id: 1, name: 'p', tasks: [task] }, { id: 2, name: 'q', tasks: [task] }], loose: [{ name: 'a', tasks: [task] }] });
  tools.openCvatAudit();
  const second = document.querySelector('dialog[open]');
  for (let i = 0; i < 20 && !second.querySelector('.audit-summary'); i += 1) await settle();
  assert.equal(second.querySelector('.audit-summary').textContent, '2 projects · 2 tasks inside projects · 1 task outside any project');
  second.remove();
  delete globalThis.fetch;
});

test('#419: the CVAT setup starts with an empty address and shows the example as a placeholder', () => {
  tools.openToolSetup('cvat', {}, async () => {});
  const dlg = document.querySelector('dialog[open]');
  const url = dlg.querySelector('#tool-url');
  assert.equal(url.value, '', 'no prefilled address: a saved one would be hidden behind a default');
  assert.equal(url.getAttribute('placeholder'), tools.DEFAULT_URLS.cvat);
  dlg.remove();
});

test('#2302: a test with no address says so and shows no "Testing…", and sends nothing', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push(`${init.method} ${url}`); return { ok: true, status: 200, text: async () => '{}' }; };
  tools.openToolSetup('cvat', {}, async () => {});
  const dlg = document.querySelector('dialog[open]');
  [...dlg.querySelectorAll('button')].find((b) => b.textContent === 'annotate.test').click();
  await settle();
  assert.equal(dlg.querySelector('#tool-url-error').hidden, false);
  assert.equal(dlg.querySelector('#tool-result').textContent, '');
  assert.deepEqual(calls, []);
  dlg.remove();
  delete globalThis.fetch;
});

test('#4046: the setup dialog ends with Cancel and the one primary Save and test, Remove connection first', () => {
  tools.openToolSetup('cvat', { url: 'http://a', username: 'u', configured: true }, async () => {});
  const dlg = document.querySelector('dialog[open]');
  const labels = [...dlg.querySelectorAll('.form-actions button')].map((b) => b.textContent);
  assert.deepEqual(labels, ['annotate.forget', 'common.cancel', 'annotate.test']);
  const last = dlg.querySelector('.form-actions button:last-child');
  assert.ok(last.classList.contains('primary'));
  assert.equal(last.getAttribute('type'), 'submit');
  assert.equal(dlg.querySelectorAll('button[type=submit]').length, 1, 'one button saves');
  dlg.remove();
});

test('#4046: the title of the setup is the words of the button that opens it', () => {
  setMessages(SETUP_TEXTS, 'en');
  tools.openToolSetup('cvat', {}, async () => {});
  let dlg = document.querySelector('dialog[open]');
  assert.equal(dlg.querySelector('h2').textContent, 'Set up CVAT connection');
  assert.equal(dlg.getAttribute('aria-label'), 'Set up CVAT connection');
  dlg.remove();
  tools.openToolSetup('cvat', { url: 'http://a', configured: true }, async () => {});
  dlg = document.querySelector('dialog[open]');
  assert.equal(dlg.querySelector('h2').textContent, 'Edit CVAT connection');
  dlg.remove();
});

test('#4046: Test connection tests what is saved without saving, and only once a connection is saved', async () => {
  setMessages(SETUP_TEXTS, 'en');
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push(`${init.method} ${url}`); return { ok: true, status: 200, text: async () => JSON.stringify({ ok: false, message: 'refused' }) }; };
  tools.openToolSetup('cvat', {}, async () => {});
  let dlg = document.querySelector('dialog[open]');
  assert.equal(dlg.querySelector('#tool-retest').hidden, true, 'nothing saved: nothing to test');
  dlg.remove();
  tools.openToolSetup('cvat', { url: 'http://a', username: 'u', configured: true }, async () => {});
  dlg = document.querySelector('dialog[open]');
  const link = dlg.querySelector('#tool-retest');
  assert.equal(link.hidden, false);
  assert.ok(link.classList.contains('link-btn'));
  dlg.querySelector('#tool-url').value = 'http://typed-but-not-saved';
  link.click();
  for (let i = 0; i < 20 && !/bad|ok/.test(dlg.querySelector('#tool-result').className); i += 1) await settle();
  assert.deepEqual(calls, ['POST /api/annotation-tools/cvat/test']);
  assert.equal(dlg.querySelector('#tool-result').textContent, 'refused', 'no "saved" when nothing was saved');
  dlg.remove();
  delete globalThis.fetch;
});

test('#4046: Save and test saves first; a CVAT that does not answer leaves the connection saved and says so', async () => {
  setMessages(SETUP_TEXTS, 'en');
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    if (init.method === 'PUT') return { ok: true, status: 200, text: async () => JSON.stringify({ tool: 'cvat', configured: true }) };
    throw new TypeError('Failed to fetch');
  };
  let changed = 0;
  tools.openToolSetup('cvat', {}, async () => { changed += 1; });
  const dlg = document.querySelector('dialog[open]');
  dlg.querySelector('#tool-url').value = 'http://down';
  dlg.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));
  for (let i = 0; i < 20 && !changed; i += 1) await settle();
  assert.deepEqual(calls, ['PUT /api/annotation-tools/cvat', 'POST /api/annotation-tools/cvat/test']);
  assert.equal(changed, 1, 'the page shows the saved connection');
  assert.match(dlg.querySelector('#tool-result').textContent, /^Connection saved; the test failed: /);
  assert.equal(dlg.querySelector('.form-actions .danger-outline').hidden, false, 'saved: it can be removed');
  assert.equal(dlg.querySelector('#tool-retest').hidden, false);
  dlg.remove();
  delete globalThis.fetch;
});

test('the answer of a failed test is the server\'s own words when it has no known code', () => {
  assert.equal(tools.testText({ ok: false, message: 'refused' }), 'refused');
});
