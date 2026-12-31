// @ts-check
/* The steps of the project page in the sidebar (six steps in three groups, each with its icon, its state and a
 * short number), the tabs inside a step, and showing a step (or the card that says what it still needs). */
import { annotationStatus } from '../common/names.js';
import { withoutCuration } from '../curation/curation_address.js';
import { withoutExplore } from '../explore/explore_address.js';
import { crumbsFor, setCrumbs } from '../../shell/crumbs.js';
import { add, el, fill, icon, redraw } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { blockedState } from '../../shell/widgets.js';
import { scrollToNode } from '../../shell/motion.js';
import { readItem, writeItem } from '../../shell/storage.js';
import { markOverflow } from './tab_overflow.js';
import { syncPageTitle } from './page_title.js';
import { can } from '../../shell/capabilities.js';
import { projectSwitcher } from '../../shell/project_switcher.js';

/** The steps in their groups: the data (1-2), its labels (3) and the model made from them (4-6). Curation holds the
 *  map, the search and every check on one screen (#3973). */
/** @type {Array<[string, string[]]>} */
export const STEP_GROUPS = [['data', ['images', 'curation']], ['labels', ['annotations']], ['model', ['datasets', 'training', 'models']]];

/** The icon of each step (#2241): a line icon, the same one in every state, like the items of the main menu; the
 *  state is an amber dot on it (attention) or a pulse (busy), never a number inside it. */
export const STEP_ICONS = { images: 'images', curation: 'filter', annotations: 'edit', datasets: 'list', training: 'chart', models: 'box' };

/** The six steps of a project page, in order (they are also the addresses #images … #models). */
export const STEPS = STEP_GROUPS.flatMap(([, steps]) => steps);

/** The steps whose progress the project's counts tell: the ones "continue" and the progress of a project follow. */
export const PROGRESS_STEPS = STEPS;

/** The tiles of Curation an old address of a tab opens (#3973): Explore and the tabs of Curation are one screen;
 *  a tab with no tile of its own (the map, the search, the problems) opens the screen as it is. */
const OLD_TABS = { similar: 'similar', uniqueness: 'low', labelcheck: 'labelcheck', 'label-check': 'labelcheck', distribution: 'distribution' };

/** The tabs of Annotations that were merged (#1401): next images is Rounds; files, CVAT and FiftyOne are one tab. */
const ANNOTATION_TABS = { next: 'rounds', files: 'sync', cvat: 'sync', fiftyone: 'sync' };

/** The tabs that left Images for the settings of the project (#1392): their old addresses open the sections. */
const SETTINGS_TABS = { images: ['integrity'] };

/** The overview of a project (#861): the page of the project with no step in the address, and #overview. */
export const OVERVIEW = 'overview';

/** The settings of a project (#1391): a page like the overview, with no number; #settings and #settings/<section>. */
export const SETTINGS = 'settings';

/**
 * The counts of the project, empty before it is read.
 * @param {any} ctx The context of the project page.
 * @returns {any} The counts.
 */
const countsOf = (ctx) => (ctx.project && ctx.project.counts) || {};

/**
 * Where the last tab of a step is remembered, per project
 * @param {any} projectId The project.
 * @param {string} key The step.
 * @returns {string} The storage key.
 */
const tabStore = (projectId, key) => `al.tab.${projectId}.${key}`;

/**
 * The step and the tab of an address, with the old addresses taken to the new ones: Explore and the tabs of Curation
 * open Curation (on the tile of the old tab, #3973), the merged tabs of Annotations open the tab they joined.
 * @param {string} hash The address after '#' (`images/tasks`).
 * @returns {[string, string]} The step and the tab (`['images', 'tasks']`); the tab is '' when there is none.
 */
