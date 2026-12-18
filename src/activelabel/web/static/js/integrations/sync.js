// @ts-check
/* Synchronisation with CVAT on the project page: the links, the comparison (plan) and applying it, and the
 * sync block of the Annotations step. */
import { toolName } from './tools.js';
import { api } from '../shell/api.js';
import { t } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { syncBlock } from './sync_block.js';

/**
 * What the project page gives the synchronisation: the fields this module reads, of the object it passes to every step.
 *
 * @typedef {object} SyncPage
 * @property {import('./sync_block.js').SyncHost['ctx']} ctx The project page's shared state.
 * @property {number} projectId The project.
 * @property {(projectId: number, diff: object) => HTMLElement} diffView Draws a comparison of two sets of images.
 * @property {(job: object) => boolean} isActive Whether a job is queued or running.
 * @property {(job: object) => boolean} isRemoteGone Whether a job failed because the remote project is gone.
 * @property {(job: object) => boolean} isStale Whether a job failed because its comparison is out of date.
 * @property {(job: object) => string} jobError The failure of a job, in the interface language.
 * @property {(job: object) => Promise<void>} jobStarted Follows a job that was just queued.
 * @property {(projectId: number, items: {id: string, name: string}[], index: number) => void} openLightbox Opens the lightbox on an image.
 * @property {(plan: object) => boolean} planIsEmpty Whether a comparison has nothing to apply.
 * @property {() => Promise<void>} refreshProject Reads the project again.
 * @property {(job: object) => string|undefined} syncJobTool The tool a synchronisation job belongs to.
 */

/**
 * What the synchronisation keeps: the fields of the page it reads, and the function that starts a synchronisation.
 *
 * @typedef {object} SyncState
 * @property {SyncPage} page What the project page gives it.
 * @property {SyncPage['ctx']} ctx The project page's shared state.
 * @property {number} projectId The project.
 * @property {SyncPage['diffView']} diffView Draws a comparison of two sets of images.
 * @property {SyncPage['isActive']} isActive Whether a job is queued or running.
 * @property {SyncPage['isRemoteGone']} isRemoteGone Whether a job failed because the remote project is gone.
 * @property {SyncPage['isStale']} isStale Whether a job failed because its comparison is out of date.
 * @property {SyncPage['jobError']} jobError The failure of a job, in the interface language.
 * @property {SyncPage['jobStarted']} jobStarted Follows a job that was just queued.
 * @property {SyncPage['openLightbox']} openLightbox Opens the lightbox on an image.
 * @property {SyncPage['planIsEmpty']} planIsEmpty Whether a comparison has nothing to apply.
 * @property {SyncPage['refreshProject']} refreshProject Reads the project again.
 * @property {SyncPage['syncJobTool']} syncJobTool The tool a synchronisation job belongs to.
 * @property {(tool: string, body?: object) => Promise<void>} startSync Queues a synchronisation.
 */

/** Builds the CVAT synchronisation of the project page and returns loadLinks, startSync and syncBlock (the
 *  block shown in the Annotations step). `page` is the object of the project page; it also brings diffView and
 *  openLightbox, which live above this layer.
 *
 * @param {SyncPage} page What the project page gives the synchronisation.
 * @returns {{loadLinks: () => Promise<void>, startSync: (tool: string, body?: object) => Promise<void>, syncBlock: () => ReturnType<typeof syncBlock>}}
 *   The functions the page uses.
 */
export function createSync(page) {
  /** @type {SyncState} */
  const sync = {
    page, ctx: page.ctx, projectId: page.projectId, diffView: page.diffView, isActive: page.isActive, isRemoteGone: page.isRemoteGone,
    isStale: page.isStale, jobError: page.jobError, jobStarted: page.jobStarted, openLightbox: page.openLightbox, planIsEmpty: page.planIsEmpty,
    refreshProject: page.refreshProject, syncJobTool: page.syncJobTool, startSync: null,
  };
  sync.startSync = (tool, body) => startSync(sync, tool, body);
  return { loadLinks: () => loadLinks(sync), startSync: (tool, body) => startSync(sync, tool, body), syncBlock: () => syncBlock(sync) };
}

/**
 * Reads the links of the project to the tools (a 404 means it has none).
 *
 * @param {SyncState} sync The synchronisation's state.
 * @returns {Promise<void>} Resolves once the links are in the page's state.
 */
async function loadLinks(sync) {
  try {
    const data = await api('GET', `/projects/${sync.projectId}/links`);
    sync.ctx.links = (data && data.links) || [];
  } catch (err) {
    if (err.status !== 404) toastError(err);
  }
}
/**
 * Queues a synchronisation with a tool and follows its job.
 *
 * @param {SyncState} sync The synchronisation's state.
 * @param {string} tool The tool.
 * @param {object} [body] The scope and direction.
 * @returns {Promise<void>} Resolves once the job is followed.
 */
async function startSync(sync, tool, body = {}) {
  const job = await api('POST', `/projects/${sync.projectId}/sync/${tool}`, { json: body });
  if (job && job.id) sync.ctx.syncTool[job.id] = tool;
  toast(t('sync.started', { tool: toolName(tool) }), 'info', 3000);
  await sync.jobStarted(job);
}
