import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { downloadPackages, packageSection, packageUrl } = await import('../../../../src/activelabel/web/static/js/cv/project/package_export.js');

setMessages({ 'package.title': 'Export project', 'package.models': 'Models', 'package.runs': 'Runs', 'package.button': 'Export', 'package.started': 'Started' }, 'en');

test('the export asks for the models and the runs only when they are ticked, then the zip downloads once', async () => {
  const asked = [];
  const started = [];
  const clicked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    asked.push([url, options.method, options.body]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'j9', kind: 'project_export', status: 'queued', params: {} }) };
  };
  window.HTMLAnchorElement.prototype.click = function click() { clicked.push(this.getAttribute('href')); };
  try {
    const section = packageSection({ projectId: 6, jobStarted: async (job) => { started.push(job.id); } }, 'settings/package');
    document.body.appendChild(section);
    section.querySelector('#pk-models').checked = true;
    section.querySelector('[data-act="export-package"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual(asked, [['/api/projects/6/package', 'POST', JSON.stringify({ models: true, runs: false })]]);
  assert.deepEqual(started, ['j9']);
  downloadPackages(6, [{ id: 'j9', status: 'running' }, { id: 'other', status: 'done' }]);
  assert.deepEqual(clicked, []);   // still running, and a job not started here is never downloaded
  assert.match(document.body.textContent, /Started/, 'the "exporting" toast stays while the job runs');
  downloadPackages(6, [{ id: 'j9', status: 'done' }]);
  assert.doesNotMatch(document.body.textContent, /Started/, '#1690: and closes when it ends');
  downloadPackages(6, [{ id: 'j9', status: 'done' }]);
  assert.deepEqual(clicked, [packageUrl(6, 'j9')]);   // once
  assert.equal(packageUrl(6, 'j9'), '/api/projects/6/package/j9');
});

test('a failed export is forgotten and nothing downloads', async () => {
  const clicked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: 'j10', status: 'queued', params: {} }) });
  window.HTMLAnchorElement.prototype.click = function click() { clicked.push(this.getAttribute('href')); };
  try {
    const section = packageSection({ projectId: 6, jobStarted: async () => {} }, 'settings/package');
    document.body.appendChild(section);
    section.querySelector('[data-act="export-package"]').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    globalThis.fetch = real;
  }
  downloadPackages(6, [{ id: 'j10', status: 'failed' }]);
  downloadPackages(6, [{ id: 'j10', status: 'done' }]);
  assert.deepEqual(clicked, []);
});
