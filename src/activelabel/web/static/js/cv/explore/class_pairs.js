// @ts-check
/* Classes that the embeddings of the similarity map mix up (#969), in the Map tab of the Curation step: per pair of
 * classes, how many images of one have their nearest image in the other, and how close the two class centers are.
 * A pair opens its border images in the grid (the ones whose nearest image is in the other class), the most similar
 * first. Only the pairs some image confuses are listed; the block stays hidden until the map exists (#1740).
 * Classification projects only. */
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { nf1, num, t } from '../../shell/i18n.js';
import { toastError } from '../../shell/toast.js';

/**
 * A share (0..1) as a percentage with at most one decimal.
 * @param {number|string|null|undefined} share The share, from 0 to 1.
 * @returns {string} The text, such as "12.5%".
 */
export function pctText(share) {
  return `${nf1.format((Number(share) || 0) * 100)}%`;
}

/** The line of one direction of a pair: "12% of A (3 of 25) have their nearest image in B"; `short` gives the cell
 *  of the table, "A → B: 12% (3 of 25)".
 *  @param {*} pair The pair of classes (a, b, shares, counts and sizes of each direction).
 *  @param {'a'|'b'} from The class the direction starts from.
 *  @param {boolean} [short] The text of the table cell.
 *  @returns {string} The text. */
export function shareText(pair, from, short = false) {
  const ab = from === 'a';
  return t(short ? 'cpair.share_short' : 'cpair.share', {
    pct: pctText(ab ? pair.share_ab : pair.share_ba),
    from: ab ? pair.a : pair.b,
    to: ab ? pair.b : pair.a,
    n: num(ab ? pair.count_ab : pair.count_ba),
    total: num(ab ? pair.size_a : pair.size_b),
  });
}

/**
 * The text of the line above the grid while it shows the border of a pair.
 * @param {{a: string, b: string, border: string[]}} pair The pair.
 * @returns {string} The text.
 */
export function borderText(pair) {
  return t('cpair.border_of', { a: pair.a, b: pair.b, n: num(pair.border.length) });
}

/**
 * The chip above the grid while it shows the border of a pair (#1740), with the ✕ that leaves it.
 * @param {{a: string, b: string}} pair The pair.
 * @param {() => void} onClear What the ✕ (or Delete on it) does.
 * @returns {HTMLElement} The chip.
 */
export function borderChip(pair, onClear) {
  const name = t('cpair.border_scope', { a: pair.a, b: pair.b });
  return el('span', { class: 'chip filter-chip cpair-chip' }, name,
    el('button', {
      type: 'button', class: 'chip-x', 'aria-label': t('gal.remove', { name }), title: t('gal.remove', { name }), onclick: onClear,
      onkeydown: (e) => { if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); onClear(); } },
    }, icon('close', 14)));
}

/**
 * What the block asks of the Curation step.
 * @typedef {object} ClassPairsPage
 * @property {number} projectId The project.
 * @property {(pair: any) => void} onPair Shows the border images of a pair in the grid.
 * @property {() => boolean} [busy] Whether the map is being computed: a read that fails then is not a failure to report (#3226).
 */

/**
 * What the block keeps between drawings.
 * @typedef {object} ClassPairsState
 * @property {ClassPairsPage} page What the step gives the block.
 * @property {HTMLElement} node The block's section.
 * @property {{ready: boolean, images: number, classes: number, pairs: any[]}|null} answer The last answer, if read.
 * @property {boolean} failed Whether the last read failed.
 */

/** The block. `page` gives {projectId, onPair(pair)}: `onPair` shows the border images of a pair in the grid. Without a
 *  map it is hidden: the map block above it says the map is missing and has the one button that computes it (#1740).
 *  Returns {node, load}: `load()` reads the pairs again (the step calls it when the map or its model changes).
 *  @param {ClassPairsPage} page
 *  @returns {{node: HTMLElement, load: function(): Promise<void>}} The block. */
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
    if (err.status !== 404 && failedNow(state)) toastError(err);
  }
  draw(state);
}

/**
 * One direction of a pair in the table: the short text, the whole sentence in its tooltip.
 * @param {*} pair The pair of classes.
 * @param {'a'|'b'} from The class the direction starts from.
 * @returns {HTMLElement} The cell content.
 */
function shareCell(pair, from) {
  return explained(el('div', null, shareText(pair, from, true)), shareText(pair, from), false);
}

/**
 * One row of the table of pairs.
 * @param {ClassPairsPage} page
 * @param {*} pair The pair of classes.
 * @returns {HTMLElement} The row.
 */
function pairRow(page, pair) {
  return el('tr', null,
    el('th', { scope: 'row' }, t('cpair.pair', { a: pair.a, b: pair.b })),
    el('td', { class: 'cpair-shares' }, shareCell(pair, 'a'), shareCell(pair, 'b')),
    el('td', { class: 'num' }, pctText(pair.share)),
    el('td', { class: 'num' }, pctText(pair.centroid)),
    el('td', null, el('button', { type: 'button', class: 'btn small', disabled: !pair.border.length, onclick: () => page.onPair(pair) }, t('cpair.show'))));
}

/**
 * The table of the pairs of classes.
 * @param {ClassPairsPage} page
 * @param {*[]} pairs The pairs, as the server lists them.
 * @returns {HTMLElement} The table.
 */
function pairsTable(page, pairs) {
  return el('div', { class: 'cpair-wrap' }, el('table', { class: 'tr-table cpair-table' },
    el('caption', { class: 'sr-only' }, t('cpair.title')),
    el('thead', null, el('tr', null,
      el('th', { scope: 'col' }, t('cpair.col.pair')),
      el('th', { scope: 'col' }, t('cpair.col.neighbours')),
      el('th', { scope: 'col', class: 'num' }, t('cpair.col.share')),
      el('th', { scope: 'col', class: 'num' }, t('cpair.col.centroid')),
      el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, t('cpair.col.border'))))),
    el('tbody', null, ...pairs.map((p) => pairRow(page, p)))));
}

/**
 * Whether the failure of the last read is to be shown: not while the map is being computed, when the files of the
 * map are being written and the pairs cannot be read yet (#3226).
 * @param {ClassPairsState} state
 * @returns {boolean} True for a failure outside a computation.
 */
function failedNow(state) {
  return state.failed && !(state.page.busy && state.page.busy());
}

/** @param {ClassPairsState} state */
function body(state) {
  const answer = state.answer;
  if (!answer) return failedNow(state) ? [el('p', { class: 'muted' }, t('cpair.failed'))] : [];
  if (!answer.ready) return [];   // the block is hidden
  if (answer.classes < 2) return [el('p', { class: 'hint' }, t('cpair.none', { images: num(answer.images) }))];
  if (!answer.pairs.length) return [el('p', { class: 'hint' }, t('cpair.no_confusion'))];
  return [el('p', { class: 'muted' }, t('cpair.summary', { images: num(answer.images), classes: num(answer.classes) })), pairsTable(state.page, answer.pairs)];
}

/** @param {ClassPairsState} state */
function draw(state) {
  state.node.hidden = !failedNow(state) && !(state.answer && state.answer.ready);   // no map yet: nothing to explain
  fill(state.node,
    el('h2', { id: 'h-cpair' }, t('cpair.title')),
    el('p', { class: 'muted' }, t('cpair.intro')),
    ...body(state));
}