export function routeOf(hash) {
  const [step, tab = ''] = hash.replace('#', '').split('/');
  if ((SETTINGS_TABS[step] || []).includes(tab)) return ['settings', tab];
  if (step === 'annotations' && ANNOTATION_TABS[tab]) return [step, ANNOTATION_TABS[tab]];
  if (step === 'explore' || step === 'curation') return ['curation', OLD_TABS[tab] || ''];   // one screen (#3973): an old tab opens its tile
  return [step, tab];
}

/**
 * The step and the tab of the address (`#images/tasks`): `['images', 'tasks']`; the tab is '' when there is none.
 * An old address (#explore/map) is replaced by the new one (#curation).
 * @returns {[string, string]} The step and the tab.
 */
export function hashParts() {
  const [step, tab] = routeOf(location.hash);
  const address = tab ? `#${step}/${tab}` : `#${step}`;
  /* #training/run/3 is the detail of a run (#2304), #training/compare/1,2 a comparison (#2365) */
  const run = step === 'training' && (tab === 'run' || tab === 'compare');
  if (location.hash && location.hash !== address && !run) history.replaceState(null, '', address);
  return [step, tab];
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
  if (step === 'annotations') return c.preannotated > 0 ? 'attention' : (c.annotated > 0 || c.empty > 0 || c.in_progress > 0) ? 'done' : 'todo';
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
 * Whether the read of a list failed and left no count (its step must not say "none" for what it does not know).
 * @param {{unread?: Record<string, boolean>}} ctx The page context.
 * @param {'versions'|'runs'|'models'} list The list.
 * @returns {boolean} True when the list could not be read.
 */
const unread = (ctx, list) => Boolean(ctx.unread?.[list]);

/**
 * What a step holds, in words (its summary in the sidebar and on the overview): images, annotations, problems,
 * versions, trainings or models, or what is still missing.
 * @param {string} step The step.
 * @param {object} ctx The page context (the project, datasetCount, runCount, runActive, modelCount, currentModel, unread: the lists that could not be read).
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
    const drawing = c.in_progress ? ` · ${tn('status.in_progress', c.in_progress)}` : '';   // not annotated yet, not "not annotated" either (#3671)
    return c.annotated > 0 || c.empty > 0 || c.in_progress > 0
      ? `${annotationStatus(c)}${c.annotated > 0 ? `${none}${drawing}` : ''}${waiting} · ${tn(can(ctx.project, 'numeric_targets') ? 'status.targets' : 'status.classes', (ctx.project.classes || []).length)}`
      : t('status.annotations_none');
  }
  if (step === 'training') {
    if (!ctx.runCount) return t(unread(ctx, 'runs') ? 'status.unread' : 'status.runs_none');
    return `${tn('status.runs', ctx.runCount)}${ctx.runActive ? ` · ${tn('status.runs_active', ctx.runActive)}` : ''}`;
  }
  if (step === 'datasets') return ctx.datasetCount ? tn('status.versions', ctx.datasetCount) : t(unread(ctx, 'versions') ? 'status.unread' : 'status.versions_none');
  if (step === 'models') {
    if (!ctx.modelCount) return t(unread(ctx, 'models') ? 'status.unread' : 'status.models_none');
    return `${tn('status.models', ctx.modelCount)}${ctx.currentModel ? ` · ${t('status.current_model', { n: ctx.currentModel })}` : ''}`;
  }
  return c.analyzed > 0 ? tn('status.issues', c.with_issues || 0) : t('status.not_analyzed');
}

/**
 * The step bar of a project page, shared by its helpers.
 * @typedef {object} Stepper
 * @property {string[]} STEPS The steps, in order.
 * @property {*} ctx The context of the project page.
 * @property {*} projectId The project id, as the page has it (the crumbs take it as text).
 * @property {HTMLElement} stepper The element of the step bar.
 * @property {HTMLElement} gateNode The blocked state of a step that needs images.
 * @property {HTMLElement} gateDatasetNode The blocked state of Training without a dataset version.
 * @property {{key: string, o: {projectId: string, name: string, step: string|null, steps: string[]}, node: HTMLElement}} [switcher]
 *   The switcher of projects at the head of the sidebar, kept while the name and the language stay the same.
 */

/**
 * The tabs inside a step, shared by their helpers.
 * @typedef {object} StepTabs
 * @property {Stepper} steps The step bar.
 * @property {string} key The step.
 * @property {Array<{id: string, label: *, nodes: Node[], group?: string, onShow?: () => void, primary?: Node[]}>} tabs The tabs (`primary`: the one main action of the tab, shown at the right of the tab row, #2086).
 * @property {string} store Where the last tab is remembered.
 * @property {string|null} current The open tab.
 * @property {HTMLElement} actions The box at the right of the tab row, with the open tab's primary action.
 * @property {boolean} shown Whether the `onShow` of the open tab already ran (it waits until the step is opened).
 * @property {Map<string, {button: HTMLButtonElement, pane: HTMLElement, count: HTMLElement}>} parts The button, pane and count of each tab.
 * @property {*} view What the step uses of the tabs (`node`, `select`, `current`, `hide`, `setCount`, ...).
 */

/**
 * Builds the steps of the project in `page.stepper` (in the sidebar) and returns what the page and its steps
 * use of it. `page` gives ctx, projectId, STEPS and the stepper element (the page object is made after it).
 * @param {{ctx: any, projectId: any, STEPS: string[], stepper: HTMLElement}} page The project page, still being made.
 * @returns {{gateDatasetNode: HTMLElement, gateNode: HTMLElement, hasImages: () => boolean, renderStepper: () => void, showTab: (step: string, scrollToPanel?: boolean, fromAddress?: boolean) => void, tabsView: (key: string, label: string, tabs: StepTabs['tabs'], initial?: string|(() => string), groups?: Array<[string, string]>|null) => any}} The two gates and the functions of the steps.
 */
export function createStepper(page) {
  /** @type {Stepper} */
  const steps = {
    STEPS: page.STEPS,
    ctx: page.ctx,
    projectId: page.projectId,
    stepper: page.stepper,
    gateNode: el('section', { class: 'card gate', hidden: true }),
    /* Training needs a dataset version: without one it sends the person to Datasets */
    gateDatasetNode: el('section', { class: 'card gate', hidden: true }),
  };
  onLanguage(steps.stepper, () => renderStepper(steps));   // the numbers beside the steps are written in the language
  return {
    gateDatasetNode: steps.gateDatasetNode,
    gateNode: steps.gateNode,
    hasImages: () => hasImages(steps),
    renderStepper: () => renderStepper(steps),
    showTab: (step, scrollToPanel, fromAddress) => showTab(steps, step, scrollToPanel, fromAddress),
    tabsView: (key, label, tabs, initial, groups) => tabsView(steps, key, label, tabs, initial, groups),
  };
}

/**
 * Puts the switcher of projects at the head of the project in the sidebar (#4051), under the heading "Project",
 * just before the step bar. It is made again only when the name or the language changes and is never moved by a
 * redraw of the steps, so its popover stays open and its search keeps the keyboard while the counts refresh.
 * @param {Stepper} steps The step bar.
 * @returns {void}
 */
function placeSwitcher(steps) {
  const parent = steps.stepper.parentNode;
  if (!parent) return;
  const name = steps.ctx.project ? steps.ctx.project.name : '';
  const key = `${document.documentElement.lang}|${name}`;
  if (!steps.switcher || steps.switcher.key !== key) {
    const o = { projectId: String(steps.projectId), name, step: null, steps: [OVERVIEW, ...steps.STEPS, SETTINGS] };
    const node = steps.switcher ? steps.switcher.node : el('div', { class: 'side-switch-block' });
    fill(node, el('p', { class: 'step-group-title side-switch-title' }, t('nav.project')), projectSwitcher(o));
    steps.switcher = { key, o, node };
  }
  steps.switcher.o.step = steps.ctx.tab || null;   // a project chosen opens on the step on screen
  if (steps.switcher.node.nextSibling !== steps.stepper) parent.insertBefore(steps.switcher.node, steps.stepper);
}

/**
 * Draws the switcher of projects (before the bar), the overview button, the groups of steps and the settings link in the step bar.
 * @param {Stepper} steps The step bar.
 * @returns {void}
 */
function renderStepper(steps) {
  const item = (step) => {
    const state = stepState(step, steps.ctx);
    const metric = stepMetric(step, steps.ctx);
    const status = stepStatus(step, steps.ctx);
    return el('button', {
      type: 'button',
      class: `step is-${state}${steps.ctx.tab === step ? ' current' : ''}`,
      'aria-current': steps.ctx.tab === step ? 'step' : null,
      'data-step': step,
      'data-act': step,
      'aria-label': `${t(`step.${step}`)}${state === 'todo' ? '' : ` (${t(`step.state_${state}`)})`}`,
      'aria-describedby': `step-st-${step}`,
      title: step === 'annotations' ? `${t(`step.${step}`)} · ${t('step.optional')} · ${status}` : `${t(`step.${step}`)} · ${status}`,
      onclick: () => showTab(steps, step),
    },
      el('span', { class: 'step-num', 'aria-hidden': 'true' }, icon(STEP_ICONS[step], 16)),
      el('span', { class: 'step-title' }, t(`step.${step}`)),
      /* every step has its number at the right, a dash while it has nothing yet (#2241) */
      state === 'busy' ? el('span', { class: 'step-pulse', 'aria-hidden': 'true' }) : el('span', { class: `step-metric${metric ? '' : ' is-none'}`, 'aria-hidden': 'true', title: metric ? status : null }, metric || '–'),   // the number counts different things per step (images, clusters, problems...): its title says which (#2440)
      el('span', { class: 'sr-only', id: `step-st-${step}` }, status));
  };
  const p = steps.ctx.project;
  const home = steps.ctx.tab === OVERVIEW;
  placeSwitcher(steps);
  redraw(steps.stepper,
    /* the overview of the project (#861), above the groups of steps */
    el('button', {
      type: 'button', class: `step step-overview${home ? ' current' : ''}`, 'aria-current': home ? 'page' : null,
      'data-step': OVERVIEW, 'data-act': OVERVIEW, title: t('step.overview'), onclick: () => showTab(steps, OVERVIEW),
    }, el('span', { class: 'step-num', 'aria-hidden': 'true' }, icon('grid', 16)), el('span', { class: 'step-title' }, t('step.overview'))),
    ...STEP_GROUPS.map(([group, steps]) => el('div', { class: 'step-group', role: 'group', 'aria-labelledby': `sg-${group}`, 'data-group': group },
      el('p', { class: 'step-group-title', id: `sg-${group}` }, t(`project.group_${group}`)),
      ...steps.map(item))),
    /* the settings page of the project: after a line, no number */
    p ? el('div', { class: 'step-settings' },
      el('button', { type: 'button', class: `side-link${steps.ctx.tab === SETTINGS ? ' current' : ''}`, 'aria-current': steps.ctx.tab === SETTINGS ? 'page' : null, 'data-act': 'edit-project', onclick: () => showTab(steps, SETTINGS) }, icon('sliders', 16), el('span', { class: 'side-label' }, t('project.settings')))) : null);
  /* the overview shows the same states and numbers: it follows each redraw */
  const overview = steps.ctx.panels && steps.ctx.panels[OVERVIEW];
  if (steps.ctx.tab === OVERVIEW && overview && overview.mounted && overview.refresh) overview.refresh();
}
/**
 * Tabs inside a step: one subject per tab. The last tab is remembered per project and step. With `groups`
 * ([[id, label], ...], each tab naming its `group`) the tabs sit in labeled groups that wrap instead of
 * scrolling, so the open tab is always in view (#867).
 * @param {Stepper} steps The step bar.
 * @param {string} key The step.
 * @param {string} label The accessible name of the tab list.
 * @param {StepTabs['tabs']} tabs The tabs.
 * @param {string|(() => string)} [initial] The tab to open when the address and the last visit name none (or a function that gives it).
 * @param {Array<[string, string]>|null} [groups] The groups of tabs, as [id, label].
 * @returns {any} The view of the tabs (`node`, `select`, `current`, `hide`, `setCount`, ...).
 */
function tabsView(steps, key, label, tabs, initial, groups = null) {
  /** @type {StepTabs} */
  const bar = { steps: steps, key, tabs, store: tabStore(steps.projectId, key), current: null, actions: el('div', { class: 'step-tabs-actions', hidden: true }), shown: false, parts: new Map(), view: null };
  const [hashStep, hashTab] = hashParts(); // a link or a reload of "#images/tasks" opens that tab (#1054)
  const saved = readItem(bar.store);
  const list = el('div', { class: `step-tabs${groups ? ' is-grouped' : ''}`, role: 'tablist', 'aria-label': label });
  markOverflow(list);
  const boxes = new Map((groups || []).map(([gid, glabel]) => {
    const labelId = `tabs-${bar.key}-g-${gid}`;
    const box = el('div', { class: 'step-tab-group', role: 'none', 'data-group': gid },
      el('span', { class: 'step-tab-group-label', id: labelId, 'aria-hidden': 'true' }, glabel));
    add(list, box);
    return [gid, { box, labelId }];
  }));
  const panes = bar.tabs.map((tab) => {
    const id = `tab-${bar.key}-${tab.id}`;
    const count = el('span', { class: 'step-tab-count', hidden: true });
    const group = boxes.get(tab.group);
    const button = el('button', {
      type: 'button', role: 'tab', id, class: 'step-tab', 'aria-controls': `${id}-pane`,
      'aria-describedby': group ? group.labelId : null, onclick: () => select(bar, tab.id, false, true), onkeydown: (e) => keys(bar, e),
    }, tab.label, count);
    const pane = el('div', { role: 'tabpanel', id: `${id}-pane`, class: 'step-tab-pane', 'aria-labelledby': id }, ...tab.nodes);
    bar.parts.set(tab.id, { button, pane, count });
    add(group ? group.box : list, button);
    return pane;
  });
  const named = hashStep === bar.key && hashTab !== ''; // an address with a tab: that one, or the first when it is unknown
  const start = named ? (bar.parts.has(hashTab) ? hashTab : bar.tabs[0].id) : bar.parts.has(saved) ? saved : (typeof initial === 'function' ? initial() : initial) || bar.tabs[0].id;
  select(bar, start);
  if (named && !bar.parts.has(hashTab)) history.replaceState(null, '', `#${bar.key}/${start}`);   // an unknown tab: the address says the tab shown (#3699)
  bar.view = {
    node: el('div', { class: 'tabs-view' }, el('div', { class: 'step-tabs-row' }, list, bar.actions), ...panes),
    select: (id, focus, address) => select(bar, id, focus, address),
    current: () => bar.current,
    /** the visible name of the open tab (without its count) */
    currentLabel: () => { const part = bar.parts.get(bar.current || ''); return part ? [...part.button.childNodes].filter((n) => n !== part.count).map((n) => n.textContent).join('').trim() : ''; },
    /** the step was just opened for the first time: the open tab reads what it shows (it did not before, #1891) */
    activate: () => showCurrent(bar),
    /** true when the tab came from the person's choice: the address names it (a reload or a link) or it is the last one visited */
    remembered: (named && bar.parts.has(hashTab)) || bar.parts.has(saved),
    /** takes a tab out of the step (and shows the first one when it was the open one) */
    hide: (id) => {
      const part = bar.parts.get(id);
      if (!part) return;
      part.button.hidden = true;
      part.pane.hidden = true;
      if (bar.current === id) select(bar, bar.tabs.find((x) => !bar.parts.get(x.id).button.hidden).id);
    },
    /** a number next to a tab's name (hidden for null) */
    setCount: (id, n) => { const part = bar.parts.get(id); if (!part) return; part.count.hidden = n == null; part.count.textContent = n == null ? '' : num(n); },
  };
  bar.steps.ctx.subtabs[bar.key] = bar.view;
  return bar.view;
}

/**
 * Opens a tab. `address`: a tab the person chose is a history entry (Back returns to the previous tab); the first one, a
 * hash that was followed and the tab that replaces a hidden one are not.
 * @param {StepTabs} bar The tabs of the step.
 * @param {string} id The tab.
 * @param {boolean} [focus] Whether to move the focus to the tab button.
 * @param {boolean} [address] Whether the choice is a history entry.
 */
function select(bar, id, focus = false, address = false) {
  if (!bar.parts.has(id)) return;
  bar.current = id;
  /* the bare address of the step ("#images", written before its module arrived) is completed in place: one entry, one Back (#2940) */
  if (address && bar.steps.ctx.tab === bar.key && location.hash !== `#${bar.key}/${id}`) history[location.hash === `#${bar.key}` ? 'replaceState' : 'pushState'](null, '', `#${bar.key}/${id}`);
  for (const [tid, part] of bar.parts) {
    const on = tid === id;
    part.button.setAttribute('aria-selected', String(on));
    part.button.tabIndex = on ? 0 : -1;
    part.pane.hidden = !on;
  }
  const open = bar.tabs.find((x) => x.id === id);
  fill(bar.actions, ...((open && open.primary) || []));   // the step's one primary action, always at the same corner (#2086)
  bar.actions.hidden = !(open && open.primary && open.primary.length);
  writeItem(bar.store, id);
  if (focus) bar.parts.get(id).button.focus();
  bar.shown = false;
  showCurrent(bar);
  if (bar.steps.ctx.tab === bar.key && bar.steps.ctx.shown && bar.view) syncPageTitle(bar.steps.ctx, address || focus);
}
/**
 * Runs the `onShow` of the open tab, once the step is mounted: a step nobody opened reads nothing (#1891).
 * @param {StepTabs} bar The tabs of the step.
 */
function showCurrent(bar) {
  const panel = bar.steps.ctx.panels[bar.key];
  if (bar.shown || !panel || !panel.mounted) return;
  bar.shown = true;
  const tab = bar.tabs.find((x) => x.id === bar.current);
  if (tab && tab.onShow) tab.onShow();
}
/**
 * Moves between the tabs with the arrow keys, Home and End.
 * @param {StepTabs} bar The tabs of the step.
 * @param {KeyboardEvent} e The key event.
 */
function keys(bar, e) {
  const ids = [...bar.parts].filter(([, part]) => !part.button.hidden).map(([tid]) => tid);
  const at = ids.indexOf(bar.current);
  const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: ids.length - 1 }[e.key];
  if (next == null) return;
  e.preventDefault();
  select(bar, ids[(next + ids.length) % ids.length], true, true);
}
/**
 * The steps after Images work on the project's images: without images they only say so.
 * @param {Stepper} steps The step bar.
 * @returns {boolean} True when the project has active or excluded images.
 */
