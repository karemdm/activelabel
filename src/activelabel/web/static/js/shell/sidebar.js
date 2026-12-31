// @ts-check
/* The sidebar (#860). Below 960 px it is a drawer: the menu button of the top bar opens it over the page, and the
 * overlay, Esc, choosing a place in it or a panel that opens over it (the queue, the search) close it again. On a
 * wider screen it is always there, and "Recolher menu" in its footer folds it into a column of icons (remembered
 * in localStorage), where each name shows in a tooltip on hover or keyboard focus. Under 1280 px and in the annotator
 * it starts folded whatever was chosen (shell/theme_init.js, #3531, #4083): there the button opens it for as long as
 * the page stays and leaves the choice of the other pages as it was. */
import { el } from './dom.js';
import { t } from './i18n.js';
import { writeItem } from './storage.js';

import { DRAWER_QUERY, MEDIUM_QUERY } from './breakpoints.js';

/** The key in localStorage that keeps the sidebar folded ('collapsed') or not (read early by base.html). */
export const COLLAPSE_KEY = 'al-sidebar';

/** The event a panel sends on `document` when it opens over the page, so the drawer gets out of its way. */
export const PANEL_OPEN = 'shell:panel-open';

/**
 * Whether the sidebar is a drawer now (a narrow screen).
 * @returns {boolean} True when it is.
 */
const isDrawer = () => Boolean(window.matchMedia && window.matchMedia(DRAWER_QUERY).matches);

/**
 * Whether the sidebar starts folded whatever was chosen: under 1280 px, and in the annotator (#4083).
 * @returns {boolean} True when it does.
 */
export const autoCollapsed = () => Boolean(window.matchMedia && window.matchMedia(MEDIUM_QUERY).matches) || document.body.dataset.page === 'annotate';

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
 * @typedef {object} DrawerState What the drawer keeps while the page is open.
 * @property {HTMLElement} button The menu button of the top bar.
 * @property {HTMLElement} side The sidebar.
 * @property {HTMLElement} scrim The overlay behind the drawer.
 * @property {MediaQueryList|null} wide The query that says the screen is wide again.
 * @property {() => void} openFn Opens the drawer.
 * @property {(focusButton?: boolean) => void} closeFn Closes the drawer.
 */

/**
 * @typedef {object} CollapseState What the fold switch keeps while the page is open.
 * @property {HTMLElement} button The "Recolher menu" button.
 * @property {HTMLElement} side The sidebar.
 * @property {HTMLElement} root The root element, which carries the folded class.
 * @property {HTMLElement} tip The tooltip.
 * @property {HTMLElement|null} shownOn The item the tooltip names.
 * @property {() => void} hideTipFn Hides the tooltip.
 * @property {(collapsed: boolean) => void} setFn Folds or unfolds.
 * @property {() => boolean} isCollapsedFn Whether it is folded.
 */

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
  /** @type {DrawerState} */
  const state = { button, side, scrim, wide: null, openFn: () => open(state), closeFn: (focusButton) => close(state, focusButton) };
  bindDrawer(state);
  return { open: state.openFn, close: state.closeFn };
}

/** Wires the button, the overlay, Esc and the panels that open over the drawer.
 *  @param {DrawerState} state The drawer. */
function bindDrawer(state) {
  state.button.addEventListener('click', () => (isOpen() ? close(state, true) : open(state)));
  state.scrim.addEventListener('click', () => close(state, true));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen() && !document.querySelector('dialog[open]')) close(state, true);
  });
  /* a step or a link chosen in the drawer closes it, so the page shows */
  state.side.addEventListener('click', (e) => {
    if (/** @type {Element} */ (e.target).closest('.step, a[href]')) close(state, false);
  });
  /* a panel over the page (the queue, the search) never sits on top of the drawer; the switcher of projects opens inside it */
  document.addEventListener(PANEL_OPEN, (e) => { if (/** @type {CustomEvent} */ (e).detail?.panel !== 'switcher') close(state, false); });
  /* back on a wide screen the drawer state no longer applies */
  state.wide = window.matchMedia ? window.matchMedia(DRAWER_QUERY) : null;
  if (state.wide && state.wide.addEventListener) state.wide.addEventListener('change', (e) => { if (!e.matches) close(state, false); });
}

/**
 * Whether the navigation drawer is open.
 * @returns {boolean} True when it is open.
 */
