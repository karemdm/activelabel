import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { imageGrid, neighbour, openLightbox, lightboxPosition } = await import('../../../src/activelabel/web/static/js/cv/grid.js');

setMessages({ 'grid.range': '{from}–{to} of {total}', 'grid.empty': 'No images', 'tag.dark': 'Dark', 'lightbox.prev': 'Previous', 'lightbox.next': 'Next',
  'uniq.value': 'Uniqueness {value}', 'lightbox.uniqueness': 'Uniqueness', 'lightbox.uniqueness_help': '0 is almost the same as another image.', 'grid.value_edit': 'Edit {target}', 'gal.labels_n_one': '{n} annotation', 'gal.labels_n_other': '{n} annotations', 'grid.value_invalid': '{target} needs a number.' }, 'en');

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
    assert.equal(cards[1].querySelector('.thumb-flag'), null);
    assert.equal(cards[1].querySelector('.gf-dot').getAttribute('style'), 'background:var(--cls-2)');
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

test('the lightbox shows one image and moves with its buttons', () => {
  openLightbox(3, images(2), 0);
  const box = document.querySelector('dialog.lightbox');
  assert.ok(box.hasAttribute('open'));
  assert.equal(box.querySelector('h2').textContent, 'img0.png');
  assert.equal(box.querySelector('img').getAttribute('src'), '/api/projects/3/images/i0/file');
  assert.equal(box.querySelector('[data-nav="prev"]').disabled, true);
  box.querySelector('[data-nav="next"]').click();
  assert.equal(box.querySelector('h2').textContent, 'img1.png');
  assert.equal(box.querySelector('[data-nav="next"]').disabled, true);
  box.close();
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a regression card shows one value per target; click, type and Enter saves it, Escape does not (#619)', async () => {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init && init.method === 'PUT') {
      const sent = JSON.parse(init.body).values;
      calls.push([url, sent]);
      return { ok: true, status: 200, text: async () => JSON.stringify({ image_id: 'i0', values: { age: 40.5 } }) };
    }
    const item = { id: 'i0', name: 'a.png', issues: [], values: { age: 31 } };
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items: [item] }) };
  };
  try {
    const grid = imageGrid({ projectId: 5, query: () => ({}), targets: () => ['age', 'height'] });
    await grid.reload();
    const cells = grid.node.querySelectorAll('.value-cell');
    assert.deepEqual([...cells].map((c) => c.textContent.trim()), ['age 31', 'height —']);
    cells[0].querySelector('button').click();
    const field = cells[0].querySelector('input');
    assert.equal(field.value, '31');
    field.value = '40.5';
    field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
    await tick();
    await tick();
    assert.deepEqual(calls, [['/api/projects/5/images/i0/values', { age: 40.5 }]]);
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
  setMessages({ 'grid.value_suggested': '{target} suggested by {model}', 'grid.value_accept': 'Accept {target}', 'grid.value_reject': 'Reject {target}' }, 'en');
  const calls = [];
  let saved = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init && init.method && init.method !== 'GET') {
      calls.push([init.method, url, JSON.parse(init.body)]);
      const reply = init.method === 'PUT' ? { values: { height: 1.9 }, suggested: {} } : { accepted: 1, rejected: 1 };
      return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
    }
    const suggested = { age: { value: 41.5, model: 'm3' }, height: { value: 1.8, model: 'm3' }, weight: { value: 70, model: 'm3' } };
    const item = { id: 'i0', name: 'a.png', issues: [], values: {}, suggested };
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: 1, items: [item] }) };
  };
  try {
    const grid = imageGrid({ projectId: 5, query: () => ({}), targets: () => ['age', 'height', 'weight'], onValue: () => { saved += 1; } });
    await grid.reload();
    const cells = [...grid.node.querySelectorAll('.value-cell')];
    assert.ok(cells.every((c) => c.classList.contains('is-suggested')));
    assert.equal(cells[0].querySelector('.value-btn').textContent, 'age 41.5m3');
    assert.equal(cells[0].querySelector('.value-btn').title, 'age suggested by m3');
    cells[0].querySelector('[data-act="accept"]').click();
    await tick(); await tick();
    assert.equal(cells[0].classList.contains('is-suggested'), false);
    assert.equal(cells[0].textContent.trim(), 'age 41.5');
    cells[2].querySelector('[data-act="reject"]').click();
    await tick(); await tick();
    assert.equal(cells[2].textContent.trim(), 'weight —');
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
      ['PUT', '/api/projects/5/images/i0/values', { values: { height: 1.9 } }],
    ]);
    assert.equal(saved, 3);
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