function hasImages(steps) {
  const c = (steps.ctx.project && steps.ctx.project.counts) || {};
  return (c.active || 0) + (c.excluded || 0) > 0;  // excluded images can be restored in Curation
}
/**
 * A gate is the blocked state of the step asked for: its title, what is missing and the way there (#868).
 * @param {Stepper} steps The step bar.
 * @param {HTMLElement} node The gate to draw in.
 * @param {string} step The step that is blocked.
 * @param {string} text What is missing.
 * @param {string} target The step the button opens.
 * @param {string} label The text of the button.
 * @returns {void}
 */
function drawGate(steps, node, step, text, target, label) {
  return redraw(node, blockedState({ title: t(`step.${step}`), text },
  el('button', { type: 'button', class: 'btn primary', onclick: () => showTab(steps, target) }, label)));
}
/**
 * Opens a step. A step the person opens is a history entry; one the address already names (Back, Forward, a followed link)
 * is only drawn: its address is completed with the open tab in place, never pushed, so Forward stays (#2565).
 * @param {Stepper} steps
 * @param {string} step The step.
 * @param {boolean} [scrollToPanel] Scroll the step into view.
 * @param {boolean} [fromAddress] The address already names this step.
 */
function showTab(steps, step, scrollToPanel = false, fromAddress = false) {
  steps.ctx.tab = step;
  /* a step the person opens is a history entry (Back goes to the previous step); the first one and redraws are not */
  const sub = steps.ctx.subtabs[step] ? steps.ctx.subtabs[step].current() : null;
  const address = sub ? `#${step}/${sub}` : `#${step}`;
  const inside = location.hash.startsWith(`${address}/`);   // #settings/classes is already this page
  /* each step keeps only its own parameters out of the others' address (#2281); the same step named without its tab
     (a link to #images) keeps them all: the filters and the saved filter of the gallery (#3993) */
  const same = location.hash === `#${step}` || location.hash.startsWith(`#${step}/`);
  const search = fromAddress || same || step === 'curation' ? location.search : withoutExplore(withoutCuration(location.search));
  if (location.hash !== address && !inside) history[steps.ctx.shown && !fromAddress ? 'pushState' : 'replaceState'](null, '', `${location.pathname}${search}${address}`);
  const first = !steps.ctx.shown;
  steps.ctx.shown = true;
  const noImages = step !== 'images' && step !== OVERVIEW && step !== SETTINGS && step !== 'models' && !hasImages(steps);
  /* the counts are read after the project: until they arrive (or fail) Training is loading, not empty (#1955) */
  const c = steps.ctx;
  const emptyOrUnknown = step === 'training' && !noImages && !c.datasetCount && !c.runCount;   // old runs stay reachable after every version is deleted
  const loadingCounts = emptyOrUnknown && !c.countsRead && (c.datasetCount == null || c.runCount == null);
  const noDataset = emptyOrUnknown && !loadingCounts;
  const gated = noImages || emptyOrUnknown;
  for (const s of Object.keys(steps.ctx.panels)) steps.ctx.panels[s].node.hidden = gated || s !== step;
  steps.gateNode.hidden = !noImages;
  steps.gateDatasetNode.hidden = !emptyOrUnknown;
  if (noImages) drawGate(steps, steps.gateNode, step, t('gate.need_images'), 'images', t('gate.go_images'));
  if (loadingCounts) redraw(steps.gateDatasetNode, el('p', { class: 'muted', role: 'status' }, t('common.loading')));
  if (noDataset) drawGate(steps, steps.gateDatasetNode, step, t('gate.need_dataset'), 'datasets', t('gate.go_datasets'));
  renderStepper(steps);
  setCrumbs(crumbsFor('project', { projectId: steps.projectId, project: steps.ctx.project, step, steps: [OVERVIEW, ...steps.STEPS, SETTINGS] }));
  if (steps.ctx.renderHeader) steps.ctx.renderHeader();  // the title of the header is the step
  syncPageTitle(steps.ctx, !first);  // the page title names the step; the change is said once
  if (gated) return;
  const panel = steps.ctx.panels[step];
  if (!panel.mounted) {
    panel.mounted = true;
    if (steps.ctx.subtabs[step]) steps.ctx.subtabs[step].activate();   // the open tab reads what it shows now, not when the page was built
    const reading = panel.mount();
    if (reading && typeof reading.then === 'function') {   // the step reads its data: a skeleton shows meanwhile (#1103)
      panel.node.setAttribute('aria-busy', 'true');
      const done = () => panel.node.removeAttribute('aria-busy');
      reading.then(done, done);
    }
  } else if (panel.show) panel.show();
  if (scrollToPanel) scrollToNode(panel.node);
}