function isOpen() {
  return document.body.classList.contains('nav-open');
}
/** @param {DrawerState} state The drawer. */
function open(state) {
  document.body.classList.add('nav-open');
  state.scrim.hidden = false;
  state.button.setAttribute('aria-expanded', 'true');
  const first = state.side.querySelector('a, button');
  if (first) /** @type {HTMLElement} */ (first).focus();
}
/** @param {DrawerState} state The drawer.
 *  @param {boolean} [focusButton] Whether the menu button gets the keyboard. */
function close(state, focusButton = false) {
  if (!isOpen()) return;
  document.body.classList.remove('nav-open');
  state.scrim.hidden = true;
  state.button.setAttribute('aria-expanded', 'false');
  if (focusButton) state.button.focus();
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
  /** @type {CollapseState} */
  const state = {
    button, side, root: document.documentElement,
    tip: el('div', { class: 'side-tip', 'aria-hidden': 'true', hidden: true }),
    shownOn: null,
    hideTipFn: () => hideTip(state),
    setFn: (collapsed) => set(state, collapsed),
    isCollapsedFn: () => isCollapsed(state),
  };
  bindCollapse(state);
  return { set: state.setFn, isCollapsed: state.isCollapsedFn };
}

/** Wires the tooltip and the "Recolher menu" button, and draws its first state.
 *  @param {CollapseState} state The switch. */
function bindCollapse(state) {
  document.body.appendChild(state.tip);
  state.side.addEventListener('mouseover', (e) => { const n = itemOf(e); if (n && n !== state.shownOn) showTip(state, n); });
  state.side.addEventListener('focusin', (e) => { const n = itemOf(e); if (n) showTip(state, n); });
  state.side.addEventListener('mouseleave', state.hideTipFn);
  state.side.addEventListener('focusout', state.hideTipFn);
  state.side.addEventListener('scroll', state.hideTipFn);
  state.button.addEventListener('click', () => set(state, !isCollapsed(state)));
  document.addEventListener(PANEL_OPEN, state.hideTipFn);   // the name of an item never covers a popover that opens from it
  paint(state);
}

/** @param {CollapseState} state The switch.
 *  @returns {boolean} Whether the sidebar is folded. */
function isCollapsed(state) {
  return state.root.classList.contains('side-collapsed');
}
/** @param {CollapseState} state The switch. */
function paint(state) {
  state.button.setAttribute('aria-expanded', String(!isCollapsed(state)));
  state.button.dataset.tip = t(isCollapsed(state) ? 'nav.expand' : 'nav.collapse');
}
/** @param {CollapseState} state The switch. */
function hideTip(state) {
  state.tip.hidden = true;
  /* the native tooltip comes back once ours is gone */
  if (state.shownOn && state.shownOn.dataset.title) {
    state.shownOn.setAttribute('title', state.shownOn.dataset.title);
    delete state.shownOn.dataset.title;
  }
  state.shownOn = null;
}
/** @param {CollapseState} state The switch.
 *  @param {HTMLElement} node The item to name. */
function showTip(state, node) {
  if (!isCollapsed(state) || isDrawer()) return;
  hideTip(state);
  const label = node.querySelector('.side-label');
  /* a step's title carries its name and its state ("Models · No model"); a plain link names itself */
  state.tip.textContent = node.dataset.tip || node.getAttribute('title') || node.dataset.title || node.getAttribute('aria-label') || (label || node).textContent.trim();
  /* one tooltip at a time: the native one would show the same name again */
  if (node.hasAttribute('title')) {
    node.dataset.title = node.getAttribute('title');
    node.removeAttribute('title');
  }
  state.shownOn = node;
  const r = node.getBoundingClientRect();
  state.tip.style.top = `${r.top + r.height / 2}px`;
  state.tip.style.left = `${r.right + 8}px`;
  state.tip.hidden = false;
}
/** @param {CollapseState} state The switch.
 *  @param {boolean} collapsed The new state. */
function set(state, collapsed) {
  state.root.classList.toggle('side-collapsed', collapsed);
  /* where it folds by itself the button opens it for this page only; blocked storage: the choice lasts for this page only */
  if (!autoCollapsed()) writeItem(COLLAPSE_KEY, collapsed ? 'collapsed' : 'expanded');
  hideTip(state);
  paint(state);
}
/** @param {Event} e The pointer or focus event.
 *  @returns {HTMLElement|null} The item it is on. */
function itemOf(e) {
  const target = /** @type {Element} */ (e.target);
  return /** @type {HTMLElement|null} */ (target.closest ? target.closest('.side-link, .step, .side-switch-btn, .brand') : null);
}
