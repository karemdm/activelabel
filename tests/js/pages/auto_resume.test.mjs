import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { autoResumeCard } = await import('../../../src/activelabel/web/static/js/pages/auto_resume.js');

setMessages({ 'settings.auto_resume_title': 'Resume after a restart', 'settings.auto_resume_help': 'Help', 'settings.auto_resume_on': 'Resume interrupted work automatically' }, 'en');

/** Runs `body` with a fetch that answers by "METHOD path"; returns the requests made. */
async function withApi(answers, body) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const key = `${options.method || 'GET'} ${url}`;
    calls.push([key, options.body ? JSON.parse(options.body) : null]);
    const answer = answers[key];
    if (answer instanceof Error) return { ok: false, status: 500, text: async () => JSON.stringify({ detail: answer.message, code: 'x' }) };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; }
}

test('#3436: the switch shows the setting the server gives and turns it off and on', async () => {
  await withApi({ 'GET /api/training/auto-resume': { enabled: false }, 'PUT /api/training/auto-resume': { enabled: true } }, async (calls) => {
    const card = autoResumeCard();
    document.body.appendChild(card);
    await settle();
    const toggle = card.querySelector('#auto-resume-on');
    assert.equal(toggle.checked, false);
    assert.match(card.textContent, /Resume interrupted work automatically/);
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change'));
    await settle();
    assert.deepEqual(calls[1], ['PUT /api/training/auto-resume', { enabled: true }]);
    assert.equal(toggle.checked, true);
    card.remove();
  });
});

test('#3436: the switch goes back when the server refuses the change', async () => {
  await withApi({ 'GET /api/training/auto-resume': { enabled: true }, 'PUT /api/training/auto-resume': new Error('no') }, async () => {
    const card = autoResumeCard();
    document.body.appendChild(card);
    await settle();
    const toggle = card.querySelector('#auto-resume-on');
    toggle.checked = false;
    toggle.dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(toggle.checked, true);
    card.remove();
  });
});
