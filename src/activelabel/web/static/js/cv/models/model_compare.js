// @ts-check
/* Models and sizes as one more dimension of a grid search (#730): next to the model chosen in the new-run dialog,
 * the person ticks the other versions and sizes of the same family to train and compare. Rows are architectures
 * (or generations), boxes their sizes or variants. The chosen model is always part of the comparison. */
import { archsOf, modelName, sizeFacts, variantsOf } from './model_picker.js';
import { el, fill } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';

/**
 * The models a grid compares, as a fieldset of check boxes.
 *
 * @param {object} p The options.
 * @param {object[]} p.models The catalogue models of the project.
 * @param {function(string[]): void} p.onChange Called with the ids of every compared model (the chosen one first).
 * @returns {{node: HTMLElement, setPrimary: function(object): void, ids: function(): string[], select: function(string[]): void}}
 *   `setPrimary(model)` changes the chosen model (keeping the ticks that still apply), `ids()` lists the models
 *   compared, `select(ids)` ticks them (a repeated run).
 */
export function modelCompare({ models, onChange }) {
  const fm = { models, onChange };
  fm.idsFn = () => ids(fm);

  modelCompareStage1(fm);
  return {
    node: fm.node,
    ids: fm.idsFn,
    setPrimary(model) {
      if (fm.primary && fm.primary.family !== model.family) fm.extra.clear();
      fm.primary = model;
      fm.extra.delete(model.id);
      for (const id of [...fm.extra]) if (!sameFamily(fm).some((m) => m.id === id)) fm.extra.delete(id);
      draw(fm);
    },
    select(list) {
      fm.extra.clear();
      for (const id of list) if (fm.primary && id !== fm.primary.id && sameFamily(fm).some((m) => m.id === id)) fm.extra.add(id);
      draw(fm);
    },
  };
}

function modelCompareStage1(fm) {
  fm.primary = null;
  fm.extra = new Set();
  fm.count = el('p', { class: 'hint tr-cmp-count', role: 'status' });
  fm.rows = el('div', { class: 'tr-cmp-rows' });
  fm.clear = el('button', { type: 'button', class: 'btn small', onclick: () => { fm.extra.clear(); draw(fm); fm.onChange(ids(fm)); } }, t('tr.compare_clear'));
  fm.node = el('fieldset', { class: 'field tr-cmp', 'data-testid': 'tr-compare' },
    el('legend', null, t('tr.compare_models')),
    el('p', { class: 'hint' }, t('tr.cmp_help')),
    fm.rows, el('div', { class: 'tr-cmp-foot' }, fm.count, fm.clear));
}

function ids(fm) {
  return (fm.primary ? [fm.primary.id, ...[...fm.extra]] : []);
}
function sameFamily(fm) {
  return fm.models.filter((m) => fm.primary && m.family === fm.primary.family && m.task_kind === fm.primary.task_kind);
}
function box(fm, m, label) {
  const isPrimary = fm.primary && m.id === fm.primary.id;
  const input = el('input', { type: 'checkbox', class: 'sr-only', value: m.id, checked: isPrimary || fm.extra.has(m.id), disabled: isPrimary,
    onchange: () => { if (input.checked) fm.extra.add(m.id); else fm.extra.delete(m.id); refresh(fm); fm.onChange(ids(fm)); } });
  const facts = sizeFacts(m);
  return el('label', { class: `tr-cmp-box${isPrimary ? ' primary' : ''}`, title: [modelName(m), facts, isPrimary ? t('tr.compare_chosen') : ''].filter(Boolean).join(' · ') },
    input, el('span', null, label));
}
function draw(fm) {
  const same = sameFamily(fm);
  const list = same.length ? archsOf(same, fm.primary.family) : [];
  fill(fm.rows, ...list.map((arch) => {
    const variants = variantsOf(same, fm.primary.family, arch);
    const sized = variants.some((m) => m.variant);
    return el('div', { class: 'tr-cmp-row' },
      sized ? el('span', { class: 'tr-cmp-arch' }, arch) : null,
      ...variants.map((m) => box(fm, m, sized ? m.variant || arch : arch)));
  }));
  refresh(fm);
  fm.node.hidden = same.length < 2;
}
/* the count and the "only the chosen" button, without redrawing the boxes (the keyboard focus stays on the one ticked) */
function refresh(fm) {
  const n = fm.extra.size + 1;
  fm.count.textContent = tn('tr.compare', n);
  fm.clear.hidden = !fm.extra.size;
}
