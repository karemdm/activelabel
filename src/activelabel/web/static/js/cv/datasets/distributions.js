// @ts-check
/* The distribution of the annotations as horizontal bars (#623): the Curation block (classes, objects per
 * image, box sizes) and the class balance of the parts of a split. The numbers come from
 * GET /projects/{id}/curation/distributions and from the split preview. */
import { el, fill } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { num, t, tn, tr } from '../../shell/i18n.js';
import { percent } from '../../shell/numbers.js';

export const SHOWN = 8;
/** The most parts the class balance draws as bars; more (the folds of a K-fold) show the shares as numbers. */
const MANY_PARTS = 4;

/**
 * A list of bars on one common scale, each with its label and value.
 * @param {{label: string, value: number, text?: string, title?: string, colour?: string, user?: boolean}[]} rows The bars (a
 *   color, such as the color of a class, paints its bar instead of the accent; `user`: the label is a name the
 *   person wrote, a class, so a change of language leaves it).
 * @param {number} [max] The value of a full bar (the largest value when not given).
 * @returns {HTMLElement} The `ul.bars` list.
 */
export function barList(rows, max = Math.max(1, ...rows.map((r) => r.value))) {
  return el('ul', { class: 'bars' }, ...rows.map((r) =>
    el('li', null,
      el('span', { class: 'bar-label', title: r.title || r.label, translate: r.user ? 'no' : null }, r.label),
      el('span', { class: 'bar-track' }, el('span', { class: 'bar-fill', style: `width:${Math.round((r.value / max) * 100)}%${r.colour ? `;background:${r.colour}` : ''}` })),
      el('span', { class: 'bar-value' }, r.text != null ? r.text : num(r.value)))));
}

/**
 * A titled chart with its list of bars and a note under it
 * @param {string} title The title.
 * @param {any[]} rows The bars.
 * @param {string|null} note The note under the chart.
 * @returns {HTMLElement} The figure.
 */
function chart(title, rows, note) {
  return el('figure', { class: 'dist-chart' },
    el('figcaption', null, el('strong', null, title)),
    rows.length ? barList(rows) : el('p', { class: 'muted' }, t('dist.none')),
    note ? el('p', { class: 'muted dist-note' }, note) : null);
}

/**
 * What the block keeps: the answer, the class rows and the button that shows all of them.
 * @typedef {object} DistributionsBlock
 * @property {Record<string, any>} data The answer of the distributions endpoint.
 * @property {boolean} classification Whether the project is a classification one (images per class, not objects).
 * @property {{name: string, images: number, objects: number}[]} classes The classes, as the endpoint lists them.
 * @property {boolean} all Whether every class is shown, not the first {@link SHOWN}.
 * @property {((name: string) => string)|undefined} colourOf The color of a class, when the caller has the project.
 * @property {HTMLElement} classBox Where the class chart is drawn.
 * @property {HTMLButtonElement} more The button that shows all the classes or fewer.
 * @property {{label: string, value: number}[]} perImage The rows of "objects per image".
 * @property {{label: string, value: number}[]} sizes The rows of "box sizes".
 */

/**
 * The active images not annotated yet: an image confirmed with no objects is annotated (#2720), so it is not counted
 * here (the objects-per-image chart counts it in "0"), nor is a pre-annotation waiting for review (#3191) or an image
 * in progress in the annotator (#3671).
 * @param {Record<string, any>} data The answer of the distributions endpoint (`images`, `annotated`, `preannotated`, `in_progress`).
 * @returns {number} How many images are not annotated.
 */
export function notAnnotated(data) {
  return Math.max(0, data.images - data.annotated - (data.preannotated || 0) - (data.in_progress || 0));
}

/**
 * The Curation block "Distribution of the annotations".
 * @param {object|null} data The answer of the distributions endpoint.
 * @param {(name: string) => string} [colourOf] The color of a class (the one it has on every screen); the accent when not given.
 * @returns {HTMLElement|null} The block, or null when there is nothing to show (no images or no annotations).
 */
export function distributionsBlock(data, colourOf) {
  if (!data || !data.images || !(data.annotated > 0)) return null;
  const block = /** @type {DistributionsBlock} */ ({ data, colourOf });
  fillBars(block);
  return el('section', { class: 'dist', 'aria-labelledby': 'h-dist' },
    el('h3', { id: 'h-dist' }, t('dist.title')),
    el('p', { class: 'muted' }, tn('dist.summary', block.data.images, { annotated: num(block.data.annotated), without: num(notAnnotated(block.data)) }),
      block.data.preannotated ? ` ${tn('dist.waiting', block.data.preannotated)}` : '',
      block.data.in_progress ? ` ${tn('dist.in_progress', block.data.in_progress)}` : ''),   // not ground truth yet: said, so the numbers add up
    el('div', { class: 'dist-grid' },
      el('div', null, block.classBox, block.more),
      block.classification ? null : chart(t('dist.per_image'), block.perImage, t('dist.per_image_note')),
      block.data.box_area && block.data.boxes ? chart(t('dist.box_sizes'), block.sizes, t('dist.box_sizes_note', { boxes: num(block.data.boxes) })) : null));
}

