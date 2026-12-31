import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, wait } from '../../helpers/wait.mjs';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, history: window.history, location: window.location, Node: window.Node, localStorage: window.localStorage, sessionStorage: window.sessionStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const dialogs = window.HTMLDialogElement.prototype;
if (!dialogs.showModal) dialogs.showModal = function showModal() { this.setAttribute('open', ''); };
if (!dialogs.close) dialogs.close = function close() { this.removeAttribute('open'); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { annotationsPanel } = await import('../../../../src/activelabel/web/static/js/cv/annotations/annotations.js');

setMessages({ 'step.annotations': 'Annotations' }, 'en');

test('the Annotations step is a hidden panel with its tabs, and it can open pre-annotation on a model', () => {
  const tabs = [];
  const page = {
    ctx: { project: { id: 1, task: 'detection', capabilities: CAPABILITIES.detection, classes: [], counts: {} }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} },
    projectId: 1, refreshProject: async () => true,
    tabsView: (key, label, list) => {
      tabs.push(...list.map((x) => x.id));
      return { node: document.createElement('div'), select: (id) => tabs.push(`selected:${id}`), current: () => list[0].id, setCount: () => {} };
    },
    isActive: () => false, jobStarted: async () => {}, startSync: async () => {}, diffView: () => null, issueName: (x) => x,
    syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
  };
  const panel = annotationsPanel(page);
  assert.equal(panel.node.id, 'panel-annotations');
  assert.equal(panel.node.hidden, true);
  assert.ok(tabs.includes('preannotate') && tabs.includes('rounds') && tabs.includes('sync') && tabs.includes('summary'));
  assert.ok(!tabs.includes('next') && !tabs.includes('cvat') && !tabs.includes('files'), 'the old tabs are merged (#1401)');
  assert.deepEqual(tabs.filter((x) => !x.includes(':')).slice(0, 5), ['summary', 'preannotate', 'rounds', 'sync'], 'the order of the work, the summary first (#3341)');
  assert.ok(!tabs.includes('annotate'), 'the tasks and jobs are in the Summary, with no tab of their own (#4094)');
  panel.preannotateWith(3);
  assert.ok(tabs.includes('selected:preannotate'));
  assert.equal(location.hash, '#annotations/preannotate', 'the address names the tab, not the one left before');
});

test('a regression project has no CVAT panel, even though the project is read after the panel is built (#619)', () => {
  const hidden = [];
  const page = {
    ctx: { project: null, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} },
    projectId: 1, refreshProject: async () => true,
    tabsView: (key, label, list) => {
      const node = document.createElement('div');
      list.forEach((x) => (x.nodes || []).forEach((n) => node.append(n)));
      return { node, select: () => {}, hide: (id) => hidden.push(id), current: () => 'summary', setCount: () => {} };
    },
    isActive: () => false, jobStarted: async () => {}, startSync: async () => {}, diffView: () => null, issueName: (x) => x,
    syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
  };
  const panel = annotationsPanel(page);
  page.ctx.project = { id: 1, task: 'detection', capabilities: CAPABILITIES.detection, classes: [], counts: {} };
  panel.refresh();
  assert.equal(panel.node.querySelector('[data-panel="cvat"]').hidden, false, 'other types keep the CVAT panel');
  page.ctx.project = { id: 1, task: 'regression', capabilities: CAPABILITIES.regression, classes: ['age'], counts: {} };
  panel.refresh();
  assert.equal(panel.node.querySelector('[data-panel="cvat"]').hidden, true);
  assert.deepEqual(hidden, [], 'no tab to hide: the tasks and jobs are in the Summary of every type (#4094)');
  assert.equal(panel.node.querySelectorAll('.sync-panels > .sync-panel').length, 3, 'files, CVAT and FiftyOne side by side');
});

test('the import report comes back after a reload, with one message for the unmatched annotations', async () => {
  setMessages({ 'ann.report_title': 'Check of the files', 'problem.no_images_matched': 'Nothing matches', 'ann.unmatched_other': '{n} unmatched' }, 'en');
  const page = {
    ctx: { project: { id: 1, task: 'detection', capabilities: CAPABILITIES.detection, classes: [], counts: {} }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} },
    projectId: 1, refreshProject: async () => true,
    tabsView: (key, label, list) => {
      const node = document.createElement('div');
      list.forEach((x) => (x.nodes || []).forEach((n) => node.append(n)));
      return { node, select: () => {}, current: () => list[0].id, setCount: () => {} };
    },
    isActive: () => false, jobStarted: async () => {}, startSync: async () => {}, diffView: () => null, issueName: (x) => x,
    syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
  };
  const report = {
    token: 'a'.repeat(16), format: 'coco', inferred_task: 'detection', counts: {}, classes_found: [], options: ['discard'],
    problems: [{ level: 'error', code: 'no_images_matched', message: 'x', count: 3, examples: ['a.png'] }],
    unmatched: { count: 3, examples: ['a.png'] },
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('/annotations/pending') ? { report } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const panel = annotationsPanel(page);
    document.body.append(panel.node);
    panel.mount();
    await settle();
    const text = panel.node.querySelector('.ann-report').textContent;
    assert.ok(text.includes('Check of the files') && text.includes('Nothing matches'));
    assert.ok(!text.includes('3 unmatched'));  // the problem row already says it
  } finally {
    globalThis.fetch = real;
  }
});

const reportPage = () => ({
  ctx: { project: { id: 1, task: 'detection', capabilities: CAPABILITIES.detection, classes: [], counts: {} }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} },
  projectId: 1, refreshProject: async () => true,
  tabsView: (key, label, list) => {
    const node = document.createElement('div');
    list.forEach((x) => (x.nodes || []).forEach((n) => node.append(n)));
    return { node, select: () => {}, hide: () => {}, current: () => list[0].id, setCount: () => {} };
  },
  isActive: () => false, jobStarted: async () => {}, startSync: async () => {}, diffView: () => null, issueName: (x) => x,
  syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
});
const mkReport = (extra) => ({
  token: 'b'.repeat(16), format: 'coco', inferred_task: 'detection', counts: {}, classes_found: [], options: ['discard'],
  problems: [], ...extra,
});
const withFetch = async (handler, body) => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const out = handler(String(url), init || {});
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  try { await body(); } finally { globalThis.fetch = real; }
};
const mountPanel = async (page = reportPage()) => {
  const panel = annotationsPanel(page);
  document.body.append(panel.node);
  panel.mount();
  await wait();
  return panel;
};
const checkFiles = async (panel) => {
  const input = panel.node.querySelector('input[type=file]');
  Object.defineProperty(input, 'files', { value: [new File(['{}'], 'a.json')], configurable: true });
  input.dispatchEvent(new window.Event('change'));
  await wait();
};
const KEY = 'al-ann-report-1';

