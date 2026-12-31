// @ts-check
/* A popover: a button that opens a floating panel next to it (the "Mais" sheet of the phone's bottom bar and the
 * menu of the top bar that holds the theme and the language on a phone, #4068). Ported from Continuous Learning
 * (web/static/js/components/popover.js).
 *
 * The button has `aria-expanded`; Esc closes the panel and gives the focus back to the button, a click or the focus
 * leaving the wrapper closes it, and Up, Down, Home and End move between the items (elements with the class
 * `popover-item`). */

/**
 * @typedef {object} Popover The parts of a popover.
 * @property {HTMLElement} wrapper Holds the button and the panel.
 * @property {HTMLElement} button Opens and closes the panel.
 * @property {HTMLElement} panel The floating panel (`hidden` while closed).
 * @property {() => void} onOpen Called each time the panel opens.
 * @property {(e: Event) => void} onOutside Closes the panel on a click outside the wrapper.
 */

/**
 * The items of the panel that can be reached.
 * @param {HTMLElement} panel The floating panel.
 * @returns {HTMLElement[]} The enabled `popover-item` elements.
 */
function panelItems(panel) {
  return /** @type {HTMLElement[]} */ ([...panel.querySelectorAll('.popover-item:not([disabled])')]);
}

/**
 * Closes the panel.
 * @param {Popover} pop The popover.
 * @param {boolean} refocus Whether the button gets the focus back.
 * @returns {void}
 */
function closePanel(pop, refocus) {
  if (pop.panel.hidden) return;
  pop.panel.hidden = true;
  pop.button.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', pop.onOutside);
  if (refocus) pop.button.focus();
}

/**
 * Opens the panel and focuses its first item.
 * @param {Popover} pop The popover.
 * @returns {void}
 */
function openPanel(pop) {
  pop.onOpen();
  pop.panel.hidden = false;
  pop.button.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', pop.onOutside);
  const first = panelItems(pop.panel)[0];
  if (first) first.focus();
}

/**
 * Closes with Esc and moves between the items with the arrow keys, Home and End.
 * @param {Popover} pop The popover.
 * @param {KeyboardEvent} event The key pressed inside the wrapper.
 * @returns {void}
 */
function onKey(pop, event) {
  if (pop.panel.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closePanel(pop, true);
    return;
  }
  const list = panelItems(pop.panel);
  const index = list.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  /** @type {Record<string, number>} */
  const moves = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: list.length - 1 };
  if (event.key in moves && list.length > 0) {
    event.preventDefault();
    list[(moves[event.key] + list.length) % list.length].focus();
  }
}

/**
 * Connects a button and its panel.
 * @param {{wrapper: HTMLElement, button: HTMLElement, panel: HTMLElement, onOpen?: () => void}} parts The wrapper (the
 *   focus and clicks outside it close the panel), the button, the panel and what fills the panel each time it opens.
 * @returns {{open: () => void, close: (refocus?: boolean) => void, isOpen: () => boolean}} The controls.
 */
export function createPopover({ wrapper, button, panel, onOpen = () => {} }) {
  /** @type {Popover} */
  const pop = { wrapper, button, panel, onOpen, onOutside: () => {} };
  pop.onOutside = (event) => { if (!wrapper.contains(/** @type {Node} */ (event.target))) closePanel(pop, false); };
  button.setAttribute('aria-expanded', 'false');
  button.addEventListener('click', () => (panel.hidden ? openPanel(pop) : closePanel(pop, true)));
  wrapper.addEventListener('keydown', (event) => onKey(pop, event));
  wrapper.addEventListener('focusout', (event) => {
    const next = /** @type {Node|null} */ (event.relatedTarget);
    if (next && !wrapper.contains(next)) closePanel(pop, false);
  });
  return { open: () => openPanel(pop), close: (refocus = false) => closePanel(pop, refocus), isOpen: () => !panel.hidden };
}
