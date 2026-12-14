// @ts-check
/* The parts of the review screen (#1422) that the labelling screen does not have: the review bar under the top bar
 * (model, class, threshold, and "accept all above"), the decision bar over the canvas (reject, change class,
 * accept), the list of predictions in the side panel and the boxes drawn on the canvas (a prediction dashed, and
 * dimmed under the threshold; an accepted label in a full line). Each part is built once and updated with its own
 * `set...` functions; pages/annotator_review.js wires them. */
import { el, fill } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';
import { classColor } from './class_picker.js';
import { isAbove } from './review_queue.js';

/** A score as people read it (two decimals). */
const scoreText = (/** @type {number|null|undefined} */ score) => (score == null ? '—' : num(Math.round(score * 100) / 100));

/** A select with an "all" option first. */
function choice(label, allText, names, onchange) {
  const select = el('select', { class: 'review-select', 'aria-label': label, onchange: () => { onchange(select.value); select.blur(); } },
    el('option', { value: '' }, allText), ...names.map((n) => el('option', { value: n }, n)));
  return select;
}

/**
 * The review bar.
 * @param {{models: string[], classes: string[], threshold: number, onModel: (model: string) => void,
 *   onClass: (name: string) => void, onThreshold: (value: number) => void, onAcceptAll: () => void, modeHref: string}} o
 *   The models and classes to choose from, the threshold now, what each control does, and where "Label" goes.
 * @returns {{element: HTMLElement, setCounts: (above: number) => void, setThreshold: (value: number) => void}} The bar
 *   and its updates (`setCounts`: predictions above the threshold, for the text and the button).
 */
export function reviewBar(o) {
  const slider = el('input', { type: 'range', class: 'review-slider', min: '0', max: '1', step: '0.01', value: String(o.threshold), 'aria-label': t('review.threshold'),
    oninput: () => o.onThreshold(Number(slider.value)) });
  const value = el('output', { class: 'review-value', for: 'review-slider' });
  slider.id = 'review-slider';
  const above = el('span', { class: 'review-above muted', 'aria-live': 'polite' });
  const all = el('button', { type: 'button', class: 'btn review-all', onclick: o.onAcceptAll });
  let now = o.threshold;
  const element = el('div', { class: 'review-bar', role: 'group', 'aria-label': t('review.bar') },
    choice(t('review.model'), t('review.model_all'), o.models, o.onModel),
    choice(t('review.class'), t('review.class_all'), o.classes, o.onClass),
    el('label', { class: 'review-threshold', for: 'review-slider' }, t('review.threshold'), slider, value), above,
    el('a', { class: 'review-mode', href: o.modeHref }, t('review.to_label')), all);
  const setThreshold = (/** @type {number} */ next) => { now = next; slider.value = String(next); value.textContent = num(next); };
  setThreshold(o.threshold);
  return {
    element,
    setThreshold,
    setCounts(count) {
      above.textContent = tn('review.above', count);
      all.textContent = t('review.accept_all', { score: num(now), n: num(count) });
      all.disabled = count === 0;
    },
  };
}

/**
 * The decision bar over the canvas.
 * @param {{onReject: () => void, onChange: () => void, onAccept: () => void}} o What the buttons do.
 * @returns {{element: HTMLElement, setEnabled: (on: boolean) => void}} The bar and its update (off when the image has
 *   nothing waiting).
 */
export function decisionBar(o) {
  const button = (cls, text, key, onclick) => el('button', { type: 'button', class: cls, onclick: (e) => { e.currentTarget.blur(); onclick(); } }, text, ' ', el('kbd', { 'aria-hidden': 'true' }, key));
  const buttons = [
    button('btn review-reject', t('review.reject'), 'Del', o.onReject),
    button('btn review-change', t('review.change'), 'C', o.onChange),
    button('btn primary review-accept', t('review.accept'), 'Enter', o.onAccept),
  ];
  return {
    element: el('div', { class: 'review-decide', role: 'toolbar', 'aria-label': t('review.decide') }, ...buttons),
    setEnabled(on) { for (const b of buttons) b.disabled = !on; },
  };
}

