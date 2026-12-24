// @ts-check
/* A file chooser in the language of the interface. The browser's own "Choose file / No file chosen" follows the
 * language of the browser, not the one picked in ActiveLabel, and cuts the name in the middle; this one is a button
 * and the name of the file chosen (or the words for none), both translated, with the native input kept out of sight. */
import { el } from './dom.js';
import { t, tn } from './i18n.js';

/**
 * Makes a file chooser.
 * @param {{id: string, accept?: string, multiple?: boolean, onChange?: (file: File|null) => void}} options `id` is the id
 *   of the button (a `<label for>` names it); `accept` is the `accept` of the input; `multiple` lets several files be
 *   chosen (the name then says how many); `onChange` is called with the first file chosen, or null when the choice was cleared.
 * @returns {{node: HTMLElement, input: HTMLInputElement, button: HTMLButtonElement, file: () => File|null,
 *   setDisabled: (off: boolean) => void, reset: () => void}} The control to put in the page, the native input (for
 *   tests and forms), the button that takes the focus, the first file chosen, a way to disable it and one to clear the choice.
 */
export function filePicker({ id, accept = '', multiple = false, onChange = () => {} }) {
  const input = /** @type {HTMLInputElement} */ (el('input', { type: 'file', class: 'sr-only', id: `${id}-input`, tabindex: '-1', 'aria-hidden': 'true' }));
  if (accept) input.accept = accept;
  input.multiple = multiple;
  const name = el('span', { class: 'file-picker-name hint', 'aria-live': 'polite' }, t('common.no_file_chosen'));
  const button = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', id, onclick: () => input.click() }, t('common.choose_file')));
  const file = () => (input.files && input.files[0]) || null;
  const show = () => {
    const chosen = file();
    const count = input.files ? input.files.length : 0;
    const text = !chosen ? t('common.no_file_chosen') : count > 1 ? tn('common.files_chosen', count) : chosen.name;
    name.textContent = text;
    name.title = chosen ? text : '';
    return chosen;
  };
  input.addEventListener('change', () => onChange(show()));
  const setDisabled = (off) => { input.disabled = off; button.disabled = off; };
  const reset = () => { input.value = ''; show(); };
  return { node: el('div', { class: 'file-picker' }, button, name, input), input, button, file, setDisabled, reset };
}
