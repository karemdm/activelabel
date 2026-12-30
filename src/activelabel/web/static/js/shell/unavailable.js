// @ts-check
/* A control that is off but still reachable: `aria-disabled` keeps the focus (a `disabled` button gets none, so a keyboard
 * or screen reader user never learned why it is off) and the reason is part of its name, as in the annotator and the
 * Continuous Learning (#3853). The `title` stays as an extra for the mouse. */

/**
 * The text a screen reader reads for a control: its own text without what is hidden from it (a key hint, an icon).
 * @param {HTMLElement} node The control.
 * @returns {string} The name.
 */
function nameOf(node) {
  const copy = /** @type {HTMLElement} */ (node.cloneNode(true));
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return (copy.textContent || '').replace(/\s+/g, ' ').trim();
}

/**
 * Turns a control off or on while it keeps the focus: off, it has `aria-disabled`, the reason after its name and as
 * its hint; on, it is as it was before. Call it again whenever the state changes.
 * @template {HTMLElement} N
 * @param {N} node The button (or any control).
 * @param {boolean} off Whether it is off now.
 * @param {string} [why] The reason, in the language in use; none when it is obvious (the control still stays focusable).
 * @returns {N} The control.
 */
export function setUnavailable(node, off, why = '') {
  if (node.dataset.baseName === undefined) {
    node.dataset.baseName = node.getAttribute('aria-label') ?? '';
    node.dataset.baseTitle = node.getAttribute('title') ?? '';
  }
  const named = node.dataset.baseName || nameOf(node);
  if (off) node.setAttribute('aria-disabled', 'true'); else node.removeAttribute('aria-disabled');
  if (off && why) node.setAttribute('aria-label', `${named}. ${why}`);
  else if (node.dataset.baseName) node.setAttribute('aria-label', node.dataset.baseName);
  else node.removeAttribute('aria-label');
  const title = off && why ? why : node.dataset.baseTitle;
  if (title) node.setAttribute('title', title); else node.removeAttribute('title');
  return node;
}

/**
 * Makes a click handler ignore the clicks (and the Enter and Space) a control gets while it has `aria-disabled`.
 * @param {(event?: any) => any} handler What the control does when it is on.
 * @returns {(event?: any) => any} The handler for the control (it gets the event the control sends).
 */
export function whenOn(handler) {
  return (event) => {
    const target = /** @type {HTMLElement|null} */ (event.currentTarget);
    if (target?.getAttribute('aria-disabled') === 'true') { event.preventDefault(); return undefined; }
    return handler(event);
  };
}
