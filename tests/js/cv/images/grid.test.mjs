import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { MAX_DOTS, imageGrid, neighbour, keepThumb, loadedThumbs } = await import('../../../../src/activelabel/web/static/js/cv/images/grid.js');
const { openLightbox } = await import('../../../../src/activelabel/web/static/js/cv/images/lightbox.js');

setMessages({ 'grid.range': '{from}–{to} of {total}', 'grid.empty': 'No images', 'tag.dark': 'Dark', 'issue.dark': 'Dark', 'grid.finding_one': 'Finding: {names}', 'grid.finding_other': 'Findings: {names}', 'lightbox.prev': 'Previous', 'lightbox.next': 'Next',
  'uniq.value': 'Uniqueness {value}', 'lightbox.uniqueness': 'Uniqueness', 'lightbox.uniqueness_help': '0 is almost the same as another image.', 'grid.value_edit': 'Edit {target}', 'gal.labels_n_one': '{n} annotation', 'gal.labels_n_other': '{n} annotations', 'grid.value_invalid': '{target} needs a number.', 'gal.more_classes': '+{n}' }, 'en');

const images = (n) => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, name: `img${i}.png`, issues: i === 0 ? ['dark'] : [] }));

/** Calls fn with the API answering image pages of `total` images; returns the URLs asked. */
async function withImages(total, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const q = new URL(url, 'http://localhost').searchParams;
    if (q.get('ids_only') === 'true') return { ok: true, status: 200, text: async () => JSON.stringify({ total, ids: images(total).map((i) => i.id) }) };
    const offset = Number(q.get('offset'));
    const items = images(total).slice(offset, offset + Number(q.get('limit')));
    return { ok: true, status: 200, text: async () => JSON.stringify({ total, items }) };
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return asked;
}

test('the grid asks for one page with the filter and draws a card per image', async () => {
  let grid;
  const asked = await withImages(3, async () => {
    grid = imageGrid({ projectId: 7, query: () => ({ status: 'active', issue: 'dark', task: 2 }) });
    await grid.reload();
  });
  const url = new URL(asked[0], 'http://localhost');
  assert.equal(url.pathname, '/api/projects/7/images');
  assert.deepEqual(Object.fromEntries(url.searchParams), { status: 'active', offset: '0', limit: '60', issue: 'dark', task: '2' });
  assert.equal(grid.node.querySelectorAll('.thumb').length, 3);
  assert.equal(grid.node.querySelector('.grid-info').textContent, '1–3 of 3');
  assert.equal(grid.node.querySelector('.thumb .tag-dark').textContent, 'Dark');
  assert.equal(grid.node.querySelector('.pager-pages'), null);  // one page: no page buttons
  const name = grid.node.querySelector('.thumb-name');
  assert.equal(name.textContent, 'img0.png');
  assert.equal(name.querySelector('.thumb-name-tail').textContent, 'img0.png', '#4592: a name without a separator is one line, cut at its start');
  assert.equal(name.dataset.tip, 'img0.png', '#3856: a name cut short shows whole in the tip of the card, which takes no extra stop');
  assert.equal(name.hasAttribute('tabindex'), false);
  assert.ok(name.closest('.thumb').classList.contains('tip-row'));
});

test('a selectable grid keeps the selected ids, and allIds asks for every id of the filter at once (#855)', async () => {
  let grid;
  let seen = null;
  const asked = await withImages(250, async () => {
    grid = imageGrid({ projectId: 1, query: () => ({}), selectable: true, onSelect: (s) => { seen = [...s]; } });
    await grid.reload();
    const box = grid.node.querySelector('.thumb input[type="checkbox"]');
    box.checked = true;
    box.dispatchEvent(new window.Event('change'));
    assert.deepEqual(seen, ['i0']);
    assert.ok(grid.node.querySelector('.thumb.is-selected'));
    assert.ok(grid.node.querySelector('.pager-pages'));
    assert.equal((await grid.allIds()).length, 250);
  });
  assert.equal(asked.filter((u) => u.includes('ids_only=true')).length, 1);   // one request, not one per page
  grid.setSelected(['i1']);
  assert.deepEqual(seen, ['i1']);
  grid.setSelected(['i0', 'i1', 'i2']);
  const box = [...grid.node.querySelectorAll('.thumb')].find((li) => li.dataset.id === 'i1').querySelector('input[type="checkbox"]');
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.deepEqual(seen, ['i0', 'i2']);   // one image left out of "all" stays out
});

test('#863: the arrow keys go one card, one row, or to the first and last card', () => {
  assert.equal(neighbour(0, 'ArrowRight', 10, 4), 1);
  assert.equal(neighbour(0, 'ArrowLeft', 10, 4), null);
  assert.equal(neighbour(1, 'ArrowDown', 10, 4), 5);
  assert.equal(neighbour(7, 'ArrowDown', 10, 4), null);   // no card below on the last row
  assert.equal(neighbour(5, 'ArrowUp', 10, 4), 1);
  assert.equal(neighbour(5, 'Home', 10, 4), 0);
  assert.equal(neighbour(5, 'End', 10, 4), 9);
  assert.equal(neighbour(9, 'End', 10, 4), null);
  assert.equal(neighbour(3, 'a', 10, 4), null);
});

