/* Models and sizes as one more dimension of a grid search (#730): next to the model chosen in the new-run dialog,
 * the person ticks the other versions and sizes of the same family to train and compare. Rows are architectures
 * (or generations), boxes their sizes or variants. The chosen model is always part of the comparison. */
import { archsOf, modelName, sizeFacts, variantsOf } from './model_picker.js';
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';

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
  let primary = null;
  const extra = new Set();
  const count = el('p', { class: 'hint tr-cmp-count', role: 'status' });
  const rows = el('div', { class: 'tr-cmp-rows' });
  const clear = el('button', { type: 'button', class: 'btn small', onclick: () => { extra.clear(); draw(); onChange(ids()); } }, t('tr.compare_clear'));
  const node = el('fieldset', { class: 'field tr-cmp', 'data-testid': 'tr-compare' },
    el('legend', null, t('tr.compare_models')),
    el('p', { class: 'hint' }, t('tr.cmp_help')),
    rows, el('div', { class: 'tr-cmp-foot' }, count, clear));

  const ids = () => (primary ? [primary.id, ...[...extra]] : []);
  const sameFamily = () => models.filter((m) => primary && m.family === primary.family && m.task_kind === primary.task_kind);

  function box(m, label) {
    const isPrimary = primary && m.id === primary.id;
    const input = el('input', { type: 'checkbox', class: 'sr-only', value: m.id, checked: isPrimary || extra.has(m.id), disabled: isPrimary,
      onchange: () => { if (input.checked) extra.add(m.id); else extra.delete(m.id); refresh(); onChange(ids()); } });
    const facts = sizeFacts(m);
    return el('label', { class: `tr-cmp-box${isPrimary ? ' primary' : ''}`, title: [modelName(m), facts, isPrimary ? t('tr.compare_chosen') : ''].filter(Boolean).join(' · ') },
      input, el('span', null, label));
  }

  function draw() {
    const same = sameFamily();
    const list = same.length ? archsOf(same, primary.family) : [];
    fill(rows, ...list.map((arch) => {
      const variants = variantsOf(same, primary.family, arch);
      const sized = variants.some((m) => m.variant);
      return el('div', { class: 'tr-cmp-row' },
        sized ? el('span', { class: 'tr-cmp-arch' }, arch) : null,
        ...variants.map((m) => box(m, sized ? m.variant || arch : arch)));
    }));
    refresh();
    node.hidden = same.length < 2;
  }

  /* the count and the "only the chosen" button, without redrawing the boxes (the keyboard focus stays on the one ticked) */
  function refresh() {
    const n = extra.size + 1;
    count.textContent = t(n > 1 ? 'tr.compare_n' : 'tr.compare_one', { n });
    clear.hidden = !extra.size;
  }

  return {
    node,
    ids,
    setPrimary(model) {
      if (primary && primary.family !== model.family) extra.clear();
      primary = model;
      extra.delete(model.id);
      for (const id of [...extra]) if (!sameFamily().some((m) => m.id === id)) extra.delete(id);
      draw();
    },
    select(list) {
      extra.clear();
      for (const id of list) if (primary && id !== primary.id && sameFamily().some((m) => m.id === id)) extra.add(id);
      draw();
    },
  };
}