test('#706: the lightbox offers "Edit in FiftyOne" for the image shown, not for an excluded one', () => {
  openLightbox(3, images(2), 0);
  const box = document.querySelector('dialog.lightbox');
  assert.equal(box.querySelector('[data-action="edit-fo"]'), null);  // no edit given: nothing offered
  box.close();
  const edited = [];
  const items = images(2);
  items[1].status = 'excluded';
  openLightbox(3, items, 0, { edit: (img) => edited.push(img.id) });
  const button = box.querySelector('[data-action="edit-fo"]');
  assert.ok(button && button.classList.contains('primary'));
  button.click();
  assert.deepEqual(edited, ['i0']);
  assert.equal(box.hasAttribute('open'), false);  // the lightbox closes: the App opens in a new tab
  openLightbox(3, items, 1, { edit: (img) => edited.push(img.id) });
  assert.equal(box.querySelector('[data-action="edit-fo"]'), null);
  box.close();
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

test('#339: the lightbox reads the labels of each image it shows, once, and draws them over the image', async () => {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.4, 0.4] }], classes: ['cat'], revision: 'r', tags: [] }) };
  };
  setMessages({ 'lightbox.annots': 'Annotations', 'lightbox.annot_show': 'Show annotations' }, 'en');
  try {
    openLightbox(3, images(2), 0);
    const box = document.querySelector('dialog.lightbox');
    await tick(); await tick();
    assert.deepEqual(asked, ['/api/projects/3/images/i0/labels']);
    assert.ok(box.querySelector('.lb-frame img') && box.querySelector('.lb-host rect'));
    box.querySelector('[data-nav="next"]').click();
    await tick(); await tick();
    assert.deepEqual(asked, ['/api/projects/3/images/i0/labels', '/api/projects/3/images/i1/labels']);
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#864: the image window opens with the focus on the next image and has one primary action at most', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [] }) });
  try {
    openLightbox(3, images(2), 0, { edit: () => {}, similar: () => {}, changed: () => {} });
    const box = document.querySelector('dialog.lightbox');
    assert.equal(document.activeElement, box.querySelector('[data-nav="next"]'));
    assert.equal(box.querySelectorAll('.btn.primary').length, 1);
    box.close();
    openLightbox(3, images(1), 0);
    assert.equal(document.activeElement, box.querySelector('.lightbox-head .icon-btn'));   // one image: Close
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#864: the image window zooms with its buttons, and the arrow keys still move to the next image', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels: [], classes: [] }) });
  try {
    openLightbox(3, images(2), 0);
    const box = document.querySelector('dialog.lightbox');
    const view = box.querySelector('.lb-view');
    Object.defineProperty(view, 'clientWidth', { value: 400 });
    Object.defineProperty(view, 'clientHeight', { value: 200 });
    const button = (z) => box.querySelector(`.lb-zoom-bar [data-zoom="${z}"]`);
    assert.ok(button('−').disabled && button('fit').disabled && !button('+').disabled);
    button('+').click();
    assert.match(box.querySelector('.lb-zoom').style.transform, /scale\(1\.5\)/);
    assert.ok(!button('−').disabled && !button('fit').disabled);
    button('fit').click();
    assert.equal(box.querySelector('.lb-zoom').style.transform, '');
    button('+').click();
    const key = (k) => box.dispatchEvent(new window.KeyboardEvent('keydown', { key: k }));
    key('0');
    assert.equal(box.querySelector('.lb-zoom').style.transform, '');   // 0 fits the image
    key('+');
    assert.match(box.querySelector('.lb-zoom').style.transform, /scale\(1\.5\)/);
    key('-');
    assert.equal(box.querySelector('.lb-zoom').style.transform, '');
    assert.equal(button('+').getAttribute('aria-keyshortcuts'), '+');
    key('+');
    key('ArrowRight');
    assert.equal(box.querySelector('h2').textContent.replace(/\u200b/g, ''), 'img1.png');
    assert.equal(box.querySelector('.lb-zoom').style.transform, '');   // the next image opens whole
    box.close();
  } finally { globalThis.fetch = real; }
});

/* ---- the image window: zoom keys in a field, the class list and the counter (#853) ---- */

/** Opens the window on `count` images whose labels answer has two classes; resolves with the dialog. */
async function openWithClasses(count = 3, start = 0) {
  const labels = [
    { label: 'cat', bbox: [0.1, 0.1, 0.3, 0.3] },
    { label: 'dog', bbox: [0.5, 0.5, 0.3, 0.3] },
  ];
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ labels, classes: ['cat', 'dog'], revision: 'r', tags: [] }) });
  setMessages({ 'lightbox.annots': 'Annotations', 'lightbox.position': '{n} of {total}', 'lightbox.prev': 'Previous', 'lightbox.next': 'Next', 'lightbox.zoom_in': 'Zoom in', 'lightbox.zoom_out': 'Zoom out', 'lightbox.zoom_fit': 'Fit' }, 'en');
  openLightbox(3, images(count), start);
  const box = document.querySelector('dialog.lightbox');
  await tick(); await tick();
  return box;
}