test('#863: Shift+click marks the cards from the one marked last; space marks the card in focus', async () => {
  let seen = [];
  await withImages(6, async () => {
    const grid = imageGrid({ projectId: 1, query: () => ({}), selectable: true, onSelect: (s) => { seen = [...s]; } });
    document.body.append(grid.node);
    await grid.reload();
    const boxes = [...grid.node.querySelectorAll('.thumb input[type="checkbox"]')];
    const click = (box, shiftKey) => box.dispatchEvent(new window.MouseEvent('click', { shiftKey, bubbles: true, cancelable: true }));   // checks it and fires change, as a browser does
    click(boxes[1], false);
    click(boxes[4], true);
    assert.deepEqual(seen, ['i1', 'i2', 'i3', 'i4']);
    assert.ok(grid.node.querySelector('.thumb-grid').classList.contains('selecting'));
    click(boxes[2], false);
    assert.deepEqual(seen, ['i1', 'i3', 'i4']);
    const buttons = [...grid.node.querySelectorAll('.thumb-btn')];
    buttons[5].dispatchEvent(new window.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    assert.deepEqual(seen, ['i1', 'i3', 'i4', 'i5']);
    assert.ok(boxes[5].checked);
    buttons[5].focus();
    buttons[5].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    assert.equal(document.activeElement, buttons[4]);
    grid.setSelected([]);
    assert.equal(grid.node.querySelector('.thumb-grid').classList.contains('selecting'), false);
    grid.node.remove();
  });
});

test('#4118: a click on the image selects it, Ctrl adds, Shift takes the range, a double click and Enter open it', async () => {
  let seen = [];
  const opened = [];
  await withImages(6, async () => {
    const grid = imageGrid({ projectId: 1, query: () => ({}), selectable: true, onSelect: (s) => { seen = [...s]; }, onOpen: (items, i) => opened.push(i) });
    document.body.append(grid.node);
    await grid.reload();
    const buttons = [...grid.node.querySelectorAll('.thumb-btn')];
    const click = (i, keys = {}) => buttons[i].dispatchEvent(new window.MouseEvent('click', { detail: 1, bubbles: true, cancelable: true, ...keys }));
    click(1);
    assert.deepEqual(seen, ['i1']);
    assert.ok(grid.node.querySelectorAll('.thumb')[1].classList.contains('is-selected'));
    assert.ok(grid.node.querySelectorAll('.thumb-check input')[1].checked);
    click(3);
    assert.deepEqual(seen, ['i3'], 'a plain click selects that image alone');
    click(3);
    assert.deepEqual(seen, [], 'a second click clears it');
    click(1);
    click(4, { shiftKey: true });
    assert.deepEqual(seen.sort(), ['i1', 'i2', 'i3', 'i4']);
    click(0, { ctrlKey: true });
    click(2, { metaKey: true });
    assert.deepEqual(seen.sort(), ['i0', 'i1', 'i3', 'i4']);
    click(5, { shiftKey: true });
    assert.deepEqual(seen.sort(), ['i2', 'i3', 'i4', 'i5'], 'Shift goes from the card clicked last and replaces the rest');
    click(0, { shiftKey: true, ctrlKey: true });
    assert.deepEqual(seen.sort(), ['i0', 'i1', 'i2', 'i3', 'i4', 'i5'], 'Ctrl+Shift keeps the others');
    assert.deepEqual(opened, [], 'no click opened the lightbox');
    buttons[2].dispatchEvent(new window.MouseEvent('click', { detail: 2, bubbles: true }));
    buttons[2].dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    assert.deepEqual(opened, [2], 'the second click of a double click only opens');
    buttons[4].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    assert.deepEqual(opened, [2, 4]);
    assert.ok(grid.node.querySelector('.thumb-grid').classList.contains('can-select'));
    grid.node.remove();
  });
});

test('#4118: a grid that does not select opens the image with one click', async () => {
  const opened = [];
  await withImages(2, async () => {
    const grid = imageGrid({ projectId: 1, query: () => ({}), onOpen: (items, i) => opened.push(i) });
    await grid.reload();
    grid.node.querySelectorAll('.thumb-btn')[1].click();
    grid.node.querySelectorAll('.thumb-btn')[0].dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    assert.deepEqual(opened, [1]);
    assert.equal(grid.node.querySelector('.thumb-grid').classList.contains('can-select'), false);
  });
});

test('#4122: Go to image opens the page of that position, with the filter as it is, and puts the focus on the image', async () => {
  const asked = await withImages(92, async () => {
    const grid = imageGrid({ projectId: 1, query: () => ({ issue: 'dark' }), jump: true });
    document.body.append(grid.node);
    await grid.reload();
    const form = grid.node.querySelector('.grid-head .grid-jump');
    assert.equal(form.hidden, false);
    assert.equal(form.querySelector('input').max, '92');
    form.querySelector('input').value = '75';
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick(); await tick(); await tick();
    assert.equal(grid.page(), 1);
    assert.equal(document.activeElement.closest('.thumb').dataset.id, 'i74');
    await grid.goTo(3);
    assert.equal(grid.page(), 0);
    assert.equal(document.activeElement.closest('.thumb').dataset.id, 'i3');
    grid.node.remove();
  });
  const second = new URL(asked[1], 'http://localhost').searchParams;
  assert.equal(second.get('offset'), '60');
  assert.equal(second.get('issue'), 'dark', 'the filter stays');
  const plain = imageGrid({ projectId: 1, query: () => ({}) });
  assert.equal(plain.node.querySelector('.grid-jump'), null, 'only a grid that asks has the field');
});

test('#3569: Ctrl+A marks every image of the filter, on every page, and Esc clears the selection', async () => {
  let seen = [];
  await withImages(70, async () => {
    const grid = imageGrid({ projectId: 1, query: () => ({}), selectable: true, onSelect: (s) => { seen = [...s]; } });
    document.body.append(grid.node);
    await grid.reload();
    const button = grid.node.querySelector('.thumb-btn');
    button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }));
    await tick();
    assert.equal(seen.length, 70, 'the images of the other pages too');
    button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.deepEqual(seen, []);
    grid.node.remove();
  });
});

test('#1957: a card of an image with many classes shows the first dots and "+N", in one line', async () => {
  const real = globalThis.fetch;
  const names = Array.from({ length: MAX_DOTS + 5 }, (_, i) => `c${i}`);
  const items = [{ id: 'a', name: 'a.png', issues: [], labels: 160, classes: names }, { id: 'b', name: 'b.png', issues: [], labels: 2, classes: names.slice(0, MAX_DOTS) }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 2, items }) });
  try {
    const grid = imageGrid({ projectId: 1, query: () => ({}), classes: () => names });
    await grid.reload();
    const [crowded, full] = [...grid.node.querySelectorAll('.thumb')];
    assert.equal(crowded.querySelectorAll('.gf-dot').length, MAX_DOTS);
    const more = crowded.querySelector('.thumb-more');
    assert.equal(more.textContent, '+5');
    assert.equal(more.getAttribute('title'), names.slice(MAX_DOTS).join(', '));
    assert.equal(crowded.querySelector('.sr-only').textContent, names.join(', '));   // a screen reader hears every class
    assert.equal(full.querySelectorAll('.gf-dot').length, MAX_DOTS);
    assert.equal(full.querySelector('.thumb-more'), null);
  } finally { globalThis.fetch = real; }
});

test('#863: given the classes, a card shows its labels, a dot per class and a flag for a curation issue', async () => {
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: ['dark'], labels: 3 }, { id: 'b', name: 'b.png', issues: [], labels: 1, classes: ['dog'] }, { id: 'c', name: 'c.png', issues: [], labels: 0 }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 3, items }) });
  try {
    const grid = imageGrid({ projectId: 1, query: () => ({}), classes: () => ['cat', 'dog'] });
    await grid.reload();
    const cards = [...grid.node.querySelectorAll('.thumb')];
    assert.deepEqual(cards.map((li) => (li.querySelector('.thumb-count') || {}).textContent || null), ['3 annotations', '1 annotation', null]);
    assert.ok(cards[0].querySelector('.thumb-btn .thumb-flag'));
    assert.equal(cards[0].querySelector('.thumb-tags'), null);   // #1335: one icon, never a row of chips
    assert.match(cards[0].querySelector('.thumb-flag .sr-only').textContent, /dark/i);   // read by a screen reader
    assert.equal(cards[0].querySelector('.thumb-flag').getAttribute('title'), cards[0].querySelector('.thumb-flag .sr-only').textContent);
    assert.ok(!grid.node.querySelector('.thumb-grid').classList.contains('finding-filtered'));
    assert.equal(cards[1].querySelector('.thumb-flag'), null);
    assert.equal(cards[1].querySelector('.gf-dot').getAttribute('style'), 'background: var(--cat-2);');
    const plain = imageGrid({ projectId: 1, query: () => ({}) });
    await plain.reload();
    assert.equal(plain.node.querySelector('.thumb-info, .thumb-flag'), null);   // other grids stay as they were
  } finally { globalThis.fetch = real; }
});

