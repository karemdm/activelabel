// @ts-check
/* Classes that the embeddings of the similarity map mix up (#969), in the Map tab of the Curation step: per pair of
 * classes, how many images of one have their nearest image in the other, and how close the two class centres are.
 * A pair opens its border images in the grid, the most similar first. Classification projects only. */
import { api } from '../../shell/api.js';
import { el, fill } from '../../shell/dom.js';
import { nf1, num, t } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/** A share (0..1) as a percentage with at most one decimal. */
export function pctText(share) {
  return `${nf1.format((Number(share) || 0) * 100)}%`;
}

/** The line of one direction of a pair: "12% of A (3 of 25) have their nearest image in B". */
export function shareText(pair, from) {
  const ab = from === 'a';
  return t('cpair.share', {
    pct: pctText(ab ? pair.share_ab : pair.share_ba),
    from: ab ? pair.a : pair.b,
    to: ab ? pair.b : pair.a,
    n: num(ab ? pair.count_ab : pair.count_ba),
    total: num(ab ? pair.size_a : pair.size_b),
  });
}

/** The text of the line above the grid while it shows the border of a pair. */
export function borderText(pair) {
  return t('cpair.border_of', { a: pair.a, b: pair.b, n: num(pair.border.length) });
}

/**
 * What the block asks of the Curation step.
 * @typedef {object} ClassPairsPage
 * @property {number} projectId The project.
 * @property {(button: HTMLElement) => void} compute Starts the similarity map when there is none.
 * @property {(pair: any) => void} onPair Shows the border images of a pair in the grid.
 */

/**
 * What the block keeps between drawings.
 * @typedef {object} ClassPairsState
 * @property {ClassPairsPage} page What the step gives the block.
 * @property {HTMLElement} node The block's section.
 * @property {{ready: boolean, images: number, classes: number, pairs: any[]}|null} answer The last answer, if read.
 * @property {boolean} failed Whether the last read failed.
 */

/** The block. `page` gives {projectId, compute(button), onPair(pair)}: `compute` starts the similarity map when there is
 *  none, `onPair` shows the border images of a pair in the grid. Returns {node, load}: `load()` reads the pairs again
 *  (the step calls it when the map or its model changes).
 *  @param {ClassPairsPage} page */
export function classPairsBlock(page) {
  /** @type {ClassPairsState} */
  const state = { page, node: el('section', { class: 'sim cpair', 'aria-labelledby': 'h-cpair' }), answer: null, failed: false };
  draw(state);
  return { node: state.node, load: () => load(state) };
}

/** @param {ClassPairsState} state */
async function load(state) {
  try {
    state.answer = await api('GET', `/projects/${state.page.projectId}/curation/similarity/class-pairs`);
    state.failed = false;
  } catch (err) {
    state.answer = null;
    state.failed = true;
    if (err.status !== 404) toastError(err);
  }
  draw(state);
}

/** @param {ClassPairsPage} page */
function computeButton(page) {
  return el('button', { type: 'button', class: 'btn', onclick: (e) => page.compute(e.currentTarget) }, t('sim.compute'));
}

/** @param {ClassPairsPage} page */
function pairRow(page, pair) {
  return el('tr', null,
    el('th', { scope: 'row' }, t('cpair.pair', { a: pair.a, b: pair.b })),
    el('td', { class: 'cpair-shares' }, el('div', null, shareText(pair, 'a')), el('div', null, shareText(pair, 'b'))),
    el('td', { class: 'num' }, pctText(pair.share)),
    el('td', { class: 'num' }, pctText(pair.centroid)),
    el('td', null, el('button', { type: 'button', class: 'btn small', disabled: !pair.border.length, onclick: () => page.onPair(pair) }, t('cpair.show'))));
}

/** @param {ClassPairsPage} page */
function pairsTable(page, pairs) {
  return el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table cpair-table' },
    el('caption', { class: 'sr-only' }, t('cpair.title')),
    el('thead', null, el('tr', null,
      el('th', { scope: 'col' }, t('cpair.col.pair')),
      el('th', { scope: 'col' }, t('cpair.col.neighbours')),
      el('th', { scope: 'col', class: 'num' }, t('cpair.col.share')),
      el('th', { scope: 'col', class: 'num' }, t('cpair.col.centroid')),
      el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, t('cpair.col.border'))))),
    el('tbody', null, ...pairs.map((p) => pairRow(page, p)))));
}

/** @param {ClassPairsState} state */
function body(state) {
  const answer = state.answer;
  if (!answer) return state.failed ? [el('p', { class: 'muted' }, t('cpair.failed'))] : [];
  if (!answer.ready) return [el('p', { class: 'hint' }, t('cpair.needs_map')), el('div', { class: 'cur-actions' }, computeButton(state.page))];
  if (!answer.pairs.length) return [el('p', { class: 'hint' }, t('cpair.none', { images: num(answer.images) }))];
  return [el('p', { class: 'muted' }, t('cpair.summary', { images: num(answer.images), classes: num(answer.classes) })), pairsTable(state.page, answer.pairs)];
}

/** @param {ClassPairsState} state */
function draw(state) {
  fill(state.node,
    el('h3', { id: 'h-cpair' }, t('cpair.title')),
    el('p', { class: 'muted' }, t('cpair.intro')),
    ...body(state));
}