/**
 * Makes the class bars and the other charts' rows from the answer.
 * @param {DistributionsBlock} block The block.
 */
function fillBars(block) {
  block.classification = !!block.data.single_class;
  block.classes = block.data.classes || [];
  block.all = false;
  block.classBox = el('div');
  block.more = el('button', { type: 'button', class: 'btn small', 'aria-expanded': 'false', onclick: () => { block.all = !block.all; paint(block); } });
  paint(block);
  block.perImage = (block.data.objects_per_image || []).map((b) => ({ label: b.key, value: b.images }));
  block.sizes = (block.data.box_area || []).map((b) => ({ label: tr(`dist.area.${b.key}`, b.key), value: b.objects }));
}

/** @param {DistributionsBlock} block The block. */
function paint(block) {
  const rows = block.classes.map((c) => ({
    label: c.name,
    colour: block.colourOf ? block.colourOf(c.name) : undefined,
    value: block.classification ? c.images : c.objects,
    text: block.classification ? num(c.images) : `${num(c.objects)} · ${num(c.images)}`,
    title: tn('dist.class_title', c.images, { name: c.name, objects: num(c.objects) }),
  }));
  fill(block.classBox, chart(block.classification ? t('dist.images_per_class') : t('dist.objects_per_class'), block.all ? rows : rows.slice(0, SHOWN),
    block.classification ? null : t('dist.classes_note')));
  block.more.hidden = rows.length <= SHOWN;
  block.more.textContent = block.all ? t('ds.show_less') : t('ds.show_all', { n: num(rows.length) });
  block.more.setAttribute('aria-expanded', String(block.all));
}

/**
 * The class balance of the parts of a split: for every class, the share it has of each part (a bar per part).
 * Parts that are balanced have bars of the same length.
 * @param {{label: string, n: number, cls: string}[]} items The parts (as the preview draws them).
 * @param {{objects?: Object<string, number>}[]} per The statistics of each part, in the order of `items`.
 * @param {string[]} names The classes to show, in order.
 * @returns {HTMLElement|null} The chart, or null without classes.
 */
export function partBalance(items, per, names) {
  if (!names.length || !items.length) return null;
  const totals = per.map((s) => Object.values((s && s.objects) || {}).reduce((a, n) => a + n, 0));
  const counts = names.map((c) => per.map((s) => ((s && s.objects) || {})[c] || 0));
  const shares = counts.map((row) => row.map((n, i) => percent(n, totals[i])));
  const max = Math.max(1, ...shares.flat());
  /* a class that is there but rounds to 0% reads "<1%" and keeps a sliver of bar, so it does not look absent */
  const shown = (k, i) => (counts[k][i] > 0 && shares[k][i] === 0 ? '<1' : String(shares[k][i]));
  /* the first head cell holds its hidden text, so the part names sit over their columns; with more parts than
     MANY_PARTS (K-fold) the shares are numbers only, as on a phone, so no column is cut (#1771) */
  return el('div', { class: `dist-balance${items.length > MANY_PARTS ? ' dist-many' : ''}`, style: `--parts:${items.length}` },
    el('div', { class: 'dist-balance-head' }, el('span', null, el('span', { class: 'sr-only' }, t('dist.class'))),
      ...items.map((x) => el('span', null, el('span', { class: `ds-dot ds-${x.cls}`, 'aria-hidden': 'true' }), x.label))),
    ...names.map((c, k) => el('div', { class: 'dist-balance-row' },
      el('span', { class: 'bar-label', title: c, translate: 'no' }, c),
      ...items.map((x, i) => explained(el('span', { class: 'dist-balance-cell' },
        el('span', { class: 'bar-track' }, el('span', { class: `bar-fill ds-${x.cls}`, style: `width:${counts[k][i] > 0 ? Math.max(3, Math.round((shares[k][i] / max) * 100)) : 0}%` })),
        el('span', { class: 'bar-value' }, `${shown(k, i)}%`)), t('dist.share_title', { class: c, part: x.label, pct: shown(k, i) }))))));
}
