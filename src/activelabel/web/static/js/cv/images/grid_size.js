// @ts-check
/* The size of the thumbnails (#4121), as in the Continuous Learning: a segmented control S | M | L over the grid of the
 * gallery and of Curation, the same choice for both and kept in this browser. */
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { readItem, writeItem } from '../../shell/storage.js';

/** The sizes, smallest first: each is a class `size-<size>` of the list that sets the width of a thumbnail. */
export const THUMB_SIZES = ['s', 'm', 'l'];
const KEY = 'al-thumb-size';

let made = 0;   // each control gets its own name for its radio buttons

/**
 * The size chosen last in this browser.
 * @returns {string} One of THUMB_SIZES; the medium one when nothing (or something unknown) is kept.
 */
export function savedSize() {
  const size = readItem(KEY);
  return size && THUMB_SIZES.includes(size) ? size : 'm';
}

/**
 * Gives the list of thumbnails the class of a size.
 * @param {HTMLElement} list The list.
 * @param {string} size One of THUMB_SIZES.
 */
function apply(list, size) {
  THUMB_SIZES.forEach((one) => list.classList.toggle(`size-${one}`, one === size));
}

/**
 * The control: three radio buttons in one segmented control, the size kept saved and given to the list at once.
 * @param {HTMLElement} list The list of thumbnails.
 * @returns {{node: HTMLElement, draw: () => void}} The control, and how to write its words again (a language change).
 */
export function sizeControl(list) {
  made += 1;
  const name = `thumb-size-${made}`;
  const options = THUMB_SIZES.map((size) => {
    const input = el('input', { type: 'radio', name, value: size, class: 'sr-only', checked: size === savedSize(), onchange: () => { writeItem(KEY, size); apply(list, size); } });
    const letter = el('span', { 'aria-hidden': 'true' });
    return { size, input, letter, label: el('label', { class: 'seg-opt' }, input, letter) };
  });
  const node = el('div', { class: 'seg grid-size', role: 'radiogroup' }, options.map((o) => o.label));
  const draw = () => {
    node.setAttribute('aria-label', t('grid.size'));
    options.forEach((o) => {
      o.letter.textContent = t(`grid.size_${o.size}`);
      o.label.title = t(`grid.size_${o.size}_help`);
      o.input.setAttribute('aria-label', t(`grid.size_${o.size}_help`));
    });
  };
  apply(list, savedSize());
  draw();
  return { node, draw };
}