test('#855: the ids of a filter that changed while they were on their way are dropped', async () => {
  const real = globalThis.fetch;
  let answer;
  let issue = 'dark';
  const pending = [];
  globalThis.fetch = (url) => {
    const q = new URL(url, 'http://localhost').searchParams;
    const body = q.get('ids_only') === 'true' ? { total: 2, ids: ['i0', 'i1'] } : { total: 1, items: images(1) };
    if (q.get('ids_only') !== 'true') return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    return new Promise((resolve) => { answer = () => resolve({ ok: true, status: 200, text: async () => JSON.stringify(body) }); pending.push(q.get('issue')); });
  };
  try {
    const grid = imageGrid({ projectId: 1, query: () => ({ issue }), selectable: true });
    await grid.reload();
    const all = grid.allIds();
    assert.deepEqual(pending, ['dark']);
    issue = 'blurry';
    await grid.reload();   // the filter changes before the ids come back
    answer();
    assert.equal(await all, null);
    const again = grid.allIds();
    answer();
    assert.deepEqual(await again, ['i0', 'i1']);
    assert.deepEqual(pending, ['dark', 'blurry']);
  } finally {
    globalThis.fetch = real;
  }
});

test('#667: the sort, the uniqueness filter and the group go to the server, in every page and in allIds', async () => {
  let grid;
  const asked = await withImages(3, async () => {
    grid = imageGrid({ projectId: 7, query: () => ({ status: 'active', sort: 'uniqueness_asc', uniqueBelow: 0.3, group: -1 }) });
    await grid.reload();
    await grid.allIds();
  });
  for (const url of asked) {
    const q = new URL(url, 'http://localhost').searchParams;
    assert.equal(q.get('sort'), 'uniqueness_asc');
    assert.equal(q.get('unique_below'), '0.3');
    assert.equal(q.get('group'), '-1');
  }
  const none = await withImages(1, async () => { await imageGrid({ projectId: 7, query: () => ({ uniqueBelow: 0, group: 0 }) }).reload(); });
  const q = new URL(none[0], 'http://localhost').searchParams;
  assert.equal(q.get('unique_below'), '0');   // zero is a value, not "no filter"
  assert.equal(q.get('group'), '0');
  assert.equal(q.has('sort'), false);
});

test('#863: the side filters and the facets go to the server, and the facets reach onLoad', async () => {
  let seen = null;
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items: images(1), facets: { annotated: { yes: 1, no: 0 } } }) };
  };
  try {
    const query = () => ({ annotated: 'no', classes: ['car', 'bus'], size: ['tiny'], objectsMin: 0, objectsMax: 0, facets: true });
    await imageGrid({ projectId: 7, query, onLoad: (total, facets) => { seen = { total, facets }; } }).reload();
  } finally {
    globalThis.fetch = real;
  }
  const q = new URL(asked[0], 'http://localhost').searchParams;
  assert.deepEqual([q.get('annotated'), q.get('classes'), q.get('size'), q.get('objects_min'), q.get('objects_max'), q.get('facets')],
    ['no', 'car,bus', 'tiny', '0', '0', 'true']);   // zero objects is a value, not "no filter"
  assert.deepEqual(seen, { total: 1, facets: { annotated: { yes: 1, no: 0 } } });
  const plain = await withImages(1, async () => { await imageGrid({ projectId: 7, query: () => ({ classes: [], size: [] }) }).reload(); });
  const none = new URL(plain[0], 'http://localhost').searchParams;
  assert.deepEqual(['annotated', 'classes', 'size', 'objects_min', 'objects_max', 'facets'].filter((k) => none.has(k)), []);
});

test('#863: decorate gets each card with its image once the card is in the grid', async () => {
  const seen = [];
  await withImages(3, async () => {
    await imageGrid({ projectId: 7, query: () => ({}), decorate: (li, img) => seen.push([li.isConnected || li.parentNode !== null, li.dataset.id, img.id]) }).reload();
  });
  assert.deepEqual(seen, [[true, 'i0', 'i0'], [true, 'i1', 'i1'], [true, 'i2', 'i2']]);
});

test('#667: the value shows on the card only when the grid is sorted or filtered by it, and always in the lightbox', async () => {
  const scored = async (query) => {
    let grid;
    const real = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items: [{ id: 'a', name: 'a.png', issues: [], uniqueness: 0.5 }] }) });
    try { grid = imageGrid({ projectId: 1, query }); await grid.reload(); } finally { globalThis.fetch = real; }
    return grid.node;
  };
  assert.match((await scored(() => ({ sort: 'uniqueness_desc' }))).querySelector('.thumb-uniq').textContent, /Uniqueness 0\.50/);
  assert.ok((await scored(() => ({ uniqueBelow: 0.9 }))).querySelector('.thumb-uniq'));
  assert.equal((await scored(() => ({}))).querySelector('.thumb-uniq'), null);
  assert.equal((await scored(() => ({ sort: 'name' }))).querySelector('.thumb-uniq'), null);   // another order is not about it (#863)

  openLightbox(1, [{ id: 'a', name: 'a.png', issues: [], uniqueness: 0.5 }, { id: 'b', name: 'b.png', issues: [] }], 0);
  const box = document.querySelector('dialog.lightbox');
  assert.match(box.textContent, /Uniqueness0\.50.*almost the same/);
  box.querySelector('[data-nav="next"]').click();
  assert.doesNotMatch(box.textContent, /Uniqueness/);   // an image without a score shows no value
  box.close();
});


test('a regression card shows one value per target; click, type and Enter saves it, Escape does not (#619)', async () => {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      calls.push([url, body.values, body.revision]);
      return { ok: true, status: 200, text: async () => JSON.stringify({ image_id: 'i0', values: { age: 40.5 }, revision: 'r2' }) };
    }
    const item = { id: 'i0', name: 'a.png', issues: [], values: { age: 31 }, revision: 'r1' };
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items: [item] }) };
  };
  try {
    const grid = imageGrid({ projectId: 5, query: () => ({}), targets: () => ['age', 'height'] });
    await grid.reload();
    const cells = grid.node.querySelectorAll('.value-cell');
    assert.deepEqual([...cells].map((c) => c.textContent.trim()), ['age 31', 'grid.value_enter']);
    cells[0].querySelector('button').click();
    const field = cells[0].querySelector('input');
    assert.equal(field.value, '31');
    field.value = '40.5';
    field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    await tick();
    assert.deepEqual(calls, [['/api/projects/5/images/i0/values', { age: 40.5 }, 'r1']]);   // the revision the card was read at (#2643)
    assert.equal(cells[0].textContent.trim(), 'age 40.5');
    cells[0].querySelector('button').click();
    cells[0].querySelector('input').value = '99';
    cells[0].querySelector('input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
    await tick();
    assert.equal(calls.length, 1, 'Escape sends nothing');
    assert.equal(cells[0].textContent.trim(), 'age 40.5');
  } finally {
    globalThis.fetch = real;
  }
});