test('a report that cannot be imported is kept and shown again by a new panel (#651)', async () => {
  setMessages({ 'ann.report_title': 'Check of the files', 'problem.no_images_matched': 'Nothing matches' }, 'en');
  window.sessionStorage.clear();
  const bad = mkReport({ can_import: false, problems: [{ level: 'error', code: 'no_images_matched', message: 'x', count: 3, examples: [] }] });
  await withFetch((url, init) => (init.method === 'POST' ? bad : { report: null }), async () => {
    const first = await mountPanel();
    await checkFiles(first);
    assert.ok(first.node.querySelector('.ann-report').textContent.includes('Nothing matches'));
    assert.equal(JSON.parse(window.sessionStorage.getItem(KEY)).token, bad.token);
    first.node.remove();
    const second = await mountPanel();  // the server has no pending report
    const text = second.node.querySelector('.ann-report').textContent;
    assert.ok(text.includes('Check of the files') && text.includes('Nothing matches'));
    second.node.remove();
  });
});

test('a report that can be imported removes the kept one (#651)', async () => {
  window.sessionStorage.setItem(KEY, JSON.stringify(mkReport({ can_import: false })));
  await withFetch(() => mkReport({ can_import: true, options: ['import', 'discard'] }), async () => {
    const panel = await mountPanel();
    await checkFiles(panel);
    assert.equal(window.sessionStorage.getItem(KEY), null);
    panel.node.remove();
  });
});

test('discarding a report removes the kept one (#651)', async () => {
  setMessages({ 'option.discard': 'Discard' }, 'en');
  const bad = mkReport({ can_import: false });
  window.sessionStorage.setItem(KEY, JSON.stringify(bad));
  await withFetch(() => ({ report: null }), async () => {
    const panel = await mountPanel();  // shown from the kept report
    const buttons = [...panel.node.querySelectorAll('.ann-report button')];
    assert.ok(buttons.length > 0);
    const discard = buttons.find((b) => b.textContent.includes('Discard')) || buttons[buttons.length - 1];
    discard.click();
    await wait();
    assert.equal(window.sessionStorage.getItem(KEY), null);
    assert.equal(panel.node.querySelector('#ann-drop').hidden, false, 'the drop zone is back for another file');
    panel.node.remove();
  });
});

test('classes the file names with no label are not listed, and a hint counts them (#651)', async () => {
  setMessages({ 'ann.classes_unused_one': '{n} class left out', 'ann.classes_unused_other': '{n} classes left out' }, 'en');
  const make = (found) => mkReport({
    can_import: true, options: ['import', 'discard'], classes_found: found,
    counts: { images_matched: 2, labels_total: 3, labels_per_class: { cat: 3, dog: 0, bird: 0 } },
  });
  for (const [found, chips, hint] of [[['cat', 'dog', 'bird'], 1, '2 classes left out'], [['cat', 'dog'], 1, '1 class left out'], [['cat'], 1, null]]) {
    window.sessionStorage.clear();
    await withFetch(() => ({ report: make(found) }), async () => {
      const panel = await mountPanel();
      const names = [...panel.node.querySelectorAll('.ann-report .chip.static')].map((li) => li.firstChild.textContent);
      assert.deepEqual(names, ['cat']);
      assert.equal(names.length, chips);
      const hints = [...panel.node.querySelectorAll('.ann-report p.hint:not([data-role])')].map((p) => p.textContent);
      if (hint) assert.deepEqual(hints, [hint]); else assert.deepEqual(hints, []);
      panel.node.remove();
    });
  }
});

test('the link of the FiftyOne button opens the Import and sync tab on the session card (#703)', async () => {
  const selected = [];
  const page = reportPage();
  page.tabsView = (key, label, list) => {
    const node = document.createElement('div');
    list.forEach((x) => (x.nodes || []).forEach((n) => node.append(n)));
    return { node, select: (id) => selected.push(id), current: () => list[0].id, setCount: () => {} };
  };
  window.Element.prototype.scrollIntoView = () => {};  // jsdom has no layout
  window.history.pushState({}, '', '/projects/1?review=s1#annotations');
  try {
    await withFetch(() => ({ sessions: [], report: null }), async () => {
      const panel = annotationsPanel(page);
      document.body.append(panel.node);
      panel.mount();
      await wait();
      assert.ok(selected.includes('sync'));
      panel.node.remove();
    });
    selected.length = 0;
    window.history.pushState({}, '', '/projects/1#annotations');  // an ordinary visit stays on the summary
    await withFetch(() => ({ sessions: [], report: null }), async () => {
      const panel = annotationsPanel(page);
      document.body.append(panel.node);
      panel.mount();
      await wait();
      assert.deepEqual(selected, []);
      panel.node.remove();
    });
  } finally {
    window.history.pushState({}, '', '/');
  }
});

const summaryOf = (counts) => ({
  loaded: true, task: 'detection', capabilities: CAPABILITIES.detection, labels_total: 4, images_annotated: 2, labels_per_class: { car: 3, dog: 1 }, attribute_counts: counts,
});

test('the summary shows how many labels have each value of an attribute, a bool as yes/no (#702)', async () => {
  setMessages({ 'ann.attributes': 'Attributes', 'attr.yes': 'yes', 'attr.no': 'no' }, 'en');
  const counts = { color: { red: 2, blue: 1 }, parked: { true: 1, false: 3 }, empty: {} };
  await withFetch((url) => (url.endsWith('/annotations') ? summaryOf(counts) : {}), async () => {
    const panel = await mountPanel();
    const box = panel.node.querySelector('#ann-attr-counts');
    assert.equal(box.querySelector('h4').textContent, 'Attributes');
    // each attribute's bars are titled with its name; one without values is left out
    assert.deepEqual([...box.querySelectorAll('.ann-attr h4')].map((h) => h.textContent), ['color', 'parked']);
    const [color, parked] = [...box.querySelectorAll('.ann-attr')].map((a) => a.textContent);
    assert.match(color, /red.*2.*blue.*1/);
    assert.match(parked, /yes.*1.*no.*3/);
    panel.node.remove();
  });
});

