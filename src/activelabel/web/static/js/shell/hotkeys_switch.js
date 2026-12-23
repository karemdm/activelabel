// @ts-check
/* The switch "One-key shortcuts" of Settings and of the shortcuts dialog of the annotator (WCAG 2.1.4): a person who
 * dictates or types with dead keys can turn the single-key commands off; the state is said in text beside the switch (#2058). */
import { el } from './dom.js';
import { t } from './i18n.js';

/**
 * Builds the switch of the one-key shortcuts.
 * @param {{id: string, isOn: () => boolean, setOn: (on: boolean) => void}} o `id`: the id of the checkbox (one per page);
 *   `isOn`: whether the shortcuts are on now; `setOn`: turns them on or off and keeps the choice.
 * @returns {HTMLElement} A row with the switch, its name, the state in text and a hint.
 */
export function oneKeySwitch(o) {
  const state = el('span', { class: 'hotkeys-state', id: `${o.id}-state`, role: 'status' });
  const draw = () => { state.textContent = t(o.isOn() ? 'hotkeys.on' : 'hotkeys.off'); };
  const box = /** @type {HTMLInputElement} */ (el('input', {
    type: 'checkbox', id: o.id, role: 'switch', class: 'switch', checked: o.isOn(), 'aria-describedby': `${o.id}-state ${o.id}-help`,
    onchange: () => { o.setOn(box.checked); draw(); },
  }));
  draw();
  return el('div', { class: 'field hotkeys-switch' },
    el('label', { for: o.id, class: 'check' }, box, el('span', null, `${t('hotkeys.one_key')}:`), state),
    el('p', { class: 'hint', id: `${o.id}-help` }, t('hotkeys.one_key_help')));
}