/**
 * The panel of the screen: the predictions of the image, and under them the class picker while a class is being
 * changed.
 * @param {{picker: HTMLElement, onSelect: (place: number|null) => void, onAccept: (place: number) => void,
 *   onReject: (place: number) => void}} o The picker element and what a row and its buttons do (a place is the place
 *   of the label in the image).
 * @returns {{element: HTMLElement, render: (labels: import('./review_queue.js').ReviewLabel[], classes: string[],
 *   threshold: number, selected: number|null) => void, setChanging: (on: boolean) => void,
 *   setInfo: (rows: Array<[string, string]>) => void}} The panel and its updates.
 */
export function predictionsPanel(o) {
  const list = el('ul', { class: 'review-list' });
  const empty = el('p', { class: 'muted review-empty', hidden: true }, t('review.none'));
  const info = el('dl', { class: 'annot-info' });
  const picker = el('div', { class: 'review-picker', hidden: true }, el('p', { class: 'review-picker-title' }, t('review.change_title')), o.picker);
  const element = el('aside', { class: 'annot-panel review-panel', 'aria-label': t('review.panel') },
    el('h2', { class: 'review-title' }, t('review.predictions')), list, empty, picker, info);
  return {
    element,
    render(labels, classes, threshold, selected) {
      empty.hidden = labels.length > 0;
      fill(list, ...labels.map((lb, i) => {
        const waiting = lb.score != null || lb.model != null;
        const { color } = classColor(Math.max(0, classes.indexOf(lb.label)), true);
        const low = waiting && !isAbove({ score: lb.score ?? null }, threshold);
        return el('li', { class: `review-row${i === selected ? ' is-selected' : ''}${low ? ' is-low' : ''}${waiting ? '' : ' is-accepted'}` },
          el('button', { type: 'button', class: 'review-row-main', 'aria-pressed': String(i === selected), onclick: () => o.onSelect(i === selected ? null : i) },
            el('span', { class: 'picker-chip', style: `--c: ${color}`, 'aria-hidden': 'true' }), el('span', { class: 'review-row-name' }, lb.label),
            el('span', { class: 'review-row-score' }, waiting ? scoreText(lb.score) : t('review.accepted'))),
          waiting ? el('span', { class: 'review-row-act' },
            el('button', { type: 'button', class: 'icon-btn small', 'aria-label': t('review.reject'), title: t('review.reject'), onclick: () => o.onReject(i) }, '✕'),
            el('button', { type: 'button', class: 'icon-btn small', 'aria-label': t('review.accept'), title: t('review.accept'), onclick: () => o.onAccept(i) }, '✓')) : null);
      }));
    },
    setChanging(on) { picker.hidden = !on; },
    setInfo(rows) { fill(info, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])); },
  };
}

/**
 * Draws the boxes of the labels in two layers of the canvas: the predictions in `suggestions` (dashed, dimmed under
 * the threshold, the selected one thicker) and the labels a person confirmed in `labels` (a full line). Labels
 * without a box (a classification image) draw nothing.
 * @param {{layer: (name: string) => HTMLElement|undefined}} canvas The canvas.
 * @param {import('./review_queue.js').ReviewLabel[]} labels The labels of the image.
 * @param {string[]} classes The project's classes (their order gives the colours).
 * @param {number} threshold The lowest score that is not dimmed.
 * @param {number|null} selected The place of the selected label.
 */
export function drawBoxes(canvas, labels, classes, threshold, selected) {
  const mine = { suggestions: [], labels: [] };
  labels.forEach((lb, i) => {
    if (!lb.bbox) return;
    const waiting = lb.score != null || lb.model != null;
    const [x, y, w, h] = lb.bbox;
    const { color } = classColor(Math.max(0, classes.indexOf(lb.label)), true);
    const low = waiting && !isAbove({ score: lb.score ?? null }, threshold);
    const cls = `review-box${waiting ? ' is-prediction' : ''}${low ? ' is-low' : ''}${i === selected ? ' is-selected' : ''}`;
    mine[waiting ? 'suggestions' : 'labels'].push(el('div', { class: cls, style: `left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%;--c:${color}` },
      el('span', { class: 'review-box-tag' }, waiting ? `${lb.label} ${scoreText(lb.score)}` : lb.label)));
  });
  for (const [name, boxes] of Object.entries(mine)) {
    const layer = canvas.layer(name);
    if (layer) fill(layer, ...boxes);
  }
}