test('the summary counts the annotated images, the objects and the classes with annotations (loadGt reads what the API sends)', async () => {
  setMessages({ 'ann.tile_images': 'Annotated images', 'ann.tile_labels': 'Annotated objects', 'ann.tile_classes': 'Classes with annotations' }, 'en');
  await withFetch((url) => (url.endsWith('/annotations') ? summaryOf({}) : {}), async () => {
    const panel = await mountPanel();
    const tiles = Object.fromEntries([...panel.node.querySelectorAll('.stat-tile')].map((tile) => [tile.querySelector('dt').textContent, tile.querySelector('dd').textContent]));
    assert.deepEqual(tiles, { 'Annotated images': '2', 'Annotated objects': '4', 'Classes with annotations': '2' });
    panel.node.remove();
  });
});

test('#3015: the annotated images of the summary include those marked with no objects, and a line says how many', async () => {
  setMessages({ 'ann.tile_images': 'Annotated images', 'ann.images_no_objects_other': '{n} annotated images have no objects.', 'ann.images_no_objects_one': '{n} annotated image has no objects.' }, 'en');
  for (const [empty, note] of [[3, '3 annotated images have no objects.'], [1, '1 annotated image has no objects.'], [0, null]]) {
    await withFetch((url) => (url.endsWith('/annotations') ? { ...summaryOf({}), images_empty: empty } : {}), async () => {
      const panel = await mountPanel();
      const tile = [...panel.node.querySelectorAll('.stat-tile')].find((x) => x.querySelector('dt').textContent === 'Annotated images');
      assert.equal(tile.querySelector('dd').textContent, String(2 + empty), 'with objects and without objects, as the header counts them');
      assert.equal(panel.node.querySelector('#ann-no-objects')?.textContent ?? null, note);
      panel.node.remove();
    });
  }
});

test('#3552: the empty summary leads with annotating in the app, and offers pre-annotation only when the project has a model', async () => {
  setMessages({ 'ann.way_app': 'Annotate in the app', 'ann.way_files': 'Import annotations', 'ann.way_cvat': 'Annotate in CVAT', 'ann.way_fiftyone': 'Annotate in FiftyOne', 'ann.way_model': 'Pre-annotate with a model' }, 'en');
  for (const [models, ways] of [[[], ['annotate', 'files', 'cvat', 'fiftyone']], [[{ number: 1 }], ['annotate', 'files', 'cvat', 'fiftyone', 'preannotate']]]) {
    await withFetch((url) => (url.endsWith('/annotations') ? { loaded: true, task: 'detection', labels_total: 0, images_annotated: 0 } : url.endsWith('/models') ? { models } : {}), async () => {
      const panel = await mountPanel();
      const buttons = [...panel.node.querySelectorAll('[data-way]')];
      assert.deepEqual(buttons.map((b) => b.dataset.way), ways);
      assert.deepEqual(buttons.filter((b) => b.classList.contains('primary')).map((b) => b.textContent), ['Annotate in the app'], 'the one primary button');
      assert.match(buttons[0].getAttribute('href'), /^\/projects\/1\/annotate\?from=annotations%2Fsummary$/, 'it opens the annotator, back to the Summary (#4094)');
      panel.node.remove();
    });
  }
});

test('#4094: the empty summary lists the tasks too, and their Continue leads instead of "Annotate in the app"', async () => {
  setMessages({ 'ann.way_app': 'Annotate in the app' }, 'en');
  const tasks = { tasks: [{ id: 3, name: 'Field', images: 4, active: 4, done: 0, job_count: 1 }], total: 1, count: 1 };
  await withFetch((url) => (url.endsWith('/annotations') ? { loaded: true, task: 'detection', labels_total: 0, images_annotated: 0 } : url.includes('/tasks?') ? tasks : url.endsWith('/models') ? { models: [] } : {}), async () => {
    const panel = await mountPanel();
    const app = panel.node.querySelector('[data-way="annotate"]');
    assert.equal(app.classList.contains('primary'), false, 'the table below has the primary way');
    assert.ok(panel.node.querySelector('#ann-sum-tasks'), 'the table of the tasks and jobs');
    panel.node.remove();
  });
});

test('#3573: the empty summary of a regression project leads with "Enter values", which opens the Images step', async () => {
  setMessages({ 'ann.way_values': 'Enter values', 'ann.way_files': 'Import annotations', 'ann.way_fiftyone': 'Annotate in FiftyOne' }, 'en');
  await withFetch((url) => (url.endsWith('/annotations') ? { loaded: true, task: 'regression', labels_total: 0, images_annotated: 0 } : url.endsWith('/models') ? { models: [] } : {}), async () => {
    const page = reportPage();
    page.ctx.project = { ...page.ctx.project, task: 'regression', capabilities: CAPABILITIES.regression, classes: ['brilho'] };
    const shown = [];
    page.showTab = (tab) => shown.push(tab);
    const panel = await mountPanel(page);
    const buttons = [...panel.node.querySelectorAll('button[data-way]')];
    assert.equal(buttons[0].dataset.way, 'values');
    assert.deepEqual(buttons.filter((b) => b.classList.contains('primary')).map((b) => b.textContent), ['Enter values'], 'the one primary button');
    buttons[0].click();
    assert.deepEqual(shown, ['images']);
    panel.node.remove();
  });
});

test('the summary shows no attribute block without attribute values (#702)', async () => {
  for (const counts of [{}, undefined, { color: {} }]) {
    await withFetch((url) => (url.endsWith('/annotations') ? summaryOf(counts) : {}), async () => {
      const panel = await mountPanel();
      assert.ok(panel.node.querySelector('.stat-tiles'), 'the summary itself is drawn');
      assert.equal(panel.node.querySelector('#ann-attr-counts'), null);
      panel.node.remove();
    });
  }
});

/** The page of the Annotations step with every tab's nodes in it and a record of the tabs selected and steps shown. */
function summaryPage(selected) {
  return {
    ctx: { project: { id: 1, task: 'detection', capabilities: CAPABILITIES.detection, classes: [], counts: {} }, jobs: [], links: [], panels: {}, watchers: [], syncDismissed: new Set(), syncTool: {} },
    projectId: 1, refreshProject: async () => true,
    tabsView: (key, label, list) => {
      const node = document.createElement('div');
      for (const tab of list) node.append(...tab.nodes);
      return { node, select: (id) => selected.push(id), current: () => 'summary', setCount: () => {}, hide: () => {} };
    },
    showTab: (step) => selected.push(`step:${step}`),
    isActive: () => false, jobStarted: async () => {}, startSync: async () => {}, diffView: () => null, issueName: (x) => x,
    syncBlock: () => ({ node: document.createElement('div'), draw: () => {}, reveal: () => {}, plan: () => null }),
  };
}

