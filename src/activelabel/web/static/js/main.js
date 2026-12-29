// @ts-check
/* activelabel web interface: native ES modules, vanilla JS, no dependencies. Talks to the JSON API under /api.
 * This entry sets the texts, names the error params that need the task, tool and status names, and starts
 * the page the server rendered (body[data-page]). Each page's module is loaded with import() on that page only (the
 * server preloads it with the shell, web/core/module_graph.py), so a page never fetches the modules of the others. */
import { loadMessages, readBootData } from './shell/boot_data.js';
import { setMessages, lower } from './shell/i18n.js';
import { crumbsFor, setCrumbs } from './shell/crumbs.js';
import { initSearch } from './shell/search.js';
import { initCollapse, initSidebar } from './shell/sidebar.js';
import { initTheme } from './shell/theme.js';
import { initLanguage } from './shell/language.js';
import { initSkipLink } from './shell/skip_link.js';
import { initConnection } from './shell/connection.js';
import { watchBrokenImages } from './shell/broken_images.js';
import { watchErrors } from './shell/client_errors.js';
import { watchImageLoads } from './shell/image_loading.js';
import { nameErrorParams } from './shell/api.js';
import { statusLabel, toolName } from './integrations/tools.js';
import { partName, taskName } from './cv/common/names.js';
import { OVERVIEW, STEPS } from './cv/project/stepper.js';
import { initQueue } from './shell/queue_indicator.js';
import { isReviewMode } from './cv/annotator/review_queue.js';

watchErrors();  // unhandled errors of the page go to the server log (#849)
readBootData();
const AL = window.AL || {};
/* the texts are a file kept per version, not part of the page (#2655): asked for now, ready before the page starts */
const textsReady = loadMessages().then(() => setMessages(window.I18N || {}, AL.locale || 'en'));
/* error params named with the task, tool and status names (the API module cannot import them) */
nameErrorParams({
  parts: (p) => lower(partName(p)),
  tool: (tool) => toolName(tool),
  task: (task) => lower(taskName(task)),
  type: (task) => lower(taskName(task)),
  kind: (kind) => lower(taskName(kind)),
  from_task: (task) => lower(taskName(task)),
  to_task: (task) => lower(taskName(task)),
  status: (status) => lower(statusLabel(status)),
});

/** The module of each page and the function that starts it; the annotator page opens the review queue or the editor. */
const PAGES = {
  projects: () => import('./pages/projects.js').then((m) => m.initProjects),
  new: () => import('./pages/new.js').then((m) => m.initNew),
  import: () => import('./pages/import.js').then((m) => m.initImport),
  project: () => import('./pages/project.js').then((m) => m.initProject),
  settings: () => import('./pages/settings.js').then((m) => m.initSettings),
  activity: () => import('./pages/activity.js').then((m) => m.initActivity),
  annotate: () => (isReviewMode(location.search)
    ? import('./pages/annotator_review.js').then((m) => m.initReview)
    : import('./pages/annotator.js').then((m) => m.initAnnotator)),
};

/* asked for now, while the page is still being parsed: the module is preloaded, so it is usually ready first */
const pageInit = (PAGES[document.body.dataset.page] || (() => Promise.resolve(null)))();

document.addEventListener('DOMContentLoaded', async () => {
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
  initSearch({ projectId, steps: STEPS, taskLabel: taskName });
  const init = await pageInit;
  if (init) init();
});
