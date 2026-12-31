// @ts-check
/* The sections of App settings (#4056), as in Continuous Learning: a list of sections on the left (a row of tabs on a
 * phone) beside one section at a time. Each section has its own address (`/settings` for General, `/settings#trash`
 * for the Trash...), so Back, Forward, a reload and a shared link open it, and the breadcrumb and the title of the tab
 * name it ("App settings › Shortcuts"). */
import { crumbsFor, setCrumbs } from '../shell/crumbs.js';
import { el } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { setPageTitle } from '../shell/language.js';

/** The event a section gets when it is shown again: it reads its data again (the Trash). */
export const SHOWN_EVENT = 'al-settings-shown';

/** The old addresses of a section, kept so their links still open it. */
const ALIASES = { look: 'general', weights: 'storage' };   // Weights and cache became Storage (#4059)

/** @typedef {{ id: string, label: () => string, node: HTMLElement }} SettingsSection */

/**
 * The section an address names.
 * @param {string} hash The hash of the address (`#trash`, or empty).
 * @param {string[]} ids The sections of the page, the first one being General.
 * @returns {string} The id of the section; the first one when the address names none of them.
 */
export function sectionOf(hash, ids) {
  const name = hash.replace(/^#/, '');
  const id = ALIASES[name] || name;
  return ids.includes(id) ? id : ids[0];
}

/**
 * The address of a section: the page itself for the first one (General), the page and the section for the others.
 * @param {string} id The section.
 * @param {string[]} ids The sections of the page.
 * @returns {string} The address, without the origin (`/settings`, `/settings#trash`); a query (`?from=import`) is kept.
 */
export function sectionAddress(id, ids) {
  const base = `${location.pathname}${location.search}`;
  return id === ids[0] ? base : `${base}#${id}`;
}

/**
 * Shows one section, its link marked and the others hidden, and names it in the breadcrumb and the title of the tab.
 * @param {HTMLElement} nav The list of sections.
 * @param {SettingsSection[]} sections The sections.
 * @param {string} id The section to show.
 */
export function showSection(nav, sections, id) {
  nav.dataset.shown = id;
  for (const s of sections) {
    const chosen = s.id === id;
    s.node.hidden = !chosen;
    const link = nav.querySelector(`[data-section="${s.id}"]`);
    if (link && chosen) {
      link.setAttribute('aria-current', 'page');
      /* the row of tabs of a phone scrolls to it, once the list is on the page */
      const reveal = () => link.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      if (nav.isConnected) reveal(); else setTimeout(reveal, 0);
    } else if (link) link.removeAttribute('aria-current');
  }
  const shown = sections.find((s) => s.id === id);
  const named = shown && shown !== sections[0] ? shown.label : null;
  setCrumbs(crumbsFor('settings', { section: named ? named() : '' }));
  setPageTitle(() => (named ? `${named()} · ${t('settings.title')}` : t('settings.title')) + ` · ${t('app.name')}`);
}

/**
 * Opens a section from its link: a new address in the history, the section shown and told it is in view again.
 * @param {HTMLElement} nav The list of sections.
 * @param {SettingsSection[]} sections The sections.
 * @param {string} id The section.
 */
function openSection(nav, sections, id) {
  const ids = sections.map((s) => s.id);
  if (nav.dataset.shown === id) return;
  window.history.pushState(null, '', sectionAddress(id, ids));
  showSection(nav, sections, id);
  window.scrollTo(0, 0);
  const shown = sections.find((s) => s.id === id);
  if (shown) shown.node.dispatchEvent(new CustomEvent(SHOWN_EVENT));
}

/**
 * Takes a key on the list of sections: the arrows move to the next or the previous link, Home and End to the first
 * or the last one (the focus only; Enter opens it, as on any link).
 * @param {KeyboardEvent} ev The key.
 * @param {HTMLElement[]} links The links in order.
 */
function walk(ev, links) {
  const at = links.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  if (at < 0) return;
  const last = links.length - 1;
  const moves = { ArrowDown: Math.min(at + 1, last), ArrowRight: Math.min(at + 1, last), ArrowUp: Math.max(at - 1, 0), ArrowLeft: Math.max(at - 1, 0), Home: 0, End: last };
  const next = moves[ev.key];
  if (next === undefined) return;
  ev.preventDefault();
  links[next].focus();
}

/**
 * Builds the list of sections, shows the one the address names and follows the address afterwards (Back, Forward,
 * a link to `/settings#trash` on the same page).
 * @param {SettingsSection[]} sections The sections in order, General first.
 * @returns {HTMLElement} The list of sections, to put beside them.
 */
export function settingsSections(sections) {
  const ids = sections.map((s) => s.id);
  const links = sections.map((s) => el('a', { href: sectionAddress(s.id, ids), class: 'settings-tab', 'data-section': s.id }, s.label()));
  const nav = el('nav', { class: 'settings-nav', 'aria-label': t('settings.nav_label') }, el('ul', { class: 'plain' }, ...links.map((a) => el('li', null, a))));
  links.forEach((a, i) => a.addEventListener('click', (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.button > 0) return;   // a new tab or window opens the address as a link does
    ev.preventDefault();
    openSection(nav, sections, ids[i]);
  }));
  nav.addEventListener('keydown', (ev) => walk(ev, links));
  showSection(nav, sections, sectionOf(location.hash, ids));
  /* Back and Forward between two sections, or a link to another section of this page: popstate and hashchange
     can both come for one move, the second finds the section already shown */
  const follow = () => {
    if (!nav.isConnected) { window.removeEventListener('hashchange', follow); window.removeEventListener('popstate', follow); return; }
    const id = sectionOf(location.hash, ids);
    if (nav.dataset.shown === id) return;
    showSection(nav, sections, id);
    const shown = sections.find((s) => s.id === id);
    if (shown) shown.node.dispatchEvent(new CustomEvent(SHOWN_EVENT));
  };
  window.addEventListener('hashchange', follow);
  window.addEventListener('popstate', follow);
  return nav;
}
