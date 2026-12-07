// @ts-check
/* The steps of the project page in the sidebar (six steps in two groups, each with its state and a short
 * number), the tabs inside a step, and showing a step (or the card that says what it still needs). */
import { annotationStatus } from './names.js';
import { crumbsFor, setCrumbs } from '../shell/crumbs.js';
import { add, el, icon, redraw } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';
import { blockedState } from '../shell/widgets.js';

/** The six steps of a project page, in order (they are also the addresses #images … #models). */
export const STEPS = ['images', 'annotations', 'curation', 'datasets', 'training', 'models'];

/** The overview of a project (#861): the page of the project with no step in the address, and #overview. */
export const OVERVIEW = 'overview';

/** The counts of the project, empty before it is read. */
const countsOf = (ctx) => (ctx.project && ctx.project.counts) || {};

/* where the last tab of a step is remembered, per project */
const tabStore = (projectId, key) => `al.tab.${projectId}.${key}`;

/** The step and the tab of the address (`#images/tasks`): `['images', 'tasks']`; the tab is '' when there is none. */
export function hashParts() {
  const [step, tab = ''] = location.hash.replace('#', '').split('/');
  return [step, tab];
}

/**
 * Remembers a tab of a step, so the project page opens on it (the settings page sends to a project's Integrity
 * tab this way, #867).
 * @param {number|string} projectId The project.
 * @param {string} key The step whose tabs it is (e.g. 'images').
 * @param {string} tab The tab's id (e.g. 'integrity').
 */
export function rememberTab(projectId, key, tab) {
  try { localStorage.setItem(tabStore(projectId, key), tab); } catch (err) { /* not remembered */ }
}

/**
 * Where a step stands, for its marker: done, needs attention, busy or still to do.
 * @param {string} step The step.
 * @param {object} ctx The page context (project counts, datasetCount, runCount, runActive, modelCount).
 * @returns {'done' | 'attention' | 'busy' | 'todo'} The state.
 */
export function stepState(step, ctx) {
  const c = countsOf(ctx);
  if (step === 'images') return c.active > 0 ? 'done' : 'todo';
  if (step === 'annotations') return c.preannotated > 0 ? 'attention' : (c.annotated > 0 || c.empty > 0) ? 'done' : 'todo';
  if (step === 'curation') return c.analyzed > 0 ? (c.with_issues > 0 ? 'attention' : 'done') : 'todo';
  if (step === 'datasets') return ctx.datasetCount ? 'done' : 'todo';
  if (step === 'training') return ctx.runActive ? 'busy' : ctx.runCount ? 'done' : 'todo';
  return ctx.modelCount ? 'done' : 'todo';
}

/**
 * The short number beside a step in the sidebar: active images, annotated images, images with problems,
 * versions, trainings or models; empty while the step has nothing yet.
 * @param {string} step The step.
 * @param {object} ctx The page context.
 * @returns {string} The number, formatted for the language, or ''.
 */
export function stepMetric(step, ctx) {
  const c = countsOf(ctx);
  const n = {
    images: c.active,
    annotations: c.annotated,
    curation: c.analyzed > 0 ? c.with_issues || 0 : null,
    datasets: ctx.datasetCount,
    training: ctx.runCount,
    models: ctx.modelCount,
  }[step];
  return n || (step === 'curation' && n === 0) ? num(n) : '';
}

/**
 * What a step holds, in words (its summary in the sidebar and on the overview): images, annotations, problems,
 * versions, trainings or models, or what is still missing.
 * @param {string} step The step.
 * @param {object} ctx The page context (the project, datasetCount, runCount, runActive, modelCount, currentModel).
 * @returns {string} The summary.
 */
export function stepStatus(step, ctx) {
  const c = countsOf(ctx);
  if (step === 'images') {
    if (!(c.active || c.excluded)) return t('status.images_none');
    return `${tn('status.images_active', c.active || 0)}${c.excluded ? ` · ${tn('status.excluded', c.excluded)}` : ''}`;
  }
  if (step === 'annotations') {
    const waiting = c.preannotated ? ` · ${tn('status.to_review', c.preannotated)}` : '';
    const none = c.empty ? ` · ${tn('status.empty', c.empty)}` : '';
    return c.annotated > 0 || c.empty > 0
      ? `${annotationStatus(c)}${c.annotated > 0 ? none : ''}${waiting} · ${tn(ctx.project.task === 'regression' ? 'status.targets' : 'status.classes', (ctx.project.classes || []).length)}`
      : t('status.annotations_none');
  }
  if (step === 'training') {
    if (!ctx.runCount) return t('status.runs_none');
    return `${tn('status.runs', ctx.runCount)}${ctx.runActive ? ` · ${tn('status.runs_active', ctx.runActive)}` : ''}`;
  }
  if (step === 'datasets') return ctx.datasetCount ? tn('status.versions', ctx.datasetCount) : t('status.versions_none');
  if (step === 'models') {
    if (!ctx.modelCount) return t('status.models_none');
    return `${tn('status.models', ctx.modelCount)}${ctx.currentModel ? ` · ${t('status.current_model', { n: ctx.currentModel })}` : ''}`;
  }
  return c.analyzed > 0 ? tn('status.issues', c.with_issues || 0) : t('status.not_analyzed');
}

