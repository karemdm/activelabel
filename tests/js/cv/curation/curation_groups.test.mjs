import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const { GROUPS_PAGE, drawGroups, moreGroups, restOf, roleLabel, selectCopies } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_groups.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const img = (id, role) => ({ id, name: `${id}.jpg`, role });
const group = (kept, ...images) => ({ id: kept, kept, reason: 'area', images });

/** A step with only what the groups read, whose server answers `pages` in turn and records what it was asked. */
function stepWith(pages, over = {}) {
  const asked = [];
  const answers = [...pages];
  globalThis.fetch = async (url) => { asked.push(String(url)); return { ok: true, status: 200, text: async () => JSON.stringify(answers.shift()) }; };
  const shown = [];
  const groups = (pages[0] && pages[0].groups) || [];
  const state = {
    projectId: 1, task: null, view: 'active', issue: 'near_duplicate', dupList: null, dupShown: null, groupsWatch: null,
    groupsBox: document.createElement('section'), summary: { totals: { measured: 2 }, duplicate_groups: groups.length ? groups : [{}] },
    explore: { clearSource: () => shown.push('clear') }, syncBrowse: () => shown.push('sync'), toolbar: document.createElement('div'),
    grid: { reload: async () => shown.push('reload'), setSelected: (ids) => shown.push(ids) }, after: () => {}, ...over,
  };
  return { state, asked, shown };
}

test('roleLabel says the part of the split, else the annotation state', () => {
  assert.equal(roleLabel('train'), 'Train');
  assert.equal(roleLabel('fold1'), 'Fold 2');
  assert.deepEqual(['annotated', 'review', 'unlabeled'].map(roleLabel), ['Annotated', 'To review', 'Not annotated']);
});

test('restOf gives every image of a group but the one kept', () => {
  assert.deepEqual(restOf(group('b', img('b'), img('a'), img('c'))), ['a', 'c']);
});

test('the groups show the role of each image, the one kept, Keep this one, Select group and Exclude all but one', async () => {
  const page = { groups_total: 1, groups: [group('a', img('a', 'train'), img('b', 'unlabeled'))] };
  const { state, asked, shown } = stepWith([page]);
  drawGroups(state);
  await tick();
  assert.match(asked[0], /\/api\/projects\/1\/curation\/duplicates\?offset=0&limit=20$/);
  assert.equal(state.groupsBox.hidden, false);
  assert.match(state.groupsBox.querySelector('.cur-group-head').textContent, /2 near-identical images/);
  assert.deepEqual([...state.groupsBox.querySelectorAll('.cur-role')].map((x) => x.textContent), ['Train', 'Not annotated']);
  assert.equal(state.groupsBox.querySelectorAll('.cur-kept-badge').length, 1);
  assert.equal(state.groupsBox.querySelector('[data-image="b"] [data-act="group-keep"]').getAttribute('aria-label'), 'Keep this one: b.jpg');
  assert.match(state.groupsBox.querySelector('.cur-dup-pick').textContent, /Select a group/, 'the grid waits for a group');
  state.groupsBox.querySelector('[data-act="group-select"]').click();
  await tick();
  assert.deepEqual(state.dupShown, ['a', 'b'], 'the grid shows the group, as the selection');
  assert.deepEqual(shown, ['clear', 'sync', 'reload', ['a', 'b']]);
  assert.equal(state.groupsBox.querySelector('.cur-dup-pick'), null);
  assert.equal(state.groupsBox.querySelector('[data-act="group-exclude-rest"]').textContent, 'Exclude all but one');
  assert.equal(state.groupsBox.querySelector('[data-act="groups-more"]'), null);
});

test('the next page of groups is read with Show more, within the task', async () => {
  const first = { groups_total: GROUPS_PAGE + 1, groups: Array.from({ length: GROUPS_PAGE }, (_, k) => group(`k${k}`, img(`k${k}`, 'annotated'), img(`c${k}`, 'review'))) };
  const second = { groups_total: GROUPS_PAGE + 1, groups: [group('z', img('z', 'annotated'), img('y', 'unlabeled'))] };
  const { state, asked } = stepWith([first, second], { task: 3 });
  drawGroups(state);
  await tick();
  assert.equal(state.groupsBox.querySelectorAll('.cur-group').length, GROUPS_PAGE);
  state.groupsBox.querySelector('[data-act="groups-more"]').click();
  await tick();
  assert.match(asked[1], /offset=20&limit=20&task=3$/);
  assert.equal(state.groupsBox.querySelectorAll('.cur-group').length, GROUPS_PAGE + 1);
  assert.equal(state.groupsBox.querySelector('[data-act="groups-more"]'), null);
  await moreGroups(state);   // nothing left to read
  assert.equal(asked.length, 2);
});

test('a new answer of the analysis reads as many groups again; outside the near duplicates the box hides', async () => {
  const page = { groups_total: 1, groups: [group('a', img('a', 'annotated'), img('b', 'annotated'))] };
  const { state, asked } = stepWith([page, page]);
  drawGroups(state);
  await tick();
  state.summary = { ...state.summary };
  drawGroups(state);
  await tick();
  assert.equal(asked.length, 2);
  state.issue = '';
  drawGroups(state);
  assert.equal(state.groupsBox.hidden, true);
});

test('"Select the copies of every group" sends every copy to the grid, selected', async () => {
  const page = { groups_total: 1, copies_total: 2, groups: [group('a', img('a', 'annotated'), img('b', 'review'), img('c', 'unlabeled'))] };
  const { state, asked } = stepWith([page, { ids: ['b', 'c'] }], { task: 4 });
  const calls = [];
  state.explore.clearSource = () => calls.push('clear');
  state.syncBrowse = () => calls.push('sync');
  state.grid = { reload: async () => calls.push('reload'), setSelected: (ids) => calls.push(ids) };
  drawGroups(state);
  await tick();
  const button = state.groupsBox.querySelector('[data-act="groups-select-copies"]');
  assert.equal(button.textContent, 'Select the copies of every group (2)');
  await selectCopies(state);
  assert.match(asked[1], /\/api\/projects\/1\/curation\/duplicates\/copies\?task=4$/);
  assert.deepEqual(calls, ['clear', 'sync', 'reload', ['b', 'c']]);
  assert.deepEqual(state.dupShown, ['b', 'c']);
});