test('#712: a suggested value shows its model and is accepted, rejected or edited from its cell', async () => {
  setMessages({ 'grid.value_suggested': '{target} suggested by {model}', 'grid.value_accept': 'Accept {target}', 'grid.value_reject': 'Reject {target}', 'gal.values_n_one': '{n} value', 'gal.values_n_other': '{n} values', 'gal.labels_n_one': '{n} label', 'gal.labels_n_other': '{n} labels', 'gal.suggestions_n_one': '{n} suggestion', 'gal.suggestions_n_other': '{n} suggestions' }, 'en');
  const calls = [];
  let saved = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/images/i0/labels')) return { ok: true, status: 200, text: async () => JSON.stringify({ labels: [], revision: 'r9' }) };   // read again after an accept
    if (init && init.method && init.method !== 'GET') {
      calls.push([init.method, url, JSON.parse(init.body)]);
      const reply = init.method === 'PUT' ? { values: { height: 1.9 }, suggested: {}, revision: 'r10' } : { images: 1, labels: 1, skipped: [], backup: 'b' };
      return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
    }
    const suggested = { age: { value: 41.5, model: 'm3' }, height: { value: 1.8, model: 'm3' }, weight: { value: 70, model: 'm3' } };
    const item = { id: 'i0', name: 'a.png', issues: [], values: {}, suggested, suggestions: 3 };
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items: [item] }) };
  };
  try {
    const grid = imageGrid({ projectId: 5, query: () => ({}), classes: () => [], targets: () => ['age', 'height', 'weight'], onValue: () => { saved += 1; } });
    await grid.reload();
    const cells = [...grid.node.querySelectorAll('.value-cell')];
    assert.ok(cells.every((c) => c.classList.contains('is-suggested')));
    assert.equal(cells[0].querySelector('.value-btn').textContent, 'age 41.5m3');
    assert.equal(cells[0].querySelector('.value-btn').title, 'age suggested by m3');
    cells[0].querySelector('[data-act="accept"]').click();
    await tick(); await tick();
    assert.equal(cells[0].classList.contains('is-suggested'), false);
    assert.equal(cells[0].textContent.trim(), 'age 41.5');
    const info = () => grid.node.querySelector('.thumb-info').textContent;
    assert.equal(info(), '1 value2 suggestions', 'the card counts what was accepted and what still waits (#1811), as values, not annotations (#3424)');
    cells[2].querySelector('[data-act="reject"]').click();
    await tick(); await tick();
    assert.equal(cells[2].textContent.trim(), 'grid.value_enter');   // an empty value reads as a field to fill in (#3573)
    assert.ok(cells[2].querySelector('.value-btn.is-empty'));
    assert.equal(info(), '1 value1 suggestion');
    cells[1].querySelector('.value-btn').click();
    cells[1].querySelector('input').dispatchEvent(new window.FocusEvent('blur'));
    await tick();
    assert.ok(cells[1].classList.contains('is-suggested'), 'leaving it unchanged keeps the suggestion');
    cells[1].querySelector('.value-btn').click();
    const field = cells[1].querySelector('input');
    assert.equal(field.value, '1.8');   // the suggestion is edited from its value
    field.value = '1.9';
    field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
    await tick(); await tick();
    assert.equal(cells[1].textContent.trim(), 'height 1.9');
    assert.deepEqual(calls, [
      ['POST', '/api/projects/5/preannotations/accept', { images: ['i0'], classes: ['age'] }],
      ['POST', '/api/projects/5/preannotations/reject', { images: ['i0'], classes: ['weight'] }],
      ['PUT', '/api/projects/5/images/i0/values', { values: { height: 1.9 }, revision: 'r9' }],
    ]);
    assert.equal(saved, 3);
  } finally {
    globalThis.fetch = real;
  }
});

test('#3137: the facets are read again without drawing the page, and only when the query asks for them', async () => {
  const urls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: 5, items: images(1), facets: { annotated: { yes: 3, no: 2 } } }) };
  };
  try {
    const plain = imageGrid({ projectId: 7, query: () => ({}) });
    assert.equal(await plain.facets(), null);
    assert.deepEqual(urls, [], 'no request without facets in the query');
    const grid = imageGrid({ projectId: 7, query: () => ({ facets: true }) });
    assert.deepEqual(await grid.facets(), { annotated: { yes: 3, no: 2 } });
    const q = new URLSearchParams(urls[0].split('?')[1]);
    assert.deepEqual([q.get('offset'), q.get('limit'), q.get('facets')], ['0', '1', 'true']);
    assert.equal(grid.node.querySelectorAll('li').length, 0, 'the cards are not drawn');
  } finally {
    globalThis.fetch = real;
  }
});

test('an image of a project without targets has no value cells', async () => {
  await withImages(1, async () => {
    const grid = imageGrid({ projectId: 1, query: () => ({}) });
    await grid.reload();
    assert.equal(grid.node.querySelectorAll('.value-cell').length, 0);
  });
});

test('#613: the grid asks for the images similar to one, and the lightbox offers "Show similar"', async () => {
  let grid;
  const asked = await withImages(3, async () => {
    grid = imageGrid({ projectId: 7, query: () => ({ status: 'active', similar: 'i0' }) });
    await grid.reload();
  });
  assert.equal(new URL(asked[0], 'http://localhost').searchParams.get('similar_to'), 'i0');
  setMessages({ 'lightbox.similar': 'Show similar', 'lightbox.distance': 'Difference: {d}%' }, 'en');
  const items = images(2);
  items[1].distance = 0.123;
  openLightbox(3, items, 0);
  const box = document.querySelector('dialog.lightbox');
  assert.equal(box.querySelector('[data-action="similar"]'), null);  // no map: nothing offered
  box.close();
  const chosen = [];
  openLightbox(3, items, 1, { similar: (img) => chosen.push(img.id) });
  assert.match(box.textContent, /12/);  // the difference to the chosen image, in percent
  box.querySelector('[data-action="similar"]').click();
  assert.deepEqual(chosen, ['i1']);
  assert.equal(box.hasAttribute('open'), false);
});

test('#624: a text search and a zero-shot class go to the server, and the suggestion shows on the card and in the lightbox', async () => {
  setMessages({ 'ts.card': 'Suggested: {label} {confidence}', 'ts.card_help': 'Not an annotation.', 'lightbox.zero_shot': 'Zero-shot suggestion', 'lightbox.zero_shot_help': 'not an annotation' }, 'en');
  const asked = await withImages(2, async () => {
    await imageGrid({ projectId: 7, query: () => ({ status: 'active', textQuery: 'a dog', textCount: 24 }) }).reload();
    await imageGrid({ projectId: 7, query: () => ({ status: 'active', zeroShot: 'cat' }) }).reload();
  });
  const [search, classes] = asked.map((url) => new URL(url, 'http://localhost').searchParams);
  assert.equal(search.get('text_query'), 'a dog');
  assert.equal(search.get('text_count'), '24');
  assert.equal(classes.get('zero_shot'), 'cat');
  assert.equal(classes.has('text_query'), false);
  const suggested = async (query) => {
    let grid;
    const real = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items: [{ id: 'a', name: 'a.png', issues: [], zero_shot: { label: 'cat', confidence: 0.874 } }] }) });
    try { grid = imageGrid({ projectId: 1, query }); await grid.reload(); } finally { globalThis.fetch = real; }
    return grid.node;
  };
  assert.match((await suggested(() => ({ zeroShot: 'cat' }))).querySelector('.thumb-uniq').textContent, /Suggested: cat 87%/);
  assert.match((await suggested(() => ({ zeroShotDiverges: true }))).querySelector('.thumb-uniq').textContent, /Suggested: cat 87%/);   // #1741
  assert.equal((await suggested(() => ({}))).querySelector('.thumb-uniq'), null);   // only while the grid shows a class
  openLightbox(1, [{ id: 'a', name: 'a.png', issues: [], zero_shot: { label: 'cat', confidence: 0.874 } }], 0);
  const box = document.querySelector('dialog.lightbox');
  assert.match(box.textContent, /Zero-shot suggestion/);
  assert.match(box.textContent, /cat 87%/);
  box.close();
  box.remove();
});

