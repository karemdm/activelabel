// @ts-check
/* activelabel web interface: native ES modules, vanilla JS, no dependencies. Talks to the JSON API under /api.
 * This entry sets the texts, names the error params that need the task, tool and status names, and starts
 * the page the server rendered (body[data-page]). */
import { readBootData } from './shell/boot_data.js';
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
import { nameErrorParams } from './shell/api.js';
import { statusLabel, toolName } from './integrations/tools.js';
import { partName, taskName } from './cv/common/names.js';
import { initProject } from './pages/project.js';
import { OVERVIEW, STEPS } from './cv/project/stepper.js';
import { initQueue } from './shell/queue_indicator.js';
import { initActivity } from './pages/activity.js';
import { initProjects } from './pages/projects.js';
import { initNew } from './pages/new.js';
import { initImport } from './pages/import.js';
import { initSettings } from './pages/settings.js';
import { initAnnotator } from './pages/annotator.js';
import { initReview } from './pages/annotator_review.js';
import { isReviewMode } from './cv/annotator/review_queue.js';

watchErrors();  // unhandled errors of the page go to the server log (#849)
readBootData();
const AL = window.AL || {};
setMessages(window.I18N || {}, AL.locale || 'en');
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

document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  initLanguage();
  initSkipLink();
  if (document.body.dataset.page === 'annotate') { (isReviewMode(location.search) ? initReview : initAnnotator)(); return; }  // full screen: no sidebar, top bar or search (#1419, #1422)
  initSidebar();
  initCollapse();
  watchBrokenImages();
  initQueue();
  initConnection();
  const page = document.body.dataset.page;
  const root = document.getElementById('project-root');
  const projectId = root ? root.dataset.projectId : '';
  setCrumbs(crumbsFor(page, { projectId, steps: [OVERVIEW, ...STEPS] }));
  initSearch({ projectId, steps: STEPS, taskLabel: taskName });
  if (page === 'projects') initProjects();
  else if (page === 'new') initNew();
  else if (page === 'import') initImport();
  else if (page === 'project') initProject();
  else if (page === 'settings') initSettings();
  else if (page === 'activity') initActivity();
});
