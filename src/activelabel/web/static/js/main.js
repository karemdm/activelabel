// @ts-check
/* activelabel web interface: native ES modules, vanilla JS, no dependencies. Talks to the JSON API under /api.
 * This entry sets the texts, names the error params that need the task, tool and status names, and starts
 * the page the server rendered (body[data-page], page_start.js). */
import { loadMessages, readBootData } from './shell/boot_data.js';
import { setMessages, lower } from './shell/i18n.js';
import { watchErrors } from './shell/client_errors.js';
import { nameErrorParams } from './shell/api.js';
import { statusLabel, toolName } from './integrations/tools.js';
import { partName, taskName } from './cv/common/names.js';
import { loadPage, startShell } from './page_start.js';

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

/* asked for now, while the page is still being parsed: the module is preloaded, so it is usually ready first */
const pageInit = loadPage(document.body.dataset.page, location.search);

document.addEventListener('DOMContentLoaded', () => startShell(textsReady, pageInit));