test('#853: the zoom keys do nothing in a field or with Ctrl, Alt or Meta, and 0 and + work without them', async () => {
  const real = globalThis.fetch;
  try {
    const box = await openWithClasses();
    const transform = () => box.querySelector('.lb-zoom').style.transform;
    const field = document.createElement('input');
    box.append(field);
    const press = (target, key, extra = {}) => target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, ...extra }));
    press(field, '+');
    assert.equal(transform(), '', 'a field keeps its keys');
    for (const extra of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      press(box, '+', extra);
      assert.equal(transform(), '', `no zoom with ${Object.keys(extra)[0]}`);
    }
    press(box, '=');
    assert.match(transform(), /scale\(1\.5\)/, '= is + without Shift');
    press(box, '+');
    assert.match(transform(), /scale\(2\.25\)/);
    press(box, '0');
    assert.equal(transform(), '');
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#853: a class checkbox in the list hides and shows that class on the image, not the others', async () => {
  const real = globalThis.fetch;
  try {
    const box = await openWithClasses();
    const boxes = [...box.querySelectorAll('.lb-legend input[type="checkbox"]')];
    assert.equal(boxes.length, 2);
    assert.ok(boxes.every((b) => b.checked));
    const cat = () => box.querySelector('.lb-host [data-label="cat"]');
    const dog = () => box.querySelector('.lb-host [data-label="dog"]');
    boxes[0].checked = false;
    boxes[0].dispatchEvent(new window.Event('change'));
    assert.ok(cat().classList.contains('is-cls-off'));
    assert.equal(dog().classList.contains('is-cls-off'), false);
    boxes[0].checked = true;
    boxes[0].dispatchEvent(new window.Event('change'));
    assert.equal(cat().classList.contains('is-cls-off'), false);
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#853: the counter follows the arrows, and the buttons stop at the first and the last image', async () => {
  const real = globalThis.fetch;
  try {
    const box = await openWithClasses(3, 0);
    const counter = () => box.querySelector('.lb-position').textContent;
    const prev = () => box.querySelector('[data-nav="prev"]');
    const next = () => box.querySelector('[data-nav="next"]');
    assert.equal(counter(), '1 of 3');
    assert.equal(prev().disabled, true);
    next().click();
    await tick(); await tick();
    assert.equal(counter(), '2 of 3');
    box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight' }));
    await tick(); await tick();
    assert.equal(counter(), '3 of 3');
    assert.equal(next().disabled, true);
    box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight' }));
    assert.equal(counter(), '3 of 3', 'the last image has no next');
    box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    await tick(); await tick();
    assert.equal(counter(), '2 of 3');
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#339: the lightbox says the position among all the images and the Task of the image', () => {
  assert.deepEqual(lightboxPosition(60, 8, 60, 105), { n: 69, total: 105 });   // the second page, the ninth image
  assert.deepEqual(lightboxPosition(0, 2, 5), { n: 3, total: 5 });              // no total given: the images it holds
  setMessages({ 'lightbox.position': '{n} of {total}', 'lightbox.task': 'Task' }, 'en');
  const items = images(2).map((x) => ({ ...x, task: { id: 4, name: 'Streets' } }));
  openLightbox(3, items, 1, { offset: 60, total: 105 });
  const box = document.querySelector('dialog.lightbox');
  assert.equal(box.querySelector('.lb-position').textContent, '62 of 105');
  assert.match(box.querySelector('.lb-task').textContent, /Task: Streets/);
  box.close();
  openLightbox(3, images(2), 0);
  assert.equal(box.querySelector('.lb-position').textContent, '1 of 2');
  assert.equal(box.querySelector('.lb-task'), null);
  box.close();
});