test('#851: the lightbox goes on past the page in both ways, and the grid follows it when it closes', async () => {
  document.querySelectorAll('dialog.lightbox').forEach((old) => old.remove());   // the one of the tests above: the window makes itself again
  setMessages({ 'lightbox.position': '{n} of {total}', 'grid.range': '{from}–{to} of {total}', 'lightbox.prev': 'Previous', 'lightbox.next': 'Next' }, 'en');
  let grid;
  let box;
  const where = () => box.querySelector('.lb-position').textContent;
  const asked = await withImages(130, async () => {
    grid = imageGrid({ projectId: 7, query: () => ({ status: 'active', issue: 'dark' }), onOpen: (items, i, at) => openLightbox(7, items, i, at) });
    document.body.appendChild(grid.node);
    await grid.reload();
    grid.node.querySelectorAll('.thumb-btn')[59].click();
    box = document.querySelector('dialog.lightbox');
    assert.equal(where(), '60 of 130');
    assert.equal(box.querySelector('[data-nav="next"]').disabled, false);
    box.querySelector('[data-nav="next"]').click();                       // the 60th of page 1: the 61st opens
    await tick(); await tick();
    assert.equal(where(), '61 of 130');
    assert.equal(box.querySelector('h2').textContent, 'img60.png');
    box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft' }));   // back to the 60th
    await tick(); await tick();
    assert.equal(box.querySelector('h2').textContent, 'img59.png');
    assert.equal(where(), '60 of 130');
    for (let k = 0; k < 71; k += 1) { box.querySelector('[data-nav="next"]').click(); await tick(); await tick(); }   // to the last
    assert.equal(where(), '130 of 130');
    assert.equal(box.querySelector('[data-nav="next"]').disabled, true);    // only the last image of the filter
    box.dispatchEvent(new window.Event('close'));
    await tick(); await tick(); await tick();
  });
  assert.ok(asked.some((u) => new URL(u, 'http://localhost').searchParams.get('offset') === '60'));
  const pages = asked.filter((u) => new URL(u, 'http://localhost').pathname === '/api/projects/7/images');   // the lightbox also reads labels
  assert.ok(pages.every((u) => new URL(u, 'http://localhost').searchParams.get('issue') === 'dark'));   // the filter of the grid
  assert.equal(grid.node.querySelector('.grid-info').textContent, '121–130 of 130');   // the grid is on the page of image 130
  assert.equal(document.activeElement.closest('.thumb').dataset.id, 'i129');
  document.activeElement.closest('.thumb').remove();
});

/* ---- paging, the filter on the wire, a failed read and the checkboxes (#853) ---- */

window.HTMLElement.prototype.scrollIntoView = window.HTMLElement.prototype.scrollIntoView || function scrollIntoView() {};
const offsetsOf = (asked) => asked.map((u) => Number(new URL(u, 'http://localhost').searchParams.get('offset')));
const pagerButton = (grid, label) => [...grid.node.querySelectorAll('.pager-pages button')].find((b) => b.textContent === label);

test('#853: with more images than a page the pager goes to the next and the previous page, and Previous is off on the first', async () => {
  localStorage.clear();
  let grid;
  const asked = await withImages(130, async () => {
    grid = imageGrid({ projectId: 3, query: () => ({}) });
    await grid.reload();
    assert.equal(pagerButton(grid, '‹').disabled, true);
    assert.equal(grid.node.querySelector('.grid-pager .pager-range').textContent, '1–60 of 130', '#3688: the shared pager says the range');
    assert.equal(grid.node.querySelector('.pager-pages [aria-current="page"]').textContent, '1');
    pagerButton(grid, '›').click();
    await tick(); await tick();
    assert.equal(grid.node.querySelector('.grid-info').textContent, '61–120 of 130');
    assert.equal(grid.node.querySelector('.pager-pages [aria-current="page"]').textContent, '2');
    pagerButton(grid, '3').click();
    await tick(); await tick();
    assert.equal(pagerButton(grid, '›').disabled, true, 'the last page has no next');
    pagerButton(grid, '‹').click();
    await tick(); await tick();
    assert.equal(grid.node.querySelector('.grid-info').textContent, '61–120 of 130');
  });
  assert.deepEqual(offsetsOf(asked), [0, 60, 120, 60]);
});

test('#853: the number of images per page is remembered in this browser and starts the grid from the first page', async () => {
  localStorage.clear();
  let grid;
  const asked = await withImages(130, async () => {
    grid = imageGrid({ projectId: 3, query: () => ({}) });
    await grid.reload();
    pagerButton(grid, '2').click();
    await tick(); await tick();
    const select = grid.node.querySelector('.pager-size select');
    select.value = '120';
    select.dispatchEvent(new window.Event('change'));
    await tick(); await tick();
    assert.equal(localStorage.getItem('al-page-size'), '120');
    assert.equal(grid.node.querySelector('.grid-info').textContent, '1–120 of 130');
  });
  const last = new URL(asked.at(-1), 'http://localhost').searchParams;
  assert.deepEqual([last.get('offset'), last.get('limit')], ['0', '120']);
  const again = imageGrid({ projectId: 3, query: () => ({}) });   // a new grid starts with the remembered size
  await withImages(130, () => again.reload());
  assert.equal(again.node.querySelector('.pager-size select').value, '120');
  localStorage.clear();
});

test('#853: an empty filter says so, with the text the page gives', async () => {
  setMessages({ 'grid.empty': 'No images' }, 'en');
  await withImages(0, async () => {
    const plain = imageGrid({ projectId: 1, query: () => ({}) });
    await plain.reload();
    assert.equal(plain.node.querySelector('.grid-info').textContent, 'No images');
    const custom = imageGrid({ projectId: 1, query: () => ({ emptyText: 'Nothing excluded' }) });
    await custom.reload();
    assert.equal(custom.node.querySelector('.grid-info').textContent, 'Nothing excluded');
  });
});

