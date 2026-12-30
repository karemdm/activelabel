import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle, wait } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, localStorage: window.localStorage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
proto.close = function close(value) { this.returnValue = value ?? ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
beforeEach(() => window.history.replaceState(null, '', '/'));   // each test opens the step on a clean address (the step writes its filter there)
const { curationPanel } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation.js');

setMessages({ 'step.curation': 'Curation', 'cur.not_analyzed': 'The images have not been analyzed yet.' }, 'en');

/** The tabs of a step, as the stepper makes them: every pane in one node; the ids shown and the selected one are kept. */
const SECTIONS = { ids: [], selected: [], counts: {}, tabs: [], open: 'problems' };
function tabsView(key, label, tabs) {
  SECTIONS.ids = tabs.map((x) => x.id);
  SECTIONS.tabs = tabs;
  const node = document.createElement('div');
  tabs.forEach((x) => node.append(...x.nodes));
  return { node, select: (id) => SECTIONS.selected.push(id), setCount: (id, n) => { SECTIONS.counts[id] = n; }, hide: () => {}, current: () => SECTIONS.open };
}

test('the Curation step loads the analysis, updates the step bar and draws the not-analyzed notice', async () => {
  let stepper = 0;
  const ctx = { project: { id: 6, counts: { active: 2 } }, jobs: [], panels: {}, watchers: [] };
  const page = {
    ctx, projectId: 6, renderStepper: () => { stepper += 1; }, refreshProject: async () => true,
    jobStarted: async () => {}, kindActive: () => false, tabsView,
  };
  const panel = curationPanel(page);
  assert.equal(panel.node.id, 'panel-curation');
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url.split('?')[0]);
    const body = url.includes('/images') ? { total: 0, items: [] } : { totals: { measured: 0 }, thresholds: {} };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await settle();
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(asked.includes('/api/projects/6/curation'));
  assert.ok(asked.includes('/api/projects/6/curation/distributions'));
  assert.ok(asked.includes('/api/projects/6/images'));
  assert.equal(stepper, 1);
  assert.equal(ctx.project.counts.analyzed, 0);
  assert.match(panel.node.textContent, /not been analyzed/);
  const notice = panel.node.querySelector('.cur-notice');
  assert.notEqual(notice.parentElement, panel.node, '#1399: the notice is inside the Problems tab, not above the tabs');
  panel.node.remove();
});
test('the Curation step shows the distribution of the annotations, also before the analysis, and an empty state without them (#1378)', async () => {
  setMessages({ 'step.curation': 'Curation', 'dist.title': 'Distribution', 'dist.objects_per_class': 'Objects per class' }, 'en');
  const real = globalThis.fetch;
  const answer = (distributions) => async (url) => {
    const path = url.split('?')[0];
    const body = path.endsWith('/distributions') ? distributions : path.endsWith('/images') ? { total: 0, items: [] } : { totals: { measured: 0 }, thresholds: {} };
    return { ok: path !== '/api/projects/7/curation/distributions' || !!distributions, status: distributions ? 200 : 500, text: async () => JSON.stringify(body) };
  };
  const ctx = { project: { id: 7, counts: {} }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 7, renderStepper() {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  try {
    globalThis.fetch = answer({ task: 'detection', images: 3, annotated: 2, without_annotations: 1, boxes: 0, classes: [{ name: 'car', objects: 2, images: 2 }], objects_per_image: [], box_area: [] });
    await panel.mount();
    await settle();
    const box = panel.node.querySelector('.dist-box');
    assert.equal(box.hidden, false);
    assert.match(box.textContent, /Distribution/);
    globalThis.fetch = answer(null);
    await panel.refresh();
    await settle();
    assert.equal(box.hidden, false);
    assert.ok(box.querySelector('[data-act="dist-annotate"]'));
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#340, #1735, #2275: after the analysis a rare check with no image is left out, a core one is disabled, and Limits refuses a contradiction', async () => {
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = url.split('?')[0];
    if (init && init.method === 'PUT') sent.push(path);
    const summary = { totals: { measured: 4, active: 4 }, issues: { dark: 0, blurry: 3, grayscale: 1 }, thresholds: { dark: 40, bright: 215, blur_floor: 10, blur_ceiling: 150 } };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await wait();
    assert.match(panel.node.querySelector('[data-issue="grayscale"] .cur-tile-label').textContent, /^cur\.chip_info|\(info\)/, '#2159: an informative check says so on its chip');
    assert.doesNotMatch(panel.node.querySelector('[data-issue="blurry"] .cur-tile-label').textContent, /info/);
    assert.equal(panel.node.querySelector('[data-issue="dark"]').getAttribute('aria-disabled'), 'true', '#2275: a core check with no image stays, disabled');
    assert.equal(panel.node.querySelector('[data-issue="file_missing"]'), null, 'a rarer check with no image is left out');
    assert.equal(panel.node.querySelector('[data-issue="blurry"]').hasAttribute('aria-disabled'), false);
    assert.equal(panel.node.querySelector('[data-issue=""]').hasAttribute('aria-disabled'), false);
    const limits = panel.node.querySelector('details#cur-limits');
    assert.equal(limits.open, false);   // folded beside the problems (#865)
    const form = limits.querySelector('.th-form');
    form.querySelector('[name="dark"]').value = '200';
    form.querySelector('[name="bright"]').value = '10';
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await wait();
    assert.deepEqual(sent, []);   // nothing is sent
    assert.equal(form.querySelector('[role="alert"]').hidden, false);
    assert.equal(form.querySelector('[name="dark"]').getAttribute('aria-invalid'), 'true');
    assert.equal(limits.open, true);   // the panel opens on the refused limit
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#340: limits sit under their histogram, the buttons say what they select, and before the analysis only Analyze is offered', async () => {
  setMessages({
    'cur.select_all_n': 'Select all ({n})', 'cur.select_suggested_n': 'Select suggested ({n})', 'cur.select_suggested': 'Select suggested',
    'cur.pull_fo': 'Pull', 'cur.open_fo': 'Open', 'cur.limits': 'Thresholds', 'threshold.dark': 'Dark', 'threshold.min_side': 'Small',
  }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  let measured = 0;
  let flagged = 2;
  let kept = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    const summary = {
      totals: { measured, active: 4 }, issues: { dark: 2 }, flagged, kept, thresholds: { dark: 40, bright: 215, min_side: 224 },
      histograms: { brightness: { counts: [1, 2, 1], edges: [0, 100, 200, 300] } },
    };
    const body = path.endsWith('/images') ? { total: 4, items: [] } : path.endsWith('/suggested') ? { total: 2 } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await wait();
    const buttons = () => [...panel.node.querySelector('.cur-actions').querySelectorAll('button')].map((b) => b.textContent);
    assert.deepEqual(buttons(), [], 'not analyzed yet: no Pull');
    const notice = [...panel.node.querySelectorAll('.cur-callout-actions button')].map((b) => b.textContent);
    assert.ok(!notice.includes('Open'), '#3319: FiftyOne opens after the analysis, not from the notice');
    const pending = [...panel.node.querySelectorAll('.issue-chips .cur-tile.is-pending')];
    assert.deepEqual(pending.map((b) => b.dataset.issue), ['exact_duplicate', 'near_duplicate', 'blurry', 'dark', 'bright', 'low_contrast'], '#3319: every check shows before the analysis');
    assert.ok(pending.every((b) => b.getAttribute('aria-disabled') === 'true' && b.querySelector('.cur-tile-count').textContent === '\u2013'), '#3319, #3650: each one is not pressable and has a dash, not a count nor "Not run"');
    assert.equal(panel.node.querySelector('.cur-check-panel'), null, '#3650: no panel of a check before the analysis');
    assert.equal(panel.node.querySelector('.issue-chips').hidden, false);
    assert.equal(panel.node.querySelector('[data-act="suggested"]'), null, '#2636: no Select suggested before the analysis');
    assert.ok(panel.node.querySelector('.toolbar .sel-line'), '#2636: the scope line ends the row of the selection buttons');
    for (const tab of SECTIONS.tabs) assert.ok(tab.primary && tab.primary[0].classList.contains('cur-scope'), `#2636: the task picker sits at the right of the tabs on ${tab.id}`);
    assert.equal(panel.node.querySelector('#cur-limits').hidden, true);   // nor thresholds
    measured = 4;
    await panel.refresh();
    await wait();
    assert.ok(buttons().includes('Pull') && !buttons().includes('Thresholds'));
    const limits = panel.node.querySelector('details#cur-limits');   // the thresholds are folded above the problems (#865, #2248)
    assert.equal(limits.closest('.cur-side'), null, 'not in the column beside the grid (#2248)');
    assert.equal(limits.hidden, false);
    assert.equal(limits.querySelector('summary').textContent, 'Thresholds');
    const figure = panel.node.querySelector('.hist');
    assert.ok(figure.querySelector('[name="dark"]') && figure.querySelector('[name="bright"]'), 'dark and bright sit under the brightness histogram');
    assert.equal(figure.querySelectorAll('line.hist-limit').length, 2);
    assert.ok(limits.contains(figure), 'the histograms sit in the panel');
    assert.equal(limits.querySelector('.th-grid [name="min_side"]') !== null, true);   // the limits with no chart come after them
    assert.equal(limits.querySelector('.th-grid [name="dark"]'), null);
    assert.equal(panel.node.querySelector('.th-form button[type="submit"]').disabled, true);  // until a limit changes
    assert.equal(panel.node.querySelector('[data-testid="cur-clean"]'), null, 'a project with problems has no "all clear" line');
    assert.notEqual(panel.node.querySelector('.cur-actions').firstElementChild, panel.node.querySelector('.cur-reset'), 'the red reset is not the first button');
    assert.equal(panel.node.querySelector('[data-act="all"]').textContent, 'Select all (4)');
    assert.equal(panel.node.querySelector('.sel-top'), null, '#3771: no row of its own above the chips');
    assert.equal(panel.node.querySelector('.toolbar').firstElementChild, panel.node.querySelector('.toolbar [data-act="all"]'), '#3771: the toggle leads the actions on the selection');
    assert.equal(panel.node.querySelector('[data-act="suggested"]').textContent, 'Select suggested (2)');
    const group = panel.node.querySelector('.issue-chips');
    assert.equal(group.getAttribute('role'), 'radiogroup');
    const dark = group.querySelector('[data-issue="dark"]');   // #3650: a tile per check: icon, count, name and one short line
    assert.equal(dark.querySelector('.cur-tile-count').textContent, '2');
    assert.equal(dark.dataset.tone, 'warn', '#3650: the icon warns only when the check found something');
    assert.equal(group.querySelector('[data-issue="blurry"]').dataset.tone, 'neutral');
    assert.equal(group.querySelector('.cur-tile-bar, .cur-check-bar'), null, '#3650: no share bar');
    assert.equal(panel.node.querySelector('.cur-check-panel').dataset.issue, '*', '#3650: the panel of the chosen check under the tiles');
    assert.equal(group.querySelectorAll('.is-pending').length, 0, 'no "Not run" once analyzed');
    assert.ok(group.querySelector('[data-issue="blurry"]').classList.contains('is-empty'));
    assert.deepEqual([...group.querySelectorAll('button')].filter((b) => b.tabIndex === 0).map((b) => b.dataset.issue), ['*']);   // one Tab stop: the chosen chip
    group.querySelector('[data-issue="*"]').focus();
    group.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert.equal(group.querySelector('[aria-checked="true"]').dataset.issue, 'dark');
    assert.equal(panel.node.querySelector('.cur-check-panel').dataset.issue, 'dark');
    assert.ok(panel.node.querySelector('.cur-check-panel [data-act="open-limits"]'), '#3650: the panel names the limit of the check and opens the Limits');
    flagged = 0;
    await panel.refresh();
    await wait();
    assert.equal(panel.node.querySelector('[data-testid="cur-clean"]').textContent, 'cur.clean', 'a clean result says that no problem is good news');
    kept = 2;   // #2939: every flagged image kept as it is: there were problems, so not "none found"
    await panel.refresh();
    await wait();
    assert.equal(panel.node.querySelector('[data-testid="cur-clean"]').textContent, 'cur.clean_kept_other');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});


test('#336, #1735: once analysed, "Exclude suggested (N)" is the one primary and asks first, per kind; "reset" waits in the menu', async () => {
  setMessages({ 'cur.exclude_suggested': 'Exclude suggested ({n})', 'cur.reanalyze': 'Analyze again', 'cur.reset': 'Reset analysis', 'cur.more': 'More', 'next.go': 'Go to {step}', 'step.annotations': 'Annotations' }, 'en');
  const shown = [];
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView, showTab: (step) => shown.push(step) });
  document.body.appendChild(panel.node);
  const posted = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = url.split('?')[0];
    if (init && init.method === 'POST') posted.push([path, JSON.parse(init.body)]);
    const bodies = {
      '/api/projects/6/curation': { totals: { measured: 3, active: 3 }, flagged: 2, issues: { blurry: 2 }, thresholds: {} },
      '/api/projects/6/curation/suggested': { total: 2, kinds: { exact_duplicate: [], near_duplicate: ['a'], blurry: ['b'] } },
      '/api/projects/6/images/exclude': { changed: 1, ids: ['a'] },
    };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : bodies[path] || {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
  try {
    await panel.mount();
    await wait();
    const filled = [...panel.node.querySelectorAll('.btn.primary')];
    assert.deepEqual(filled.map((b) => b.textContent), ['Exclude suggested (2)']);
    assert.equal(panel.node.querySelector('.quiet-danger'), null, 'no red "reset" next to the safe actions');
    const reset = panel.node.querySelector('.cur-actions .cur-reset');
    assert.ok(reset && reset.tagName === 'BUTTON' && reset.classList.contains('danger-outline'));
    assert.equal(reset.previousElementSibling.textContent, 'Analyze again');   // after the safe actions, before the primary
    assert.equal(panel.node.querySelector('.cur-actions [aria-label="More"]'), null, 'no "…" menu for one item');
    const next = panel.node.querySelector('[data-act="next-step"]');
    assert.ok(next && !next.classList.contains('primary'));
    next.click();
    assert.deepEqual(shown, ['annotations']);   // step 3 leads to step 4 (#1397)
    filled[0].click();
    await wait();
    assert.deepEqual(posted, [], 'nothing is excluded before the confirmation');
    const dlg = document.querySelector('dialog:has([data-act="confirm-exclude"])');
    assert.deepEqual([...dlg.querySelectorAll('[data-kind]')].map((x) => x.dataset.kind), ['near_duplicate', 'blurry']);
    const blurry = dlg.querySelector('[data-kind="blurry"]');
    blurry.checked = false;
    blurry.dispatchEvent(new window.Event('change'));
    dlg.close('ok');
    await wait();
    assert.deepEqual(posted.at(-1), ['/api/projects/6/images/exclude', { ids: ['a'], reason: 'suggested' }]);
    assert.ok(document.querySelector('[data-act="undo-exclude"]'), 'the toast can undo it');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    document.getElementById('toasts')?.remove();
  }
});

test('#2275, #1397: one row of chips filters by problem, the actions share the line of the Problems tab, three tabs', async () => {
  setMessages({ 'cur.tile.exact_duplicates': 'Same image (equal hash)', 'cur.tile.exact_duplicates.short': 'Same image', 'cur.find.exact_duplicate': 'Same hash as another', 'issue.blurry': 'Blurry' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path.endsWith('/images')) asked.push(url);
    const summary = { totals: { measured: 4, active: 4 }, issues: { blurry: 2, near_duplicate: 1 }, flagged: 2, thresholds: {}, counts: { exact_duplicates: 1, suspicious_annotations: 3, low_uniqueness: null } };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const chip = (key) => panel.node.querySelector(`.issue-chips [data-issue="${key}"]`);
  try {
    assert.deepEqual(SECTIONS.ids, ['problems', 'labelcheck', 'distribution']);
    await panel.mount();
    await wait();
    assert.equal(panel.node.querySelector('.cur-tiles'), null, 'no second filter above the tabs');
    const head = panel.node.querySelector('.cur-head');
    assert.ok(head.contains(panel.node.querySelector('.cur-step-actions')), 'the actions are in the Problems tab, beside the notice');
    assert.deepEqual([SECTIONS.counts.problems, SECTIONS.counts.labelcheck], [2, 3]);   // the suspicious annotations count on their tab
    assert.equal(chip('exact_duplicate').textContent, '1Same imageSame hash as another', '#3650: the short name on the tile, its line says the hash is equal');
    assert.equal(chip('dark').getAttribute('aria-disabled'), 'true', 'a core check with no image says 0 and is disabled');
    chip('blurry').click();
    await wait();
    assert.equal(chip('blurry').getAttribute('aria-checked'), 'true');
    assert.ok(asked.at(-1).includes('issue=blurry'));
    chip('exact_duplicate').click();
    await wait();
    assert.deepEqual([chip('exact_duplicate').getAttribute('aria-checked'), chip('blurry').getAttribute('aria-checked')], ['true', 'false']);
    assert.ok(asked.at(-1).includes('issue=exact_duplicate'));
    chip('').click();
    await wait();
    assert.equal(panel.node.querySelector('.issue-chips [aria-checked="true"]').dataset.issue, '');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#2318: before the summary comes, an analyzed project already has the row of the chips and the limits', async () => {
  const ctx = { project: { id: 6, counts: { active: 4, analyzed: 4 }, steps: { curation: 'analyzed' } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const real = globalThis.fetch;
  globalThis.fetch = () => new Promise(() => {});   // the summary never comes
  try {
    panel.mount();
    assert.equal(panel.node.querySelector('.issue-chips').hidden, false);
    assert.equal(panel.node.querySelector('.cur-limits').hidden, false);
    assert.ok(panel.node.querySelector('.cur-next').children.length, 'the next step is there from the start');
    assert.equal(panel.node.lastElementChild, panel.node.querySelector('.cur-next'), 'the way on closes the step, as in Training (#3651)');
    assert.equal(panel.node.querySelector('.cur-notice p'), null, 'every image measured: no line that says so');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#1049: the toast after excluding offers "View excluded", which opens the Excluded tab', async () => {
  setMessages({ 'cur.excluded_n_one': '{n} excluded.', 'cur.excluded_n_other': '{n} excluded.', 'cur.view_excluded': 'View excluded', 'cur.tab_excluded': 'Excluded', 'cur.tab_active': 'Active', 'cur.exclude_suggested': 'Exclude suggested ({n})', 'sel.scope': 'Scope: {scope}.', 'sel.excluded': 'the excluded images', 'sel.everything': 'every image' }, 'en');
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { this.dataset.scrolled = 'yes'; };
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  document.body.appendChild(toasts);
  const ctx = { project: { id: 7, counts: { active: 2, excluded: 0 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 7, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const statuses = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path.endsWith('/images')) statuses.push(new URLSearchParams(url.split('?')[1]).get('status'));
    const bodies = {
      '/api/projects/7/curation': { totals: { measured: 2, active: 2 }, flagged: 2, issues: { blurry: 2 }, thresholds: {} },
      '/api/projects/7/curation/suggested': { total: 2, kinds: { blurry: ['a', 'b'] } },
      '/api/projects/7/images/exclude': { changed: 2, ids: ['a', 'b'] },
    };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : bodies[path] || {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await wait();
    panel.node.querySelector('.cur-actions .btn.primary').click();
    await wait();
    document.querySelector('dialog').close('ok');
    await wait();
    const action = toasts.querySelector('[data-act="view-excluded"]');
    assert.ok(action, 'the toast has the action');
    assert.equal(action.textContent, 'View excluded');
    SECTIONS.selected.length = 0;
    action.click();
    await wait();
    assert.equal(panel.node.querySelector('[data-view="excluded"]').getAttribute('aria-pressed'), 'true');
    assert.equal(SECTIONS.selected.at(-1), 'problems');
    assert.equal(panel.node.querySelector('.tabs').dataset.scrolled, 'yes');
    assert.equal(statuses.at(-1), 'excluded');
    assert.match(panel.node.querySelector('.sel-line').textContent, /Scope: the excluded images/, '#1829: the scope names the view, not every image');
    panel.node.querySelector('[data-view="active"]').click();
    await wait();
    assert.match(panel.node.querySelector('.sel-line').textContent, /Scope: every image/);
    panel.showExcluded();   // what the Images step calls: the same, from outside
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    toasts.remove();
  }
});

test('#865: the near duplicates show their groups, the image kept and why, and "keep this one" swaps it', async () => {
  setMessages({ 'cur.kept_reason': 'Kept: {reason}', 'cur.keep_this': 'Keep this one', 'cur.groups_count_one': '{n} group', 'cur.groups_count_other': '{n} groups' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const summary = (kept, reason) => ({
    totals: { measured: 4, active: 4 }, issues: { near_duplicate: 1 }, flagged: 1, thresholds: {},
    counts: { exact_duplicates: 1, suspicious_annotations: 2, low_uniqueness: 1 },
    duplicate_groups: [{ kept, images: kept === 'a' ? ['a', 'b'] : ['b', 'a'], reason }],
    keep_reasons: { area: { en: 'larger area' }, manual: { en: 'chosen by hand' } },
  });
  const posts = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const path = url.split('?')[0];
    if (init.method === 'POST') posts.push([path, JSON.parse(init.body)]);
    const names = url.includes('ids=') ? [{ id: 'a', name: 'street_01.jpg' }, { id: 'b', name: 'street_01_copy.jpg' }] : [];
    const body = path.endsWith('/images') ? { total: names.length, items: names }
      : path.endsWith('/curation/keep') ? summary('b', 'manual')
      : path.endsWith('/curation') ? summary('a', 'area') : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await wait();
    const groups = panel.node.querySelector('.cur-groups');
    assert.equal(groups.hidden, true);   // only with the near duplicates in the grid
    panel.node.querySelector('[data-issue="near_duplicate"]').click();
    await wait();
    assert.equal(panel.node.querySelector('[data-issue="near_duplicate"]').getAttribute('aria-checked'), 'true');
    assert.equal(panel.node.querySelector('[data-issue="exact_duplicate"]').getAttribute('aria-checked'), 'false');   // its own filter (#1735)
    assert.equal(groups.hidden, false);
    assert.match(groups.textContent, /1 group/);
    assert.match(groups.querySelector('.cur-group-reason').textContent, /Kept: larger area/);
    assert.ok(groups.querySelector('[data-image="a"]').classList.contains('is-kept'));
    /* #1165: each image shows its file name, which is also its alt text and names its button */
    assert.equal(groups.querySelector('[data-image="b"] .cur-group-name').textContent, 'street_01_copy.jpg');
    assert.equal(groups.querySelector('[data-image="b"] img').alt, 'street_01_copy.jpg');
    assert.equal(groups.querySelector('[data-image="b"] button').getAttribute('aria-label'), 'Keep this one: street_01_copy.jpg');
    groups.querySelector('[data-image="b"] button').click();
    await wait();
    assert.deepEqual(posts, [['/api/projects/6/curation/keep', { image: 'b' }]]);
    assert.ok(groups.querySelector('[data-image="b"]').classList.contains('is-kept'));
    assert.match(groups.querySelector('.cur-group-reason').textContent, /chosen by hand/);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#865: the low-uniqueness chip keeps the images below the limit the server gives, alone', async () => {
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path.endsWith('/images')) asked.push(url);
    const summary = { totals: { measured: 4, active: 4 }, issues: { dark: 1 }, flagged: 1, thresholds: {}, counts: { exact_duplicates: 0, suspicious_annotations: null, low_uniqueness: 2 }, low_uniqueness_below: 0.25 };
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/curation') ? summary
      : path.endsWith('/uniqueness') ? { scored: 4, status: 'done' } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await wait();
    panel.node.querySelector('[data-issue="dark"]').click();
    await wait();
    assert.ok(asked.some((u) => u.includes('issue=dark')));
    asked.length = 0;
    panel.node.querySelector('[data-issue="low"]').click();
    await wait();
    assert.ok(asked.some((u) => u.includes('unique_below=0.25') && !u.includes('issue=dark')));
    assert.equal(panel.node.querySelector('[data-issue="low"]').getAttribute('aria-checked'), 'true');
    assert.equal(panel.node.querySelector('[data-issue="dark"]').getAttribute('aria-checked'), 'false');
    panel.node.querySelector('[data-issue=""]').click();   // every image: no uniqueness filter
    await wait();
    assert.equal(panel.node.querySelector('[data-issue="low"]').getAttribute('aria-checked'), 'false');
    assert.ok(!asked.at(-1).includes('unique_below'));
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#2249: a chip without images cannot empty the grid, and the filter of an old address has its own pressed chip after F5', async () => {
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  window.history.replaceState(null, '', '/?problem=dark,bright');
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path.endsWith('/images')) asked.push(url);
    const summary = { totals: { measured: 4, active: 4 }, issues: { dark: 1, blurry: 1 }, flagged: 2, thresholds: {}, counts: { exact_duplicates: 0, suspicious_annotations: null, low_uniqueness: null } };
    const body = path.endsWith('/images') ? { total: 1, items: [] } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await wait();
    assert.ok(asked.some((u) => u.includes('issue=dark%2Cbright')));
    const pressed = panel.node.querySelector('.issue-chips [aria-checked="true"]');
    assert.equal(pressed.dataset.issue, 'dark,bright');
    assert.equal(panel.node.querySelector('.issue-chips [data-issue="exact_duplicate"]').getAttribute('aria-disabled'), 'true');
    assert.equal(panel.node.querySelector('.issue-chips [data-issue="dark"]').hasAttribute('aria-disabled'), false);
    panel.node.querySelector('.issue-chips [data-issue=""]').click();
    await wait();
    assert.equal(panel.node.querySelector('.issue-chips [aria-checked="true"]').dataset.issue, '');
    assert.equal(panel.node.querySelector('.issue-chips [data-issue="dark,bright"]'), null);   // no image of its own: its chip goes
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#2251: one map only: no preview beside the problems, and "Show on the map" sends the images of the problem to Explore', async () => {
  setMessages({ 'cur.on_map': 'Show on the map' }, 'en');
  const loads = [];
  const listeners = [];
  const picks = [];
  let ready = false;
  const explore = {
    mounted: false, mapRead: () => true, mapReady: () => ready, points: () => ({ ids: ['a', 'b'], xy: [[0, 0], [1, 1]], group: [0, 0] }),
    mapInfo: () => ({ total: 2, clusters: [{ group: 0, size: 2 }], noise: 0 }), compute: () => {}, showSimilar: () => {},
    loadMap: async () => { loads.push('map'); }, onMap: (fn) => listeners.push(fn), showPicks: async (ids) => { picks.push(ids); },
  };
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: { explore }, watchers: [], subtabs: {} };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const ids = url.includes('ids_only=true');
    const body = ids ? { total: 2, ids: ['a', 'c'] } : url.includes('/images') ? { total: 2, items: [] } : { totals: { measured: 3, active: 3 }, issues: { blurry: 2 }, flagged: 2, thresholds: {} };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await settle();
    assert.deepEqual(loads, ['map'], 'the map is asked of Explore, not read again here');
    assert.equal(panel.node.querySelector('.cur-side, .sim-canvas'), null, 'no second map beside the problems');
    assert.equal(panel.node.querySelector('[data-act="on-map"]'), null, 'no map yet: no button');
    ready = true;
    listeners[0]();   // Explore computed a map
    const show = panel.node.querySelector('[data-act="on-map"]');
    assert.equal(show.textContent, 'Show on the map');
    assert.equal(asked.filter((u) => u.includes('ids_only=true')).length, 0, 'the ids are read on the click only');
    show.click();
    await settle();
    assert.match(asked.find((u) => u.includes('ids_only=true')), /status=active&issue=any&ids_only=true/);   // the problems are chosen first
    assert.deepEqual(picks, [['a', 'c']]);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#1870: a chip chosen goes into the address, and opening the step on that address chooses it again', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path.endsWith('/images') && !url.includes('facets=true')) asked.push(new URL(url, 'http://localhost').searchParams.get('issue'));   // not the read of the tags
    const summary = { totals: { measured: 4, active: 4 }, issues: { dark: 0, blurry: 3 }, flagged: 3, thresholds: { dark: 40 } };
    const body = path.endsWith('/images') ? { total: 3, items: [] } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const open = async () => {
    const ctx = { tab: 'curation', project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
    const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
    document.body.appendChild(panel.node);
    await panel.mount();
    await wait();
    return panel;
  };
  try {
    window.history.replaceState(null, '', '/projects/6#curation');
    let panel = await open();
    assert.equal(window.location.search, '?problem=any', 'the first look (only with issues) is in the address once the grid shows it');
    panel.node.querySelector('[data-issue="blurry"]').click();
    await wait();
    assert.equal(window.location.search, '?problem=blurry');
    panel.node.remove();
    asked.length = 0;
    panel = await open();   // F5 or Back: the same address
    assert.equal(panel.node.querySelector('[data-issue="blurry"]').getAttribute('aria-checked'), 'true');
    assert.deepEqual(asked, ['blurry']);
    panel.node.querySelector('[data-issue=""]').click();
    await wait();
    assert.equal(window.location.search, '?problem=none');
    panel.node.remove();
    panel = await open();   // "every image" chosen on purpose is not turned into "only with issues" again
    assert.equal(panel.node.querySelector('[data-issue=""]').getAttribute('aria-checked'), 'true');
    panel.node.remove();
  } finally {
    globalThis.fetch = real;
    window.history.replaceState(null, '', '/');
  }
});

test('#1870: the tab shown by the stepper just before the mount does not erase the problem of the address (F5)', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    const summary = { totals: { measured: 4, active: 4 }, issues: { dark: 2, blurry: 1 }, flagged: 3, thresholds: {} };
    const body = path.endsWith('/images') ? { total: 2, items: [] } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const ctx = { tab: 'curation', project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  try {
    window.history.replaceState(null, '', '/projects/6?problem=dark#curation');
    SECTIONS.tabs[0].onShow();   // the stepper runs the onShow of the open tab, then mounts the step
    assert.equal(window.location.search, '?problem=dark');
    await panel.mount();
    await wait();
    assert.equal(panel.node.querySelector('[data-issue="dark"]').getAttribute('aria-checked'), 'true');
    assert.equal(window.location.search, '?problem=dark');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    window.history.replaceState(null, '', '/');
  }
});

test('#2053: coming back to the step reads the counts once and does not reopen the step (no request loop)', async () => {
  const ctx = { project: { id: 6, counts: { active: 2, excluded: 0 } }, jobs: [], panels: {}, watchers: [] };
  const calls = { project: 0, counts: 0 };
  let panel = null;
  const page = {
    ctx, projectId: 6, renderStepper: () => {}, jobStarted: async () => {}, kindActive: () => false, tabsView,
    /* the real refreshProject ends with showTab(), which calls panel.show() again of the step that is open */
    refreshProject: async () => { calls.project += 1; if (calls.project < 50) await panel.show(); return true; },
    refreshCounts: async () => { calls.counts += 1; },
  };
  panel = curationPanel(page);
  document.body.appendChild(panel.node);
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(url.includes('/images') ? { total: 0, items: [] } : {}) });
  try {
    await panel.mount();
    await settle();
    await panel.show();
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
  assert.equal(calls.project, 0, 'show() must not call refreshProject');
  assert.equal(calls.counts, 1);
});

/** Mounts the step on a project of one image, in the `view` tab, with that image selected; returns the panel and the POSTs made. */
async function withSelection(view) {
  const ctx = { project: { id: 8, counts: { active: 1 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 8, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView, showTab: () => {} });
  document.body.appendChild(panel.node);
  const posted = [];
  globalThis.fetch = async (url, init) => {
    const path = url.split('?')[0];
    if (init && init.method === 'POST') posted.push(path);
    const query = new URLSearchParams(url.split('?')[1]);
    const body = path.endsWith('/images')
      ? { total: 1, items: [], ids: query.get('ids_only') ? ['a'] : undefined }
      : { '/api/projects/8/curation': { totals: { measured: 1, active: 1 }, flagged: 0, issues: {}, thresholds: {} }, '/api/projects/8/curation/suggested': { total: 0, kinds: {} } }[path] || { changed: 1, ids: ['a'], deleted: 1 };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  await panel.mount();
  await wait();
  if (view !== 'active') { panel.node.querySelector(`[data-view="${view}"]`).click(); await wait(); }
  panel.node.querySelector('[data-act="all"]').click();
  await wait();
  return { panel, posted };
}

test('Exclude and Restore on a selection run once however often they are clicked (#430, #2093)', async () => {
  setMessages({ 'cur.exclude': 'Exclude', 'cur.restore': 'Restore', 'cur.delete': 'Delete', 'cur.select_first': 'Select images first' }, 'en');
  const real = globalThis.fetch;
  document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
  try {
    const { panel, posted } = await withSelection('active');
    const exclude = panel.node.querySelector('[data-act="exclude"]');
    assert.equal(exclude.disabled, false, 'enabled with a selection');
    exclude.click(); exclude.click();
    await wait();
    assert.deepEqual(posted, ['/api/projects/8/images/exclude']);
    panel.node.querySelector('[data-act="clear"]')?.click();   // the toggle, while something is still selected (#3569)
    await wait();
    const idle = panel.node.querySelector('[data-act="exclude"]');
    assert.equal(idle.disabled, false, 'Exclude keeps the keyboard focus (#3856)');
    assert.equal(idle.getAttribute('aria-disabled'), 'true', 'Exclude stays in the row, off, with nothing selected');
    assert.match(idle.getAttribute('aria-label'), /Exclude\. /, 'and its name says why');
    idle.click();
    await wait();
    assert.deepEqual(posted, ['/api/projects/8/images/exclude'], 'a click while it is off does nothing');
    assert.equal(panel.node.querySelector('[data-act="clear"]'), null, 'the toggle is Select all again (#3569)');
    assert.ok(panel.node.querySelector('[data-act="all"]'));
    panel.node.remove();
    const second = await withSelection('excluded');
    const restore = second.panel.node.querySelector('[data-act="restore"]');
    assert.equal(second.panel.node.querySelector('[data-act="delete"]').getAttribute('aria-disabled'), null, 'Delete is on with a selection');
    restore.click(); restore.click();
    await wait();
    assert.deepEqual(second.posted, ['/api/projects/8/images/restore']);
    second.panel.node.remove();
  } finally {
    globalThis.fetch = real;
    document.getElementById('toasts')?.remove();
  }
});

test('#2298: the FiftyOne buttons follow the language switch, also the one left out of the page before the analysis', async () => {
  setMessages({ 'cur.open_fo': 'Open in FiftyOne (view only)', 'cur.pull_fo': 'Bring exclusions from FiftyOne' }, 'en');
  let measured = 0;
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/suggested') ? { total: 0 } : { totals: { measured, active: 2 }, thresholds: {} };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const ctx = { project: { id: 9, counts: {} }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 9, renderStepper() {}, refreshProject: async () => true, refreshCounts: async () => {}, jobStarted: async () => {}, kindActive: () => false, tabsView });
  document.body.appendChild(panel.node);
  const texts = () => [...panel.node.querySelectorAll('.cur-step-actions button, .cur-callout-actions button')].map((b) => b.textContent).filter((x) => x !== 'cur.analyze');
  try {
    await panel.mount();
    await settle();
    panel.mounted = true;
    assert.deepEqual(texts(), [], '#3319: no FiftyOne before the analysis');
    setMessages({ 'cur.open_fo': 'Abrir no FiftyOne (só olhar)', 'cur.pull_fo': 'Trazer exclusões do FiftyOne' }, 'pt-BR');
    document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
    measured = 2;
    panel.refresh();
    await settle();
    assert.ok(texts().includes('Trazer exclusões do FiftyOne'), texts().join(' | '));
    assert.ok(texts().includes('Abrir no FiftyOne (só olhar)'), 'the button left out before the analysis comes in the new language');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#2520 and the address: the problem filter and the tag go in the address only while Problems is the open tab, and come back with it', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    if (path.endsWith('/images')) asked.push(new URL(url, 'http://localhost').searchParams);
    const summary = { totals: { measured: 4, active: 4 }, issues: { dark: 0, blurry: 3 }, flagged: 3, thresholds: { dark: 40 } };
    const body = path.endsWith('/images') ? { total: 3, items: [], facets: { tags: { night: 2 } } } : path.endsWith('/curation') ? summary : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    window.history.replaceState(null, '', '/projects/6?tag=night#curation/problems');
    const ctx = { tab: 'curation', project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
    const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, tabsView });
    document.body.appendChild(panel.node);
    await panel.mount();
    await wait();
    assert.equal(window.location.search, '?tag=night&problem=any');
    assert.ok(asked.some((q) => q.get('tags') === 'night' && q.get('issue') === 'any'), 'the grid asks for the images with the tag and the problems');
    assert.equal(panel.node.querySelector('#cur-tag').value, 'night');
    SECTIONS.open = 'labelcheck';   // Label check and Distribution have neither
    SECTIONS.tabs.find((x) => x.id === 'labelcheck').onShow();
    assert.equal(window.location.search, '');
    SECTIONS.open = 'problems';
    SECTIONS.tabs.find((x) => x.id === 'problems').onShow();
    assert.equal(window.location.search, '?tag=night&problem=any');
    ctx.tab = 'images';   // on another step the filter of Curation stays out of the address
    window.history.replaceState(null, '', '/projects/6#images');
    SECTIONS.tabs.find((x) => x.id === 'problems').onShow();
    assert.equal(window.location.search, '');
    panel.node.remove();
  } finally {
    SECTIONS.open = 'problems';
    globalThis.fetch = real;
    window.history.replaceState(null, '', '/');
  }
});
