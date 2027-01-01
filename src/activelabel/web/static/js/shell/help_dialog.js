// @ts-check
/* The help of the top bar ("?", #4052), as in Continuous Learning (web/static/js/shell/help-dialog.js): what the
 * screen on display is for and what to do there, where the next step of the project is, the loop of the app in
 * numbered lines, each with the step where it is done, and a link to the keyboard shortcuts. It is written for a
 * person who opens the app for the first time, so it names screens and buttons, never internals. It is written
 * again when the language changes while it is open. */
import { openModal, returnFocus } from './dialogs.js';
import { el, fill } from './dom.js';
import { t } from './i18n.js';
import { LANGUAGE_EVENT } from './language.js';

/** The steps of the loop, in order, each with the step of the project where it is done (`help.loop.<step>`). */
export const LOOP = ['images', 'curation', 'annotations', 'datasets', 'training', 'models'];

/** The screens of a project the help knows; another tab of the project page counts as its overview. */
const PROJECT_SCREENS = new Set(['overview', ...LOOP, 'settings']);

/** The names of the screens outside a project. */
const TITLES = { projects: 'projects.title', activity: 'activity.title', app_settings: 'settings.title' };

/** What opens the list of shortcuts in place (the annotator and the review set it); null goes to Settings. */
let shortcutsOpener = null;

/**
 * Sets what the Keyboard shortcuts button of the help does: open the list of the screen in place instead of going to Settings.
 * @param {(() => void)|null} open Opens the list, or null for the link to Settings.
 */
export function setShortcutsOpener(open) {
  shortcutsOpener = open;
}

/**
 * Names the screen on display for the help texts (`help.screen.<screen>.what|do`).
 * @param {string} page The page the server rendered (body[data-page]).
 * @param {string} hash The hash of the address (the tab of the project page).
 * @returns {string} "projects", "activity", "app_settings" or the screen of the project ("overview", "images"...).
 */
export function helpScreen(page, hash) {
  if (page === 'settings') return 'app_settings';
  if (page === 'activity') return 'activity';
  if (page === 'annotate') return 'annotations';
  if (page !== 'project') return 'projects';
  const tab = hash.replace(/^#/, '').split(/[/?&]/)[0];
  return PROJECT_SCREENS.has(tab) ? tab : 'overview';
}

/**
 * The name of a screen, as the sidebar and the breadcrumb write it.
 * @param {string} screen The screen (see {@link helpScreen}).
 * @returns {string} Its name.
 */
function screenTitle(screen) {
  return t(TITLES[/** @type {keyof typeof TITLES} */ (screen)] || `step.${screen}`);
}

/**
 * The address of a step of the open project, or null outside a project.
 * @param {string|null} projectId The project, if one is open.
 * @param {string} step The step.
 * @returns {string|null} The address.
 */
function stepHref(projectId, step) {
  return projectId ? `/projects/${encodeURIComponent(projectId)}#${step}` : null;
}

/**
 * Builds the content of the help.
 * @param {{screen: string, projectId: string|null, close: () => void}} o The screen on display, its project and how
 *   to close the help (a link to the same page only changes its tab).
 * @returns {HTMLElement} The body.
 */
export function helpBody(o) {
  const link = (href, text) => el('a', { href, onclick: () => o.close() }, text);
  const overview = stepHref(o.projectId, 'overview');
  const next = overview && o.screen !== 'overview'
    ? el('p', { class: 'help-next' }, t('help.next'), ' ', link(overview, t('help.open_overview')))
    : null;
  return el('div', { class: 'help-body' },
    el('h3', { class: 'help-heading' }, t('help.this_screen', { screen: screenTitle(o.screen) })),
    el('p', {}, t(`help.screen.${o.screen}.what`)),
    el('h3', { class: 'help-heading' }, t('help.what_to_do')),
    el('p', {}, t(`help.screen.${o.screen}.do`)),
    next,
    el('h3', { class: 'help-heading' }, t('help.loop_title')),
    el('ol', { class: 'help-loop' }, ...LOOP.map((step) => {
      const href = stepHref(o.projectId, step);
      return el('li', {}, el('strong', {}, href ? link(href, t(`step.${step}`)) : t(`step.${step}`)), ': ', t(`help.loop.${step}`));
    })),
    el('p', { class: 'help-again' }, t('help.loop_again')));
}

/**
 * Shows the help of the screen on display; Esc and Close give the focus back to the button that opened it.
 * @param {HTMLElement|null} [opener] The button that opened it.
 * @param {Document} [doc] The document.
 * @returns {HTMLDialogElement} The help.
 */
export function showHelp(opener = null, doc = document) {
  const page = doc.body.dataset.page || '';
  const projectId = (doc.location.pathname.match(/^\/projects\/([^/]+)/) || [])[1] || null;
  const screen = helpScreen(page, doc.location.hash);
  const close = () => dlg.close();
  const title = el('h2', { id: 'help-title' });
  const content = el('div', { class: 'help-content' });
  const dlg = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog help-dialog', 'aria-labelledby': 'help-title' },
    el('div', { class: 'dialog-body' }, title, content)));
  const draw = () => {
    title.textContent = t('help.title');
    fill(content, helpBody({ screen, projectId: projectId && decodeURIComponent(projectId), close }),
      el('div', { class: 'form-actions' },
        el('button', { type: 'button', class: 'btn', 'data-leave': 'close', onclick: close }, t('common.close')),
        shortcutsOpener
          ? el('button', { type: 'button', class: 'btn', onclick: () => { const open = shortcutsOpener; close(); open?.(); } }, t('help.shortcuts'))
          : el('a', { class: 'btn', href: '/settings#shortcuts' }, t('help.shortcuts'))));   // as in Continuous Learning: Close, then the shortcuts
    const x = dlg.querySelector('.dlg-head [data-act="close"]');
    x?.setAttribute('aria-label', t('common.close'));
    x?.setAttribute('title', t('common.close'));
  };
  draw();
  doc.body.append(dlg);
  doc.addEventListener(LANGUAGE_EVENT, draw);
  dlg.addEventListener('close', () => {
    doc.removeEventListener(LANGUAGE_EVENT, draw);
    dlg.remove();
    returnFocus(opener);
  });
  openModal(dlg);
  return dlg;
}

/**
 * Connects the help button of the top bar.
 * @param {Document} [doc] The document.
 * @returns {void}
 */
export function initHelp(doc = document) {
  const button = doc.getElementById('help-button');
  if (button) button.addEventListener('click', () => showHelp(button, doc));
}
