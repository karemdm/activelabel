// @ts-check
/* The mode of a segmentation project (#986): each object apart (instance) or regions by class (semantic), chosen
   with two cards when the project is made and changed in the Editar dialog. */
import { el, fill, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { can } from '../../shell/capabilities.js';

/** The modes, in the order shown; `instance` is the default (also for a project made before the mode existed). */
export const SEG_MODES = ['instance', 'semantic'];
const ICONS = { instance: 'segmentation', semantic: 'grid' };

/**
 * The mode of a project: `instance` or `semantic` for a segmentation project, null for another task.
 *
 * @param {Record<string, any>|null} project The project, with its capabilities.
 * @returns {string|null} The mode.
 */
export function segModeOf(project) {
  if (!can(project, 'segmentation_mode')) return null;
  return SEG_MODES.includes(project.segmentation_mode) ? project.segmentation_mode : 'instance';
}

/**
 * The kinds of segmentation model a project trains (#986): an instance project both (instance first, semantic
 * masks made from its objects), a semantic one only semantic models; null for another task.
 *
 * @param {Record<string, any>|null} project The project, with its capabilities.
 * @returns {string[]|null} The kinds, in the order offered.
 */
export function trainKinds(project) {
  const mode = segModeOf(project);
  if (!mode) return null;
  return mode === 'semantic' ? ['semantic'] : ['instance', 'semantic'];
}

/**
 * Two large cards to choose the mode.
 *
 * @param {string} name The name of the radio group (and the prefix of the ids).
 * @param {string} [value] The mode chosen at first (`instance` by default).
 * @returns {{node: HTMLElement, get: () => string, set: (mode: string) => void}} The cards.
 */
export function segModePicker(name, value) {
  let current = SEG_MODES.includes(value) ? value : 'instance';
  const node = el('div', { class: 'task-cards seg-mode-cards', role: 'radiogroup', 'aria-label': t('segmode.field') });
  const draw = () => {
    fill(node, ...SEG_MODES.map((mode) => {
      const id = `${name}-${mode}`;
      const input = el('input', { type: 'radio', name, id, value: mode, class: 'sr-only' });
      input.checked = mode === current;
      input.addEventListener('change', () => {
        current = mode;
        draw();
        node.querySelector(`input[value="${mode}"]`).focus();
        node.dispatchEvent(new Event('segmode', { bubbles: true }));
      });
      return el('label', { class: `task-card task-segmentation${mode === current ? ' selected' : ''}`, for: id },
        input,
        icon(ICONS[mode], 28),
        el('span', { class: 'task-card-title' }, t(`segmode.${mode}`)),
        el('span', { class: 'task-card-help' }, t(`segmode.${mode}.help`)));
    }));
  };
  draw();
  return { node, get: () => current, set: (v) => { current = SEG_MODES.includes(v) ? v : 'instance'; draw(); } };
}
