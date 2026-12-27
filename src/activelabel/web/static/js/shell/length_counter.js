// @ts-check
/* The counter under a text field that stops at a length: the field cuts what is typed at its `maxlength`, so
 * without a word nobody knows why the end of a long name went missing (#2966). */
import { el } from './dom.js';
import { num, t } from './i18n.js';

/** The share of the limit from which the counter shows. */
const SHOW_FROM = 0.8;

/**
 * A hint after a text field that tells how many characters are left once the text nears the limit, and that the
 * limit is reached when it is.
 * @param {HTMLInputElement|HTMLTextAreaElement} field The field; its `maxlength` is the limit.
 * @param {string} id The id of the hint (the field's `aria-describedby` names it).
 * @returns {HTMLElement} The hint; put it after the field.
 */
export function lengthCounter(field, id) {
  const max = field.maxLength;
  const note = el('p', { class: 'hint length-counter', id, role: 'status', hidden: true });
  const draw = () => {
    const n = field.value.length;
    note.hidden = !(max > 0 && n >= max * SHOW_FROM);
    note.textContent = n >= max ? t('limit.reached', { max: num(max) }) : t('limit.count', { n: num(n), max: num(max) });
  };
  field.addEventListener('input', draw);
  const described = field.getAttribute('aria-describedby');
  field.setAttribute('aria-describedby', described ? `${described} ${id}` : id);
  draw();
  return note;
}
