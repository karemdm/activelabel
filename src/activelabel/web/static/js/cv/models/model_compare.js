// @ts-check
/* Models and sizes as one more dimension of a grid search (#730): next to the model chosen in the new-run dialog,
 * the person ticks the other versions and sizes of the same family to train and compare. Rows are architectures
 * (or generations), boxes their sizes or variants. The chosen model is always part of the comparison. */
import { archsOf, modelName, sizeFacts, variantsOf } from './model_picker.js';
import { el, fill } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';

/**
 * What one comparison of models keeps.
 *
 * @typedef {object} CompareState
 * @property {{id: string, family: string, task_kind?: string, variant?: string}[]} models The catalog models of the project.
 * @property {(ids: string[]) => void} onChange Called with the ids of every compared model.
 * @property {{id: string, family: string, task_kind?: string}|null} primary The model chosen, always compared.
 * @property {Set<string>} extra The ids of the other models ticked.
 * @property {HTMLElement} count The count of the models compared.
 * @property {HTMLElement} rows The boxes, one row per architecture.
 * @property {HTMLButtonElement} clear The button that keeps only the chosen model.
 * @property {HTMLElement} node The fieldset.
 * @property {() => string[]} idsFn The ids of the models compared.
 */

/**
 * The models a grid compares, as a fieldset of check boxes.
 *
 * @param {object} p The options.
 * @param {object[]} p.models The catalog models of the project.
 * @param {function(string[]): void} p.onChange Called with the ids of every compared model (the chosen one first).
 * @returns {{node: HTMLElement, setPrimary: function(object): void, ids: function(): string[], select: function(string[]): void}}
 *   `setPrimary(model)` changes the chosen model (keeping the ticks that still apply), `ids()` lists the models
 *   compared, `select(ids)` ticks them (a repeated run).
 */
export function modelCompare({ models, onChange }) {
  const count = el('p', { class: 'hint tr-cmp-count', role: 'status' });
  const rows = el('div', { class: 'tr-cmp-rows' });
  const clear = el('button', { type: 'button', class: 'btn small', onclick: () => { state.extra.clear(); draw(state); state.onChange(ids(state)); } }, t('tr.compare_clear'));
  const node = el('fieldset', { class: 'field tr-cmp', 'data-testid': 'tr-compare' },
    el('legend', null, t('tr.compare_models')),
    el('p', { class: 'hint' }, t('tr.cmp_help')),
    rows, el('div', { class: 'tr-cmp-foot' }, count, clear));
  /** @type {CompareState} */
  const state = { models, onChange, primary: null, extra: new Set(), count, rows, clear, node, idsFn: () => ids(state) };
  return {
    node: state.node,
    ids: state.idsFn,
    setPrimary(model) {
      if (state.primary && state.primary.family !== model.family) state.extra.clear();
      state.primary = model;
      state.extra.delete(model.id);
      for (const id of [...state.extra]) if (!sameFamily(state).some((m) => m.id === id)) state.extra.delete(id);
      draw(state);
    },
    select(list) {
      state.extra.clear();
      for (const id of list) if (state.primary && id !== state.primary.id && sameFamily(state).some((m) => m.id === id)) state.extra.add(id);
      draw(state);
    },
  };
}

/**
 * The ids of the models compared: the chosen one first, then the ones ticked.
 *
 * @param {CompareState} state The comparison's state.
 * @returns {string[]} The ids.
 */
function ids(state) {
  return (state.primary ? [state.primary.id, ...[...state.extra]] : []);
}
/**
 * The models of the chosen model's family and kind of task.
 *
 * @param {CompareState} state The comparison's state.
 * @returns {CompareState['models']} The models.
 */
function sameFamily(state) {
  return state.models.filter((m) => state.primary && m.family === state.primary.family && m.task_kind === state.primary.task_kind);
}
/**
 * The check box of one model (the chosen one is ticked and cannot be unticked).
 *
 * @param {CompareState} state The comparison's state.
 * @param {Record<string, any>} m The model (its `id`, `family` and `variant`).
 * @param {string} label What the box says (its variant, or its architecture).
 * @returns {HTMLElement} The box.
 */
function box(state, m, label) {
  const isPrimary = state.primary && m.id === state.primary.id;
  const input = el('input', { type: 'checkbox', class: 'sr-only', value: m.id, 'aria-label': modelName(m),   /* "ResNet 18", not the variant alone or the internal id (#2521) */
    checked: isPrimary || state.extra.has(m.id), disabled: isPrimary,
    onchange: () => { if (input.checked) state.extra.add(m.id); else state.extra.delete(m.id); refresh(state); state.onChange(ids(state)); } });
  const facts = sizeFacts(m);
  return el('label', { class: `tr-cmp-box${isPrimary ? ' primary' : ''}`, title: [modelName(m), facts, isPrimary ? t('tr.compare_chosen') : ''].filter(Boolean).join(' · ') },
    input, el('span', null, label));
}
/**
 * Draws the boxes of the models of the chosen family, and hides the fieldset when there is nothing to compare.
 *
 * @param {CompareState} state The comparison's state.
 */
function draw(state) {
  const same = sameFamily(state);
  const list = same.length ? archsOf(same, state.primary.family) : [];
  fill(state.rows, ...list.map((arch) => {
    const variants = variantsOf(same, state.primary.family, arch);
    const sized = variants.some((m) => m.variant);
    return el('div', { class: 'tr-cmp-row' },
      sized ? el('span', { class: 'tr-cmp-arch' }, arch) : null,
      ...variants.map((m) => box(state, m, sized ? m.variant || arch : arch)));
  }));
  refresh(state);
  state.node.hidden = same.length < 2;
}
/**
 * Draws the count and the "only the chosen" button, without redrawing the boxes (the keyboard focus stays on the one ticked).
 *
 * @param {CompareState} state The comparison's state.
 */
function refresh(state) {
  const n = state.extra.size + 1;
  state.count.textContent = tn('tr.compare', n);
  state.clear.hidden = !state.extra.size;
}
