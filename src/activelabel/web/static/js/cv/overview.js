// @ts-check
/* The overview of a project (#861): what the project holds (images, tasks, classes, last change), the one way
 * on ("Continue: <step>", or "Add images" while it is empty) and its six steps in two groups, each with its
 * state, its number and its summary, leading to the step. It reads nothing of its own: it draws what the page
 * already knows (the project and the counts of versions, trainings and models) and follows each redraw of the
 * steps in the sidebar. Below the steps, the health and curation cards read GET /projects/{id}/summary once
 * per change of the project's counts, and the versions, models, training and activity cards draw the lists the
 * page already read (overview_cards.js); the mini curve of the training reads its run once per epoch. */
import { activityCard, curationCard, healthCard, modelsCard, shownRun, trainingCard, versionsCard } from './overview_cards.js';
import { modelName } from './model_picker.js';
import { STEPS, stepMetric, stepState, stepStatus } from './stepper.js';
import { api } from '../shell/api.js';
import { el, fill, icon } from '../shell/dom.js';
import { fmtDate, t, tn } from '../shell/i18n.js';
import { errorState } from '../shell/widgets.js';

/** The steps of the overview in their two groups: the data (1-3) and the model made from it (4-6). */
/** @type {Array<[string, string[]]>} */
export const OVERVIEW_GROUPS = [['data', ['images', 'annotations', 'curation']], ['model', ['datasets', 'training', 'models']]];

/**
 * The step to go on with: the first one that is not done, or '' when every step is done.
 * @param {object} ctx The page context.
 * @returns {string} The step, or ''.
 */
export function nextOf(ctx) {
  return STEPS.find((step) => stepState(step, ctx) !== 'done') || '';
}

/**
 * The one primary action of the overview: "Add images" for a project without images, "Continue: <step>"
 * otherwise, nothing when every step is done.
 * @param {object} ctx The page context.
 * @returns {{step: string, label: string} | null} Where it leads and what it says.
 */
export function overviewAction(ctx) {
  const c = (ctx.project && ctx.project.counts) || {};
  if (!(c.active || c.excluded)) return { step: 'images', label: t('overview.add_images') };
  const step = nextOf(ctx);
  return step ? { step, label: t('overview.continue', { step: t(`step.${step}`) }) } : null;
}

/** The marker of a step: a check when done, "!" when it needs attention, else its number. */
function marker(step, state) {
  return el('span', { class: 'ov-mark', 'aria-hidden': 'true' },
    state === 'done' ? icon('check', 12) : state === 'attention' ? '!' : String(STEPS.indexOf(step) + 1));
}

/**
 * One step of the pipeline: a link to it with its state, its number (a dash while it has none) and its summary.
 * @param {string} step The step.
 * @param {object} ctx The page context.
 * @returns {HTMLElement} The item of the list.
 */
export function stageItem(step, ctx) {
  const state = stepState(step, ctx);
  const name = t(`step.${step}`);
  const summary = stepStatus(step, ctx);
  return el('li', null,
    el('a', {
      class: `ov-stage is-${state}`, href: `#${step}`, 'data-step': step,
      'aria-label': `${name}${state === 'todo' ? '' : ` (${t(`step.state_${state}`)})`} · ${summary}`,
    },
      el('span', { class: 'ov-stage-top' }, marker(step, state), name),
      el('span', { class: 'ov-stage-k', 'aria-hidden': 'true' }, stepMetric(step, ctx) || '—'),
      el('span', { class: 'ov-stage-s', 'aria-hidden': 'true' }, summary)));
}

/** The line under the title: images, tasks, classes (targets in a regression project) and the last change. */
function metaLine(p) {
  const c = p.counts || {};
  const classes = (p.classes || []).length;
  const when = fmtDate(p.updated || p.created);
  return el('p', { class: 'ov-meta' },
    el('span', null, icon('images', 14), tn('status.images_active', c.active || 0)),
    el('span', null, tn('overview.tasks', c.tasks || 0)),
    el('span', null, tn(p.task === 'regression' ? 'status.targets' : 'status.classes', classes)),
    when ? el('span', null, `${t('projects.updated')} ${when}`) : null);
}

/**
 * The overview panel. `page` gives ctx and showTab; the panel mounts and redraws like a step.
 * @param {{ctx: object, showTab: (step: string) => void}} page The page object.
 * @returns {{node: HTMLElement, mounted: boolean, mount: () => void, show: () => void, refresh: () => void}} The panel.
 */
