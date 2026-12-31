// @ts-check
/* The Storage section of App settings (#4059), as the "Components and caches" card of Continuous Learning
 * (components/storage-card.js): the weights card (weights_cache.js), then the data folder with Copy path and the
 * caches the app makes again, each with one line of help, what it holds, Clear and Copy path: the thumbnails,
 * the embeddings of the curation kept on the way (all, or one project), the export zips and the training
 * environment (removed in Components). Every Clear asks first and says what goes, never how many bytes; while a
 * job is queued or running a note names it and every Clear is off (the server refuses with 409 too).
 * GET /api/storage, POST /api/storage/<kind>/clear. */
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { copyText } from '../shell/features.js';
import { num, t, tn, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { SHOWN_EVENT } from './settings_sections.js';
import { weightsCacheCard } from './weights_cache.js';

/**
 * The Copy path button of a folder: the path stays out of sight, in the tooltip, for whoever needs it.
 * @param {string} path The absolute path.
 * @param {string} name The title of the block, so each button of the page has its own name.
 * @returns {HTMLElement} The button.
 */
export function pathButton(path, name) {
  return el('button', {
    type: 'button', class: 'btn small cache-path', 'data-storage-path': '', title: path, 'aria-label': t('caches.copy_path_of', { name }),
    onclick: async () => toast(t((await copyText(path)) ? 'caches.copied' : 'features.copy_failed'), 'info', 2500),
  }, icon('copy', 14), t('caches.copy_path'));
}

/**
 * How much a cache holds: "Empty", or the number of files.
 * @param {number} files How many files it holds.
 * @returns {HTMLElement} The line.
 */
export function holds(files) {
  return el('p', { class: files ? 'muted cache-total' : 'cache-empty' }, files ? tn('caches.files', files, { n: num(files) }) : t('caches.empty'));
}

/**
 * Asks before clearing, then clears and reads the section again.
 * @param {{title: string, what: string, path: string, reload: () => any}} options The question, what goes, the route
 *   (with its query) and what reads the section again.
 * @returns {Promise<void>}
 */
export async function confirmClear({ title, what, path, reload }) {
  try {
    const ok = await confirmDialog({
      title, text: what, lines: [t('caches.rebuilt')], confirmLabel: t('caches.clear'),
      work: () => api('POST', path),
    });
    if (!ok) return;
    toast(t('caches.done'), 'success', 4000);
  } catch (err) {
    toastError(err);
  }
  await reload();
}

/**
 * The Clear button of a cache.
 * @param {object} options What it clears.
 * @param {string} options.id Its `data-storage` (`clear-thumbs`...).
 * @param {string} options.title The question of its dialog, also its accessible name.
 * @param {string} options.what What goes.
 * @param {string} options.path The route.
 * @param {boolean} options.off Whether it is off (empty cache, or a job runs).
 * @param {() => any} options.reload Reads the section again.
 * @param {string} [options.label] Its text (Clear by default).
 * @returns {HTMLButtonElement} The button.
 */
function clearButton({ id, title, what, path, off, reload, label }) {
  return /** @type {HTMLButtonElement} */ (el('button', {
    type: 'button', class: 'btn small', 'data-storage': id, 'aria-label': title, disabled: off,
    onclick: () => confirmClear({ title, what, path, reload }),
  }, label || t('caches.clear')));
}

/**
 * One block of a cache: its title and Clear, one line of help, what it holds and Copy path.
 * @param {string} kind The cache (`thumbs`, `exports`).
 * @param {any} data The answer of GET /api/storage.
 * @param {() => any} reload Reads the section again.
 * @returns {HTMLElement} The block.
 */
export function folderBlock(kind, data, reload) {
  const files = (data.files && data.files[kind]) || 0;
  const title = t(`caches.${kind}.title`);
  const path = kind === 'exports' ? data.paths.exports : data.paths.home;
  return el('div', { class: 'cache-block', 'data-storage-block': kind },
    el('div', { class: 'cache-head' }, el('h4', null, title),
      clearButton({ id: `clear-${kind}`, title: t(`caches.${kind}.confirm`), what: t(`caches.${kind}.what`), path: `/storage/${kind}/clear`, off: !!data.busy || !files, reload })),
    el('p', { class: 'muted' }, t(`caches.${kind}.help`)),
    holds(files),
    kind === 'exports' ? el('div', { class: 'cache-links' }, pathButton(path, title)) : null);
}

/**
 * The block of the embeddings kept on the way: Clear all, and one line per project with its own Clear.
 * @param {any} data The answer of GET /api/storage.
 * @param {() => any} reload Reads the section again.
 * @returns {HTMLElement} The block.
 */
export function embeddingsBlock(data, reload) {
  const projects = data.embeddings || [];
  const files = (data.files && data.files.embeddings) || 0;
  /* one project holding them all: its line would repeat the total and Clear all */
  const listed = projects.length === 1 ? [] : projects;
  const rows = listed.map((p) => el('li', { class: 'cache-row', 'data-project': String(p.id) },
    el('span', { class: 'cache-name' }, p.name),
    el('span', { class: 'cache-detail' }, tn('caches.files', p.files, { n: num(p.files) })),
    clearButton({
      id: 'clear-project', title: t('caches.embeddings.confirm_project', { name: p.name }), what: t('caches.embeddings.what_project', { name: p.name }),
      path: `/storage/embeddings/clear?project=${encodeURIComponent(p.id)}`, off: !!data.busy, reload,
    })));
  return el('div', { class: 'cache-block', 'data-storage-block': 'embeddings' },
    el('div', { class: 'cache-head' }, el('h4', null, t('caches.embeddings.title')),
      clearButton({ id: 'clear-embeddings', title: t('caches.embeddings.confirm'), what: t('caches.embeddings.what'), path: '/storage/embeddings/clear', off: !!data.busy || !files, reload })),
    el('p', { class: 'muted' }, t('caches.embeddings.help')),
    holds(files),
    rows.length ? el('ul', { class: 'plain cache-list' }, ...rows) : null);
}

/**
 * The block of the training environment: whether it is installed, where it is, and the way to Components, where it
 * is rebuilt or removed (one place for that action).
 * @param {any} data The answer of GET /api/storage.
 * @returns {HTMLElement} The block.
 */
export function environmentBlock(data) {
  const installed = !!(data.environment && data.environment.installed);
  const title = t('caches.env.title');
  return el('div', { class: 'cache-block', 'data-storage-block': 'environment' },
    el('div', { class: 'cache-head' }, el('h4', null, title)),
    el('p', { class: 'muted' }, t('caches.env.help')),
    el('p', { class: installed ? 'muted cache-total' : 'cache-empty' }, t(installed ? 'caches.env.installed' : 'caches.env.missing')),
    el('div', { class: 'cache-links' },
      el('a', { href: '/settings#parts', 'data-storage': 'open-parts' }, t('caches.env.open')),
      installed ? pathButton(data.paths.environment, title) : null));
}

/**
 * The note that a job keeps the caches from being cleared, naming it.
 * @param {{job: string, project: string}|null} busy The job that holds the queue.
 * @returns {HTMLElement|null} The note, or null when nothing runs.
 */
export function busyNote(busy) {
  if (!busy) return null;
  const job = tr(`job.kind.${busy.job}.running`, tr(`job.kind.${busy.job}`, busy.job));
  return el('p', { class: 'cache-note', role: 'status', 'data-storage': 'busy' }, t('caches.busy', { job, project: busy.project }));
}

/**
 * Draws the card of the data folder and the caches from the answer of GET /api/storage.
 * @param {HTMLElement} body Where it is drawn.
 * @param {any} data The answer.
 * @param {() => any} reload Reads the section again.
 */
export function drawCaches(body, data, reload) {
  fill(body,
    busyNote(data.busy),
    el('h3', { class: 'cache-heading' }, t('caches.home.title')),
    el('p', { class: 'muted' }, t('caches.home.help')),
    el('div', { class: 'cache-links' }, pathButton(data.paths.home, t('caches.home.title'))),
    el('h3', { class: 'cache-heading' }, t('caches.title')),
    el('p', { class: 'muted' }, t('caches.help')),
    folderBlock('thumbs', data, reload),
    embeddingsBlock(data, reload),
    folderBlock('exports', data, reload),
    environmentBlock(data));
}

/**
 * Reads the caches and draws them; a failed read says so with Try again.
 * @param {HTMLElement} body Where they are drawn.
 * @returns {Promise<void>}
 */
export async function loadCaches(body) {
  const reload = () => loadCaches(body);
  try {
    drawCaches(body, await api('GET', '/storage'), reload);
  } catch (err) {
    fill(body, el('div', { class: 'cache-failure' },
      el('p', { class: 'field-error', role: 'alert' }, (err && err.message) || String(err)),
      el('button', { type: 'button', class: 'btn small', 'data-storage': 'retry', onclick: reload }, t('caches.retry'))));
  }
}

/**
 * The Storage section: the weights card and the card of the data folder and the caches, read again each time the
 * section is shown.
 * @returns {HTMLElement} The section.
 */
export function storageSection() {
  const body = el('div', { 'data-storage-body': '', 'aria-live': 'polite' }, el('p', { class: 'muted', role: 'status' }, t('caches.loading')));
  const card = el('section', { class: 'card feature-card settings-wide', 'aria-labelledby': 'caches-title' },
    el('div', { class: 'feature-head' }, el('h3', { id: 'caches-title' }, icon('folder', 20), t('caches.card_title'))),
    body);
  const weights = weightsCacheCard();
  weights.classList.add('settings-wide');   // under the caches, across the page, as the weights of the CL's card
  const section = el('section', { class: 'settings-section', id: 'storage', 'aria-labelledby': 'storage-section-title' },
    el('h2', { id: 'storage-section-title' }, t('settings.storage_title')),
    el('p', { class: 'muted' }, t('settings.storage_help')),
    el('div', { class: 'feature-cards' }, card, weights));
  /* shown again: the numbers are read again (a job may have ended, a project been deleted) */
  section.addEventListener(SHOWN_EVENT, () => { loadCaches(body); weights.dispatchEvent(new CustomEvent(SHOWN_EVENT)); });
  loadCaches(body);
  return section;
}