test('#853: every filter of the page goes to the server in its own parameter', async () => {
  const asked = await withImages(1, async () => {
    const grid = imageGrid({ projectId: 3, query: () => ({
      dataset: { n: 2, part: 'val' }, annotated: 'yes', classes: ['cat', 'dog'], size: ['small', 'large'], objectsMin: 1, objectsMax: 5,
      textQuery: 'red car', textCount: 20, zeroShot: 'cat', zeroShotDiverges: true, group: 3, uniqueBelow: 0.3, sort: 'uniqueness_asc', similar: 'i4', job: 2, facets: true, partsOf: 2,
    }) });
    await grid.reload();
  });
  const q = Object.fromEntries(new URL(asked[0], 'http://localhost').searchParams);
  assert.deepEqual(q, {
    status: 'active', offset: '0', limit: '60', dataset: '2', part: 'val', annotated: 'yes', classes: 'cat,dog', size: 'small,large', objects_min: '1', objects_max: '5',
    text_query: 'red car', text_count: '20', zero_shot: 'cat', zero_shot_diverges: 'true', group: '3', unique_below: '0.3', sort: 'uniqueness_asc', similar_to: 'i4', job: '2', facets: 'true', parts_of: '2',
  });
  const fold = await withImages(1, async () => { await imageGrid({ projectId: 3, query: () => ({ dataset: { n: 2, fold: 1, part: 'train' } }) }).reload(); });
  const f = new URL(fold[0], 'http://localhost').searchParams;
  assert.deepEqual([f.get('fold'), f.get('part')], ['1', null], 'a fold wins over a part');
});

test('#853: a failed read says why and keeps what the grid showed; a read that is overtaken is dropped', async () => {
  if (!document.getElementById('toasts')) document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
  const real = globalThis.fetch;
  let mode = 'ok';
  globalThis.fetch = async () => {
    if (mode === 'fail') return { ok: false, status: 500, text: async () => JSON.stringify({ code: 'x', detail: 'down', params: {} }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: 2, items: images(2) }) };
  };
  try {
    const grid = imageGrid({ projectId: 3, query: () => ({}) });
    await grid.reload();
    assert.equal(grid.node.querySelectorAll('.thumb').length, 2);
    mode = 'fail';
    const before = document.getElementById('toasts').children.length;
    await grid.reload();
    assert.equal(document.getElementById('toasts').children.length, before + 1);
    assert.equal(grid.node.querySelectorAll('.thumb').length, 2, 'the cards stay');
  } finally { globalThis.fetch = real; }
});

test('#853: a checkbox marks its card, tells the page and shows the selection mode; reload with a reset clears it', async () => {
  const seen = [];
  await withImages(3, async () => {
    const grid = imageGrid({ projectId: 3, query: () => ({}), selectable: true, onSelect: (ids) => seen.push([...ids]) });
    await grid.reload();
    const boxes = [...grid.node.querySelectorAll('.thumb-check input')];
    boxes[1].checked = true;
    boxes[1].dispatchEvent(new window.Event('change'));
    assert.deepEqual(seen.at(-1), ['i1']);
    assert.ok(grid.node.querySelectorAll('.thumb')[1].classList.contains('is-selected'));
    assert.ok(grid.node.querySelector('.thumb-list, ul').classList.contains('selecting'));
    boxes[1].checked = false;
    boxes[1].dispatchEvent(new window.Event('change'));
    assert.deepEqual(seen.at(-1), []);
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new window.Event('change'));
    grid.setSelected([]);
    assert.deepEqual([...grid.selected], []);
  });
});

test('#1806: a card counts the suggestions apart from the annotations', async () => {
  setMessages({ 'grid.range': '{from}–{to} of {total}', 'gal.labels_n_one': '{n} annotation', 'gal.labels_n_other': '{n} annotations', 'gal.suggestions_n_one': '{n} suggestion', 'gal.suggestions_n_other': '{n} suggestions' }, 'en');
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: [], labels: 1, suggestions: 97, classes: ['dog'] }, { id: 'b', name: 'b.png', issues: [], labels: 0, suggestions: 1 }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 2, items }) });
  try {
    const grid = imageGrid({ projectId: 1, query: () => ({}), classes: () => ['cat', 'dog'] });
    await grid.reload();
    const counts = [...grid.node.querySelectorAll('.thumb')].map((li) => [...li.querySelectorAll('.thumb-count')].map((n) => n.textContent));
    assert.deepEqual(counts, [['1 annotation', '97 suggestions'], ['1 suggestion']]);
    assert.ok(grid.node.querySelector('.thumb-count.is-suggested'));
    grid.node.remove();
  } finally {
    globalThis.fetch = real;
  }
});

test('#1685: in a classification project (one class per image) a card shows its class and no count of labels', async () => {
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: [], labels: 1, classes: ['dog'] }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items }) });
  try {
    const grid = imageGrid({ projectId: 1, query: () => ({}), classes: () => ['cat', 'dog'], single: () => true });
    await grid.reload();
    const card = grid.node.querySelector('.thumb');
    assert.equal(card.querySelector('.thumb-count'), null);
    assert.ok(card.querySelector('.gf-dot'));
  } finally { globalThis.fetch = real; }
});

test('#1870: reload(page) opens the page an address names, page() says where the grid is, and a page past the end shows the last', async () => {
  localStorage.clear();
  let grid;
  const asked = await withImages(130, async () => {
    grid = imageGrid({ projectId: 3, query: () => ({}) });
    await grid.reload(1);
    assert.equal(grid.page(), 1);
    assert.equal(grid.node.querySelector('.grid-info').textContent, '61–120 of 130');
    await grid.reload();
    assert.equal(grid.page(), 0, 'a plain reload goes back to the first page');
    await grid.reload(9);
    assert.equal(grid.page(), 2);
  });
  assert.deepEqual(offsetsOf(asked), [60, 0, 540, 120]);
});

test('#2292: an informative check every image has is said once over the grid, not on each card', async () => {
  setMessages({ 'grid.range': '{from}–{to} of {total}', 'grid.everywhere': 'every image: {names}', 'cur.chip_info': '{name} (info)', 'issue.small': 'Small', 'tag.small': 'Small', 'tag.blurry': 'Blurry' }, 'en');
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: ['small', 'blurry'] }, { id: 'b', name: 'b.png', issues: ['small'] }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 2, items }) });
  try {
    const grid = imageGrid({ projectId: 1, query: () => ({}), quiet: () => ['small'] });
    await grid.reload();
    const cards = [...grid.node.querySelectorAll('.thumb')];
    assert.deepEqual(cards.map((li) => (li.querySelector('.thumb-tags') || {}).textContent || null), ['Blurry', null]);
    assert.match(grid.node.textContent, /1–2 of 2 · every image: Small \(info\)/);
    const named = imageGrid({ projectId: 1, query: () => ({ label: 'Blurry' }), quiet: () => ['small'] });
    await named.reload();
    assert.match(named.node.textContent, /1–2 of 2 · Blurry · every image: Small \(info\)/, '#3590: the line names the filter');
  } finally { globalThis.fetch = real; }
});

test('#2268: a grid given `cardInfo` shows the class dots and the count on each card, and keeps the issue tags of its page', async () => {
  setMessages({ 'gal.labels_n_one': '{n} annotation', 'gal.labels_n_other': '{n} annotations' }, 'en');
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: ['dark'], labels: 3, classes: ['dog'] }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items }) });
  try {
    const grid = imageGrid({ projectId: 1, query: () => ({}), cardInfo: () => ({ classes: ['cat', 'dog'], class_colors: {} }) });
    await grid.reload();
    const card = grid.node.querySelector('.thumb');
    assert.equal(card.querySelector('.thumb-count').textContent, '3 annotations');
    assert.ok(card.querySelector('.gf-dot'));
    assert.ok(card.querySelector('.thumb-tags .tag-dark'), 'the findings are still tags, as in Curation');
    assert.equal(card.querySelector('.thumb-flag'), null);
  } finally { globalThis.fetch = real; }
});

