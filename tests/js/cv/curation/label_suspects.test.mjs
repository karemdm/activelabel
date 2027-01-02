import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { wait } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage, HTMLElement: window.HTMLElement,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { PAGE_SIZE, labelsText, levelText, pageQuery, pairNote, reasonText, scoreCell, scoreText, suggestionCell, suspectsList } = await import('../../../../src/activelabel/web/static/js/cv/curation/label_suspects.js');

setMessages({
  'lcs.title_one': '{n} suspicious label', 'lcs.title_other': '{n} suspicious labels', 'lcs.accept': 'Accept', 'lcs.keep': 'Keep',
  'lcs.open': 'Open', 'lcs.accepted': '{name}: now {label}', 'lcs.kept': '{name}: kept', 'lcs.none_of_class': 'None here',
  'lcs.level': '≥ {score} ({n})', 'lcs.level_all': 'All ({n})', 'lcs.level_label': 'Lowest suspicion', 'bulk.undo': 'Undo',
  'bulk.undone_one': '{n} restored', 'bulk.undone_other': '{n} restored', 'lcs.accept_all_one': 'Accept {n}',
  'lcs.accept_all_other': 'Accept the {n} ≥ {bar}', 'lcs.accept_none': 'None reaches {bar}',
  'lcs.reason_issue': 'Confident learning', 'lcs.reason_issue_help': 'Another class is more likely', 'lcs.reason_missing': 'Missing: {n}', 'lcs.reason_spurious': 'Extra: {n}', 'lcs.accepted_all_one': '{n} replaced', 'lcs.accepted_all_other': '{n} replaced',
  'lcs.kept_toggle_one': 'Kept ({n})', 'lcs.kept_toggle_other': 'Kept ({n})', 'lcs.kept_title_one': '{n} kept label', 'lcs.kept_title_other': '{n} kept labels',
  'lcs.unkeep': 'Back to the list', 'lcs.unkeep_name': 'Put {name} back', 'lcs.unkept': '{name}: back', 'lcs.none': 'Nothing left',
  'lcs.reason_duplicate': 'Near duplicate', 'lcs.pair': 'Almost the same as {name} · {labels}',
  'lcs.more': 'Load more', 'lcs.shown': 'Showing {shown} of {total}', 'lcs.why_shares': 'The check gives {suggested} {share} and {label} {own}',
  'lcs.why_suggested': 'The check gives {suggested} {share}', 'lcs.why_prefers': 'The check prefers {suggested}', 'lcs.why_own': 'The check gives {label} only {own}',
  'lcs.why_score': 'The check disagrees ({score})', 'lcs.why_missing_one': '{n} object not annotated', 'lcs.why_missing_other': '{n} objects not annotated',
  'lcs.why_spurious_one': '{n} object not found', 'lcs.why_spurious_other': '{n} objects not found', 'lcs.why_duplicate': 'Almost {name}, another class',
  'lcs.accept_name': 'Accept {label} for {name}', 'lcs.keep_name': 'Keep the label of {name}', 'lcs.open_name': 'Open {name}',
}, 'en');


/** A server with two suspects of 120 in all; records the requests. */
function serve(answer) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push([init.method || 'GET', url, init.body ? JSON.parse(init.body) : null]);
    const body = url.includes('/suspects') ? answer(url) : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return calls;
}
const page = (items, all = 120) => ({ items, total: all, all, classes: { rose: 80, tulip: 40 } });
const rows = [
  { id: 'a', name: 'a.jpg', labels: ['rose'], suggested: 'tulip', score: 0.875 },
  { id: 'b', name: 'b.jpg', labels: [], suggested: null, score: 0.5 },
];

test('the score reads as a percentage, the labels joined and the query pages by PAGE_SIZE', () => {
  assert.equal(scoreText(0.875), '87.5%');
  assert.equal(labelsText(['rose', 'rose', 'tulip']), 'rose, tulip');
  assert.equal(labelsText([]), '—');
  assert.equal(pageQuery({ page: 2, label: null }), `offset=${2 * PAGE_SIZE}&limit=${PAGE_SIZE}`);
  assert.match(pageQuery({ page: 0, label: 'rose' }), /label=rose/);
});

