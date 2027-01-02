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

test('the Curation step loads the analysis, updates the step bar and draws the not-analyzed notice', async () => {
  let stepper = 0;
  const ctx = { project: { id: 6, counts: { active: 2 } }, jobs: [], panels: {}, watchers: [] };
  const page = {
    ctx, projectId: 6, renderStepper: () => { stepper += 1; }, refreshProject: async () => true,
    jobStarted: async () => {}, kindActive: () => false,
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
  assert.ok(stepper >= 1, 'the step bar knows the analysis (and the map read by the step, #3973)');
  assert.equal(ctx.project.counts.analyzed, 0);
  assert.match(panel.node.textContent, /not been analyzed/);
  const notice = panel.node.querySelector('.cur-notice');
  assert.ok(notice.closest('.cur-head'), '#1399: the notice sits beside the actions of the step');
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
  const panel = curationPanel({ ctx, projectId: 7, renderStepper() {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
  document.body.appendChild(panel.node);
  try {
    globalThis.fetch = answer({ task: 'detection', images: 3, annotated: 2, without_annotations: 1, boxes: 0, classes: [{ name: 'car', objects: 2, images: 2 }], objects_per_image: [], box_area: [] });
    await panel.mount();
    await settle();
    panel.node.querySelector('.issue-chips [data-issue="distribution"]').click();   // its tile opens its panel (#3973)
    await settle();
    const box = panel.node.querySelector('.cur-main .dist-box');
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

test('#340, #1735, #2275: after the analysis a rare check with no image is left out, a core one is disabled, and Save limits refuses a contradiction', async () => {
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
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
    assert.equal(panel.node.querySelector('[data-issue="exact_duplicate"]').getAttribute('aria-disabled'), 'true', '#2275: a core check with no image stays, disabled');
    assert.equal(panel.node.querySelector('[data-issue="dark"]').hasAttribute('aria-disabled'), false, '#4124: but one with limits opens its panel');
    assert.ok(panel.node.querySelector('[data-issue="small"]') && panel.node.querySelector('[data-issue="odd_aspect"]'), '#4124: the checks with limits always show once analyzed');
    assert.equal(panel.node.querySelector('[data-issue="file_missing"]'), null, 'a rarer check with no image is left out');
    assert.equal(panel.node.querySelector('[data-issue="blurry"]').hasAttribute('aria-disabled'), false);
    assert.equal(panel.node.querySelector('[data-issue=""]').hasAttribute('aria-disabled'), false);
    assert.equal(panel.node.querySelector('#cur-limits'), null, '#4124: no Limits panel apart');
    panel.node.querySelector('[data-issue="blurry"]').click();
    await wait();
    const form = panel.node.querySelector('.cur-check-panel .th-form');   // #4124: the limits sit in the panel of the check
    form.querySelector('[name="blur_floor"]').value = '20';
    form.querySelector('[name="blur_ceiling"]').value = '5';
    form.dispatchEvent(new window.Event('submit', { cancelable: true }));
    await wait();
    assert.deepEqual(sent, []);   // nothing is sent
    assert.equal(form.querySelector('[role="alert"]').hidden, false);
    assert.equal(form.querySelector('[name="blur_ceiling"]').getAttribute('aria-invalid'), 'true');
    assert.equal(form.querySelector('details').open, true);   // Advanced opens on the refused limit
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#340, #4124: a limit sits under its histogram in the panel of its check, the buttons say what they select, and before the analysis only Analyze is offered', async () => {
  setMessages({
    'cur.select_all_n': 'Select all ({n})', 'cur.select_suggested_n': 'Select suggested ({n})', 'cur.select_suggested': 'Select suggested',
    'cur.pull_fo': 'Pull', 'cur.open_fo': 'Open', 'threshold.dark': 'Dark', 'threshold.min_side': 'Small', 'cur.tile_not_run': 'Not run',
  }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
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
    assert.ok(pending.every((b) => b.getAttribute('aria-disabled') === 'true' && b.querySelector('.cur-tile-count').textContent === 'Not run'), '#3319, #3978: each one is not pressable and says Not run, never a dash');
    assert.equal(panel.node.querySelector('.cur-check-panel'), null, '#3650: no panel of a check before the analysis');
    assert.equal(panel.node.querySelector('.issue-chips').hidden, false);
    assert.equal(panel.node.querySelector('[data-act="suggested"]'), null, '#2636: no Select suggested before the analysis');
    assert.ok(panel.node.querySelector('.toolbar .sel-line'), '#2636: the scope line ends the row of the selection buttons');
    assert.ok(panel.node.querySelector('.cur-top .cur-scope'), '#2636, #3973: the task picker heads the one screen');
    assert.equal(panel.node.querySelector('.cur-limits'), null);   // nor limits
    measured = 4;
    await panel.refresh();
    await wait();
    assert.equal(buttons().length, 1, '#3979: one ⋯ menu, no Thresholds');
    panel.node.querySelector('.cur-actions .cur-more').click();
    assert.ok([...panel.node.querySelectorAll('.cur-actions [role="menuitem"]')].some((x) => x.textContent === 'Pull'), 'Pull is in it');
    panel.node.querySelector('.cur-actions .cur-more').click();
    assert.equal(panel.node.querySelector('#cur-limits'), null, '#4124: no Limits panel apart');
    assert.equal(panel.node.querySelector('[data-testid="cur-clean"]'), null, 'a project with problems has no "all clear" line');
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
    assert.equal(group.querySelectorAll('.cur-tile.is-pending').length, 0, 'no "Not run" once analyzed');
    assert.ok(group.querySelector('[data-issue="blurry"]').classList.contains('is-empty'));
    assert.deepEqual([...group.querySelectorAll('button')].filter((b) => b.tabIndex === 0).map((b) => b.dataset.issue), ['*']);   // one Tab stop: the chosen chip
    group.querySelector('[data-issue="*"]').focus();
    group.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    assert.equal(group.querySelector('[aria-checked="true"]').dataset.issue, 'dark', '#4221: the checks with limits at 0 wait at the end of the row');
    group.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    assert.equal(group.querySelector('[aria-checked="true"]').dataset.issue, 'odd_aspect', '#4124: a check with limits at 0 can be chosen');
    group.querySelector('[data-issue="dark"]').click();
    await wait();
    assert.equal(group.querySelector('[aria-checked="true"]').dataset.issue, 'dark');
    assert.equal(panel.node.querySelector('.cur-check-panel').dataset.issue, 'dark');
    const limit = panel.node.querySelector('.cur-check-panel .cur-limit');   // #4124: the limit of the check in its panel
    assert.ok(limit.querySelector('.hist') && limit.querySelector('input[type="range"][name="dark"]'), 'dark sits under the brightness histogram');
    assert.equal(limit.querySelectorAll('line.hist-limit').length, 1, 'the chart marks the limit of this check only');
    assert.equal(panel.node.querySelector('.cur-check-panel [name="min_side"]'), null, 'the limits of the other checks are in their own panels');
    assert.equal(panel.node.querySelector('.cur-check-panel .th-form button[type="submit"]').disabled, true, 'Save limits waits for a change');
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


test('#336, #3974, #3979: once analysed, the top holds no primary: the suggestions are selected, then excluded in the bar; "reset" is last of the ⋯ menu', async () => {
  setMessages({ 'cur.reanalyze': 'Analyze again', 'cur.reset': 'Reset analysis', 'cur.more': 'More', 'next.go': 'Go to {step}', 'step.annotations': 'Annotations' }, 'en');
  const shown = [];
  const ctx = { project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, showTab: (step) => shown.push(step) });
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
    assert.equal(panel.node.querySelector('.btn.primary'), null, 'nothing is excluded from the top (the map without points offers a plain button, #3973)');
    assert.equal(panel.node.querySelector('[data-act="exclude-suggested"]'), null);
    assert.ok(panel.node.querySelector('.toolbar [data-act="suggested"]'), 'Select suggested, then Exclude, in the bar');
    assert.equal(panel.node.querySelector('.quiet-danger'), null, 'no red "reset" next to the safe actions');
    panel.node.querySelector('.cur-actions .cur-more').click();   // #3979: the actions of the step are in one ⋯ menu
    const reset = panel.node.querySelector('#cur-reset');
    assert.ok(reset && reset.classList.contains('is-danger'));
    assert.equal(reset.previousElementSibling.getAttribute('role'), 'separator', 'apart from the safe actions');
    assert.equal(panel.node.querySelector('#cur-reanalyze').textContent, 'Analyze again', 'the first of them');
    panel.node.querySelector('.cur-actions .cur-more').click();
    const next = panel.node.querySelector('[data-act="next-step"]');
    assert.ok(next && !next.classList.contains('primary'));
    next.click();
    assert.deepEqual(shown, ['annotations']);   // step 3 leads to step 4 (#1397)
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    document.getElementById('toasts')?.remove();
  }
});

test('#2275, #3973: one row of tiles filters by problem and opens the panels of the other checks; the actions share the line of the notice', async () => {
  setMessages({ 'cur.tile.exact_duplicates': 'Same image (equal hash)', 'cur.tile.exact_duplicates.short': 'Same image', 'cur.find.exact_duplicate': 'Same hash as another', 'issue.blurry': 'Blurry' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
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
    await panel.mount();
    await wait();
    assert.equal(panel.node.querySelector('.cur-tiles'), null, 'no second filter above the tabs');
    const head = panel.node.querySelector('.cur-head');
    assert.ok(head.contains(panel.node.querySelector('.cur-step-actions')), 'the actions are in the Problems tab, beside the notice');
    const keys = [...panel.node.querySelectorAll('.issue-chips [data-issue]')].map((b) => b.dataset.issue);
    const parts = keys.indexOf('search');
    assert.deepEqual(keys.slice(parts, parts + 4), ['search', 'similar', 'labelcheck', 'distribution'], 'no tabs: the other checks are tiles too');
    assert.deepEqual(keys.slice(parts + 4), ['dark', 'bright', 'low_contrast', 'small', 'odd_aspect'], '#4221: the checks with limits that found nothing come last');
    assert.equal(panel.node.querySelector('.tabs [data-tab]'), null);
    assert.equal(chip('labelcheck').querySelector('.cur-tile-count').textContent, '3', 'the suspicious annotations count on their tile');
    assert.equal(chip('*').querySelector('.cur-tile-count').textContent, '2');
    assert.equal(chip('exact_duplicate').textContent, '1Same imageSame hash as another', '#3650: the short name on the tile, its line says the hash is equal');
    assert.equal(chip('dark').hasAttribute('aria-disabled'), false, '#4124: a check with limits at 0 still opens its panel, to loosen them');
    assert.equal(chip('dark').querySelector('.cur-tile-count').textContent, '0');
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

test('#2318: before the summary comes, an analyzed project already has the row of the chips', async () => {
  const ctx = { project: { id: 6, counts: { active: 4, analyzed: 4 }, steps: { curation: 'analyzed' } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
  document.body.appendChild(panel.node);
  const real = globalThis.fetch;
  globalThis.fetch = () => new Promise(() => {});   // the summary never comes
  try {
    panel.mount();
    assert.equal(panel.node.querySelector('.issue-chips').hidden, false);
    assert.ok(panel.node.querySelector('.cur-next').children.length, 'the next step is there from the start');
    assert.equal(panel.node.lastElementChild, panel.node.querySelector('.cur-next'), 'the way on closes the step, as in Training (#3651)');
    assert.equal(panel.node.querySelector('.cur-notice p'), null, 'every image measured: no line that says so');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#1049: the toast after excluding offers "View excluded", which opens the Excluded tab', async () => {
  setMessages({ 'cur.excluded_n_one': '{n} excluded.', 'cur.excluded_n_other': '{n} excluded.', 'cur.view_excluded': 'View excluded', 'cur.tab_excluded': 'Excluded', 'cur.tab_active': 'Active', 'sel.scope': 'Scope: {scope}.', 'sel.excluded': 'the excluded images', 'sel.everything': 'every image' }, 'en');
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { this.dataset.scrolled = 'yes'; };
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  document.body.appendChild(toasts);
  const ctx = { project: { id: 7, counts: { active: 2, excluded: 0 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 7, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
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
    panel.node.querySelector('.toolbar [data-act="suggested"]').click();   // Select suggested, then Exclude (#3974)
    await wait();
    panel.node.querySelector('.toolbar [data-act="exclude"]').click();
    panel.node.querySelector('#cur-exclude-blurry').click();   // the reason (#3977)
    await wait();
    document.querySelector('dialog').close('ok');
    await wait();
    const action = toasts.querySelector('[data-act="view-excluded"]');
    assert.ok(action, 'the toast has the action');
    assert.equal(action.textContent, 'View excluded');
    action.click();
    await wait();
    assert.equal(panel.node.querySelector('[data-view="excluded"]').getAttribute('aria-pressed'), 'true');
    assert.equal(panel.node.querySelector('[data-view="excluded"]').parentElement.dataset.scrolled, 'yes');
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
  setMessages({ 'cur.kept_reason': 'Kept: {reason}', 'cur.keep_this': 'Keep this one', 'cur.groups_count_one': '{n} group', 'cur.groups_count_other': '{n} groups', 'cur.role.unlabeled': 'Not annotated' }, 'en');
  const ctx = { project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
  document.body.appendChild(panel.node);
  const summary = (kept, reason) => ({
    totals: { measured: 4, active: 4 }, issues: { near_duplicate: 1 }, flagged: 1, thresholds: {},
    counts: { exact_duplicates: 1, suspicious_annotations: 2, low_uniqueness: 1 },
    duplicate_groups: [{ kept, images: kept === 'a' ? ['a', 'b'] : ['b', 'a'], reason }],
    keep_reasons: { area: { en: 'larger area' }, manual: { en: 'chosen by hand' } },
  });
  const posts = [];
  let current = summary('a', 'area');
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const path = url.split('?')[0];
    if (init.method === 'POST') posts.push([path, JSON.parse(init.body)]);
    const names = { a: 'street_01.jpg', b: 'street_01_copy.jpg' };
    const cards = (g) => ({ groups_total: 1, groups: [{ id: g.kept, kept: g.kept, reason: g.reason, images: g.images.map((id) => ({ id, name: names[id], role: 'unlabeled' })) }] });
    if (init.method === 'POST') current = summary('b', 'manual');
    const body = path.endsWith('/curation/duplicates') ? cards(current.duplicate_groups[0])
      : path.endsWith('/curation/keep') ? current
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
    assert.equal(groups.querySelector('[data-image="b"] .cur-role').textContent, 'Not annotated');   // #3982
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
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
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
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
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

test('#2251, #3973: one map only, in the step: "Show on the map" selects the images of the problem on it', async () => {
  setMessages({ 'cur.on_map': 'Show on the map' }, 'en');
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  document.body.appendChild(toasts);
  const shown = [];
  const ctx = { tab: 'curation', project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [], subtabs: {} };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, showTab: (step) => shown.push(step) });
  document.body.appendChild(panel.node);
  let points = 0;
  const asked = [];
  const real = globalThis.fetch;
  const map = { status: 'done', method: 'tsne', groups: [{ group: 0, size: 3, typical: 'a' }], points_count: 3, points_version: 'v1', points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0, 1], [1, 1]], group: [0, 0, 0] } };
  globalThis.fetch = async (url) => {
    asked.push(url);
    const path = url.split('?')[0];
    if (path === '/api/projects/6/curation/similarity') points = map.points_count;
    const body = url.includes('ids_only=true') ? { total: 2, ids: ['a', 'c'] } : path.endsWith('/images') ? { total: 2, items: [] }
      : path === '/api/projects/6/curation/similarity' ? (points ? map : {}) : path === '/api/projects/6/curation' ? { totals: { measured: 3, active: 3 }, issues: { blurry: 2 }, flagged: 2, thresholds: {} } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    await settle();
    assert.equal(panel.node.querySelectorAll('section.sim:not(.cpair, .cur-similar)').length, 1, 'one map, in the step');
    assert.equal(panel.node.querySelector('.cur-side'), null, 'no second map beside the problems');
    assert.equal(panel.mapReady(), true);
    const show = panel.node.querySelector('[data-act="on-map"]');
    assert.equal(show.textContent, 'Show on the map');
    assert.equal(asked.filter((u) => u.includes('ids_only=true')).length, 0, 'the ids are read on the click only');
    show.click();
    await settle();
    assert.match(asked.find((u) => u.includes('ids_only=true')), /status=active&issue=any&ids_only=true/);   // the problems are chosen first
    assert.deepEqual(shown, ['curation']);
    assert.doesNotMatch(toasts.textContent, /sel.round_none/, 'the images were found on the map');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
    toasts.remove();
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
    const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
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
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
  document.body.appendChild(panel.node);
  try {
    window.history.replaceState(null, '', '/projects/6?problem=dark#curation');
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
    ctx, projectId: 6, renderStepper: () => {}, jobStarted: async () => {}, kindActive: () => false,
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
  const panel = curationPanel({ ctx, projectId: 8, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, showTab: () => {} });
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
  setMessages({ 'cur.exclude': 'Exclude', 'cur.restore': 'Restore', 'cur.delete': 'Delete' }, 'en');
  const real = globalThis.fetch;
  document.body.insertAdjacentHTML('beforeend', '<div id="toasts"></div>');
  try {
    const { panel, posted } = await withSelection('active');
    const exclude = panel.node.querySelector('[data-act="exclude"]');
    assert.equal(exclude.disabled, false, 'enabled with a selection');
    exclude.click();
    panel.node.querySelector('#cur-exclude-manual').click();
    await wait();
    assert.deepEqual(posted.filter((p) => p.endsWith('/exclude')), ['/api/projects/8/images/exclude']);
    panel.node.querySelector('[data-act="clear"]')?.click();   // the toggle, while something is still selected (#3569)
    await wait();
    assert.equal(panel.node.querySelector('[data-act="exclude"]'), null, 'with nothing selected Exclude leaves the bar, no button waits disabled (#4116)');
    assert.equal(panel.node.querySelector('[data-act="annotate"]'), null, 'nor Annotate');
    assert.ok(!panel.node.querySelector('.toolbar').classList.contains('btn-even'), 'each button as wide as its text (#4116)');
    assert.deepEqual(posted.filter((p) => p.endsWith('/exclude')), ['/api/projects/8/images/exclude']);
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

test('#3979: after the analysis the head has one ⋯ menu: analyze again, FiftyOne, and apart in red erase the analysis', async () => {
  setMessages({ 'cur.open_fo': 'Open in FiftyOne (view only)', 'cur.pull_fo': 'Bring exclusions from FiftyOne' }, 'en');
  let measured = 0;
  let busy = '';
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/suggested') ? { total: 0 } : { totals: { measured, active: 2 }, thresholds: {} };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const ctx = { project: { id: 9, counts: {} }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 9, renderStepper() {}, refreshProject: async () => true, refreshCounts: async () => {}, jobStarted: async () => {}, kindActive: (kind) => kind === busy });
  document.body.appendChild(panel.node);
  const head = () => [...panel.node.querySelectorAll('.cur-step-actions button')];
  const items = () => [...panel.node.querySelectorAll('.cur-step-actions [role="menuitem"]')];
  try {
    await panel.mount();
    await settle();
    panel.mounted = true;
    assert.deepEqual(head(), [], '#3319: nothing before the analysis, the notice offers it');
    setMessages({ 'cur.open_fo': 'Abrir no FiftyOne (só olhar)', 'cur.pull_fo': 'Trazer ignoradas do FiftyOne', 'cur.reset': 'Zerar análise', 'cur.fo_opening': 'O FiftyOne já está abrindo.' }, 'pt-BR');
    document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
    measured = 2;
    panel.refresh();
    await settle();
    assert.equal(head().length, 1, 'one button in the head');
    assert.equal(head()[0].getAttribute('aria-haspopup'), 'menu');
    head()[0].click();
    assert.deepEqual(items().map((x) => x.querySelector('.menu-label').textContent), ['cur.reanalyze', 'Abrir no FiftyOne (só olhar)', 'Trazer ignoradas do FiftyOne', 'Zerar análise'], 'built when it opens: in the language now in use (#2298)');
    assert.ok(items().at(-1).classList.contains('is-danger'), 'erasing the analysis is red');
    assert.ok(panel.node.querySelector('.cur-step-actions .menu-sep'), 'and apart');
    head()[0].click();
    busy = 'fiftyone';
    head()[0].click();
    const open = items().find((x) => x.textContent.startsWith('Abrir no FiftyOne'));
    assert.equal(open.getAttribute('aria-disabled'), 'true', 'not twice while it opens');
    assert.match(open.textContent, /já está abrindo/);
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#2520, #3973 and the address: the tile chosen and the tag go in the address while the step is on screen, a panel tile too', async () => {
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
    const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
    document.body.appendChild(panel.node);
    await panel.mount();
    await wait();
    assert.equal(window.location.hash, '#curation', 'the old tab of the address is the step');
    assert.equal(window.location.search, '?tag=night&problem=any');
    assert.ok(asked.some((q) => q.get('tags') === 'night' && q.get('issue') === 'any'), 'the grid asks for the images with the tag and the problems');
    assert.equal(panel.node.querySelector('#cur-tag').value, 'night');
    panel.node.querySelector('.issue-chips [data-issue="labelcheck"]').click();
    await wait();
    assert.match(window.location.search, /problem=labelcheck/, 'the panel tile chosen comes back after F5');
    assert.equal(panel.node.querySelector('.cur-browse').hidden, true, 'its panel stands alone, without the grid of every image');
    panel.node.querySelector('.issue-chips [data-issue="*"]').click();
    await wait();
    assert.equal(window.location.search, '?tag=night&problem=any');
    assert.equal(panel.node.querySelector('.cur-browse').hidden, false);
    ctx.tab = 'images';   // on another step the filter of Curation stays out of the address
    window.history.replaceState(null, '', '/projects/6#images');
    panel.node.querySelector('.issue-chips [data-issue="blurry"]').click();
    await wait();
    assert.equal(window.location.search, '');
    panel.node.remove();
  } finally {
    globalThis.fetch = real;
    window.history.replaceState(null, '', '/');
  }
});

test('#3973: an old address of a tab of Explore or Curation opens its tile', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    const body = path.endsWith('/images') ? { total: 0, items: [] } : path.endsWith('/curation') ? { totals: { measured: 4, active: 4 }, issues: {}, flagged: 0, thresholds: {} } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    for (const [hash, tile] of [['#curation/similar', 'similar'], ['#curation/low', 'low'], ['#curation/distribution', 'distribution']]) {
      window.history.replaceState(null, '', `/projects/6${hash}`);
      const ctx = { tab: 'curation', project: { id: 6, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
      const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
      document.body.appendChild(panel.node);
      await panel.mount();
      await wait();
      assert.equal(panel.node.querySelector('.issue-chips [aria-checked="true"]').dataset.issue, tile, hash);
      assert.equal(window.location.hash, '#curation');
      panel.node.remove();
    }
  } finally {
    globalThis.fetch = real;
    window.history.replaceState(null, '', '/');
  }
});

test('#3973: the map and the tiles share the one grid of the step: a cluster, a similar image or a tile is what it shows', async () => {
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  const ctx = { tab: 'curation', project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [], subtabs: {} };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, showTab: () => {} });
  document.body.appendChild(panel.node);
  const map = { status: 'done', method: 'tsne', groups: [{ group: 0, size: 2, typical: 'a' }], points_count: 3, points_version: 'v1', points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0, 1], [1, 1]], group: [0, 0, -1] } };
  const grid = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = url.split('?')[0].replace(/\/images\/list$/, '/images');   // #4533: a list of ids goes in the body of a POST
    const params = new URL(url, 'http://localhost').searchParams;
    if (url.includes('/images/list?')) params.set('ids', JSON.parse(init.body).ids.join(','));
    if (path === '/api/projects/6/images') grid.push(params);
    const body = path === '/api/projects/6/images' ? { total: 2, items: [] } : path === '/api/projects/6/curation/similarity' ? map
      : path === '/api/projects/6/curation' ? { totals: { measured: 3, active: 3 }, issues: { blurry: 2 }, flagged: 2, thresholds: {} }
        : path === '/api/projects/6/curation/selection/summary' ? { size: 2, annotated: 0.5, preannotated: 0, mix: { classes: [{ name: 'a' }], others: { count: 0 } } } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const heard = [];
  try {
    await panel.mount();
    panel.mounted = true;   // as the stepper marks it
    await settle();
    panel.onMap(() => heard.push('map'));
    assert.equal(panel.mapRead(), true);
    assert.equal(panel.mapBusy(), false);
    assert.equal(typeof panel.mapStatus(), 'string');
    assert.deepEqual(panel.points().ids, ['a', 'b', 'c']);
    assert.ok(panel.mapInfo());
    await panel.loadMap(true);
    const bar = panel.node.querySelector('#sim-scope');
    bar.value = 'cluster:0';
    bar.dispatchEvent(new window.Event('change'));
    await settle();
    assert.equal(grid.at(-1).get('group'), '0', 'the cluster chosen on the map fills the grid');
    assert.equal(panel.node.querySelector('.issue-chips [aria-checked="true"]'), null, 'no tile is chosen meanwhile');
    panel.node.querySelector('.issue-chips [data-issue="blurry"]').click();
    await settle();
    assert.equal(grid.at(-1).get('issue'), 'blurry', 'a tile takes the grid back');
    assert.equal(grid.at(-1).get('group'), null);
    panel.showSimilar({ id: 'a', name: 'a.png' });
    await settle();
    assert.equal(grid.at(-1).get('similar_to'), 'a');
    panel.checkScope('cluster:0', 'Cluster 1', null);
    await settle();
    assert.equal(panel.node.querySelector('.issue-chips [aria-checked="true"]').dataset.issue, 'labelcheck', '"Check labels" of the map opens its tile');
    await panel.showPicks(['a']);
    assert.ok(heard.length >= 1, 'a step that listens hears of the map read again');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#3975: one selection: the images selected on the map fill the grid and the actions count them; a tile lets them go', async () => {
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  setMessages({ 'cur.exclude': 'Exclude' }, 'en');
  const ctx = { tab: 'curation', project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [], subtabs: {} };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, showTab: () => {} });
  document.body.appendChild(panel.node);
  const map = { status: 'done', method: 'tsne', groups: [{ group: 0, size: 2, typical: 'a' }], points_count: 3, points_version: 'v1', points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0, 1], [1, 1]], group: [0, 0, -1] } };
  const grid = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const path = url.split('?')[0].replace(/\/images\/list$/, '/images');   // #4533: a list of ids goes in the body of a POST
    const params = new URL(url, 'http://localhost').searchParams;
    if (url.includes('/images/list?')) params.set('ids', JSON.parse(init.body).ids.join(','));
    if (path === '/api/projects/6/images') grid.push(params);
    const body = path === '/api/projects/6/images' ? { total: 2, items: [] } : path === '/api/projects/6/curation/similarity' ? map
      : path === '/api/projects/6/curation' ? { totals: { measured: 3, active: 3 }, issues: { blurry: 2 }, flagged: 2, thresholds: {} }
        : path === '/api/projects/6/curation/selection/summary' ? { size: 2, annotated: 0.5, preannotated: 0, mix: { classes: [{ name: 'a' }], others: { count: 0 } }, to_keep: 2 } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  try {
    await panel.mount();
    panel.mounted = true;   // as the stepper marks it
    await settle();
    const exclude = () => panel.node.querySelector('[data-act="exclude"]');
    assert.equal(exclude(), null, 'nothing selected yet: the actions are not in the bar (#4116)');
    await panel.showPicks(['a', 'b', 'z']);
    await settle();
    assert.equal(grid.at(-1).get('ids'), 'a,b', 'the grid shows the selection of the map (the image it lacks is left out)');
    assert.equal(exclude().getAttribute('aria-disabled'), null, 'the actions take the selection of the map');
    assert.match(panel.node.querySelector('.sel-line').textContent, /sel\.on_map_other/, 'the line says the map holds the selection');
    assert.ok(panel.node.querySelector('.toolbar [data-act="annotate"]').classList.contains('primary'), 'Annotate N leads the bar (#3974)');
    assert.equal(panel.node.querySelectorAll('.toolbar .btn.primary').length, 1, 'the one primary');
    assert.ok(panel.node.querySelector('.toolbar [data-act="view"]'));
    assert.ok(panel.node.querySelector('.toolbar .scope-actions'), 'the Actions menu (save, tag, check labels)');
    assert.ok(exclude().classList.contains('danger-outline'), 'Exclude is red, never the primary');
    assert.match(exclude().textContent, /cur\.exclude_n_other/, '#3977: Exclude N');
    assert.equal(exclude().getAttribute('aria-haspopup'), 'menu', '#3977: with the reasons');
    assert.match(panel.node.querySelector('.toolbar [data-act="keep"]').textContent, /cur\.keep_n_other/, '#3977: Keep N');
    assert.match(panel.node.querySelector('.sel-line').textContent, /sel\.part_annotated_one, sel\.part_unannotated_one; sel\.part_classes_one/, '#3977: what the selection holds');
    assert.ok(panel.node.querySelector('.toolbar [data-act="all"]'), '#4399: a partial selection keeps Select all (N) before the ×');
    const clear = panel.node.querySelector('.toolbar [data-act="clear"]');
    assert.ok(clear.classList.contains('icon-btn'), '#3977: the × of the Continuous Learning, not "Clear (N)"');
    assert.equal(clear.getAttribute('aria-label'), 'cur.clear_selection');
    clear.click();   // the one Clear: the map's ✕ is gone
    await settle();
    assert.equal(grid.at(-1).get('ids'), null, 'clearing ends the selection of the map');
    assert.equal(panel.node.querySelector('#sim-selbar'), null);
    await panel.showPicks(['a', 'b']);
    await settle();
    panel.node.querySelector('.issue-chips [data-issue="blurry"]').click();
    await settle();
    assert.equal(grid.at(-1).get('issue'), 'blurry');
    assert.equal(grid.at(-1).get('ids'), null, 'a tile replaces the selection');
    assert.equal(exclude(), null, 'and nothing is selected any more');
    assert.match(panel.node.querySelector('.sel-line').textContent, /sel\.shown_other/, '#3977: the line names the tile and its images');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#4115: "Select suggested" keeps to the tile chosen, and a tile without suggestions does not offer it', async () => {
  setMessages({ 'cur.select_suggested_n': 'Select suggested ({n})', 'cur.select_suggested': 'Select suggested' }, 'en');
  const ctx = { project: { id: 9, counts: { active: 4 } }, jobs: [], panels: {}, watchers: [] };
  const panel = curationPanel({ ctx, projectId: 9, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false });
  document.body.appendChild(panel.node);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const [path, query] = url.split('?');
    const issue = new URLSearchParams(query || '').get('issue');
    if (path.endsWith('/suggested')) asked.push(issue);
    const suggested = { any: { total: 3, kinds: { blurry: ['a'], near_duplicate: ['b', 'c'] } }, near_duplicate: { total: 2, kinds: { near_duplicate: ['b', 'c'] } } }[issue] || { total: 0, kinds: {} };
    const body = path.endsWith('/images') ? { total: 4, items: [] } : path.endsWith('/suggested') ? suggested
      : path.endsWith('/curation') ? { totals: { measured: 4, active: 4 }, flagged: 3, issues: { dark: 1, near_duplicate: 2 }, thresholds: {} } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const button = () => panel.node.querySelector('.toolbar [data-act="suggested"]');
  try {
    await panel.mount();
    await wait();
    assert.equal(asked.at(-1), 'any', 'the problems come first: the suggestions of that tile');
    assert.equal(button().textContent, 'Select suggested (3)');
    panel.node.querySelector('.issue-chips [data-issue="dark"]').click();
    await wait();
    assert.equal(asked.at(-1), 'dark');
    assert.equal(button(), null, 'a tile with no suggestion does not offer them');
    panel.node.querySelector('.issue-chips [data-issue="near_duplicate"]').click();
    await wait();
    assert.equal(button().textContent, 'Select suggested (2)', 'the count of the tile, not of every check');
    button().click();
    await wait();
    assert.equal(asked.at(-1), 'near_duplicate', 'the ids asked are those of the tile');
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});

test('#4114: the selection line heads the column beside the map, the bar stays in the window with a selection, the class pairs follow the grid', async () => {
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
  const ctx = { tab: 'curation', project: { id: 6, counts: { active: 3 } }, jobs: [], panels: {}, watchers: [], subtabs: {} };
  const panel = curationPanel({ ctx, projectId: 6, renderStepper: () => {}, refreshProject: async () => true, jobStarted: async () => {}, kindActive: () => false, showTab: () => {} });
  document.body.appendChild(panel.node);
  const map = { status: 'done', method: 'tsne', groups: [{ group: 0, size: 2, typical: 'a' }], points_count: 3, points_version: 'v1', points: { ids: ['a', 'b', 'c'], xy: [[0, 0], [0, 1], [1, 1]], group: [0, 0, -1] } };
  let mapBody = {};
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const path = url.split('?')[0];
    const body = path === '/api/projects/6/images' ? { total: 2, items: [] } : path === '/api/projects/6/curation/similarity' ? mapBody
      : path === '/api/projects/6/curation' ? { totals: { measured: 3, active: 3 }, issues: { blurry: 2 }, flagged: 2, thresholds: {} }
        : path === '/api/projects/6/curation/selection/summary' ? { size: 2, annotated: 0.5, preannotated: 0, mix: { classes: [{ name: 'a' }], others: { count: 0 } } } : {};
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const line = () => panel.node.querySelector('.sel-line');
  const bar = () => panel.node.querySelector('.toolbar');
  try {
    await panel.mount();
    panel.mounted = true;
    await settle();
    assert.ok(bar().contains(line()), 'no map: the line ends the row of the buttons above the grid');
    mapBody = map;
    await panel.loadMap(true);
    await settle();
    assert.ok(line().closest('.sim-fold > .sim-sel'), 'with a map the line heads the column beside it');
    assert.equal(bar().contains(line()), false);
    assert.equal(bar().classList.contains('has-selection'), false, 'nothing selected: the bar keeps its place above the grid');
    await panel.showPicks(['a', 'b']);
    await settle();
    assert.ok(bar().classList.contains('has-selection'), 'a selection: the bar stays at the foot of the window (curation.css)');
    const pairs = panel.node.querySelector('.cur-main > .cpair');
    assert.ok(pairs, 'the class pairs are in the step');
    assert.equal(bar().compareDocumentPosition(pairs) & window.Node.DOCUMENT_POSITION_FOLLOWING, window.Node.DOCUMENT_POSITION_FOLLOWING, 'they come after the bar and the grid');
    panel.node.querySelector('[data-view="excluded"]').click();
    await settle();
    assert.ok(bar().contains(line()), 'the excluded images: the line goes back above their grid');
    panel.node.querySelector('[data-view="active"]').click();
    await settle();
    assert.ok(line().closest('.sim-sel'));
  } finally {
    globalThis.fetch = real;
    panel.node.remove();
  }
});