test('#336 #3958 #4094: pre-annotations waiting for review are the summary\'s one button, the tile only counts them and the Labels row links to the same place', async () => {
  setMessages({ 'ann.review_n_other': 'Review {n} pre-annotated images', 'next.go': 'Go to {step}', 'step.datasets': 'Datasets' }, 'en');
  const selected = [];
  const real = globalThis.fetch;
  let waiting = 23;
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('/annotations')
      ? { labels_per_class: { car: 40 }, labels_total: 40, images_annotated: 20, images_preannotated: waiting }
      : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const panel = annotationsPanel(summaryPage(selected));
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    const primary = [...panel.node.querySelectorAll('.btn.primary')].filter((b) => b.closest('.review-line'));
    assert.equal(primary.length, 1);
    assert.equal(primary[0].textContent, 'Review 23 pre-annotated images');
    primary[0].click();
    assert.deepEqual(selected.filter((x) => x === 'preannotate').length, 1);
    assert.equal(panel.node.querySelector('.stat-tile.is-attention button'), null, 'the tile is a number, not a second way');
    panel.node.querySelector('#ann-sum-labels [data-act="labels-review"]').click();   // #4094: each row of the panel links to its images
    assert.deepEqual(selected.filter((x) => x === 'preannotate').length, 2, 'the link of the row opens the same place as the button');
    const opens = [...panel.node.querySelectorAll('.btn')].filter((b) => /Review/.test(b.textContent));
    assert.equal(opens.length, 1, 'one button opens the review');
    assert.equal(panel.node.querySelector('[data-act="next-step"]'), null, 'the review comes first');
    waiting = 0;   // nothing to review: the way on to Datasets, outlined
    panel.refresh();
    await settle();
    const next = panel.node.querySelector('[data-act="next-step"]');
    assert.ok(next && !next.classList.contains('primary'));
    assert.match(next.textContent, /Go to Datasets/);
    next.click();
    assert.ok(selected.includes('step:datasets'));
    panel.node.remove();
  } finally {
    globalThis.fetch = real;
  }
});

test('the class bars of the summary take each class\'s colour, and the next step comes after them', async () => {
  setMessages({ 'next.go': 'Go to {step}', 'step.datasets': 'Datasets' }, 'en');
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).endsWith('/annotations') ? { labels_per_class: { car: 40, bus: 10, cat: 0 }, labels_total: 50, images_annotated: 20 } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    const page = summaryPage([]);
    page.ctx.project.classes = ['bus', 'car'];
    const panel = annotationsPanel(page);
    document.body.appendChild(panel.node);
    panel.mount();
    await settle();
    const fills = [...panel.node.querySelectorAll('.class-bars .bar-fill')].map((f) => f.getAttribute('style'));
    assert.deepEqual(fills, ['width: 100%; background: var(--cat-2);', 'width: 25%; background: var(--cat-1);', 'width: 0%; background: var(--cls-none);']);
    const bars = panel.node.querySelector('.class-bars');
    const next = panel.node.querySelector('[data-act="next-step"]');
    assert.ok(bars.compareDocumentPosition(next) & window.Node.DOCUMENT_POSITION_FOLLOWING);
    panel.node.remove();
  } finally {
    globalThis.fetch = real;
  }
});

test('Complete says how many annotated images are kept and how many annotations stay out (#873)', async () => {
  setMessages({ 'ann.mode_title': 'Has annotations', 'ann.mode_merge': 'Complete', 'ann.mode_replace': 'Replace', 'ann.completion_images_other': '{n} images kept', 'ann.completion_labels_other': '{n} annotations out' }, 'en');
  window.sessionStorage.clear();
  const page = reportPage();
  page.ctx.project.counts = { annotated: 3 };
  const report = mkReport({ can_import: true, options: ['import', 'discard'], counts: { labels_total: 5 }, completion: { images_skipped: 4, labels_skipped: 7 } });
  await withFetch(() => ({ report }), async () => {
    const panel = annotationsPanel(page);
    document.body.append(panel.node);
    panel.mount();
    await wait();
    const note = panel.node.querySelector('[data-role=completion-skipped]');
    assert.ok(note.textContent.includes('4 images kept') && note.textContent.includes('7 annotations out'));
    assert.equal(note.hidden, false);
    const replace = panel.node.querySelector('input[name=ann-mode][value=replace]');
    replace.checked = true;
    replace.dispatchEvent(new window.Event('change'));
    assert.equal(note.hidden, true);  // only the Complete mode leaves images out
    panel.node.remove();
  });
});

test('Add objects shows how many objects enter and how many are skipped (#873)', async () => {
  setMessages({ 'ann.mode_title': 'Has annotations', 'ann.mode_merge': 'Complete', 'ann.mode_add': 'Add objects', 'ann.mode_replace': 'Replace', 'ann.addition_objects_other': '{n} objects added', 'ann.addition_skipped_other': '{n} objects skipped' }, 'en');
  window.sessionStorage.clear();
  const page = reportPage();
  page.ctx.project.counts = { annotated: 3 };
  const report = mkReport({ can_import: true, options: ['import', 'discard'], counts: { labels_total: 5 }, addition: { objects_added: 6, objects_skipped: 2 } });
  await withFetch(() => ({ report }), async () => {
    const panel = annotationsPanel(page);
    document.body.append(panel.node);
    panel.mount();
    await wait();
    const note = panel.node.querySelector('[data-role=addition-counts]');
    assert.equal(note.hidden, true);  // Complete is the default
    const add = panel.node.querySelector('input[name=ann-mode][value=add]');
    add.checked = true;
    add.dispatchEvent(new window.Event('change'));
    assert.equal(note.hidden, false);
    assert.ok(note.textContent.includes('6 objects added') && note.textContent.includes('2 objects skipped'));
    panel.node.remove();
  });
});

