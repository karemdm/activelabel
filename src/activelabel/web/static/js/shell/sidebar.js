/* The sidebar as a drawer below 960 px (#860): the menu button of the top bar opens it over the page, and the
 * overlay, Esc or choosing a place in it closes it again. On a wider screen it is always there. */

/** The width up to which the sidebar is a drawer (as in app.css). */
export const DRAWER_QUERY = '(max-width: 960px)';

/**
 * Wires the menu button (#menu-toggle), the sidebar (#sidebar) and the overlay (#nav-scrim). Does nothing on a
 * page without them.
 * @returns {{ open: () => void, close: (focusButton?: boolean) => void } | null} The drawer, or null.
 */
export function initSidebar() {
  const button = document.getElementById('menu-toggle');
  const side = document.getElementById('sidebar');
  const scrim = document.getElementById('nav-scrim');
  if (!button || !side || !scrim) return null;
  const isOpen = () => document.body.classList.contains('nav-open');
  function open() {
    document.body.classList.add('nav-open');
    scrim.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const first = side.querySelector('a, button');
    if (first) first.focus();
  }
  function close(focusButton = false) {
    if (!isOpen()) return;
    document.body.classList.remove('nav-open');
    scrim.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (focusButton) button.focus();
  }
  button.addEventListener('click', () => (isOpen() ? close(true) : open()));
  scrim.addEventListener('click', () => close(true));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen() && !document.querySelector('dialog[open]')) close(true);
  });
  /* a step or a link chosen in the drawer closes it, so the page shows; the queue keeps it open under its panel */
  side.addEventListener('click', (e) => {
    if (e.target.closest('.step, a[href]')) close(false);
  });
  /* back on a wide screen the drawer state no longer applies */
  const wide = window.matchMedia ? window.matchMedia(DRAWER_QUERY) : null;
  if (wide && wide.addEventListener) wide.addEventListener('change', (e) => { if (!e.matches) close(false); });
  return { open, close };
}