test('the list shows each suspect with its thumbnail, labels, suggestion and score, and stays hidden when empty', async () => {
  serve(() => page([], 0));
  const empty = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await empty.load();
  assert.equal(empty.node.hidden, true);
  serve(() => page(rows));
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await list.load();
  assert.equal(list.node.hidden, false);
  assert.match(list.node.querySelector('#h-lcs').textContent, /120 suspicious labels/);
  const first = list.node.querySelectorAll('tbody tr')[0];
  assert.equal(first.querySelector('img').getAttribute('src'), '/api/projects/3/images/a/thumb');
  assert.match(first.textContent, /a\.jpg.*rose.*tulip.*87\.5%/);
  assert.ok(first.querySelector('[data-act="accept"]'));
  assert.ok(first.querySelector('a[data-act="open"]').getAttribute('href').includes('image=a'));
  const second = list.node.querySelectorAll('tbody tr')[1];
  assert.equal(second.querySelector('[data-act="accept"]'), null);   // nothing to accept without a suggestion
  assert.match(first.textContent, /The check prefers tulip/);   // why it is on the list
  assert.match(list.node.querySelector('.lcs-more').textContent, /Showing 2 of 120/);
  assert.ok(list.node.querySelector('#lcs-more'));
});

test('each row says why it is under suspicion', () => {
  assert.equal(reasonText({ labels: ['rose'], suggested: 'tulip', confidence: 0.72, own: 0.12 }), 'The check gives tulip 72% and rose 12%');
  assert.equal(reasonText({ labels: ['rose'], suggested: 'tulip', confidence: 0.72 }), 'The check gives tulip 72%');   // an older check
  assert.equal(reasonText({ labels: ['rose'], own: 0.1, score: 0.6 }), 'The check gives rose only 10%');
  assert.equal(reasonText({ labels: ['rose'], score: 0.6 }), 'The check disagrees (60%)');
  assert.equal(reasonText({ labels: ['car'], missing: 2, spurious: 1, score: 0.4 }), '2 objects not annotated; 1 object not found');
  assert.equal(reasonText({ labels: ['rose'], suggested: 'tulip', reasons: ['duplicate'], pair_name: 'b.jpg' }), 'Almost b.jpg, another class');
});

test('Accept relabels the image, Keep keeps it, and both read the list and the counts again', async () => {
  const calls = serve(() => page(rows));
  let changes = 0;
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true, onChange: () => { changes += 1; } });
  await list.load();
  list.node.querySelector('[data-act="accept"]').click();
  await wait();
  assert.deepEqual(calls.find((c) => c[0] === 'POST')[2], { ids: ['a'], label: 'tulip', mode: 'replace' });
  assert.ok(calls.find((c) => c[0] === 'POST')[1].endsWith('/projects/3/labels/bulk'));
  list.node.querySelectorAll('[data-act="keep"]')[1].click();
  await wait();
  const keep = calls.filter((c) => c[0] === 'POST')[1];
  assert.ok(keep[1].endsWith('/projects/3/curation/mistakenness/keep'));
  assert.deepEqual(keep[2], { ids: ['b'], kept: true });
  assert.equal(changes, 2);
  assert.ok(calls.filter((c) => c[1].includes('/suspects')).length >= 3);
});

test('a project the annotator cannot open has no Open, and other types cannot accept a class', async () => {
  serve(() => page(rows));
  const list = suspectsList({ projectId: 3, task: () => 'unknown', classification: () => false });
  await list.load();
  assert.equal(list.node.querySelector('[data-act="open"]'), null);
  assert.equal(list.node.querySelector('[data-act="accept"]'), null);
  assert.equal(list.node.querySelectorAll('[data-act="keep"]').length, 2);
});

test('Load more joins the next page, a decision reads every page shown again, and an emptied page reads the list again', async () => {
  const full = Array.from({ length: PAGE_SIZE }, (_, n) => ({ id: `r${n}`, name: `r${n}.jpg`, labels: ['rose'], suggested: null, score: 0.9 }));
  let second = rows;
  const calls = serve((url) => (url.includes('offset=0') ? page(full) : page(second)));
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await list.load();
  list.node.querySelector('#lcs-more').click();
  await wait();
  assert.equal(list.node.querySelectorAll('tbody tr').length, PAGE_SIZE + 2);
  assert.match(list.node.querySelector('.lcs-more').textContent, new RegExp(`Showing ${PAGE_SIZE + 2} of 120`));
  list.node.querySelectorAll('[data-act="keep"]')[0].click();
  await wait();
  const reads = calls.filter((c) => c[1].includes('/suspects')).map((c) => c[1]);
  assert.ok(reads.at(-2).includes('offset=0') && reads.at(-1).includes(`offset=${PAGE_SIZE}`));   // both pages again
  assert.equal(list.node.querySelectorAll('tbody tr').length, PAGE_SIZE + 2);
  second = [];
  list.node.querySelector('#lcs-more').click();
  await wait();
  const after = calls.filter((c) => c[1].includes('/suspects')).map((c) => c[1]).slice(reads.length);
  assert.ok(after[0].includes(`offset=${2 * PAGE_SIZE}`) && after[1].includes('offset=0'));   // nothing there: the list again
  assert.equal(list.node.querySelectorAll('tbody tr').length, PAGE_SIZE);
});