test('Replace says what it removes, asks before applying, and the text beside Import follows the mode (#1684)', async () => {
  setMessages({
    'ann.mode_title': 'Has annotations', 'ann.mode_merge': 'Complete', 'ann.mode_add': 'Add objects', 'ann.mode_replace': 'Replace',
    'ann.replace_impact_other': '{n} current annotations in {images} will be removed.', 'ann.impact_images_other': '{n} images',
    'ann.replace_backup': 'A safety copy is made first.', 'ann.replace_title': 'Replace the current annotations?',
    'ann.summary_merge_other': 'Imports {n} annotations.', 'ann.summary_add_other': 'Adds {n} objects.', 'ann.summary_replace_other': 'Replaces {n} annotations with {entering}.',
    'option.import': 'Import',
  }, 'en');
  window.sessionStorage.clear();
  const page = reportPage();
  page.ctx.project.counts = { annotated: 20 };
  const report = mkReport({
    can_import: true, options: ['import', 'discard'], counts: { labels_total: 89 }, completion: { images_skipped: 20, labels_skipped: 89 },
    addition: { objects_added: 3, objects_skipped: 86 }, replacement: { labels_removed: 89, images_removed: 20, labels_entering: 89 },
  });
  const applied = [];
  await withFetch((url, init) => { if (url.endsWith('/apply')) { applied.push(JSON.parse(init.body)); return { images_imported: 20 }; } return { report }; }, async () => {
    const panel = annotationsPanel(page);
    document.body.append(panel.node);
    panel.mount();
    await wait();
    const help = panel.node.querySelector('[data-role=import-help]');
    assert.equal(help.textContent, 'Imports 0 annotations.');   // Complete on a fully annotated project imports nothing
    const pick = (mode) => { const r = panel.node.querySelector(`input[name=ann-mode][value=${mode}]`); r.checked = true; r.dispatchEvent(new window.Event('change')); };
    pick('add');
    assert.equal(help.textContent, 'Adds 3 objects.');
    pick('replace');
    assert.equal(help.textContent, 'Replaces 89 annotations with 89.');
    assert.equal(panel.node.querySelector('[data-role=replacement-impact]').hidden, false);
    assert.ok(panel.node.querySelector('[data-role=replacement-impact]').textContent.includes('89 current annotations in 20 images will be removed.'));
    const answer = async (value) => {
      panel.node.querySelector('[data-action=import]').click();
      await wait();
      const dialog = document.querySelector('dialog');
      assert.ok(dialog.textContent.includes('89 current annotations in 20 images will be removed.'));
      dialog.returnValue = value;
      dialog.removeAttribute('open');   // closing is what settles the question
      dialog.dispatchEvent(new window.Event('close'));
      await wait();
    };
    await answer('cancel');
    assert.deepEqual(applied, [], 'cancelling applies nothing');
    await answer('ok');
    assert.deepEqual(applied, [{ action: 'import', mode: 'replace' }]);
    panel.node.remove();
  });
});

test('Complete and Add objects apply without a confirmation (#1684)', async () => {
  window.sessionStorage.clear();
  const page = reportPage();
  page.ctx.project.counts = { annotated: 20 };
  const report = mkReport({ can_import: true, options: ['import', 'discard'], counts: { labels_total: 5 } });
  const applied = [];
  await withFetch((url, init) => { if (url.endsWith('/apply')) { applied.push(JSON.parse(init.body)); return {}; } return { report }; }, async () => {
    const panel = annotationsPanel(page);
    document.body.append(panel.node);
    panel.mount();
    await wait();
    panel.node.querySelector('[data-action=import]').click();
    await wait();
    assert.deepEqual(applied, [{ action: 'import', mode: 'merge' }]);
    assert.equal(document.querySelector('dialog'), null);
    panel.node.remove();
  });
});

test('openFiles shows the report the server kept after an upload in step 1 (#873)', async () => {
  setMessages({ 'ann.report_title': 'Check of the files' }, 'en');
  window.sessionStorage.clear();
  const report = mkReport({ can_import: true, options: ['import', 'discard'] });
  let pending = null;
  await withFetch(() => ({ report: pending }), async () => {
    const panel = await mountPanel();
    assert.equal(panel.node.querySelector('.ann-report').textContent, '');
    pending = report;
    panel.openFiles();
    await wait();
    assert.ok(panel.node.querySelector('.ann-report').textContent.includes('Check of the files'));
    assert.equal(window.location.hash, '#annotations/sync');   // the address names the tab that opened (#2288)
    panel.node.remove();
  });
});

test('#2289: a project with no classes says how many the import creates; the result leads on to the images and Curation', async () => {
  setMessages({ 'ann.class_map_created_other': '{n} new classes will be created.' }, 'en');
  window.sessionStorage.clear();
  const page = reportPage();
  const shown = [];
  page.showTab = (step) => shown.push(step);
  const report = mkReport({
    format: 'yolo', can_import: true, options: ['import', 'discard'], token: 'abc', classes_found: ['a', 'b', 'c'],
    counts: { labels_total: 6, labels_per_class: { a: 2, b: 2, c: 2 } },
  });
  await withFetch((url) => (url.endsWith('/apply') ? { images_imported: 2, labels_imported: 6, classes_added: ['a', 'b', 'c'] } : { report }), async () => {
    const panel = await mountPanel(page);
    assert.match(panel.node.querySelector('[data-role=class-map-summary]').textContent, /3/);
    panel.node.querySelector('[data-action=import]').click();
    await wait();
    panel.node.querySelector('[data-act=after-curation]').click();
    panel.node.querySelector('[data-act=after-images]').click();
    assert.deepEqual(shown, ['curation', 'images']);
    panel.node.remove();
  });
});

test('#1401: the tabs are simple, and the import report counts in stat tiles', async () => {
  setMessages({ 'ann.matched': 'Matched', 'ann.unlabeled': 'Without labels', 'ann.labels': 'Labels' }, 'en');
  let seen = null;
  const page = reportPage();
  page.tabsView = (key, label, list, initial, groups) => {
    seen = { list, groups, initial };
    const node = document.createElement('div');
    list.forEach((x) => (x.nodes || []).forEach((n) => node.append(n)));
    return { node, select: () => {}, current: () => list[0].id, setCount: () => {}, hide: () => {} };
  };
  window.sessionStorage.clear();
  const report = mkReport({ can_import: true, options: ['import', 'discard'], classes_found: ['cat'],
    counts: { images_matched: 2, images_without_labels: 1, labels_total: 3, labels_per_class: { cat: 3 } } });
  await withFetch(() => ({ report }), async () => {
    const panel = await mountPanel(page);
    assert.equal(seen.groups, undefined, 'no groups');
    assert.deepEqual(seen.list.map((x) => x.id), ['summary', 'preannotate', 'rounds', 'sync']);
    assert.deepEqual([...panel.node.querySelectorAll('.sync-panel')].map((d) => d.dataset.panel), ['files', 'cvat', 'fiftyone']);
    const tiles = [...panel.node.querySelectorAll('.ann-report .stat-tile')].map((d) => `${d.querySelector('dt').textContent}=${d.querySelector('dd').textContent}`);
    assert.deepEqual(tiles, ['Matched=2', 'Without labels=1', 'Labels=3']);
    assert.equal(panel.node.querySelectorAll('.ann-report .facts').length, 0);
    panel.node.remove();
  });
});

