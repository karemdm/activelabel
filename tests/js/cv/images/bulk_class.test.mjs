import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { flush } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { bulkClassBar, conflictNotice, previewCounts, previewText, problemText } = await import('../../../../src/activelabel/web/static/js/cv/images/bulk_class.js');

setMessages({
  'bulk.pick': 'Class...', 'bulk.apply': 'Apply', 'bulk.applying': 'Applying…', 'bulk.undo': 'Undo', 'bulk.class': 'Class',
  'bulk.preview_one': 'Will change {n} image', 'bulk.preview_other': 'Will change {n} images',
  'bulk.preview_upto_other': 'Will change up to {n} images', 'bulk.preview_upto_one': 'Will change up to {n} image',
  'bulk.had_other_one': '{n} has another class', 'bulk.had_other_other': '{n} have another class',
  'bulk.preview_none': 'Nothing to change',
  'bulk.n_objects_one': '{n} object', 'bulk.n_objects_other': '{n} objects', 'bulk.in_images_one': 'in {n} image', 'bulk.in_images_other': 'in {n} images',
  'bulk.preview_objects': 'Will change {objects} {images} to {name}', 'bulk.preview_objects_upto': 'Will change up to {objects} {images} to {name}',
  'bulk.done_one': 'Done {n}', 'bulk.done_other': 'Done {n}', 'bulk.undone_one': 'Restored {n}', 'bulk.undone_other': 'Restored {n}',
  'bulk.conflicts_more_one': 'and {n} more', 'bulk.conflicts_more_other': 'and {n} more',
  'bulk.problem.labels_changed': 'edited since', 'bulk.problem.invalid': 'invalid label', 'common.close': 'Close',
}, 'en');

/** Opens the class picker of the bar and picks a class by clicking its row. */
async function choose(node, name) {
  node.querySelector('#bulk-class-btn').click();
  await flush();
  const row = [...node.querySelectorAll('#bulk-class-list [role=option]')].find((o) => o.querySelector('.ipk-name').textContent === name);
  row.click();
}
const known = new Map([
  ['a', { classes: ['cat'], labels: 1 }], ['b', { classes: ['dog'], labels: 1 }], ['c', { classes: [], labels: 0 }],
]);

test('the preview counts the images that change and the ones that have another class', () => {
  assert.deepEqual(previewCounts(['a', 'b', 'c'], known, 'cat', true), { change: 2, other: 1, unknown: 0, objects: 0, exact: true });
  assert.equal(previewText({ change: 2, other: 1, unknown: 0, objects: 0, exact: true }), 'Will change 2 images (1 has another class)');
  assert.equal(previewText({ change: 1, other: 0, unknown: 0, objects: 0, exact: true }), 'Will change 1 image');
  assert.equal(previewText({ change: 0, other: 0, unknown: 0, objects: 0, exact: true }), 'Nothing to change');
});

test('a shape project leaves the images without labels alone, and an image the grid never showed is an upper bound', () => {
  assert.deepEqual(previewCounts(['a', 'c'], known, 'dog', false), { change: 1, other: 1, unknown: 0, objects: 1, exact: true });
  const counts = previewCounts(['a', 'zz'], known, 'cat', true);
  assert.deepEqual(counts, { change: 1, other: 0, unknown: 1, objects: 0, exact: true });
  assert.equal(previewText(counts), 'Will change up to 1 image');
});

test('#1681: a shape project says how many objects change, in how many images, and to which class', () => {
  const grid = new Map([['a', { classes: ['car', 'bus'], labels: 16 }], ['b', { classes: ['car'], labels: 3 }], ['c', { classes: ['dog'], labels: 2 }]]);
  const counts = previewCounts(['a', 'c'], grid, 'person', false);
  assert.deepEqual(counts, { change: 2, other: 2, unknown: 0, objects: 18, exact: true });
  assert.equal(previewText(counts, 'person'), 'Will change 18 objects in 2 images to person');
  assert.equal(previewText(previewCounts(['a'], grid, 'person', false), 'person'), 'Will change 16 objects in 1 image to person');
  const some = previewCounts(['a'], grid, 'car', false);  // some objects already are cars: an upper bound
  assert.equal(previewText(some, 'car'), 'Will change up to 16 objects in 1 image to car');
  assert.equal(previewText(previewCounts(['b'], grid, 'car', false), 'car'), 'Nothing to change');
});

test('the refusal lists every image with its problem and how many more the server did not list', () => {
  let closed = 0;
  const node = conflictNotice({ message: 'No.', params: { count: 3, images: [{ id: 'a', problem: 'labels_changed' }, { id: 'b', problem: 'box_invalid' }] } }, (id) => `${id}.jpg`, () => { closed += 1; });
  assert.equal(node.getAttribute('role'), 'alert');
  assert.deepEqual([...node.querySelectorAll('li')].map((li) => li.textContent), ['a.jpg · edited since', 'b.jpg · invalid label', 'and 1 more']);
  node.querySelector('#bulk-conflicts-close').click();
  assert.equal(closed, 1);
  assert.equal(problemText('labels_changed'), 'edited since');
});

