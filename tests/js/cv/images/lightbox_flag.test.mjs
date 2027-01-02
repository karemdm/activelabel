import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, KeyboardEvent: window.KeyboardEvent, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { flagRow } = await import('../../../../src/activelabel/web/static/js/cv/images/lightbox_flag.js');

setMessages({ 'annotator.flag_title': 'Flag for review', 'annotator.flag_note': 'Reason (optional)', 'annotator.flag_remove': 'Unflag',
  'annotator.flag_at': 'Flagged on {when}', 'annotator.flag_at_note': 'Flagged on {when}: {note}', 'annotator.flag_note_placeholder': 'e.g. check the class' }, 'en');

/** Answers each call with `answer` and keeps the calls. */
function serve(answer) {
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null }); return { ok: true, status: 200, text: async () => JSON.stringify(answer) }; };
  return calls;
}

test('#4599: an image not flagged offers a reason and "Flag for review"; flagging sends the reason and shows Unflag', async () => {
  const img = { id: 'a1' };
  let changed = 0;
  const row = flagRow(4, img, () => { changed += 1; });
  document.body.append(row);
  assert.equal(row.getAttribute('aria-label'), 'Flag for review');
  assert.equal(row.querySelector('[data-action="flag"]').textContent, 'Flag for review');
  assert.equal(row.querySelector('[data-action="unflag"]').hidden, true);
  const calls = serve({ flagged: { a1: { note: 'check', at: '2026-12-31T10:00:00' } } });
  row.querySelector('input').value = 'check';
  row.querySelector('[data-action="flag"]').click();
  await tick(); await tick();
  assert.deepEqual(calls.map((c) => [c.url, c.body]), [['/api/projects/4/flags/add', { ids: ['a1'], note: 'check' }]]);
  assert.deepEqual(img.flag, { note: 'check', at: '2026-12-31T10:00:00' });
  assert.equal(changed, 1);
  assert.equal(row.querySelector('.lightbox-flag-add').hidden, true);
  assert.match(row.querySelector('.lightbox-flag-state').textContent, /Flagged on .*: check/);
  assert.equal(document.activeElement, row.querySelector('[data-action="unflag"]'));
  row.remove();
});

test('#4599: a flagged image says when and why, and Unflag takes the flag off', async () => {
  const img = { id: 'b2', flag: { note: '', at: '2026-12-31T10:00:00' } };
  const row = flagRow(4, img);
  document.body.append(row);
  assert.equal(row.querySelector('.lightbox-flag-add').hidden, true);
  assert.match(row.querySelector('.lightbox-flag-state').textContent, /^Flagged on /);
  const calls = serve({ removed: ['b2'] });
  row.querySelector('[data-action="unflag"]').click();
  await tick(); await tick();
  assert.deepEqual(calls.map((c) => [c.url, c.body]), [['/api/projects/4/flags/remove', { ids: ['b2'] }]]);
  assert.equal(img.flag, null);
  assert.equal(row.querySelector('.lightbox-flag-add').hidden, false);
  assert.equal(row.querySelector('[data-action="unflag"]').hidden, true);
  row.remove();
});

test('#4599: Enter in the reason flags the image', async () => {
  const img = { id: 'c3' };
  const row = flagRow(4, img);
  const calls = serve({ flagged: { c3: { note: 'x', at: '2026-12-31T10:00:00' } } });
  const input = row.querySelector('input');
  input.value = 'x';
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  await tick(); await tick();
  assert.equal(calls.length, 1);
  assert.equal(img.flag.note, 'x');
});
