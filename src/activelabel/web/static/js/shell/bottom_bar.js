// @ts-check
/* The bottom bar of a phone (#4068), as in Continuous Learning (templates/base.html `#bottombar`, the "More" sheet of
 * web/static/js/shell/sidebar.js and the rules of web/static/css/shell.css): under 768 px it holds the main places,
 * 44 px targets or more. Inside a project: Overview, Images, Annotate, Models and "Mais", which opens the other steps,
 * the settings of the project, Projects, Activity and the settings of the app. Outside a project: Projects,
 * Activity and the settings of the app. The place on screen is marked with aria-current. The menu button of the top
 * bar still opens the sidebar as a drawer, with the switcher of projects. */
import { el, fill, icon } from './dom.js';
import { t } from './i18n.js';
import { LANGUAGE_EVENT } from './language.js';
import { createPopover } from './popover.js';

/** The first step of a project, named as in cv/project/stepper.js (the shell imports no page code). */
const OVERVIEW = 'overview';
/** The settings of a project, as a step. */
const SETTINGS = 'settings';

/**
 * @typedef {object} Place A place of the bottom bar.
 * @property {string} key Its name (a step of the project, or `projects`, `activity`, `app-settings`).
 * @property {string} label The key of its text.
 * @property {string} icon The name of its icon.
 */

/** @type {Place[]} The places of the bar inside a project. */
const INSIDE = [
  { key: OVERVIEW, label: 'step.overview', icon: 'grid' },
  { key: 'images', label: 'step.images', icon: 'images' },
  { key: 'annotations', label: 'step.annotations', icon: 'edit' },
  { key: 'models', label: 'step.models', icon: 'box' },
];

/** @type {Place[]} The places of the "Mais" sheet inside a project, before the places of the app. */
const MORE = [
  { key: 'curation', label: 'step.curation', icon: 'filter' },
  { key: 'datasets', label: 'step.datasets', icon: 'list' },
  { key: 'training', label: 'step.training', icon: 'chart' },
  { key: SETTINGS, label: 'project.settings', icon: 'sliders' },
];

/** @type {Place[]} The places of the app: the bar outside a project, the end of the sheet inside one. */
const APP = [
  { key: 'projects', label: 'nav.projects', icon: 'folder' },
  { key: 'activity', label: 'nav.activity', icon: 'pulse' },
  { key: 'app-settings', label: 'nav.settings', icon: 'gear' },
];

/** @type {Record<string, string>} The address of each place of the app. */
const APP_HREF = { projects: '/', activity: '/activity', 'app-settings': '/settings' };

/** @type {Record<string, string>} The place of the app each page outside a project belongs to. */
const PAGE_PLACE = { projects: 'projects', new: 'projects', import: 'projects', activity: 'activity', settings: 'app-settings' };

/**
 * The address of a place.
 * @param {string} key The place.
 * @param {string} projectId The project on screen ('' outside one).
 * @returns {string} The address.
 */
export function placeHref(key, projectId) {
  if (APP_HREF[key]) return APP_HREF[key];
  return `/projects/${encodeURIComponent(projectId)}#${key}`;
}

/**
 * The place on screen: the step marked in the sidebar on a project page (the address while the steps are not drawn
 * yet), Annotate in the annotator, and the place of the app of any other page.
 * @param {string} page The page the server rendered (`body[data-page]`).
 * @param {ParentNode|null} side The steps of the project in the sidebar (`#side-project`).
 * @param {string} hash The address after the path (`#images/tasks`).
 * @returns {string} The place.
 */
export function currentPlace(page, side, hash) {
  if (page === 'annotate') return 'annotations';
  if (page !== 'project') return PAGE_PLACE[page] || '';
  const step = side ? /** @type {HTMLElement|null} */ (side.querySelector('.step.current[data-step]')) : null;
  if (step) return step.dataset.step || OVERVIEW;
  if (side && side.querySelector('.side-link.current')) return SETTINGS;
  const named = hash.replace('#', '').split('/')[0];
  return named === 'explore' ? 'curation' : named || OVERVIEW;   // the old address of Curation (#3973)
}