/** A bar on a grid of three images, with the calls of the API recorded and answered by `answer`; `more` adds to the grid. */
function makeBar(answer, more = () => ({})) {
  const selected = new Set(['a', 'b']);
  const events = [];
  const grid = {
    selected,
    items: () => [{ id: 'a', name: 'a.jpg', classes: ['cat'], labels: 1 }, { id: 'b', name: 'b.jpg', classes: ['dog'], labels: 1 }],
    reload: () => events.push('reload'),
    setSelected: (ids) => { selected.clear(); ids.forEach((i) => selected.add(i)); events.push('selected'); },
    ...more(events),
  };
  const bar = bulkClassBar({ projectId: 3, project: () => ({ task: 'classification', capabilities: CAPABILITIES.classification, classes: ['cat', 'dog'] }), grid, changed: () => events.push('changed') });
  document.body.append(bar.node, bar.notice);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
    const [status, body] = answer(url);
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  bar.update();
  return { bar, calls, events, selected };
}

test('Apply waits for a class, previews, sends the ids and offers Undo in the toast', async () => {
  const { bar, calls, events, selected } = makeBar(() => [200, { changed: 2, undo: 'tok' }]);
  const apply = bar.node.querySelector('#bulk-apply');
  assert.equal(apply.disabled, true);
  const pick = bar.node.querySelector('#bulk-class');
  bar.node.querySelector('#bulk-class-btn').click();
  await flush();
  assert.deepEqual([...pick.querySelectorAll('.ipk-name')].map((o) => o.textContent), ['cat', 'dog']);
  await choose(bar.node, 'cat');
  assert.equal(apply.disabled, false);
  assert.equal(bar.node.querySelector('#bulk-preview').textContent, 'Will change 1 image (1 has another class)');
  apply.click();
  await flush();
  const posts = calls.filter((c) => c.body);
  assert.equal(posts[0].url, '/api/projects/3/labels/bulk');
  assert.deepEqual(posts[0].body, { ids: ['a', 'b'], label: 'cat', mode: 'replace', origin: 'grid' });
  assert.equal(pick.querySelector('.ipk-value').textContent, 'Class...');  // the choice goes back to the start (#1681)
  assert.deepEqual(events, ['reload', 'changed']);
  const toast = document.querySelector('#toasts .toast');
  assert.match(toast.textContent, /Done 2/);
  toast.querySelector('#bulk-undo').click();
  await flush();
  const undone = calls.filter((c) => c.body)[1];
  assert.equal(undone.url, '/api/projects/3/labels/bulk/undo');
  assert.deepEqual(undone.body, { token: 'tok' });
  assert.deepEqual(events.slice(2), ['reload', 'changed']);
});

test('a refusal changes nothing and lists the images; the selection stays', async () => {
  const { bar, events, selected } = makeBar(() => [409, { code: 'bulk_conflicts', params: { count: 1, images: [{ id: 'b', problem: 'labels_changed' }] } }]);
  await choose(bar.node, 'cat');
  bar.node.querySelector('#bulk-apply').click();
  await flush();
  assert.equal(bar.notice.hidden, false);
  assert.equal(bar.notice.querySelector('li').textContent, 'b.jpg · edited since');
  assert.equal(selected.size, 2);
  assert.deepEqual(events, []);
  bar.notice.querySelector('#bulk-conflicts-close').click();
  assert.equal(bar.notice.hidden, true);
});

test('#2032: with images the grid never showed, the server counts the exact number before applying', async () => {
  const { bar, calls, selected } = makeBar(() => [200, { changed: 2, unchanged: 1 }]);
  selected.add('z');   // selected with "Select all", never shown on the grid
  await choose(bar.node, 'cat');
  await flush();
  const dry = calls.filter((c) => c.body && c.body.dry_run);
  assert.equal(dry.length, 1);
  assert.deepEqual(dry[0].body, { ids: ['a', 'b', 'z'], label: 'cat', mode: 'replace', dry_run: true });
  assert.equal(bar.node.querySelector('#bulk-preview').textContent, 'Will change 2 images');
  const apply = bar.node.querySelector('#bulk-apply');
  apply.click();
  assert.equal(apply.textContent, 'Applying…');   // while the server writes
  await flush();
  assert.equal(apply.textContent, 'Apply');
});

test('the preview and the refusal are drawn again when the language changes (they join numbers, names and words)', async () => {
  const { bar } = makeBar(() => [409, { code: 'bulk_conflicts', params: { count: 3, images: [{ id: 'b', problem: 'labels_changed' }] } }]);
  document.body.append(bar.node, bar.notice);
  await choose(bar.node, 'cat');
  assert.equal(bar.node.querySelector('#bulk-preview').textContent, 'Will change 1 image (1 has another class)');
  bar.node.querySelector('#bulk-apply').click();
  await flush();
  assert.match(bar.notice.textContent, /edited since.*and 2 more/s);
  setMessages({
    'bulk.preview_other': 'Vai mudar {n} imagens', 'bulk.preview_one': 'Vai mudar {n} imagem',
    'bulk.had_other_one': '{n} já tem outra classe', 'bulk.had_other_other': '{n} já têm outra classe',
    'bulk.problem.labels_changed': 'editada desde então', 'bulk.conflicts_more_other': 'e mais {n}',
  }, 'pt-BR');
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.equal(bar.node.querySelector('#bulk-preview').textContent, 'Vai mudar 1 imagem (1 já tem outra classe)');
  assert.match(bar.notice.textContent, /editada desde então.*e mais 2/s);
  bar.node.remove();
  bar.notice.remove();
});

test('#4531: on the grid of the gallery a change keeps the page and the selection it still shows (refresh, not reload)', async () => {
  const { bar, events } = makeBar(() => [200, { changed: 1 }], (list) => ({ refresh: () => list.push('refresh') }));
  await choose(bar.node, 'cat');
  bar.node.querySelector('#bulk-apply').click();
  await flush();
  assert.deepEqual(events, ['refresh', 'changed']);
});
