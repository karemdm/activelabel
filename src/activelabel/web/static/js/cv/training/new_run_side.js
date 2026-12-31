// @ts-check
/* The Training step, the new run: the column "This run" beside the steps (#4098). It says what the training will use
 * before it starts: the examples of each class in the training part, the images the model is measured on and where its
 * weights come from. */
import { el, fill } from '../../shell/dom.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { modelFullName } from '../models/model_picker.js';

/** @typedef {import('./new_run_state.js').NewRunState} NewRunState */

/**
 * Builds the empty column; `drawSide` fills it. The button that starts the run closes it, as in the CL's Train.
 *
 * @param {HTMLElement|null} [actions] The button that starts the run, with why it is off (none in a test of the column alone).
 * @returns {HTMLElement} The column, labelled by its heading.
 */
export function sideColumn(actions = null) {
  return el('aside', { class: 'tr-side', 'aria-labelledby': 'tr-side-title', 'data-testid': 'tr-side' },
    el('h3', { id: 'tr-side-title' }, t('tr.side_title')),
    el('div', { class: 'tr-side-body', role: 'status' }),
    actions);
}

/**
 * The text of the button that starts the run (#4098): what it trains on, "Train on 120 examples", or the images when
 * the version counts no examples (a regression, an older version).
 *
 * @param {any} version The dataset version chosen, null while none is.
 * @param {string} task The task of the project.
 * @returns {string} The text.
 */
export function startText(version, task) {
  const counts = task === 'regression' ? [] : classCounts(version);
  const total = counts.reduce((sum, c) => sum + c.count, 0);
  if (total) return tn('tr.train_with', total);
  const images = version && version.sizes ? version.sizes.train || 0 : 0;
  return images ? tn('tr.train_with_images', images) : t('tr.train_start');
}

/**
 * The examples of each class in the training part of a dataset version, the most first; a class of the version with
 * none is listed last with 0.
 *
 * @param {any} version The dataset version (`classes` and `stats.train.objects`).
 * @returns {{name: string, count: number}[]} One entry per class, empty when the version has no counts (a K-fold
 *   version, an older one).
 */
export function classCounts(version) {
  const objects = version && version.stats && version.stats.train && version.stats.train.objects;
  if (!objects) return [];
  const names = [...new Set([...(version.classes || []), ...Object.keys(objects)])];
  return names.map((name) => ({ name, count: Number(objects[name]) || 0 })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * The images the trained model is measured on: the test part, or the validation part when there is no test part.
 *
 * @param {any} version The dataset version (`sizes`).
 * @returns {{images: number, part: 'test'|'val'}|null} How many images and which part, null without sizes.
 */
export function measuredOn(version) {
  const sizes = version && version.sizes;
  if (!sizes) return null;
  if (sizes.test) return { images: sizes.test, part: 'test' };
  return sizes.val ? { images: sizes.val, part: 'val' } : null;
}

/**
 * The list of the classes with their examples, each with a bar as long as its share of the largest.
 *
 * @param {{name: string, count: number}[]} counts The classes and their examples (see `classCounts`).
 * @returns {HTMLElement} The list.
 */
function classList(counts) {
  const top = Math.max(1, ...counts.map((c) => c.count));
  return el('ul', { class: 'tr-side-classes', 'aria-label': t('tr.side_per_class') }, ...counts.map((c) => el('li', { class: c.count ? null : 'tr-side-none' },
    el('span', { class: 'tr-side-name', title: c.name }, c.name),
    el('span', { class: 'tr-side-count' }, num(c.count)),
    el('span', { class: 'tr-side-bar', 'aria-hidden': 'true' }, el('span', { style: `width: ${Math.round((c.count / top) * 100)}%` })))));
}

/**
 * Where the weights of the run come from: the pretrained weights of the model (fetched the first time) with their
 * license (#4099), or random ones.
 *
 * @param {NewRunState} state The new run's state.
 * @returns {string} The sentence.
 */
function weightsLine(state) {
  const m = state.modelNow ? state.modelNow() : null;
  if (!m || state.st.start === 'scratch' || m.supports_pretrained === false) return t('tr.side_scratch');
  const { code = null, weights = null } = m.licence || {};
  const licence = weights ? t('tr.side_weights_licence', { licence: tr(`tr.licence_name.${weights}`, weights) })
    : code ? t('tr.side_weights_unstated', { code }) : '';
  return [t('tr.side_weights', { model: modelFullName(m) }), licence].filter(Boolean).join(' ');
}

/**
 * Fills the column "This run" with the dataset version and the model chosen; drawn again after every change.
 *
 * @param {NewRunState} state The new run's state, with its column built.
 */
export function drawSide(state) {
  const body = state.side && state.side.querySelector('.tr-side-body');
  if (!body) return;
  const version = state.versionOf ? state.versionOf() : null;
  const counts = state.env.ctx.project.task === 'regression' ? [] : classCounts(version);
  const total = counts.reduce((sum, c) => sum + c.count, 0);
  const train = version && version.sizes ? version.sizes.train || 0 : 0;
  const measured = measuredOn(version);
  fill(body,
    version ? el('p', { class: 'tr-side-lead' }, total ? tn('tr.side_examples', total, { images: num(train) }) : tn('tr.side_images', train)) : el('p', { class: 'hint' }, t('tr.side_no_data')),
    counts.length ? el('p', { class: 'tr-side-label' }, t('tr.side_per_class')) : null,
    counts.length ? classList(counts) : null,
    measured ? el('p', { class: 'tr-side-line' }, tn(measured.part === 'test' ? 'tr.side_measured' : 'tr.side_measured_val', measured.images)) : null,
    el('p', { class: 'tr-side-line' }, weightsLine(state)));
  if (state.create) state.create.textContent = startText(version, state.env.ctx.project.task);
}