test('mapping a column to a target recounts the modes and the line beside Import (previews after the mapping)', async () => {
  setMessages({ 'ann.mode_title_values': 'Has values', 'ann.mode_add_values': 'Add values', 'ann.mode_merge_values': 'Complete', 'ann.addition_objects_values_one': '{n} objects added', 'ann.addition_objects_values_other': '{n} objects added', 'ann.addition_skipped_values_one': '{n} objects skipped', 'ann.addition_skipped_values_other': '{n} objects skipped', 'ann.summary_add_values_one': 'Adds {n} objects', 'ann.summary_add_values_other': 'Adds {n} objects' }, 'en');
  window.sessionStorage.clear();
  const page = reportPage();
  page.ctx.project = { ...page.ctx.project, task: 'regression', capabilities: CAPABILITIES.regression, classes: ['brilho', 'verde'], counts: { annotated: 3 } };
  const report = mkReport({
    format: 'regression', inferred_task: 'regression', can_import: true, options: ['import', 'discard'], token: 'abc',
    counts: { labels_total: 2 }, targets_unknown: { value: 2 }, targets_found: { value: { values: 2, min: 1, max: 2 } }, addition: { objects_added: 2, objects_skipped: 0 },
  });
  const asked = [];
  await withFetch((url, init) => {
    if (url.endsWith('/previews')) { asked.push(JSON.parse(init.body)); return { addition: { objects_added: 1, objects_skipped: 1 } }; }
    return { report };
  }, async () => {
    const panel = await mountPanel(page);
    const add = panel.node.querySelector('input[name=ann-mode][value=add]');
    add.checked = true;
    add.dispatchEvent(new window.Event('change'));
    const counts = panel.node.querySelector('[data-role=addition-counts]');
    assert.ok(counts.textContent.includes('2 objects added') && counts.textContent.includes('0 objects skipped'));
    const select = panel.node.querySelector('[data-role=target-map] select');
    select.value = 'brilho';
    select.dispatchEvent(new window.Event('change'));
    await wait();
    assert.deepEqual(asked, [{ targets: { value: 'brilho' } }]);
    assert.ok(counts.textContent.includes('1 objects added') && counts.textContent.includes('1 objects skipped'));
    assert.equal(panel.node.querySelector('[data-role=import-help]').textContent, 'Adds 1 objects');
    panel.node.remove();
  });
});

test('#1771: a regression column the project lacks is imported into the target chosen for it', async () => {
  window.sessionStorage.clear();
  const page = reportPage();
  page.ctx.project = { ...page.ctx.project, task: 'regression', capabilities: CAPABILITIES.regression, classes: ['brilho', 'verde'] };
  const report = mkReport({
    format: 'regression', inferred_task: 'regression', can_import: true, options: ['import', 'discard'],
    counts: { labels_total: 2 }, targets_unknown: { value: 2 }, targets_found: { value: { values: 2, min: 1, max: 2 } },
  });
  const applied = [];
  await withFetch((url, init) => { if (url.endsWith('/apply')) { applied.push(JSON.parse(init.body)); return { images_imported: 2, labels_imported: 2 }; } return { report }; }, async () => {
    const panel = annotationsPanel(page);
    document.body.append(panel.node);
    panel.mount();
    await wait();
    const select = panel.node.querySelector('[data-role=target-map] select');
    assert.ok(select, 'the unknown column gets a choice of target');
    select.value = 'brilho';
    panel.node.querySelector('[data-action=import]').click();
    await wait();
    assert.deepEqual(applied, [{ action: 'import', mode: 'replace', targets: { value: 'brilho' } }]);
    assert.match(panel.node.querySelector('.ann-report').textContent, /summary\.labels_imported_values/, 'a regression summary says values, not annotations (#2356)');
    panel.node.remove();
  });
});

test('#2155: a class of the file the project lacks is imported into the class chosen for it, and the previews follow', async () => {
  window.sessionStorage.clear();
  const page = reportPage();
  page.ctx.project = { ...page.ctx.project, task: 'keypoints', capabilities: CAPABILITIES.keypoints, classes: ['person'], counts: { annotated: 1 } };
  const report = mkReport({
    format: 'yolo', inferred_task: 'keypoints', can_import: true, options: ['import', 'discard'], token: 'abc',
    classes_found: ['class_0'], classes_new: ['class_0'], counts: { labels_total: 8, labels_per_class: { class_0: 8 } },
    addition: { objects_added: 8, objects_skipped: 0 },
  });
  const asked = [];
  const applied = [];
  await withFetch((url, init) => {
    if (url.endsWith('/previews')) { asked.push(JSON.parse(init.body)); return {}; }
    if (url.endsWith('/apply')) { applied.push(JSON.parse(init.body)); return {}; }
    return { report };
  }, async () => {
    const panel = await mountPanel(page);
    const select = panel.node.querySelector('[data-role=class-map] select');
    assert.ok(select, 'the class the project lacks gets a choice of class');
    assert.equal(select.value, 'person', 'one class on each side: they are linked by default (#2289)');
    await wait();
    assert.deepEqual(asked, [{ classes: { class_0: 'person' } }]);
    assert.ok(panel.node.querySelector('[data-role=classes-found] [data-role=mapped]'), 'the chip shows where it goes');
    const add = panel.node.querySelector('input[name=ann-mode][value=add]');
    add.checked = true;
    add.dispatchEvent(new window.Event('change'));
    panel.node.querySelector('[data-action=import]').click();
    await wait();
    assert.deepEqual(applied, [{ action: 'import', mode: 'add', classes: { class_0: 'person' } }]);
    panel.node.remove();
  });
});

