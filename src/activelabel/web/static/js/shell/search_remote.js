// @ts-check
/* What the search of the top bar finds in the project on screen besides its steps: the images, the tasks and the training runs
 * whose name (or number, `#2`) has the text. The server does the matching and gives a few of each, so the cost does not
 * grow with the size of the project. */
import { api } from './api.js';
import { t } from './i18n.js';

/** How many images, tasks and runs are asked for at most. */
export const REMOTE_LIMIT = 3;

/**
 * @typedef {object} SearchHit A result of the search.
 * @property {'step'|'project'|'task'|'run'|'image'|'page'|'action'} kind What it is.
 * @property {string} label Its name.
 * @property {string} hint What tells it apart from others.
 * @property {string} href Where it leads.
 */

/**
 * The tasks of a project that have a text in their name or number, as results.
 * @param {number|string} projectId The project.
 * @param {string} text What was typed.
 * @returns {Promise<SearchHit[]>} At most REMOTE_LIMIT (none when the server could not answer).
 */
async function taskHits(projectId, text) {
  const query = new URLSearchParams({ q: text, limit: String(REMOTE_LIMIT), jobs: 'false', remote_state: 'false' });
  const data = await api('GET', `/projects/${projectId}/tasks?${query}`);
  return (data.tasks || []).map((task) => ({
    kind: /** @type {const} */ ('task'), label: String(task.name), hint: t('search.task'), href: `/projects/${projectId}?task=${task.id}#images`,
  }));
}

/**
 * The training runs of a project that have a text in their number, name, note or tags, as results.
 * @param {number|string} projectId The project.
 * @param {string} text What was typed.
 * @returns {Promise<SearchHit[]>} At most REMOTE_LIMIT (none when the server could not answer).
 */
async function runHits(projectId, text) {
  const query = new URLSearchParams({ q: text, limit: String(REMOTE_LIMIT) });
  const data = await api('GET', `/projects/${projectId}/runs?${query}`);
  return (data.runs || []).map((run) => ({
    kind: /** @type {const} */ ('run'),
    label: [t('tr.run_n', { n: run.number }), run.name].filter(Boolean).join(' · '),
    hint: run.model_number ? t('md.saved_as', { n: run.model_number }) : t('search.run_hint'),
    href: `/projects/${projectId}#training/run/${run.number}`,   // the address of the detail of a run (#2304)
  }));
}

/**
 * The images of a project whose file name has a text, as results that open the image in the viewer (#3582).
 * @param {number|string} projectId The project.
 * @param {string} text What was typed.
 * @returns {Promise<SearchHit[]>} At most REMOTE_LIMIT (none when the server could not answer).
 */
async function imageHits(projectId, text) {
  const query = new URLSearchParams({ name: text, limit: String(REMOTE_LIMIT) });
  const data = await api('GET', `/projects/${projectId}/images?${query}`);
  return (data.items || []).map((img) => ({
    kind: /** @type {const} */ ('image'), label: String(img.name), hint: t('search.image'), href: `/projects/${projectId}?image=${img.id}#images`,
  }));
}

/**
 * The images, tasks and runs of the project that answer a text.
 * @param {number|string} projectId The project on screen.
 * @param {string} text What was typed (nothing is asked for an empty text).
 * @returns {Promise<SearchHit[]>} Tasks first, then runs, then images; a part the server could not answer is left out.
 */
export async function projectHits(projectId, text) {
  const wanted = text.trim();
  if (!wanted || projectId === '' || projectId == null) return [];
  const [tasks, runs, images] = await Promise.all([taskHits(projectId, wanted).catch(() => []), runHits(projectId, wanted).catch(() => []), imageHits(projectId, wanted).catch(() => [])]);
  return [...tasks, ...runs, ...images];
}
