import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const h = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_history.js');
setMessages({
  'annotator.history_title': 'History', 'annotator.history_item': '{from} to {to}, {when}, {how}', 'annotator.history_none': 'none',
  'annotator.history_rejected': 'Rejected {name}, {when}', 'annotator.history_forgot': 'Forgot the rejection of {name}, {when}',
  'annotator.rejected_title': 'Rejected', 'annotator.rejected_count': '{name} ({n} suggestions)', 'annotator.rejected_forget': 'Forget',
  'annotator.rejected_forget_label': 'Forget the rejection of {name}', 'annotator.rejected_forget_title': 'Forget this rejection', 'annotator.rejected_forgotten': 'Rejection forgotten.',
  'annotator.via_batch': 'in a batch', 'annotator.via_correct': 'suggestion corrected', 'annotator.via_unknown': 'by a person',
}, 'en');
const T1 = '2026-12-30T09:00:00+00:00';
const T2 = '2026-12-31T10:00:00+00:00';
const T3 = '2026-12-31T11:00:00+00:00';

test('#4245: the stamp of the class is the one of its label, and the newest stamp is the last change', () => {
  const data = { labels: [{ label: 'dog', score: 0.4 }, { label: 'pug' }], history: { stamps: [null, { at: T2, by: 'human' }] } };
  assert.deepEqual(h.classStamp(data, 'pug'), { at: T2, by: 'human' });
  assert.equal(h.classStamp(data, 'dog'), null, 'a suggestion has no stamp');
  assert.equal(h.classStamp(null, 'pug'), null);
  assert.deepEqual(h.latestStamp({ stamps: [{ at: T1 }, null, { at: T2 }] }), { at: T2 });
  assert.equal(h.latestStamp(undefined), null);
  assert.equal(h.viaText('batch'), 'in a batch');
  assert.equal(h.viaText('fly'), 'by a person');
});

test('#4245: the history says each class, what replaced it, when and how, and the rejections, newest first', () => {
  const told = { history: [{ class: 'cat', replaced_at: T1, replaced_via: 'batch' }, { class: 'dog', at: T1, replaced_at: T2 }],
    rejected: [{ class: 'fox', at: T2.replace('10:', '10:30:').slice(0, 25) }, { class: 'owl', at: T1, forgotten_at: T3 }] };
  const lines = h.historyLines(told, 'pug', { at: T2 });
  assert.equal(lines.length, 5);
  assert.match(lines[0], /^Forgot the rejection of owl/);
  assert.ok(lines.some((line) => /^dog to pug, .*, by a person$/.test(line)));
  assert.ok(lines.some((line) => /^cat to dog, .*, in a batch$/.test(line)));
  assert.match(h.historyLines({ history: [{ class: 'cat', replaced_at: T3 }] }, null, null)[0], /^cat to none/);
  assert.deepEqual(h.historyLines(null, null, null), []);
});

test('#4245: Info lists Rejected with Forget and the History only when there is something', () => {
  const forgotten = [];
  const parts = h.historySections({ live: [{ class: 'fox', at: T2, count: 2, model: 'm3' }], history: [{ class: 'cat', replaced_at: T1 }] },
    { cls: 'pug', current: null, project: { classes: ['pug', 'fox'] }, onForget: (name) => forgotten.push(name) });
  assert.equal(parts.length, 2);
  assert.equal(parts[0].querySelector('.annot-rejected-class').textContent, 'fox (2 suggestions)');
  assert.match(parts[0].querySelector('.annot-rejected-when').textContent, /^m3 · /);
  const forget = parts[0].querySelector('button.annot-forget');
  assert.equal(forget.getAttribute('aria-label'), 'Forget the rejection of fox');
  forget.click();
  assert.deepEqual(forgotten, ['fox']);
  assert.equal(parts[1].querySelectorAll('li').length, 1);
  assert.deepEqual(h.historySections(null, { cls: null, current: null, project: {}, onForget: () => {} }), []);
});

test('#4245: Forget takes the rejection back, keeps the new history, says it and moves the focus', async () => {
  const calls = [];
  const data = { labels: [], history: { live: [{ class: 'fox' }] } };
  const panel = { element: document.createElement('div') };
  panel.element.append(Object.assign(document.createElement('h3'), { className: 'annot-info-title', tabIndex: -1 }));
  document.body.append(panel.element);
  const a = { project: { id: 4 }, session: { cached: () => data }, announce: { textContent: '' }, panel };
  let drawn = 0;
  await h.forgetShown(a, { id: 'i/1' }, 'fox', () => { drawn += 1; }, async (...args) => { calls.push(args); return { forgotten: true, history: null }; });
  assert.deepEqual(calls, [['POST', '/projects/4/images/i%2F1/rejected/forget', { json: { label: 'fox' } }]]);
  assert.equal(data.history, null);
  assert.equal(drawn, 1);
  assert.equal(a.announce.textContent, 'Rejection forgotten.');
  assert.equal(document.activeElement?.className, 'annot-info-title');
  await h.forgetShown(a, null, 'fox', () => { drawn += 1; });
  assert.equal(drawn, 1, 'no image: nothing');
});
