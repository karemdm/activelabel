// @ts-check
/* The overview of a project (#861): the project's description, the one way
 * on ("Continue: <step>") and, while the project is new, the checklist of its first steps (#1393; the steps
 * themselves are in the sidebar, #1394). It draws what the page already knows (the project and the counts of
 * versions, trainings and models) and follows each redraw of the steps in the sidebar. The health and curation
 * cards read GET /projects/{id}/summary once per change of the project's counts, and the versions, models,
 * training and activity cards draw the lists the page already read (overview_cards.js); only cards with data
 * are drawn, in two columns (data, then the lists of the steps). The mini curve of the training reads its run once per epoch. */
import { activityCard, curationCard, healthCard, modelsCard, shownRun, stepLink, trainingCard, versionsCard } from './overview_cards.js';
import { modelName } from '../models/model_picker.js';
import { checklistPanel, isNewProject } from './overview_checklist.js';
import { OVERVIEW, PROGRESS_STEPS, stepState } from './stepper.js';
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fullName } from '../../shell/explained.js';
import { t } from '../../shell/i18n.js';
import { errorState } from '../../shell/widgets.js';

/**
 * The step to go on with: the first one that is not done, or '' when every step is done.
 * @param {object} ctx The page context.
 * @returns {string} The step, or ''.
 */
export function nextOf(ctx) {
  return PROGRESS_STEPS.find((step) => stepState(step, ctx) !== 'done') || '';
}

/**
 * The one primary action of the overview once the project is not new: "Continue: <step>", nothing when every
 * step is done.
 * @param {object} ctx The page context.
 * @returns {{step: string, label: string, text: string} | null} Where it leads, what it says and the sentence beside it.
 */
export function overviewAction(ctx) {
  const step = nextOf(ctx);
  return step ? { step, label: t('overview.continue', { step: t(`step.${step}`) }), text: nextText(step, ctx) } : null;
}

/**
 * The sentence beside "Continue" that says what the step it opens asks for (#4065): one per step and state
 * (not started, needs attention, a training under way).
 * @param {string} step The step "Continue" opens.
 * @param {object} ctx The page context.
 * @returns {string} The sentence.
 */
export function nextText(step, ctx) {
  return t(`overview.next.${step}_${stepState(step, ctx)}`);
}

/**
 * What the goal line of the health card calls to show the images of some classes: the Images step with only them.
 * @param {object} ctx The page context.
 * @param {(step: string, ...rest: *[]) => void} showTab Opens a step.
 * @returns {((names: string[]) => void)|null} The opener, or null when the Images step has no class filter.
 */
export function classesOpener(ctx, showTab) {
  const images = ctx.panels?.images;
  if (!images || typeof images.showClasses !== 'function') return null;
  return (names) => { images.showClasses(names); showTab('images', true); };
}

/**
 * The cards that have data, in their order: the health and curation cards from the summary (the health one
 * only once the project has annotations, so not while the checklist shows), the others from the lists the steps
 * read. A card without data is not drawn.
 * @param {object} ctx The page context.
 * @param {object|null} summary The answer of /summary, or null while it is not read.
 * @param {(step: string) => void} showTab Opens a step.
 * @param {{metrics: object[]|null, label: string, labelOf?: (id: string) => string}} curve The mini curve of the training card, its model name and the catalog name of any model id.
 * @returns {HTMLElement[]} The cards.
 */
export function dataCards(ctx, summary, showTab, curve) {
  const p = ctx.project;
  const counts = p.counts || {};
  const some = (list) => Array.isArray(list) && list.length > 0;
  return [
    counts.active > 0 && !isNewProject(ctx) ? healthCard(summary, p, showTab, classesOpener(ctx, showTab)) : null,
    counts.analyzed > 0 ? curationCard(summary, counts, showTab) : null,
    some(ctx.versions) ? versionsCard(ctx.versions, counts, showTab) : null,
    some(ctx.models) ? modelsCard(ctx.models, counts, showTab, curve.labelOf) : null,
    some(ctx.runs) ? trainingCard(ctx.runs, counts, showTab, curve.metrics, curve.label, ctx.runCount ?? ctx.runs.length) : null,
    some(ctx.jobs) ? activityCard(ctx.jobs) : null,
  ].filter(Boolean);
}

/** The cards of the data (health, curation): the wide column; the lists of the steps go in the narrow one. */
const MAIN_CARDS = ['ov-health', 'ov-curation'];

/**
 * The cards in two columns, each as tall as its own content (#2636): the data on the left, the short lists of the
 * steps (versions, models, training, activity) stacked on the right, so a short card never stretches beside the tall
 * health card. A column without cards is not drawn and the other one takes the whole width.
 * @param {HTMLElement[]} cards The cards, as dataCards gives them.
 * @returns {HTMLElement[]} The columns.
 */
export function cardColumns(cards) {
  const main = cards.filter((c) => MAIN_CARDS.some((k) => c.classList.contains(k)));
  const side = cards.filter((c) => !main.includes(c));
  return [main, side].filter((list) => list.length).map((list, i) => el('div', { class: `ov-col${i === 0 && main.length ? ' ov-col-main' : ''}` }, ...list));
}

