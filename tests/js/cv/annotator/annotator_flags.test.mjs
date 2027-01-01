import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { createFlag, flagTitle } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_flags.js');
setMessages({
  'annotator.flag_badge': 'Flagged', 'annotator.flag_badge_note': 'Flagged: {note}', 'annotator.flag_at': 'Flagged on {when}',
  'annotator.flag_at_note': 'Flagged on {when}: {note}', 'annotator.flag_add': 'Flag', 'annotator.flag_remove': 'Unflag',
  'annotator.flag_added': 'Image flagged for review.', 'annotator.flag_removed': 'Flag taken off the image.', 'annotator.undo': 'Undo',
}, 'en');

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const AT = '2026-12-31T10:00:00+00:00';

/** A screen with one image, the name line and the calls sent to the server. */
function screen() {
  const s = { image: { id: 'a', name: 'a.jpg' }, calls: [], redraws: 0 };
  s.meta = Object.assign(document.createElement('div'), { innerHTML: '<span class="annot-name">a.jpg</span><span class="annot-dims">1 of 3</span>' });
  s.o = { projectId: 4, current: () => s.image, redraw: () => { s.redraws += 1; } };
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    s.calls.push([url, body]);
    const answer = url.endsWith('/add') ? { flagged: { [body.ids[0]]: { note: body.note, at: AT } } } : { removed: body.ids };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  return s;
}

test('#4078: an image not flagged shows no badge and offers a reason and Flag', () => {
  const s = screen();
  const flag = createFlag(s.o);
  flag.paint(s.meta);
  assert.equal(flag.badge.hidden, true);
  assert.equal(flag.section.querySelector('.annot-flag-form').hidden, false);
  assert.equal(flag.section.querySelector('.annot-flag-remove').hidden, true);
  assert.equal(flag.bindings[0].label, 'Shift + M');
  assert.equal(flag.bindings[0].shift, true, 'plain M keeps the hole tool');
});

test('#4078: Flag with a reason (Enter) sends it, the badge comes beside the name with the reason as tooltip', async () => {
  const s = screen();
  const flag = createFlag(s.o);
  const note = flag.section.querySelector('.annot-flag-note');
  note.value = 'check the class';
  note.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  await tick();
  await tick();
  assert.deepEqual(s.calls[0], ['/api/projects/4/flags/add', { ids: ['a'], note: 'check the class' }]);
  assert.deepEqual(s.image.flag, { note: 'check the class', at: AT });
  flag.paint(s.meta);
  assert.equal(s.meta.children[1], flag.badge, 'right after the name');
  assert.equal(flag.badge.hidden, false);
  assert.equal(flag.badge.title, 'Flagged: check the class');
  assert.match(flag.section.querySelector('.annot-flag-state').textContent, /^Flagged on .*2026.*: check the class$/);
  assert.equal(flag.section.querySelector('.annot-flag-form').hidden, true);
  flag.section.querySelector('.annot-flag-remove').click();
  await tick();
  await tick();
  assert.deepEqual(s.calls[1], ['/api/projects/4/flags/remove', { ids: ['a'] }]);
  assert.equal(s.image.flag, null);
});

test('#4078: Shift+M flags at once and Undo takes it back; on a flagged image it takes the flag off', async () => {
  const s = screen();
  const flag = createFlag(s.o);
  await flag.toggle();
  assert.deepEqual(s.calls[0], ['/api/projects/4/flags/add', { ids: ['a'], note: '' }]);
  document.querySelector('[data-act="undo-flag"]').click();
  await tick();
  await tick();
  assert.deepEqual(s.calls[1], ['/api/projects/4/flags/remove', { ids: ['a'] }]);
  s.image.flag = { note: 'blurry', at: AT };
  await flag.toggle();
  assert.equal(s.calls[2][0], '/api/projects/4/flags/remove');
  document.querySelector('[data-act="undo-flag"]').click();
  await tick();
  await tick();
  assert.deepEqual(s.calls[3], ['/api/projects/4/flags/add', { ids: ['a'], note: 'blurry' }], 'the Undo gives the reason back');
  assert.equal(flagTitle({ note: '', at: AT }), 'Flagged');
});

test('#4431: the reason typed for a flag is cleared when another image comes on screen', () => {
  const s = screen();
  const flag = createFlag(s.o);
  flag.paint(s.meta);
  const note = flag.section.querySelector('.annot-flag-note');
  note.value = 'reason for a';
  flag.paint(s.meta);
  assert.equal(note.value, 'reason for a', 'the same image keeps it');
  s.image = { id: 'b', name: 'b.jpg' };
  flag.paint(s.meta);
  assert.equal(note.value, '');
});