test('#1936: the suggestion shows its probability; an older check shows the class alone, none shows a dash', () => {
  const cell = suggestionCell({ suggested: 'tulip', confidence: 0.625 });
  assert.match(cell.textContent, new RegExp(`^tulip ${scoreText(0.625)}`));   // #2305: the probability goes under the class
  assert.equal(suggestionCell({ suggested: 'tulip' }), 'tulip');
  assert.equal(suggestionCell({ suggested: null, confidence: null }), '—');
});

test('#2305: the list starts from the level the server chose, and another level reads the list from there', async () => {
  const levels = [[0, 1524], [0.9, 120], [0.95, 37]];
  const calls = serve((url) => ({ ...page(rows, 37), levels, min_score: url.includes('min_score=0.9') && !url.includes('0.95') ? 0.9 : 0.95 }));
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await list.load();
  assert.ok(!calls[0][1].includes('min_score'));   // the first read lets the server pick the level
  const select = /** @type {HTMLSelectElement} */ (list.node.querySelector('#lcs-level'));
  assert.deepEqual([...select.options].map((o) => o.textContent), ['All (1,524)', '≥ 90% (120)', '≥ 95% (37)']);
  assert.equal(select.value, '0.95');
  select.value = '0.9';
  select.dispatchEvent(new window.Event('change'));
  await wait();
  assert.match(calls.at(-1)[1], /min_score=0\.9(&|$)/);
  assert.equal(list.node.querySelector('#lcs-level').value, '0.9');
  assert.equal(levelText([0, 3]), 'All (3)');
});

test('#2305: Accept shows Undo, which puts the labels back and reads the list again', async () => {
  document.body.append(Object.assign(document.createElement('div'), { id: 'toasts' }));
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push([init.method || 'GET', url, init.body ? JSON.parse(init.body) : null]);
    const body = url.includes('/suspects') ? page(rows) : url.endsWith('/undo') ? { restored: 1 } : { changed: 1, undo: 'tok' };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await list.load();
  list.node.querySelector('[data-act="accept"]').click();
  await wait();
  document.querySelector('#toasts [data-act="undo"]').click();
  await wait();
  const undo = calls.find((c) => c[1].endsWith('/labels/bulk/undo'));
  assert.deepEqual(undo[2], { token: 'tok' });
  assert.equal(document.querySelector('#toasts [data-act="undo"]'), null);   // the spent toast is gone
  assert.ok(calls.slice(calls.indexOf(undo)).some((c) => c[1].includes('/suspects')));
  document.getElementById('toasts').remove();
});

test('a row says why it is suspect; Accept all is a note when no suggestion reaches the bar', async () => {
  const cell = scoreCell({ score: 0.347, reasons: ['issue', 'missing'], missing: 2 });
  assert.deepEqual([...cell.children].map((x) => x.firstChild.textContent), ['Confident learning', 'Missing: 2']);
  assert.match(cell.textContent, /^34\.7%/);
  assert.equal(cell.children[0].getAttribute('title'), 'Another class is more likely');
  assert.equal(cell.children[0].getAttribute('tabindex'), '0', '#3856: the keyboard reaches the reason');
  assert.match(cell.children[0].querySelector('.sr-only').textContent, /Another class is more likely/, '#3856: a screen reader reads it');
  assert.equal(scoreCell({ score: 0.9, reasons: ['score'] }).textContent, '90%');   // the number says it
  serve(() => ({ ...page(rows), suggestions: 23, acceptable: 0, accept_confidence: 0.5 }));
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await list.load();
  assert.equal(list.node.querySelector('#lcs-accept-all'), null);
  assert.equal(list.node.querySelector('#lcs-accept-none').textContent, 'None reaches 50%');
});

