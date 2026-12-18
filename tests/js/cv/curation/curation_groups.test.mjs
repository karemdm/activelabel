import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const { GROUPS_PAGE, drawGroups } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_groups.js');

/** A step with only what the groups read. */
function stepWith(groups, over = {}) {
  return {
    projectId: 1, view: 'active', issue: 'near_duplicate', groupsShown: GROUPS_PAGE, groupNames: new Map([['a', 'a.jpg'], ['b', 'b.jpg']]),
    groupsBox: document.createElement('section'), summary: { totals: { measured: 2 }, duplicate_groups: groups }, ...over,
  };
}

test('drawGroups shows each group with the image that stays and a button to keep another', () => {
  const state = stepWith([{ images: ['a', 'b'], kept: 'a', reason: 'sharper' }]);
  drawGroups(state);
  assert.equal(state.groupsBox.hidden, false);
  assert.equal(state.groupsBox.querySelectorAll('.cur-group-image').length, 2);
  assert.equal(state.groupsBox.querySelectorAll('.cur-kept-badge').length, 1);
  assert.equal(state.groupsBox.querySelectorAll('button.btn.small').length, 1);
});

test('drawGroups hides the box outside the near-duplicate filter and starts the pages again', () => {
  const state = stepWith([{ images: ['a', 'b'], kept: 'a', reason: 'sharper' }], { issue: '', groupsShown: 24 });
  drawGroups(state);
  assert.equal(state.groupsBox.hidden, true);
  assert.equal(state.groupsShown, GROUPS_PAGE);
});