test('#2636: the state of an image is a badge over its thumbnail, the same on every page that lists images', async () => {
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: [], labels: 1, classes: ['dog'] }, { id: 'b', name: 'b.png', issues: [], labels: 0 }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 2, items }) });
  try {
    for (const grid of [imageGrid({ projectId: 1, query: () => ({}), classes: () => ['cat', 'dog'], single: () => true }),
      imageGrid({ projectId: 1, query: () => ({}), cardInfo: () => ({ classes: ['cat', 'dog'], class_colors: {}, single: true }) })]) {
      await grid.reload();
      const [named, none] = [...grid.node.querySelectorAll('.thumb')];
      assert.ok(named.querySelector('.thumb-btn .thumb-info'), 'the badge sits on the image');
      assert.equal(named.querySelector('.thumb-info .thumb-class').textContent, 'dog');
      assert.equal(named.querySelector('.thumb-info').getAttribute('aria-hidden'), 'true');
      assert.equal(named.querySelector('.thumb-meta .sr-only').textContent, 'dog');   // a screen reader hears it once, outside the button
      assert.ok(none.querySelector('.thumb-btn .thumb-info.is-none'));
      assert.equal(none.querySelector('.thumb-meta .sr-only').textContent, none.querySelector('.thumb-info').textContent);
    }
  } finally { globalThis.fetch = real; }
});

test('an image confirmed without objects says "No objects" on its card, as the Annotated filter counts it', async () => {
  setMessages({ 'gal.objects_0': 'No objects', 'gal.not_annotated': 'Not annotated' }, 'en');
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: [], labels: 0, reviewed: true }, { id: 'b', name: 'b.png', issues: [], labels: 0, reviewed: false }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 2, items }) });
  try {
    const grid = imageGrid({ projectId: 1, query: () => ({}), cardInfo: () => ({ classes: ['cat'], class_colors: {} }) });
    await grid.reload();
    const [empty, fresh] = [...grid.node.querySelectorAll('.thumb')];
    assert.equal(empty.querySelector('.thumb-info').textContent, 'No objects');
    assert.equal(empty.querySelector('.thumb-meta .sr-only').textContent, 'No objects');
    assert.equal(fresh.querySelector('.thumb-info').textContent, 'Not annotated');
  } finally { globalThis.fetch = real; }
});

test('#2939: a card kept as it is in Curation says "Kept" instead of the problems it was kept with', async () => {
  setMessages({ 'grid.range': '{from}–{to} of {total}', 'tag.blurry': 'Blurry', 'tag.dark': 'Dark', 'tag.kept': 'Kept', 'tag.kept.help': 'Kept as it is: {problems}' }, 'en');
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: [], kept: ['blurry'] }, { id: 'b', name: 'b.png', issues: ['dark'], kept: ['blurry'] }, { id: 'c', name: 'c.png', issues: [] }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 3, items }) });
  try {
    const grid = imageGrid({ projectId: 1, query: () => ({}) });
    await grid.reload();
    const cards = [...grid.node.querySelectorAll('.thumb')];
    assert.deepEqual(cards.map((li) => { const box = li.querySelector('.thumb-tags'); return box ? [...box.children].map((c) => c.firstChild.textContent).join('') : null; }), ['Kept', 'DarkKept', null]);
    assert.equal(cards[0].querySelector('.tag-kept').title, 'Kept as it is: Blurry');
  } finally { globalThis.fetch = real; }
});

test('#3424: a regression card counts its values, not annotations', async () => {
  setMessages({ 'gal.values_n_one': '{n} value', 'gal.values_n_other': '{n} values', 'gal.labels_n_one': '{n} annotation', 'gal.labels_n_other': '{n} annotations' }, 'en');
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: [], labels: 2, values: { age: 4, height: 1 } }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items }) });
  try {
    const grid = imageGrid({ projectId: 5, query: () => ({}), classes: () => [], targets: () => ['age', 'height'] });
    await grid.reload();
    assert.equal(grid.node.querySelector('.thumb-count').textContent, '2 values');
  } finally { globalThis.fetch = real; }
});

test('a regression card of a grid given `cardInfo` (Explore, Curation) counts its values too', async () => {
  setMessages({ 'gal.values_n_one': '{n} value', 'gal.values_n_other': '{n} values', 'gal.labels_n_one': '{n} annotation', 'gal.labels_n_other': '{n} annotations' }, 'en');
  const real = globalThis.fetch;
  const items = [{ id: 'a', name: 'a.png', issues: [], labels: 2, values: { age: 4, height: 1 } }];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items }) });
  try {
    const grid = imageGrid({ projectId: 5, query: () => ({}), targets: () => ['age', 'height'], cardInfo: () => ({ classes: [], class_colors: {} }) });
    await grid.reload();
    assert.equal(grid.node.querySelector('.thumb-count').textContent, '2 values');
  } finally { globalThis.fetch = real; }
});

test('#4120: the lightbox closed after a tag changed: the grid reads its page again, keeps the selection and focuses the thumbnail', async () => {
  let where = null;
  await withImages(6, async () => {
    const grid = imageGrid({ projectId: 1, query: () => ({}), selectable: true, onOpen: (items, i, at) => { where = at; } });
    document.body.append(grid.node);
    await grid.reload();
    grid.setSelected(['i1', 'i2']);
    const thumbs = [...grid.node.querySelectorAll('.thumb-btn')];
    thumbs[3].dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true }));
    const before = grid.node.querySelector('.thumb-grid').firstElementChild;
    await where.onClose({ position: 3, id: 'i3' });
    assert.equal(grid.node.querySelector('.thumb-grid').firstElementChild, before, 'nothing changed: the page is not read again');
    await where.onClose({ position: 3, id: 'i3', tagged: true });
    assert.notEqual(grid.node.querySelector('.thumb-grid').firstElementChild, before, 'the thumbnails are drawn again with their tags');
    assert.deepEqual([...grid.selected].sort(), ['i1', 'i2'], 'the selection stays');
    assert.equal(document.activeElement, grid.node.querySelectorAll('.thumb-btn')[3]);
    grid.node.remove();
  });
});

test('#4530, #4533: a list of ids goes in the body of a POST, an empty one as an empty list, so the grid shows no image instead of the whole project', async () => {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, method: init && init.method, body: init && init.body ? JSON.parse(init.body) : null });
    const all = new URL(url, 'http://localhost').searchParams.get('ids_only') === 'true';
    return { ok: true, status: 200, text: async () => JSON.stringify(all ? { total: 0, ids: [] } : { total: 0, items: [] }) };
  };
  try {
    const grid = imageGrid({ projectId: 7, query: () => ({ ids: [] }), selectable: true });
    await grid.reload();
    await grid.allIds();
  } finally { globalThis.fetch = real; }
  assert.equal(sent.length, 2);
  for (const s of sent) {
    assert.ok(s.url.startsWith('/api/projects/7/images/list?') && !s.url.includes('ids='), 'no id in the address');
    assert.equal(s.method, 'POST');
    assert.deepEqual(s.body, { ids: [] });
  }
  const none = await withImages(1, async () => { await imageGrid({ projectId: 7, query: () => ({ ids: null }) }).reload(); });
  assert.equal(new URL(none[0], 'http://localhost').searchParams.has('ids'), false);
});

