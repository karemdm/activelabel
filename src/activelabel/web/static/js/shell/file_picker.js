// @ts-check
/* A file chooser in the language of the interface. The browser's own "Choose file / No file chosen" follows the
 * language of the browser, not the one picked in ActiveLabel, and cuts the name in the middle; this one is a button
 * and the name of the file chosen (or the words for none), both translated, with the native input kept out of sight. */
import { el } from './dom.js';
import { t } from './i18n.js';

/**
 * Makes a file chooser.
 * @param {{id: string, accept?: string, onChange?: (file: File|null) => void}} options `id` is the id of the button (a
 *   `<label for>` names it); `accept` is the `accept` of the input; `onChange` is called with the file chosen, or null
 *   when the choice was cleared.
 * @returns {{node: HTMLElement, input: HTMLInputElement, button: HTMLButtonElement, file: () => File|null}} The
 *   control to put in the page, the native input (for tests and forms), the button that takes the focus, and the file chosen.
 */
export function filePicker({ id, accept = '', onChange = () => {} }) {
  const input = /** @type {HTMLInputElement} */ (el('input', { type: 'file', class: 'sr-only', id: `${id}-input`, tabindex: '-1', 'aria-hidden': 'true' }));
  if (accept) input.accept = accept;
  const name = el('span', { class: 'file-picker-name hint', 'aria-live': 'polite' }, t('common.no_file_chosen'));
  const button = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', id, onclick: () => input.click() }, t('common.choose_file')));
  const file = () => (input.files && input.files[0]) || null;
  input.addEventListener('change', () => {
    const chosen = file();
    name.textContent = chosen ? chosen.name : t('common.no_file_chosen');
    name.title = chosen ? chosen.name : '';
    onChange(chosen);
  });
  return { node: el('div', { class: 'file-picker' }, button, name, input), input, button, file };
}
