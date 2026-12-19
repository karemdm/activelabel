// @ts-check
/* The length limit of a name field, said while the person types: the browser cuts what goes past `maxlength` without a
 * word, so the field says how many characters it takes once the name is close to the limit. */
import { el } from './dom.js';
import { num, t } from './i18n.js';

/** The longest name the server takes (task, class and project names). */
export const NAME_MAX = 100;

/** From how many characters the note shows: 80 % of the limit. */
const SHOW_FROM = 0.8;

/**
 * The note under a name field that says how many characters it takes, once the name is close to the limit.
 * @param {HTMLInputElement} input The field; its `maxlength` is set to the limit.
 * @param {number} [max] The limit in characters.
 * @returns {HTMLElement} The note (empty while far from the limit); put it under the field.
 */
export function nameLimitNote(input, max = NAME_MAX) {
  input.maxLength = max;
  const note = el('p', { class: 'hint name-limit', 'aria-live': 'polite', hidden: true });
  const update = () => {
    const n = input.value.length;
    note.hidden = n < max * SHOW_FROM;
    note.classList.toggle('is-full', n >= max);
    note.textContent = n >= max ? t('common.chars_limit', { max: num(max) }) : t('common.chars_used', { n: num(n), max: num(max) });
  };
  input.addEventListener('input', update);
  update();
  return note;
}
