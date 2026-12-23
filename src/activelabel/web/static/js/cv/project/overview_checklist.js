// @ts-check
/* The checklist of a new project on the overview (#1393): "Getting started", three rows (add images, explore the
 * clusters, annotate the first round), each with its state, a line of help and a link to the real tab. The first
 * row not done is the current one and holds the only primary action; the done ones show a check and what they
 * produced. It shows while the project has no images or no annotation, and nothing else of the overview needs a
 * "Continue" then (the current row is the way on). */
import { ANNOTATOR_TYPES } from '../annotator/annotator_queue.js';
import { annotationStatus } from '../common/names.js';
import { STEPS, stepStatus } from './stepper.js';
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/**
 * Whether the project is still new: no images, or no image annotated (or marked as having no objects).
 * @param {object} ctx The page context.
 * @returns {boolean} True while the checklist shows.
 */
export function isNewProject(ctx) {
  const c = (ctx.project && ctx.project.counts) || {};
  return !(c.active || c.excluded) || !(c.annotated > 0 || c.empty > 0);
}

/**
 * The rows of the checklist with their state and the tab each one leads to.
 * @param {object} ctx The page context (the project counts and the map).
 * @returns {{key: string, step: string, href: string, done: boolean, result: string, secondary: {href: string, label: string}|null}[]} The rows.
 */
export function checklistRows(ctx) {
  const c = (ctx.project && ctx.project.counts) || {};
  return [
    { key: 'images', step: 'images', href: '#images', done: c.active > 0, result: stepStatus('images', ctx), secondary: null },
    { key: 'explore', step: 'explore', href: '#explore/map', done: !!(ctx.map && ctx.map.ready), result: stepStatus('explore', ctx), secondary: null },
    { key: 'annotate', step: 'annotations', href: '#annotations/rounds', done: c.annotated > 0 || c.empty > 0, result: annotationStatus(c),
      secondary: ANNOTATOR_TYPES.includes(ctx.project && ctx.project.task) ? { href: '#annotations/annotate', label: t('overview.act_annotate_app') } : null },
  ];
}

/**
 * One row: its number (the step's place in the menu) or check, its title and help (or what it produced) and its action.
 * Without images nothing but "Add images" can work: the other rows say so and keep their action off (#2290).
 * @param {object} item The row (see `checklistRows`).
 * @param {boolean} current Whether it is the first row not done.
 * @param {boolean} blocked Whether the project has no images yet.
 * @param {object} ctx The page's context.
 * @returns {HTMLElement} The list item.
 */
function row(item, current, blocked, ctx) {
  const off = blocked && item.key !== 'images';
  const action = off
    ? el('button', { type: 'button', class: 'btn', disabled: true, 'data-act': `check-${item.key}` }, t(`overview.act_${item.key}`))
    : el('a', {
      class: `btn${current ? ' primary' : ''}`, href: item.href, 'data-act': `check-${item.key}`,
      onclick: item.key === 'images' ? () => { ctx.openNewTask = true; } : null,   // "Add images" lands on the dialog that adds them (#1686)
    }, t(`overview.act_${item.key}`));
  const number = String(STEPS.indexOf(item.step) + 1);
  return el('li', { class: `ov-check${item.done ? ' is-done' : ''}${current ? ' is-current' : ''}`, 'data-item': item.key, 'aria-current': current ? 'step' : null },
    el('span', { class: 'ov-mark', 'aria-hidden': 'true' }, item.done ? icon('check', 12) : number),
    el('div', { class: 'ov-check-text' },
      el('strong', null, t(`overview.item_${item.key}`)),
      el('span', { class: 'ov-check-hint' }, item.done ? item.result : off ? t('overview.needs_images') : t(`overview.item_${item.key}_hint`))),
    el('div', { class: 'ov-check-act' },
      item.secondary && !item.done && !off ? el('a', { class: 'ov-check-link', href: item.secondary.href }, item.secondary.label) : null,
      item.done ? el('a', { class: 'ov-check-link', href: item.href }, t(`step.${item.step}`)) : action));
}

/**
 * The checklist panel.
 * @param {object} ctx The page context.
 * @returns {HTMLElement} The panel with its three rows.
 */
export function checklistPanel(ctx) {
  const rows = checklistRows(ctx);
  const current = rows.findIndex((r) => !r.done);
  const blocked = !rows[0].done;
  return el('section', { class: 'card ov-checklist', 'aria-labelledby': 'ov-check-title' },
    el('h2', { id: 'ov-check-title', class: 'ov-check-title' }, t('overview.first_steps')),
    el('ol', { class: 'ov-checks' }, ...rows.map((r, i) => row(r, i === current, blocked, ctx))));
}