/** Builds the steps of the project in `page.stepper` (in the sidebar) and returns what the page and its steps
 *  use of it. `page` gives ctx, projectId, STEPS and the stepper element (the page object is made after it). */
export function createStepper(page) {
  const { STEPS, ctx, projectId, stepper } = page;
  /* the steps come in two groups: the data (1-3) and the model made from it (4-6) */
  /** @type {Array<[string, string[]]>} */
  const STEP_GROUPS = [['data', ['images', 'annotations', 'curation']], ['model', ['datasets', 'training', 'models']]];
  function renderStepper() {
    const item = (step) => {
      const i = STEPS.indexOf(step);
      const state = stepState(step, ctx);
      const metric = stepMetric(step, ctx);
      const status = stepStatus(step, ctx);
      return el('button', {
        type: 'button',
        class: `step is-${state}${ctx.tab === step ? ' current' : ''}`,
        'aria-current': ctx.tab === step ? 'step' : null,
        'data-step': step,
        'data-act': step,
        'aria-label': `${t(`step.${step}`)}${state === 'todo' ? '' : ` (${t(`step.state_${state}`)})`}`,
        'aria-describedby': `step-st-${step}`,
        title: step === 'annotations' ? `${t(`step.${step}`)} (${t('step.optional')}) · ${status}` : `${t(`step.${step}`)} · ${status}`,
        onclick: () => showTab(step),
      },
        el('span', { class: 'step-num', 'aria-hidden': 'true' }, state === 'done' ? icon('check', 12) : state === 'attention' ? '!' : String(i + 1)),
        el('span', { class: 'step-title' }, t(`step.${step}`)),
        state === 'busy' ? el('span', { class: 'step-pulse', 'aria-hidden': 'true' }) : metric ? el('span', { class: 'step-metric', 'aria-hidden': 'true' }, metric) : null,
        el('span', { class: 'sr-only', id: `step-st-${step}` }, status));
    };
    const p = ctx.project;
    const home = ctx.tab === OVERVIEW;
    redraw(stepper,
      p ? el('p', { class: `side-proj task-${p.task}` }, el('span', { class: 'side-proj-mark', 'aria-hidden': 'true' }), el('span', { class: 'side-proj-name' }, p.name)) : null,
      /* the overview of the project (#861), above the two groups of steps */
      el('button', {
        type: 'button', class: `step step-overview${home ? ' current' : ''}`, 'aria-current': home ? 'page' : null,
        'data-step': OVERVIEW, 'data-act': OVERVIEW, title: t('step.overview'), onclick: () => showTab(OVERVIEW),
      }, el('span', { class: 'step-num', 'aria-hidden': 'true' }, icon('grid', 12)), el('span', { class: 'step-title' }, t('step.overview'))),
      ...STEP_GROUPS.map(([group, steps]) => el('div', { class: 'step-group', role: 'group', 'aria-labelledby': `sg-${group}`, 'data-group': group },
        el('p', { class: 'step-group-title', id: `sg-${group}` }, t(`project.group_${group}`)),
        ...steps.map(item))));
    /* the overview shows the same states and numbers: it follows each redraw */
    const overview = ctx.panels && ctx.panels[OVERVIEW];
    if (ctx.tab === OVERVIEW && overview && overview.mounted && overview.refresh) overview.refresh();
  }

  /* Tabs inside a step: one subject per tab. The last tab is remembered per project and step. With `groups`
   * ([[id, label], ...], each tab naming its `group`) the tabs sit in labelled groups that wrap instead of
   * scrolling, so the open tab is always in view (#867). */
  function tabsView(key, label, tabs, initial, groups = null) {
    const store = tabStore(projectId, key);
    const [hashStep, hashTab] = hashParts();   // a link or a reload of "#images/tasks" opens that tab (#1054)
    let saved = null;
    try { saved = localStorage.getItem(store); } catch (err) { /* not remembered */ }
    let current = null;
    const parts = new Map();
    const list = el('div', { class: `step-tabs${groups ? ' is-grouped' : ''}`, role: 'tablist', 'aria-label': label });
    const boxes = new Map((groups || []).map(([gid, glabel]) => {
      const labelId = `tabs-${key}-g-${gid}`;
      const box = el('div', { class: 'step-tab-group', role: 'none', 'data-group': gid },
        el('span', { class: 'step-tab-group-label', id: labelId, 'aria-hidden': 'true' }, glabel));
      add(list, box);
      return [gid, { box, labelId }];
    }));
    /* `address`: a tab the person chose is a history entry (Back returns to the previous tab); the first one, a
       hash that was followed and the tab that replaces a hidden one are not */
    function select(id, focus = false, address = false) {
      if (!parts.has(id)) return;
      current = id;
      if (address && ctx.tab === key && location.hash !== `#${key}/${id}`) history.pushState(null, '', `#${key}/${id}`);
      for (const [tid, part] of parts) {
        const on = tid === id;
        part.button.setAttribute('aria-selected', String(on));
        part.button.tabIndex = on ? 0 : -1;
        part.pane.hidden = !on;
      }
      try { localStorage.setItem(store, id); } catch (err) { /* not remembered */ }
      if (focus) parts.get(id).button.focus();
      const tab = tabs.find((x) => x.id === id);
      if (tab && tab.onShow) tab.onShow();
    }
    function keys(e) {
      const ids = [...parts].filter(([, part]) => !part.button.hidden).map(([tid]) => tid);
      const at = ids.indexOf(current);
      const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: ids.length - 1 }[e.key];
      if (next == null) return;
      e.preventDefault();
      select(ids[(next + ids.length) % ids.length], true, true);
    }
    const panes = tabs.map((tab) => {
      const id = `tab-${key}-${tab.id}`;
      const count = el('span', { class: 'step-tab-count', hidden: true });
      const group = boxes.get(tab.group);
      const button = el('button', {
        type: 'button', role: 'tab', id, class: 'step-tab', 'aria-controls': `${id}-pane`,
        'aria-describedby': group ? group.labelId : null, onclick: () => select(tab.id, false, true), onkeydown: keys,
      }, tab.label, count);
      const pane = el('div', { role: 'tabpanel', id: `${id}-pane`, class: 'step-tab-pane', 'aria-labelledby': id }, ...tab.nodes);
      parts.set(tab.id, { button, pane, count });
      add(group ? group.box : list, button);
      return pane;
    });
    const named = hashStep === key && hashTab !== '';   // an address with a tab: that one, or the first when it is unknown
    const start = named ? (parts.has(hashTab) ? hashTab : tabs[0].id) : parts.has(saved) ? saved : (typeof initial === 'function' ? initial() : initial) || tabs[0].id;
    select(start);
    const view = {
      node: el('div', { class: 'tabs-view' }, list, ...panes),
      select,
      current: () => current,
      /** true when the tab came from the person's last visit */
      remembered: parts.has(saved),
      /** takes a tab out of the step (and shows the first one when it was the open one) */
      hide: (id) => {
        const part = parts.get(id);
        if (!part) return;
        part.button.hidden = true;
        part.pane.hidden = true;
        if (current === id) select(tabs.find((x) => !parts.get(x.id).button.hidden).id);
      },
      /** a number next to a tab's name (hidden for null) */
      setCount: (id, n) => { const part = parts.get(id); if (!part) return; part.count.hidden = n == null; part.count.textContent = n == null ? '' : num(n); },
    };
    ctx.subtabs[key] = view;
    return view;
  }

  /* steps 2 and 3 work on the project's images: without images they only say so */
  const hasImages = () => {
    const c = (ctx.project && ctx.project.counts) || {};
    return (c.active || 0) + (c.excluded || 0) > 0;  // excluded images can be restored in step 3
  };
  const gateNode = el('section', { class: 'card gate', hidden: true });

  /* step 5 needs a dataset version: without one it sends the person to step 4 */
  const gateDatasetNode = el('section', { class: 'card gate', hidden: true });
  /* a gate is the blocked state of the step asked for: its title, what is missing and the way there (#868) */
  const drawGate = (node, step, text, target, label) => redraw(node, blockedState({ title: t(`step.${step}`), text },
    el('button', { type: 'button', class: 'btn primary', onclick: () => showTab(target) }, label)));

  function showTab(step, scrollToPanel = false) {
    ctx.tab = step;
    /* a step the person opens is a history entry (Back goes to the previous step); the first one and redraws are not */
    const sub = ctx.subtabs[step] ? ctx.subtabs[step].current() : null;
    const address = sub ? `#${step}/${sub}` : `#${step}`;
    if (location.hash !== address) history[ctx.shown ? 'pushState' : 'replaceState'](null, '', address);
    ctx.shown = true;
    const noImages = step !== 'images' && step !== OVERVIEW && step !== 'models' && !hasImages();
    const noDataset = step === 'training' && !noImages && !ctx.datasetCount;
    const gated = noImages || noDataset;
    for (const s of Object.keys(ctx.panels)) ctx.panels[s].node.hidden = gated || s !== step;
    gateNode.hidden = !noImages;
    gateDatasetNode.hidden = !noDataset;
    if (noImages) drawGate(gateNode, step, t('gate.need_images'), 'images', t('gate.go_images'));
    if (noDataset) drawGate(gateDatasetNode, step, t('gate.need_dataset'), 'datasets', t('gate.go_datasets'));
    renderStepper();
    setCrumbs(crumbsFor('project', { projectId, project: ctx.project, step }));
    if (gated) return;
    const panel = ctx.panels[step];
    if (!panel.mounted) {
      panel.mounted = true;
      const reading = panel.mount();
      if (reading && typeof reading.then === 'function') {   // the step reads its data: a skeleton shows meanwhile (#1103)
        panel.node.setAttribute('aria-busy', 'true');
        const done = () => panel.node.removeAttribute('aria-busy');
        reading.then(done, done);
      }
    } else if (panel.show) panel.show();
    if (scrollToPanel) panel.node.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  return { gateDatasetNode, gateNode, hasImages, renderStepper, showTab, tabsView };
}