export function overviewPanel(page) {
  const { ctx, showTab } = page;
  const node = el('section', { class: 'overview', 'aria-labelledby': 'ov-title', hidden: true });
  const cards = el('div', { class: 'ov-cards' });
  /* the summary of the counts it was read for: read again only when the counts or the classes change */
  const read = { key: null, summary: null, failed: false };
  /* the metrics per epoch of the run the training card shows, read again when its state or epoch changes */
  const curve = { key: null, metrics: null, models: null };
  const runLabel = () => {
    const run = shownRun(ctx.runs);
    const m = run && (curve.models || []).find((x) => x.id === run.model);
    return m ? modelName(m) : '';
  };
  const loadCurve = async (run) => {
    const key = run ? JSON.stringify([run.number, run.status, run.epoch || 0]) : null;
    if (key === curve.key) return;
    Object.assign(curve, { key, metrics: null });
    if (!run) return;
    try {
      const d = await api('GET', `/projects/${ctx.project.id}/runs/${run.number}`);
      if (curve.key !== key) return;
      curve.metrics = d.metrics || [];
      if (!curve.models) {   // the catalog names the models (read once)
        const catalog = await api('GET', `/training/catalog?type=${encodeURIComponent(ctx.project.task)}`).catch(() => null);
        curve.models = (catalog && catalog.models) || [];
      }
      drawCards();
    } catch (err) { /* the card stays without its curve */ }
  };
  const drawCards = () => {
    const p = ctx.project;
    if (read.failed) {
      fill(cards, errorState({ text: t('ovc.failed'), card: true },
        el('button', { type: 'button', class: 'btn', onclick: () => { read.key = null; draw(); } }, t('ovc.retry'))));
      return;
    }
    const counts = p.counts || {};
    jobsSeen = jobsKey();
    fill(cards, healthCard(read.summary, p, showTab), curationCard(read.summary, counts, showTab),
      versionsCard(ctx.versions, counts, showTab), modelsCard(ctx.models, counts, showTab),
      trainingCard(ctx.runs, counts, showTab, curve.metrics, runLabel()), activityCard(ctx.jobs));
  };
  const load = async (key) => {
    read.key = key;
    try {
      const summary = await api('GET', `/projects/${ctx.project.id}/summary`);
      if (read.key !== key) return;   // a newer read is on its way
      Object.assign(read, { summary, failed: false });
    } catch (err) {
      if (read.key !== key) return;
      Object.assign(read, { summary: null, failed: true });
    }
    drawCards();
  };
  /* the activity card follows the job polls, redrawn only when the jobs or their states change */
  let jobsSeen = '';
  const jobsKey = () => JSON.stringify((ctx.jobs || []).map((j) => [j.id, j.status]));
  if (Array.isArray(ctx.watchers)) {
    ctx.watchers.push(() => {
      if (!ctx.project || jobsKey() === jobsSeen) return;
      drawCards();
    });
  }
  const draw = () => {
    const p = ctx.project;
    if (!p) return;
    const action = overviewAction(ctx);
    fill(node,
      el('div', { class: 'ov-head' },
        el('div', null, el('h2', { id: 'ov-title', class: 'sr-only' }, t('step.overview')), metaLine(p)),
        action ? el('button', { type: 'button', class: 'btn primary', 'data-act': 'overview-next', onclick: () => showTab(action.step) },
          action.label, icon('chevron', 14)) : null),
      el('nav', { class: 'card ov-pipeline', 'aria-label': t('project.steps') },
        ...OVERVIEW_GROUPS.map(([group, steps]) => el('div', { class: 'ov-group' },
          el('h3', { class: 'ov-group-title', id: `ov-g-${group}` }, t(`project.group_${group}`)),
          el('ol', { class: 'ov-stages', 'aria-labelledby': `ov-g-${group}`, start: String(STEPS.indexOf(steps[0]) + 1) },
            ...steps.map((step) => stageItem(step, ctx)))))),
      cards);
    const key = JSON.stringify([p.counts || {}, p.classes || []]);
    if (key !== read.key) {
      read.failed = false;
      load(key);
    }
    loadCurve(shownRun(ctx.runs));
    drawCards();
  };
  return { node, mounted: false, mount: draw, show: draw, refresh: draw };
}