test('#4531: refresh reads the same page again and keeps only the selected images the filter still has', async () => {
  let grid;
  let total = 150;
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const q = new URL(url, 'http://localhost').searchParams;
    const all = images(total);
    if (q.get('ids_only') === 'true') return { ok: true, status: 200, text: async () => JSON.stringify({ total, ids: all.slice(1).map((i) => i.id) }) };
    const offset = Number(q.get('offset'));
    return { ok: true, status: 200, text: async () => JSON.stringify({ total, items: all.slice(offset, offset + Number(q.get('limit'))) }) };
  };
  try {
    grid = imageGrid({ projectId: 1, query: () => ({}), selectable: true });
    await grid.reload(1);
    grid.setSelected(['i0', 'i70']);
    total = 149;   // i0 left the filter
    asked.length = 0;
    await grid.refresh();
    assert.equal(grid.page(), 1, 'the page stays');
    assert.equal(new URL(asked[0], 'http://localhost').searchParams.get('offset'), '60');
    assert.deepEqual([...grid.selected], ['i70'], 'the image that left the filter leaves the selection');
    asked.length = 0;
    grid.setSelected([]);
    await grid.refresh();
    assert.equal(asked.filter((u) => u.includes('ids_only')).length, 0, 'no selection: the ids are not asked');
  } finally { globalThis.fetch = real; }
});

test('#4598: with a pager the range is shown once, by the pager; the line over the grid only reads it out, and shows the name of the filter', async () => {
  setMessages({ 'grid.range': '{from}–{to} of {total}', 'grid.pages': 'Pages', 'grid.per_page': 'Per page' }, 'en');
  let grid;
  await withImages(70, async () => {
    grid = imageGrid({ projectId: 7, query: () => ({ status: 'active', label: 'Dark' }) });
    await grid.reload();
  });
  const info = grid.node.querySelector('.grid-info');
  assert.equal(info.querySelector('.sr-only').textContent, '1–60 of 70 · ');
  assert.equal(info.textContent, '1–60 of 70 · Dark');
  assert.equal([...info.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(''), 'Dark', 'only the name is on screen');
  assert.equal(grid.node.querySelector('.pager-range').textContent, '1–60 of 70');
  await withImages(3, async () => { await grid.reload(); });
  assert.equal(grid.node.querySelector('.pager'), null, 'one page: no pager');
  assert.equal(info.querySelector('.sr-only'), null, 'so the line shows the range');
  assert.equal(info.textContent, '1–3 of 3 · Dark');
});

test('#4582 #4598: a new page brings the head of the grid under the top bar, and the bar of tools starts from the left', async () => {
  const { readFileSync } = await import('node:fs');
  const gallery = readFileSync(new URL('../../../../src/activelabel/web/static/css/gallery.css', import.meta.url), 'utf8');
  assert.match(gallery, /\.grid-wrap \{ scroll-margin-top: calc\(var\(--topbar-h\) \+ var\(--space-3\)\); \}/);
  const tasks = readFileSync(new URL('../../../../src/activelabel/web/static/css/tasks.css', import.meta.url), 'utf8');
  assert.doesNotMatch(tasks.match(/\.gf-tools \{[^}]*\}/)[0], /margin-left: auto/);
});

test('#4593 #4592: the tags of an image are one chip on the corner of its card, and its name is on two lines, cut in the middle', async () => {
  setMessages({ 'lightbox.tags': 'Tags' }, 'en');
  let grid;
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ total: 2, items: [
    { id: 'a', name: 'carnation/train_00068.jpg', tags: ['night', 'blurry', 'batch 3'] }, { id: 'b', name: 'b.png', tags: [] }] }) });
  try {
    grid = imageGrid({ projectId: 7, query: () => ({ status: 'active' }), selectable: true });
    await grid.reload();
  } finally { globalThis.fetch = real; }
  const [tagged, plain] = grid.node.querySelectorAll('.thumb');
  const chip = tagged.querySelector(':scope > .thumb-user-tags');
  assert.ok(chip, 'on the card, not in the line under the image');
  assert.equal(tagged.querySelector('.thumb-meta .tag-user'), null);
  assert.equal(chip.querySelector('.thumb-user-tags-name').textContent, 'night');
  assert.equal(chip.querySelector('.thumb-user-tags-more').textContent, '+2');
  assert.equal(chip.title, 'Tags: night, blurry, batch 3');
  assert.equal(chip.querySelector('.sr-only').textContent, 'Tags: night, blurry, batch 3');
  assert.equal(plain.querySelector('.thumb-user-tags'), null);
  const name = tagged.querySelector(':scope > .thumb-name');
  assert.deepEqual([name.querySelector('.thumb-name-head').textContent, name.querySelector('.thumb-name-tail').textContent], ['carnation/train_', '00068.jpg']);
  assert.equal(name.dataset.tip, 'carnation/train_00068.jpg');
});

test('#4595: a page read again keeps the thumbnails that had loaded, so the grid does not blink', async () => {
  let grid;
  await withImages(3, async () => {
    grid = imageGrid({ projectId: 7, query: () => ({ status: 'active' }) });
    await grid.reload();
    const [first, second] = grid.node.querySelectorAll('.thumb-btn');
    first.classList.add('is-loaded');   // the first thumbnail arrived, the second not yet
    const before = first.querySelector('img');
    assert.deepEqual([...loadedThumbs(grid.node.querySelector('.thumb-grid')).keys()], ['i0']);
    await grid.refresh();
    const [again, other] = grid.node.querySelectorAll('.thumb-btn');
    assert.notEqual(again, first, 'the card is new');
    assert.equal(again.querySelector('img'), before, 'with the same thumbnail');
    assert.ok(again.classList.contains('is-loaded'), 'and no placeholder');
    assert.notEqual(other.querySelector('img'), second.querySelector('img'));
    assert.equal(other.classList.contains('is-loaded'), false, 'a thumbnail not loaded yet loads as before');
  });
});

test('#4595: keepThumb takes only the thumbnail of the same file', () => {
  const card = (src) => {
    const li = document.createElement('li');
    li.className = 'thumb';
    const btn = document.createElement('button');
    btn.className = 'thumb-btn';
    const img = document.createElement('img');
    img.setAttribute('src', src);
    btn.append(img);
    li.append(btn);
    return li;
  };
  const other = card('/api/projects/7/images/b/thumb').querySelector('img');
  const li = card('/api/projects/7/images/a/thumb');
  keepThumb(li, other);
  assert.notEqual(li.querySelector('img'), other);
  keepThumb(li, undefined);
  assert.equal(li.querySelector('.thumb-btn').classList.contains('is-loaded'), false);
});