/**
 * A place of the bar: icon above its name.
 * @param {Place} place The place.
 * @param {string} projectId The project on screen.
 * @returns {HTMLElement} The link.
 */
function barItem(place, projectId) {
  return el('a', { class: 'bottom-item', href: placeHref(place.key, projectId), 'data-place': place.key },
    icon(place.icon, 20), el('span', { class: 'bottom-label' }, t(place.label)));
}

/**
 * A place of the "Mais" sheet: icon beside its name.
 * @param {Place} place The place.
 * @param {string} projectId The project on screen.
 * @returns {HTMLElement} The link.
 */
function sheetItem(place, projectId) {
  return el('a', { class: 'menu-item popover-item bottom-sheet-item', href: placeHref(place.key, projectId), 'data-place': place.key },
    icon(place.icon, 16), el('span', { class: 'menu-label' }, t(place.label)));
}

/**
 * The "Mais" button and its sheet, connected.
 * @param {string} projectId The project on screen.
 * @returns {HTMLElement} The wrapper of the button and the sheet.
 */
function moreItem(projectId) {
  const button = el('button', { type: 'button', class: 'bottom-item', id: 'bottom-more-button', 'aria-haspopup': 'true', 'aria-controls': 'bottom-more-panel' },
    icon('more', 20), el('span', { class: 'bottom-label' }, t('nav.more')));
  const panel = el('div', { class: 'menu bottom-sheet', id: 'bottom-more-panel', hidden: true },
    ...MORE.map((place) => sheetItem(place, projectId)), el('div', { class: 'menu-sep', role: 'separator' }),
    ...APP.map((place) => sheetItem(place, projectId)));
  const wrapper = el('div', { class: 'bottom-more' }, button, panel);
  const more = createPopover({ wrapper, button, panel });
  /* a place chosen in the sheet closes it: on the project page the step changes without leaving the page */
  panel.addEventListener('click', (event) => { if (/** @type {Element} */ (event.target).closest('a')) more.close(false); });
  return wrapper;
}

/**
 * Marks the place on screen (aria-current) in the bar and in its sheet; "Mais" is marked too while the place is in
 * its sheet, so the bar always shows where the person is.
 * @param {HTMLElement} bar The bottom bar.
 * @param {string} place The place on screen.
 * @returns {void}
 */
export function markPlace(bar, place) {
  for (const link of bar.querySelectorAll('[data-place]')) {
    if (/** @type {HTMLElement} */ (link).dataset.place === place) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const more = bar.querySelector('#bottom-more-button');
  if (more) more.classList.toggle('is-current', Boolean(bar.querySelector('.bottom-sheet [aria-current]')));
}

/**
 * Draws the bar for the page on screen.
 * @param {HTMLElement} bar The bottom bar.
 * @param {string} projectId The project on screen ('' outside one).
 * @returns {void}
 */
function draw(bar, projectId) {
  if (projectId) fill(bar, ...INSIDE.map((place) => barItem(place, projectId)), moreItem(projectId));
  else fill(bar, ...APP.map((place) => barItem(place, projectId)));
}

/**
 * Draws the bottom bar (#bottombar) and keeps the place on screen marked: it follows the address and the steps of
 * the sidebar, and is drawn again in a new language. Does nothing on a page without it.
 * @param {{page: string, projectId: string}} where The page the server rendered and its project ('' outside one).
 * @returns {HTMLElement|null} The bar, or null.
 */
export function initBottomBar({ page, projectId }) {
  const bar = document.getElementById('bottombar');
  if (!bar) return null;
  const side = document.getElementById('side-project');
  const mark = () => markPlace(bar, currentPlace(page, side, location.hash));
  const redraw = () => { draw(bar, projectId); mark(); };
  bar.setAttribute('aria-label', t('nav.bottom'));
  redraw();
  window.addEventListener('hashchange', mark);
  window.addEventListener('popstate', mark);
  /* a step chosen in the sidebar or in a page changes the step marked there, sometimes without a new address */
  if (side && window.MutationObserver) new window.MutationObserver(mark).observe(side, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  document.addEventListener(LANGUAGE_EVENT, () => { bar.setAttribute('aria-label', t('nav.bottom')); redraw(); });
  return bar;
}
