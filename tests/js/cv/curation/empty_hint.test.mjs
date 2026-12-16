import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { emptyHint, findingLinks } = await import('../../../../src/activelabel/web/static/js/cv/curation/empty_hint.js');

setMessages({
  'sel.hint': 'Pick a cluster or draw a group.', 'sel.hint_checks': 'Checks with findings:',
  'cur.tile.blurry': 'Blurry', 'cur.tile.near_duplicate': 'Near duplicates', 'cur.tile.exact_duplicates': 'Exact duplicates',
}, 'en');

const SUMMARY = { issues: { blurry: 3, near_duplicate: 0 }, counts: { exact_duplicates: 0 }, totals: { active: 10 } };

test('only the checks with a count above zero are linked', () => {
  assert.deepEqual(findingLinks(SUMMARY).map((x) => x.key), ['blurry']);
  assert.deepEqual(findingLinks(null), []);
});

test('the line shows with nothing selected, links a check and hides on a selection', () => {
  const picked = [];
  const hint = emptyHint({ onPick: (issue, exact) => picked.push([issue, exact]) });
  hint.draw(SUMMARY, 0);
  assert.equal(hint.node.hidden, false);
  assert.match(hint.node.textContent, /Pick a cluster or draw a group\. Checks with findings: Blurry \(3\)/);
  hint.node.querySelector('[data-check="blurry"]').click();
  assert.deepEqual(picked, [['blurry', false]]);
  hint.draw(SUMMARY, 2);
  assert.equal(hint.node.hidden, true);
});

test('#1365: with a scope picked the line no longer asks for one, and goes when it has nothing else to say', () => {
  let scope = 'cluster:1';
  const hint = emptyHint({ onPick: () => {}, scope: () => scope });
  hint.draw(SUMMARY, 0);
  assert.equal(hint.node.textContent.includes('Pick a cluster'), false);
  assert.match(hint.node.textContent, /Checks with findings: Blurry \(3\)/);
  hint.draw(null, 0);
  assert.equal(hint.node.hidden, true);
  scope = 'all';
  hint.draw(null, 0);
  assert.equal(hint.node.hidden, false);
});

test('without findings the line only says what to do', () => {
  const hint = emptyHint({ onPick: () => {} });
  hint.draw(null, 0);
  assert.equal(hint.node.textContent, 'Pick a cluster or draw a group.');
});
