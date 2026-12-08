// @ts-check
/* The sidebar (#860). Below 960 px it is a drawer: the menu button of the top bar opens it over the page, and the
 * overlay, Esc, choosing a place in it or a panel that opens over it (the queue, the search) close it again. On a
 * wider screen it is always there, and "Recolher menu" in its footer folds it into a column of icons (remembered
 * in localStorage), where each name shows in a tooltip on hover or keyboard focus. */
import { el } from './dom.js';
import { t } from './i18n.js';

/** The width up to which the sidebar is a drawer (as in app.css). */
const DRAWER_QUERY = '(max-width: 960px)';

/** The key in localStorage that keeps the sidebar folded ('collapsed') or not (read early by base.html). */
export const COLLAPSE_KEY = 'al-sidebar';

/** The event a panel sends on `document` when it opens over the page, so the drawer gets out of its way. */
export const PANEL_OPEN = 'shell:panel-open';

/** Whether the sidebar is a drawer now (a narrow screen). */
const isDrawer = () => Boolean(window.matchMedia && window.matchMedia(DRAWER_QUERY).matches);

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
  const fm = {  };
  fm.openFn = () => open(fm);
  fm.closeFn = (focusButton) => close(fm, focusButton);
  fm.button = document.getElementById('menu-toggle');
  fm.side = document.getElementById('sidebar');
  fm.scrim = document.getElementById('nav-scrim');
  if (!fm.button || !fm.side || !fm.scrim) return null;
  initSidebarStage1(fm);
  return { open: fm.openFn, close: fm.closeFn };
}

function initSidebarStage1(fm) {
  fm.button.addEventListener('click', () => (isOpen() ? close(fm, true) : open(fm)));
  fm.scrim.addEventListener('click', () => close(fm, true));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen() && !document.querySelector('dialog[open]')) close(fm, true);
  });
  /* a step or a link chosen in the drawer closes it, so the page shows */
  fm.side.addEventListener('click', (e) => {
    if (/** @type {Element} */ (e.target).closest('.step, a[href]')) close(fm, false);
  });
  /* a panel over the page (the queue, the search) never sits on top of the drawer */
  document.addEventListener(PANEL_OPEN, () => close(fm, false));
  /* back on a wide screen the drawer state no longer applies */
  fm.wide = window.matchMedia ? window.matchMedia(DRAWER_QUERY) : null;
  if (fm.wide && fm.wide.addEventListener) fm.wide.addEventListener('change', (e) => { if (!e.matches) close(fm, false); });
}

function isOpen() {
  return document.body.classList.contains('nav-open');
}
function open(fm) {
  document.body.classList.add('nav-open');
  fm.scrim.hidden = false;
  fm.button.setAttribute('aria-expanded', 'true');
  const first = fm.side.querySelector('a, button');
  if (first) /** @type {HTMLElement} */ (first).focus();
}
function close(fm, focusButton = false) {
  if (!isOpen()) return;
  document.body.classList.remove('nav-open');
  fm.scrim.hidden = true;
  fm.button.setAttribute('aria-expanded', 'false');
  if (focusButton) fm.button.focus();
}

/**
 * Wires "Recolher menu" (#side-collapse): it folds the sidebar into a 64 px column of icons and back, keeps the
 * choice in localStorage and says it with aria-expanded; while folded, a tooltip names the item under the
 * pointer or the keyboard. Does nothing on a page without the button.
 * @returns {{ set: (collapsed: boolean) => void, isCollapsed: () => boolean } | null} The switch, or null.
 */
export function initCollapse() {
  const fm = {  };
  fm.hideTipFn = () => hideTip(fm);
  fm.setFn = (collapsed) => set(fm, collapsed);
  fm.isCollapsedFn = () => isCollapsed(fm);
  fm.button = document.getElementById('side-collapse');
  fm.side = document.getElementById('sidebar');
  if (!fm.button || !fm.side) return null;
  initCollapseStage1(fm);
  return { set: fm.setFn, isCollapsed: fm.isCollapsedFn };
}

function initCollapseStage1(fm) {
  fm.root = document.documentElement;
  fm.tip = el('div', { class: 'side-tip', 'aria-hidden': 'true', hidden: true });
  document.body.appendChild(fm.tip);
  fm.shownOn = null;
  fm.side.addEventListener('mouseover', (e) => { const n = itemOf(e); if (n && n !== fm.shownOn) showTip(fm, n); });
  fm.side.addEventListener('focusin', (e) => { const n = itemOf(e); if (n) showTip(fm, n); });
  fm.side.addEventListener('mouseleave', fm.hideTipFn);
  fm.side.addEventListener('focusout', fm.hideTipFn);
  fm.side.addEventListener('scroll', fm.hideTipFn);
  fm.button.addEventListener('click', () => set(fm, !isCollapsed(fm)));
  paint(fm);
}

function isCollapsed(fm) {
  return fm.root.classList.contains('side-collapsed');
}
function paint(fm) {
  fm.button.setAttribute('aria-expanded', String(!isCollapsed(fm)));
  fm.button.dataset.tip = t(isCollapsed(fm) ? 'nav.expand' : 'nav.collapse');
}
function hideTip(fm) {
  fm.tip.hidden = true;
  /* the native tooltip comes back once ours is gone */
  if (fm.shownOn && fm.shownOn.dataset.title) {
    fm.shownOn.setAttribute('title', fm.shownOn.dataset.title);
    delete fm.shownOn.dataset.title;
  }
  fm.shownOn = null;
}
function showTip(fm, node) {
  if (!isCollapsed(fm) || isDrawer()) return;
  hideTip(fm);
  const label = node.querySelector('.side-label, .side-proj-name');
  /* a step's title carries its name and its state ("Models · No model"); a plain link names itself */
  fm.tip.textContent = node.dataset.tip || node.getAttribute('title') || node.dataset.title || node.getAttribute('aria-label') || (label || node).textContent.trim();
  /* one tooltip at a time: the native one would show the same name again */
  if (node.hasAttribute('title')) {
    node.dataset.title = node.getAttribute('title');
    node.removeAttribute('title');
  }
  fm.shownOn = node;
  const r = node.getBoundingClientRect();
  fm.tip.style.top = `${r.top + r.height / 2}px`;
  fm.tip.style.left = `${r.right + 8}px`;
  fm.tip.hidden = false;
}
function set(fm, collapsed) {
  fm.root.classList.toggle('side-collapsed', collapsed);
  try {
    localStorage.setItem(COLLAPSE_KEY, collapsed ? 'collapsed' : 'expanded');
  } catch (e) {
    /* storage blocked: the choice lasts for this page only */
  }
  hideTip(fm);
  paint(fm);
}
function itemOf(e) {
  return (e.target.closest ? e.target.closest('.side-link, .step, .brand, .side-proj') : null);
}