test('the import report takes the place of the drop zone; with nothing usable its way on is another file, not only Discard (#2093)', async () => {
  setMessages({ 'ann.choose_other': 'Choose other files', 'ann.nothing_usable': 'Nothing in this file can be used.', 'option.discard': 'Discard' }, 'en');
  const withLabels = reportPage();
  await withFetch(() => ({ report: mkReport({ can_import: true, options: ['import', 'discard'], counts: { labels_total: 4 } }) }), async () => {
    const panel = annotationsPanel(withLabels);
    document.body.append(panel.node);
    panel.mount();
    await wait();
    const other = panel.node.querySelector('[data-action=other]');
    assert.equal(other.classList.contains('primary'), false, 'with usable labels the way on is Import');
    assert.doesNotMatch(panel.node.textContent, /Nothing in this file can be used/);
    assert.ok(panel.node.querySelector('.stat-tiles'));
    panel.node.remove();
  });
  const empty = reportPage();
  await withFetch(() => ({ report: mkReport({ can_import: false, options: ['discard'], counts: { labels_total: 0 } }) }), async () => {
    const panel = annotationsPanel(empty);
    document.body.append(panel.node);
    panel.mount();
    await wait();
    const other = panel.node.querySelector('[data-action=other]');
    assert.equal(other.textContent, 'Choose other files');
    assert.equal(other.classList.contains('primary'), true, 'nothing usable: another file is the main action');
    assert.match(panel.node.querySelector('.options').textContent, /Nothing in this file can be used\./);
    assert.equal(panel.node.querySelector('.stat-tiles'), null, 'no tiles of zeros');
    assert.ok(panel.node.querySelector('[data-action=discard]'), 'Discard is still there');
    panel.node.remove();
  });
});

test('#2191: the list of the import report is "Targets found" in a regression project and "Classes found" in the others', async () => {
  setMessages({ 'ann.classes_found': 'Classes found', 'ann.targets_found': 'Targets found' }, 'en');
  window.sessionStorage.clear();
  for (const [task, title] of [['regression', 'Targets found'], ['classification', 'Classes found']]) {
    const page = reportPage();
    page.ctx.project = { ...page.ctx.project, task, capabilities: CAPABILITIES[task], classes: ['width'] };
    const report = mkReport({
      format: task, inferred_task: task, can_import: true, options: ['import', 'discard'],
      counts: { labels_total: 40, labels_per_class: { width: 40 } }, classes_found: ['width'], targets_found: { width: { values: 40, min: 1, max: 9 } },
    });
    await withFetch(() => ({ report }), async () => {
      const panel = await mountPanel(page);
      const titles = [...panel.node.querySelectorAll('.report-card h4')].map((h) => h.textContent);
      assert.ok(titles.includes(title), `${task}: ${titles.join(' | ')}`);
      assert.equal(titles.includes(title === 'Targets found' ? 'Classes found' : 'Targets found'), false);
      panel.node.remove();
    });
  }
});

test('a regression file column with no valid value is counted as a column, not as a class', async () => {
  setMessages({ 'ann.classes_unused_one': '{n} class left out', 'ann.classes_unused_other': '{n} classes left out',
    'ann.targets_unused_one': '{n} column left out', 'ann.targets_unused_other': '{n} columns left out' }, 'en');
  window.sessionStorage.clear();
  const page = reportPage();
  page.ctx.project = { ...page.ctx.project, task: 'regression', capabilities: CAPABILITIES.regression, classes: ['width'] };
  const report = mkReport({
    format: 'regression', inferred_task: 'regression', can_import: true, options: ['import', 'discard'],
    counts: { labels_total: 4, labels_per_class: { width: 4 } }, classes_found: ['width', 'notes'], targets_found: { width: { values: 4, min: 1, max: 9 } },
  });
  await withFetch(() => ({ report }), async () => {
    const panel = await mountPanel(page);
    const hints = [...panel.node.querySelectorAll('.ann-report p.hint:not([data-role])')].map((p) => p.textContent);
    assert.deepEqual(hints, ['1 column left out']);
    panel.node.remove();
  });
});

/** What `GET /annotations/backups` answers for one copy (the API test of the safety copies names the same fields). */
const COPY = { name: 'classes-1.bak.json', reason: 'classes', created: '2026-11-28T10:00:00Z', valid: true, images: 4, labels: 9 };

test('the safety copies are a list with each copy\'s reason and size, and Restore asks, then restores that copy by name', async () => {
  setMessages({
    'ann.backups_summary_one': '{n} copy', 'ann.backups_summary_other': '{n} copies', 'ann.backup_reason_classes': 'Before changing classes',
    'ann.backup_images_other': '{n} images', 'ann.backup_labels_other': '{n} labels', 'ann.backup_restore': 'Restore', 'ann.backup_unreadable': 'Unreadable',
    'ann.backup_restore_title': 'Restore this copy?', 'common.cancel': 'Cancel',
  }, 'en');
  const restored = [];
  await withFetch((url, init) => {
    if (init.method === 'POST') { restored.push(url); return {}; }
    return url.endsWith('/annotations/backups') ? { items: [COPY, { ...COPY, name: 'bad.bak.json', valid: false }] } : { loaded: false };
  }, async () => {
    const panel = await mountPanel();
    const box = panel.node.querySelector('.backups-box');
    assert.equal(box.querySelector('summary').textContent, '2 copies');
    const rows = [...box.querySelectorAll('.backup-row')];
    assert.match(rows[0].textContent, /Before changing classes.*4 images, 9 labels/);
    assert.equal(rows[1].querySelector('button'), null, 'an unreadable copy cannot be restored');
    assert.match(rows[1].textContent, /Unreadable/);
    rows[0].querySelector('button').click();
    await wait();
    assert.deepEqual(restored, [], 'it asks first');
    const asking = document.querySelector('dialog[open]');
    asking.returnValue = 'ok';   // what the submit button does
    asking.removeAttribute('open');   // closing is what settles the question
    asking.dispatchEvent(new window.Event('close'));
    await wait();
    assert.deepEqual(restored, ['/api/projects/1/annotations/backups/classes-1.bak.json/restore']);
    document.querySelectorAll('dialog').forEach((d) => d.remove());
    panel.node.remove();
  });
});