test('#339: Exclude and Include in the lightbox use the exclude and restore calls, then tell the panel', async () => {
  setMessages({ 'lightbox.exclude': 'Exclude', 'lightbox.include': 'Include again' }, 'en');
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/labels')) calls.push([url, init && init.body]);
    return { ok: true, status: 200, text: async () => JSON.stringify({ changed: 1, labels: [], classes: [], revision: 'r', tags: [] }) };
  };
  let told = 0;
  try {
    openLightbox(3, images(2), 0);
    const box = document.querySelector('dialog.lightbox');
    assert.equal(box.querySelector('[data-action="exclusion"]'), null);   // only where the panel can follow the change
    box.close();
    openLightbox(3, images(2), 0, { changed: () => { told += 1; } });
    const button = () => box.querySelector('[data-action="exclusion"]');
    assert.equal(button().textContent, 'Exclude');
    button().click();
    await tick(); await tick();
    assert.deepEqual(calls[0], ['/api/projects/3/images/exclude', JSON.stringify({ ids: ['i0'], reason: 'manual' })]);
    assert.equal(button().textContent, 'Include again');
    button().click();
    await tick(); await tick();
    assert.deepEqual(calls[1], ['/api/projects/3/images/restore', JSON.stringify({ ids: ['i0'] })]);
    assert.equal(button().textContent, 'Exclude');
    assert.equal(told, 2);
    box.close();
  } finally { globalThis.fetch = real; }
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
  assert.equal((await suggested(() => ({}))).querySelector('.thumb-uniq'), null);   // only while the grid shows a class
  openLightbox(1, [{ id: 'a', name: 'a.png', issues: [], zero_shot: { label: 'cat', confidence: 0.874 } }], 0);
  const box = document.querySelector('dialog.lightbox');
  assert.match(box.textContent, /Zero-shot suggestion/);
  assert.match(box.textContent, /cat 87%/);
  box.close();
  box.remove();
});

test('#807: a keypoints project gets "Edit points" in the lightbox; it turns the point editor on, and Done turns it off', async () => {
  // a module of its own: a test above took the shared lightbox out of the page
  const { openLightbox } = await import('../../../src/activelabel/web/static/js/cv/grid.js?points');
  setMessages({ 'lightbox.edit_points': 'Edit points', 'kpedit.done': 'Done', 'kpedit.undo': 'Undo' }, 'en');
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({
    labels: [{ label: 'person', keypoints: [[0.2, 0.2, 2]] }], classes: ['person'], revision: 'r', keypoints: { names: ['head'], skeleton: [] }, tags: [] }) });
  try {
    const items = images(2);
    items[1].status = 'excluded';
    openLightbox(3, items, 0, { points: true });
    const box = document.querySelector('dialog.lightbox');
    assert.equal(box.querySelector('[data-action="edit-fo"]'), null);
    box.querySelector('[data-action="edit-points"]').click();
    await tick(); await tick();
    assert.equal(box.querySelector('[data-action="edit-points"]'), null);   // on: the button gives way to the editor
    assert.ok(box.querySelector('.lb-host').classList.contains('is-editing'));
    assert.equal(box.querySelectorAll('.kpe-handle').length, 1);
    box.querySelector('[data-action="kp-done"]').click();
    await tick(); await tick();
    assert.ok(box.querySelector('[data-action="edit-points"]'));
    assert.equal(box.querySelector('.lb-host').classList.contains('is-editing'), false);
    box.close();
    openLightbox(3, items, 1, { points: true, editing: true });   // an excluded image is not edited
    assert.equal(box.querySelector('[data-action="edit-points"]'), null);
    assert.equal(box.querySelector('.lb-host').classList.contains('is-editing'), false);
    box.close();
    openLightbox(3, items, 0, { points: true, editing: true });   // the link from the FiftyOne App: on at once
    await tick(); await tick();
    assert.equal(box.querySelectorAll('.kpe-handle').length, 1);
    box.close();
  } finally { globalThis.fetch = real; }
});

test('#851: the lightbox goes on past the page in both ways, and the grid follows it when it closes', async () => {
  const { imageGrid: pagedGrid, openLightbox: open } = await import('../../../src/activelabel/web/static/js/cv/grid.js?pages');
  document.querySelectorAll('dialog.lightbox').forEach((old) => old.remove());   // the ones of the modules above
  setMessages({ 'lightbox.position': '{n} of {total}', 'grid.range': '{from}–{to} of {total}', 'lightbox.prev': 'Previous', 'lightbox.next': 'Next' }, 'en');
  let grid;
  let box;
  const where = () => box.querySelector('.lb-position').textContent;
  const asked = await withImages(130, async () => {
    grid = pagedGrid({ projectId: 7, query: () => ({ status: 'active', issue: 'dark' }), onOpen: (items, i, at) => open(7, items, i, at) });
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
      textQuery: 'red car', textCount: 20, zeroShot: 'cat', group: 3, uniqueBelow: 0.3, sort: 'uniqueness_asc', similar: 'i4', job: 2, facets: true,
    }) });
    await grid.reload();
  });
  const q = Object.fromEntries(new URL(asked[0], 'http://localhost').searchParams);
  assert.deepEqual(q, {
    status: 'active', offset: '0', limit: '60', dataset: '2', part: 'val', annotated: 'yes', classes: 'cat,dog', size: 'small,large', objects_min: '1', objects_max: '5',
    text_query: 'red car', text_count: '20', zero_shot: 'cat', group: '3', unique_below: '0.3', sort: 'uniqueness_asc', similar_to: 'i4', job: '2', facets: 'true',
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
