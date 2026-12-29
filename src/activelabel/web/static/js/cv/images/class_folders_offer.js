// @ts-check
/* Step 1, Images: a folder imported by path (the `import_folder` job) can hold one folder per class, as an upload
 * can. When such a job finishes in a classification project the page offers the same "Images in class folders"
 * card as after an upload (#3584). */
import { checkClassFolders, classFoldersCard } from './class_folders.js';
import { el } from '../../shell/dom.js';
import { toastError } from '../../shell/toast.js';
import { can } from '../../shell/capabilities.js';

/** A job that finished longer ago than this was already offered, or ignored, before the page was opened. */
const RECENT_MS = 120000;

/**
 * The folder imports that finished and were not offered yet; they are marked as offered.
 * @param {{id: string, kind: string, status: string, finished?: string, result?: Record<string, any>}[]} jobs The jobs of the project.
 * @param {Set<string>} seen The jobs already offered (or old enough to be left alone); the function adds to it.
 * @param {number} now The time now, in milliseconds.
 * @returns {{id: string}[]} The jobs to offer, which added images.
 */
export function newFolderImports(jobs, seen, now) {
  const fresh = [];
  for (const job of jobs) {
    if (job.kind !== 'import_folder' || job.status !== 'done' || seen.has(job.id)) continue;
    seen.add(job.id);
    const age = now - Date.parse(job.finished || '');
    if (Number.isFinite(age) && age > RECENT_MS) continue;
    if (Number((job.result || {}).added) > 0) fresh.push(job);
  }
  return fresh;
}

/**
 * Makes the box that holds the card and the function that fills it when a folder import has finished.
 * @param {{ctx: Record<string, any>, projectId: number, onApplied: () => Promise<void>}} page What the step gives.
 * @returns {{box: HTMLElement, watch: () => Promise<void>}} The box to put in the step, and the watcher of the jobs.
 */
export function folderImportOffer(page) {
  const box = el('div', { class: 'class-folders-offer', hidden: true });
  const seen = new Set();
  const watch = async () => {
    const jobs = page.ctx.jobs || [];
    if (!page.ctx.project || !can(page.ctx.project, 'single_class')) return;
    if (!newFolderImports(jobs, seen, Date.now()).length) return;
    let report = null;
    try {
      report = await checkClassFolders(page.projectId);
    } catch (err) {
      toastError(err);
    }
    if (!report) return;
    box.replaceChildren(classFoldersCard({ projectId: page.projectId, report, onApplied: page.onApplied }));
    box.hidden = false;
  };
  return { box, watch };
}