/**
 * Reads the metrics per epoch of the run the training card shows (and, once, the catalog that names the models),
 * only when the run, its state or its epoch changed.
 * @param {*} ctx The context of the project page.
 * @param {{key: string|null, metrics: any[]|null, models: any[]|null}} curve What was read, updated in place.
 * @param {*} run The run the card shows, if any.
 * @param {() => void} redraw Draws the cards again once the curve is read.
 */
async function loadCurve(ctx, curve, run, redraw) {
  const key = run ? JSON.stringify([run.number, run.status, run.epoch || 0]) : null;
  if (key === curve.key) return;
  Object.assign(curve, { key, metrics: null });
  if (!run) return;
  try {
    const d = await api('GET', `/projects/${ctx.project.id}/runs/${run.number}`);
    if (curve.key !== key) return;
    curve.metrics = d.metrics || [];
    if (!curve.models) {   // the brief catalog names the models (read once; the full one is 1.2 MB)
      const catalog = await api('GET', `/training/catalog?type=${encodeURIComponent(ctx.project.task)}&brief=true`).catch(() => null);
      curve.models = (catalog && catalog.models) || [];
    }
    redraw();
  } catch (err) { /* the card stays without its curve */ }
}

/**
 * Ends the two columns together (#3317): a card of the narrow column goes under the data when that brings the
 * bottoms closer (the one that brings them closest, again while it helps), so no wide empty band stays under a short
 * Data health. The cards moved keep their order. Only when the columns sit side by side.
 * @param {HTMLElement} box The `.ov-cards` box, with its columns drawn and on the page.
 */
export function balanceColumns(box) {
  const [main, side] = /** @type {HTMLElement[]} */ ([...box.children]);
  if (!main || !side || !main.classList.contains('ov-col-main')) return;
  if (window.getComputedStyle(box).gridTemplateColumns.trim().split(/\s+/).length < 2) return;   // one column (narrow window)
  const gap = parseFloat(window.getComputedStyle(side).rowGap) || 0;
  const height = (/** @type {Element} */ x) => x.getBoundingClientRect().height;
  const order = [...side.children];
  for (;;) {
    const [left, right] = [height(main), height(side)];
    const best = [...side.children].slice(1)   // the first list stays at the top of its column
      .map((card) => ({ card, after: Math.abs(left + height(card) + gap - (right - height(card) - gap)) }))
      .sort((a, b) => a.after - b.after || order.indexOf(b.card) - order.indexOf(a.card))[0];   // a tie moves the lower card
    if (!best || best.after >= Math.abs(left - right)) return;
    const next = [...main.children].find((c) => order.indexOf(c) > order.indexOf(best.card));
    main.insertBefore(best.card, next || null);
  }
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
  const labelOf = (id) => {
    const m = (curve.models || []).find((x) => x.id === id);
    return m ? modelName(m) : '';
  };
  const drawCards = () => {
    if (read.failed) {
      fill(cards, errorState({ text: t('ovc.failed'), card: true },
        el('button', { type: 'button', class: 'btn', onclick: () => { read.key = null; draw(); } }, t('ovc.retry'))));
      return;
    }
    jobsSeen = jobsKey();
    fill(cards, ...cardColumns(dataCards(ctx, read.summary, showTab, { metrics: curve.metrics, label: runLabel(), labelOf })));
    if (cards.isConnected) balanceColumns(cards);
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
  /* the way on goes in the title row of the page when the page has a place for it (`ctx.primarySlot`), else it stays in the panel */
  const draw = () => {
    const p = ctx.project;
    if (!p) return;
    const action = isNewProject(ctx) ? null : overviewAction(ctx);   // the checklist's current row is the way on
    const next = action ? stepLink(action.step, 'btn primary', showTab, action.label, icon('chevron', 14)) : null;
    if (next) next.dataset.act = 'overview-next';
    const why = action ? el('p', { class: 'muted ov-next-text', id: 'ov-next-text' }, action.text) : null;
    if (next) next.setAttribute('aria-describedby', 'ov-next-text');
    const slot = typeof ctx.primarySlot === 'function' && ctx.tab === OVERVIEW ? ctx.primarySlot() : null;
    if (slot) fill(slot, ...(next ? [why, next] : []));
    fill(node,
      el('span', { id: 'ov-title', class: 'sr-only' }, t('step.overview')),
      p.description || (next && !slot) ? el('div', { class: 'ov-head' },
        p.description ? fullName(el('p', { class: 'ov-desc', translate: 'no' }, p.description), p.description) : null,
        slot ? null : why, slot ? null : next) : null,
      isNewProject(ctx) ? checklistPanel(ctx) : null,
      cards);
    const key = JSON.stringify([p.counts || {}, p.classes || []]);
    if (key !== read.key) {
      read.failed = false;
      load(key);
    }
    loadCurve(ctx, curve, shownRun(ctx.runs), drawCards);
    drawCards();
  };
  /* the window changed width: the cards are drawn again in their columns and balanced for the new width (#3317) */
  let resizing = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizing);
    resizing = window.setTimeout(() => { if (cards.isConnected && !node.hidden && cards.querySelector('.ov-col-main')) drawCards(); }, 200);
  });
  return { node, mounted: false, mount: draw, show: draw, refresh: draw };
}
