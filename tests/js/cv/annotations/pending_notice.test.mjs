import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { pendingNotice, readPending } = await import('../../../../src/activelabel/web/static/js/cv/annotations/pending_notice.js');

setMessages({
  'ann.pending_notice_one': '{n} annotation file waits',
  'ann.pending_notice_other': '{n} annotation files wait',
  'ann.pending_review': 'Review',
}, 'en');

const answer = (body, status = 200) => async () => ({ ok: status < 400, status, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) });

test('the line says how many files wait, at least one, and its button opens the step that decides', () => {
  assert.equal(pendingNotice(null, () => {}), null);
  assert.equal(pendingNotice({ token: 'a' }, () => {}).textContent, '1 annotation file waitsReview');
  const clicks = [];
  const line = pendingNotice({ token: 'a', counts: { annotation_files: 3 } }, () => clicks.push(1));
  assert.match(line.textContent, /3 annotation files wait/);
  line.querySelector('button').click();
  assert.deepEqual(clicks, [1]);
});

test('readPending gives the report that waits, and null when none waits or the server fails', async () => {
  globalThis.fetch = answer({ report: { token: 't', counts: {} } });
  assert.equal((await readPending(1)).token, 't');
  globalThis.fetch = answer({ report: null });
  assert.equal(await readPending(1), null);
  globalThis.fetch = answer({ error: { code: 'x' } }, 500);
  assert.equal(await readPending(1), null);
});
