// @ts-check
/* Synchronisation with CVAT on the project page: the links, the comparison (plan) and applying it, and the
 * sync block of the Annotations step. */
import { toolName } from './tools.js';
import { api } from '../shell/api.js';
import { t } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { syncBlock } from './sync_block.js';

/** Builds the CVAT synchronisation of the project page and returns loadLinks, startSync and syncBlock (the
 *  block shown in the Annotations step). `page` is the object of the project page; it also brings diffView and
 *  openLightbox, which live above this layer. */
export function createSync(page) {
  const fm = { page };

  stage1(fm);
  return { loadLinks: () => loadLinks(fm), startSync: (tool, body) => startSync(fm, tool, body), syncBlock: () => syncBlock(fm) };
}

function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.diffView = fm.page.diffView;
  fm.isActive = fm.page.isActive;
  fm.isRemoteGone = fm.page.isRemoteGone;
  fm.isStale = fm.page.isStale;
  fm.jobError = fm.page.jobError;
  fm.jobStarted = fm.page.jobStarted;
  fm.openLightbox = fm.page.openLightbox;
  fm.planIsEmpty = fm.page.planIsEmpty;
  fm.projectId = fm.page.projectId;
  fm.refreshProject = fm.page.refreshProject;
  fm.syncJobTool = fm.page.syncJobTool;
  fm.startSync = (tool, body) => startSync(fm, tool, body);
}

async function loadLinks(fm) {
  try {
    const data = await api('GET', `/projects/${fm.projectId}/links`);
    fm.ctx.links = (data && data.links) || [];
  } catch (err) {
    if (err.status !== 404) toastError(err);
  }
}
async function startSync(fm, tool, body = {}) {
  const job = await api('POST', `/projects/${fm.projectId}/sync/${tool}`, { json: body });
  if (job && job.id) fm.ctx.syncTool[job.id] = tool;
  toast(t('sync.started', { tool: toolName(tool) }), 'info', 3000);
  await fm.jobStarted(job);
}