test('#2305: Accept all takes the suggestions of the list shown (its level and class) with one Undo', async () => {
  document.body.append(Object.assign(document.createElement('div'), { id: 'toasts' }));
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push([init.method || 'GET', url, init.body ? JSON.parse(init.body) : null]);
    const body = url.includes('/suspects') ? { ...page(rows), levels: [[0, 120], [0.9, 40]], min_score: 0.9, suggestions: 40, acceptable: 31, accept_confidence: 0.5 }
      : url.endsWith('/accept') ? { changed: 31, undo: 'all' } : { restored: 31 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await list.load();
  const button = list.node.querySelector('#lcs-accept-all');
  assert.equal(button.textContent, 'Accept the 31 ≥ 50%');
  button.click();
  await wait();
  const accept = calls.find((c) => c[1].endsWith('/curation/mistakenness/accept'));
  assert.deepEqual(accept[2], { min_score: 0.9, label: '' });
  assert.match(document.getElementById('toasts').textContent, /31 replaced/);
  document.querySelector('#toasts [data-act="undo"]').click();
  await wait();
  assert.deepEqual(calls.find((c) => c[1].endsWith('/labels/bulk/undo'))[2], { token: 'all' });
  document.getElementById('toasts').remove();
  const other = suspectsList({ projectId: 3, task: () => 'detection', classification: () => false });
  await other.load();
  assert.equal(other.node.querySelector('#lcs-accept-all'), null);   // a suggestion replaces the class of one image only
});

test('#2998 part 1: the row buttons say which image they act on, and none of them is primary', async () => {
  serve(() => page(rows));
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await list.load();
  const first = list.node.querySelectorAll('tbody tr')[0];
  assert.equal(first.querySelector('[data-act="accept"]').getAttribute('aria-label'), 'Accept tulip for a.jpg');
  assert.equal(first.querySelector('[data-act="keep"]').getAttribute('aria-label'), 'Keep the label of a.jpg');
  assert.equal(first.querySelector('[data-act="open"]').getAttribute('aria-label'), 'Open a.jpg');
  assert.equal(list.node.querySelector('.lcs-actions .primary'), null);
});

test('#4578: a long name stays on one line, whole in its tip', async () => {
  serve(() => page([{ ...rows[1], name: 'petunia/train_00651.jpg' }]));
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await list.load();
  const name = list.node.querySelector('.lcs-name .lcs-file');
  assert.equal(name.textContent, 'petunia/train_00651.jpg');
  assert.equal(name.title, 'petunia/train_00651.jpg');
  assert.equal(name.querySelectorAll('wbr').length, 0, 'no break inside the name');
});

test('Keep shows Undo; "Kept (N)" lists the kept labels, each with Back to the list, and the last one goes back to the suspects', async () => {
  document.body.append(Object.assign(document.createElement('div'), { id: 'toasts' }));
  const calls = [];
  let held = 0;
  globalThis.fetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push([init.method || 'GET', url, body]);
    if (body && 'kept' in body) held += body.kept ? 1 : -1;
    const kept = url.includes('kept=true');
    const answer = url.includes('/suspects') ? { ...page(kept ? [rows[0]] : rows, kept ? held : 120), kept: held } : { kept: held };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  const list = suspectsList({ projectId: 3, task: () => 'classification', classification: () => true });
  await list.load();
  assert.equal(list.node.querySelector('#lcs-kept'), null, 'no toggle while nothing is kept');
  list.node.querySelector('[data-act="keep"]').click();
  await wait();
  document.querySelector('#toasts [data-act="undo-keep"]').click();
  await wait();
  assert.deepEqual(calls.filter((c) => c[0] === 'POST').map((c) => c[2]), [{ ids: ['a'], kept: true }, { ids: ['a'], kept: false }]);
  assert.equal(document.querySelector('#toasts [data-act="undo-keep"]'), null);
  list.node.querySelector('[data-act="keep"]').click();
  await wait();
  const toggle = list.node.querySelector('#lcs-kept');
  assert.equal(toggle.textContent, 'Kept (1)');
  toggle.click();
  await wait();
  assert.ok(calls.at(-1)[1].includes('kept=true') && calls.at(-1)[1].includes('min_score=0'), 'every kept label, no level');
  assert.equal(list.node.querySelector('#lcs-level'), null);
  assert.equal(list.node.querySelector('#lcs-kept').getAttribute('aria-pressed'), 'true');
  assert.match(list.node.querySelector('#h-lcs').textContent, /1 kept label/);
  assert.equal(list.node.querySelector('[data-act="keep"]'), null);
  assert.equal(list.node.querySelector('[data-act="accept"]'), null);
  list.node.querySelector('[data-act="unkeep"]').click();
  await wait();
  await wait();
  assert.deepEqual(calls.filter((c) => c[0] === 'POST').at(-1)[2], { ids: ['a'], kept: false });
  assert.match(list.node.querySelector('#h-lcs').textContent, /120 suspicious labels/, 'nothing kept: the suspects again');
  assert.equal(list.node.querySelector('#lcs-kept'), null);
  document.getElementById('toasts').remove();
});

test('#3633: a near-duplicate pair with another class shows the other image and its class, and no score', () => {
  const row = { id: 'b', score: null, reasons: ['duplicate'], pair: 'a', pair_name: 'a.jpg', pair_labels: ['cat'] };
  const cell = scoreCell(row);
  assert.match(cell.textContent, /^—Near duplicate/);
  const note = pairNote(3, row);
  assert.equal(note.textContent, 'Almost the same as a.jpg · cat');
  assert.equal(note.querySelector('img').getAttribute('src'), '/api/projects/3/images/a/thumb');
  assert.equal(pairNote(3, { id: 'x' }), null);
});
