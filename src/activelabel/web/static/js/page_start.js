// @ts-check
/* Starts the page the server rendered: the module of each page is loaded with import() on that page only (the server
 * preloads it with the shell, web/core/module_graph.py), so a page never fetches the modules of the others. */
import { crumbsFor, setCrumbs } from './shell/crumbs.js';
import { initSearch } from './shell/search.js';
import { initHelp } from './shell/help_dialog.js';
import { initCollapse, initSidebar } from './shell/sidebar.js';
import { initBottomBar } from './shell/bottom_bar.js';
import { initAppMenu } from './shell/app_menu.js';
import { initTheme } from './shell/theme.js';
import { initLanguage } from './shell/language.js';
import { initSkipLink } from './shell/skip_link.js';
import { initConnection } from './shell/connection.js';
import { watchBrokenImages } from './shell/broken_images.js';
import { watchImageLoads } from './shell/image_loading.js';
import { initQueue } from './shell/queue_indicator.js';
import { initKeymap } from './shell/keymap.js';
import { taskName } from './cv/common/names.js';
import { OVERVIEW, STEPS } from './cv/project/stepper.js';
import { isReviewMode } from './cv/annotator/review_queue.js';

/** The module of each page and the function that starts it; the annotator page opens the review queue or the editor. */
const PAGES = {
  projects: () => import('./pages/projects.js').then((m) => m.initProjects),
  import: () => import('./pages/import.js').then((m) => m.initImport),
  project: () => import('./pages/project.js').then((m) => m.initProject),
  settings: () => import('./pages/settings.js').then((m) => m.initSettings),
  activity: () => import('./pages/activity.js').then((m) => m.initActivity),
  annotate: (/** @type {string} */ search) => (isReviewMode(search)
    ? import('./pages/annotator_review.js').then((m) => m.initReview)
    : import('./pages/annotator.js').then((m) => m.initAnnotator)),
};

/**
 * Loads the module of a page (asked while the page is still being parsed: the module is preloaded, so it is usually
 * ready first).
 * @param {string|undefined} page The page the server rendered (`body[data-page]`).
 * @param {string} search The address's query string (the annotator page opens the review queue for `?mode=review`).
 * @returns {Promise<(() => unknown)|null>} The function that starts the page; null for a page with no module.
 */
export function loadPage(page, search) {
  const load = Object.hasOwn(PAGES, page ?? '') ? PAGES[/** @type {keyof typeof PAGES} */ (page)] : null;
  return load ? load(search) : Promise.resolve(null);
}

/**
 * Starts the shell (theme, language, sidebar, breadcrumb, search, queue, connection) and then the page, once the page is
 * parsed and its texts are loaded.
 * @param {Promise<unknown>} textsReady Resolves when the interface texts are in place.
 * @param {Promise<(() => unknown)|null>} pageInit The page module being loaded by {@link loadPage}.
 * @returns {Promise<void>} Resolves when the page has been started.
 */
export async function startShell(textsReady, pageInit) {
  await textsReady;
  initTheme();
  initLanguage();
  initSkipLink();
  const page = document.body.dataset.page;
  initSidebar();   // the annotator too sits in the shell, as in Continuous Learning (#1669); F hides it
  initCollapse();
  watchBrokenImages();
  watchImageLoads();
  initQueue();
  initConnection();
  const root = document.getElementById('project-root') ?? document.getElementById('annotator-root');
  const projectId = root ? root.dataset.projectId : '';
  setCrumbs(crumbsFor(page, { projectId, steps: [OVERVIEW, ...STEPS] }));
  initBottomBar({ page: page || '', projectId: projectId || '' });   // the bottom bar of a phone (#4068)
  initAppMenu();   // the theme and the language on a phone (#4068)
  initSearch({ projectId, steps: STEPS, taskLabel: taskName });
  initHelp();   // the ? of the top bar (#4052)
  initKeymap();   // the keys changed in App settings > Shortcuts (#4055)
  const init = await pageInit;
  if (init) init();
}
