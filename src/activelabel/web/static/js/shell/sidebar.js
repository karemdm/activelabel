// @ts-check
/* The sidebar (#860). Below 960 px it is a drawer: the menu button of the top bar opens it over the page, and the
 * overlay, Esc, choosing a place in it or a panel that opens over it (the queue, the search) close it again. On a
 * wider screen it is always there, and "Recolher menu" in its footer folds it into a column of icons (remembered
 * in localStorage), where each name shows in a tooltip on hover or keyboard focus. */
import { el } from './dom.js';
import { t } from './i18n.js';

/** The width up to which the sidebar is a drawer (as in app.css). */
export const DRAWER_QUERY = '(max-width: 960px)';

/** The key in localStorage that keeps the sidebar folded ('collapsed') or not (read early by base.html). */
export const COLLAPSE_KEY = 'al-sidebar';

/** The event a panel sends on `document` when it opens over the page, so the drawer gets out of its way. */
export const PANEL_OPEN = 'shell:panel-open';

/** Whether the sidebar is a drawer now (a narrow screen). */
export const isDrawer = () => Boolean(window.matchMedia && window.matchMedia(DRAWER_QUERY).matches);

/**
 * Where the keyboard goes back to when a panel opened from the sidebar closes: the button that opened it, or
 * the menu button of the top bar when that button is in a drawer that is closed now.
 * @param {HTMLElement} opener The button that opened the panel.
 * @returns {HTMLElement} The element to focus.
 */
export function focusBackTo(opener) {
  const menu = document.getElementById('menu-toggle');
  const hidden = isDrawer() && !document.body.classList.contains('nav-open') && opener.closest('#sidebar');
  return hidden && menu ? menu : opener;
}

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
    if (first) /** @type {HTMLElement} */ (first).focus();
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
  /* a step or a link chosen in the drawer closes it, so the page shows */
  side.addEventListener('click', (e) => {
    if (/** @type {Element} */ (e.target).closest('.step, a[href]')) close(false);
  });
  /* a panel over the page (the queue, the search) never sits on top of the drawer */
  document.addEventListener(PANEL_OPEN, () => close(false));
  /* back on a wide screen the drawer state no longer applies */
  const wide = window.matchMedia ? window.matchMedia(DRAWER_QUERY) : null;
  if (wide && wide.addEventListener) wide.addEventListener('change', (e) => { if (!e.matches) close(false); });
  return { open, close };
}

/**
 * Wires "Recolher menu" (#side-collapse): it folds the sidebar into a 64 px column of icons and back, keeps the
 * choice in localStorage and says it with aria-expanded; while folded, a tooltip names the item under the
 * pointer or the keyboard. Does nothing on a page without the button.
 * @returns {{ set: (collapsed: boolean) => void, isCollapsed: () => boolean } | null} The switch, or null.
 */
export function initCollapse() {
  const button = document.getElementById('side-collapse');
  const side = document.getElementById('sidebar');
  if (!button || !side) return null;
  const root = document.documentElement;
  const isCollapsed = () => root.classList.contains('side-collapsed');
  const tip = el('div', { class: 'side-tip', 'aria-hidden': 'true', hidden: true });
  document.body.appendChild(tip);
  let shownOn = null;

  function paint() {
    button.setAttribute('aria-expanded', String(!isCollapsed()));
    button.dataset.tip = t(isCollapsed() ? 'nav.expand' : 'nav.collapse');
  }
  function hideTip() {
    tip.hidden = true;
    /* the native tooltip comes back once ours is gone */
    if (shownOn && shownOn.dataset.title) {
      shownOn.setAttribute('title', shownOn.dataset.title);
      delete shownOn.dataset.title;
    }
    shownOn = null;
  }
  function showTip(node) {
    if (!isCollapsed() || isDrawer()) return;
    hideTip();
    const label = node.querySelector('.side-label, .side-proj-name');
    /* a step's title carries its name and its state ("Models · No model"); a plain link names itself */
    tip.textContent = node.dataset.tip || node.getAttribute('title') || node.dataset.title || node.getAttribute('aria-label') || (label || node).textContent.trim();
    /* one tooltip at a time: the native one would show the same name again */
    if (node.hasAttribute('title')) {
      node.dataset.title = node.getAttribute('title');
      node.removeAttribute('title');
    }
    shownOn = node;
    const r = node.getBoundingClientRect();
    tip.style.top = `${r.top + r.height / 2}px`;
    tip.style.left = `${r.right + 8}px`;
    tip.hidden = false;
  }
  function set(collapsed) {
    root.classList.toggle('side-collapsed', collapsed);
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? 'collapsed' : 'expanded');
    } catch (e) {
      /* storage blocked: the choice lasts for this page only */
    }
    hideTip();
    paint();
  }
  const itemOf = (e) => (e.target.closest ? e.target.closest('.side-link, .step, .brand, .side-proj') : null);
  side.addEventListener('mouseover', (e) => { const n = itemOf(e); if (n && n !== shownOn) showTip(n); });
  side.addEventListener('focusin', (e) => { const n = itemOf(e); if (n) showTip(n); });
  side.addEventListener('mouseleave', hideTip);
  side.addEventListener('focusout', hideTip);
  side.addEventListener('scroll', hideTip);
  button.addEventListener('click', () => set(!isCollapsed()));
  paint();
  return { set, isCollapsed };
}