test('#2356: Import stays off when the mode chosen would write nothing, and the line beside it says so', async () => {
  window.sessionStorage.clear();
  const page = reportPage();
  page.ctx.project = { ...page.ctx.project, task: 'regression', capabilities: CAPABILITIES.regression, classes: ['height'], counts: { annotated: 3 } };
  const report = mkReport({
    format: 'regression', inferred_task: 'regression', can_import: true, options: ['import', 'discard'], token: 'abc',
    counts: { labels_total: 2 }, targets_found: { height: { values: 2, min: 1, max: 2 } },
    completion: { images_skipped: 2, labels_skipped: 2 }, addition: { objects_added: 0, objects_skipped: 2 },
    update: { values_updated: 1, values_added: 0, values_unchanged: 1 }, replacement: { labels_removed: 3, images_removed: 3, labels_entering: 2 },
  });
  await withFetch(() => ({ report }), async () => {
    const panel = await mountPanel(page);
    const importButton = panel.node.querySelector('[data-action=import]');
    const pickMode = (mode) => { const r = panel.node.querySelector(`input[name=ann-mode][value=${mode}]`); r.checked = true; r.dispatchEvent(new window.Event('change')); };
    assert.equal(importButton.disabled, true, 'Complete: every image is annotated already');
    pickMode('add');
    assert.equal(importButton.disabled, true, 'Add missing values: none is missing');
    pickMode('update');
    assert.equal(importButton.disabled, false, 'Update values: one value changes');
    pickMode('replace');
    assert.equal(importButton.disabled, false, 'Replace removes the current values');
    assert.ok(panel.node.querySelector('input[name=ann-mode][value=update]'), 'regression offers Update values');
    panel.node.remove();
  });
});

test('with one video task the files still go to the project images by default: YOLO and COCO are not matched by frame', async () => {
  const sent = [];
  const handler = (url, init) => {
    if (url.endsWith('/tasks')) return { tasks: [{ id: 3, name: 'clip', source: { video: 'v1' } }, { id: 1, name: 'Task 1', source: null }] };
    if (url.endsWith('/annotations') && init.method === 'POST') { sent.push(init.body); return mkReport({}); }
    return {};
  };
  await withFetch(handler, async () => {
    const panel = await mountPanel();
    const select = panel.node.querySelector('#ann-task');
    assert.deepEqual([...select.options].map((o) => o.value), ['', '3'], 'only the video task is offered, after the project images');
    assert.equal(select.value, '', 'nothing is chosen for the person');
    await checkFiles(panel);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].get('task'), null, 'no task: the server matches the images by name');
    select.value = '3';
    select.dispatchEvent(new window.Event('change'));
    await checkFiles(panel);
    assert.equal(sent[1].get('task'), '3', 'a task chosen by the person is sent');
    panel.node.remove();
  });
});

test('#3224: the summary says how many classes are under the goal of 10 images, with a link to their images', async () => {
  setMessages({ 'ann.goal_under_one': '{n} class is under the goal of {goal} images.', 'ann.goal_under_other': '{n} classes are under the goal of {goal} images.', 'ann.goal_show': 'Show their images' }, 'en');
  const shown = [];
  const summary = { ...summaryOf({}), images_per_class: { car: 12, dog: 4 } };
  await withFetch((url) => (url.endsWith('/annotations') ? summary : {}), async () => {
    const page = reportPage();
    page.ctx.project.classes = ['car', 'dog', 'bus'];   // bus has no image: it counts 0
    page.ctx.panels = { images: { showClasses: (names) => shown.push(names) } };
    page.showTab = (step) => shown.push(`step:${step}`);
    const panel = await mountPanel(page);
    const line = panel.node.querySelector('#ann-goal-line');
    assert.match(line.textContent, /2 classes are under the goal of 10 images\./);
    line.querySelector('[data-act="goal-show"]').click();
    assert.deepEqual(shown, [['dog', 'bus'], 'step:images']);
    panel.node.remove();
  });
});

test('#3224: no goal line when every class reached the goal, and none in a regression project', async () => {
  setMessages({ 'ann.goal_under_other': '{n} classes are under the goal of {goal} images.' }, 'en');
  const full = { ...summaryOf({}), images_per_class: { car: 10, dog: 30 } };
  await withFetch((url) => (url.endsWith('/annotations') ? full : {}), async () => {
    const page = reportPage();
    page.ctx.project.classes = ['car', 'dog'];
    const panel = await mountPanel(page);
    assert.equal(panel.node.querySelector('#ann-goal-line'), null);
    panel.node.remove();
  });
  await withFetch((url) => (url.endsWith('/annotations') ? { ...summaryOf({}), images_per_class: {} } : {}), async () => {
    const page = reportPage();
    page.ctx.project = { ...page.ctx.project, task: 'regression', capabilities: CAPABILITIES.regression, classes: ['brightness'] };
    const panel = await mountPanel(page);
    assert.equal(panel.node.querySelector('#ann-goal-line'), null);
    panel.node.remove();
  });
});

test('#3318: the summary reads the tasks: their table, then the classes beside the Labels panel', async () => {
  const urls = [];
  const tasks = { tasks: [{ id: 1, name: 'Task 1', active: 3, annotated: 2, waiting: 1, job_count: 1 }], total: 1 };
  await withFetch((url) => {
    urls.push(url);
    if (url.endsWith('/annotations')) return { ...summaryOf({}), images_preannotated: 1 };
    return url.includes('/tasks?') ? tasks : {};
  }, async () => {
    const panel = await mountPanel();
    assert.ok(urls.some((u) => /\/projects\/1\/tasks\?limit=50&remote_state=false&jobs=false$/.test(u)), 'a cheap read: no CVAT state, no jobs');
    const box = panel.node.querySelector('.gt-box');
    assert.equal(box.querySelectorAll('#ann-sum-tasks tbody tr').length, 1);
    const split = box.querySelector('.sum-split');
    assert.ok(split.querySelector('.class-bars') && split.querySelector('#ann-sum-labels'), 'classes and labels side by side');
    const rows = Object.fromEntries([...split.querySelectorAll('.labels-row')].map((r) => [r.dataset.kind, r.querySelector('dd').textContent]));
    assert.deepEqual(rows, { person: '2', review: '1', todo: '0' });
    panel.node.remove();
  });
});

test('#3318: tasks that cannot be read only leave the table out', async () => {
  await withFetch((url) => (url.endsWith('/annotations') ? summaryOf({}) : {}), async () => {
    const panel = await mountPanel();
    assert.equal(panel.node.querySelector('#ann-sum-tasks'), null);
    assert.ok(panel.node.querySelector('#ann-sum-labels'));
    assert.equal(panel.node.querySelector('#ann-sum-labels [data-kind=todo]'), null, 'no "To annotate" from an unknown total');
    panel.node.remove();
  });
});
