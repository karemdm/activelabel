// @ts-check
/* The parts of the New task dialog that do not touch the page: reading dropped files and folders, merging the
 * reports of the chunks, and the card that says what an upload did. */
import { el, icon } from '../../shell/dom.js';
import { t, tn, tr } from '../../shell/i18n.js';

/**
 * The files of a drop, with the folders walked (names keep their folder path).
 * @param {DataTransfer} dt The drop's data.
 * @returns {Promise<Array<{file: File, name: string}>>} The files.
 */
export async function filesFromDrop(dt) {
  const out = [];
  const items = dt.items ? [...dt.items] : [];
  if (items.length && items[0].webkitGetAsEntry) {
    const roots = items.map((i) => i.webkitGetAsEntry()).filter(Boolean); // before any await
    const walk = async (entry, prefix) => {
      if (entry.isFile) {
        const file = await new Promise((res, rej) => entry.file(res, rej));
        out.push({ file, name: prefix + entry.name });
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        for (;;) {
          const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (!batch.length) break;
          for (const child of batch) await walk(child, `${prefix}${entry.name}/`);
        }
      }
    };
    for (const r of roots) await walk(r, '');
    return out;
  }
  return [...dt.files].map((f) => ({ file: f, name: f.name }));
}

/**
 * A drop handler that reads the dropped files and folders and calls `onEntries(entries)`.
 * @param {function(Array<{file: File, name: string}>): void} onEntries Receives the files.
 * @returns {function(DataTransfer): Promise<void>} The handler for a drop zone.
 */
export const dropEntries = (onEntries) => async (dt) => onEntries(await filesFromDrop(dt));

/**
 * A report with nothing in it, to merge the answers of the chunks into.
 * @returns {object} The empty report.
 */
export const emptyReport = () => ({ added: 0, duplicates: [], duplicate_of: [], duplicates_count: 0, rejected: [], rejected_count: 0, other_files: [], other_files_count: 0, unreadable: [], unreadable_count: 0, data_folders: [] });

/**
 * Adds the report of one chunk to the running one.
 * @param {object} acc The running report (changed).
 * @param {object} r The report of the chunk.
 */
export const mergeReport = (acc, r) => {
  acc.added += Number(r.added) || 0;
  acc.duplicate_of.push(...(r.duplicate_of || (r.duplicates || []).map(() => '')));   // aligned with `duplicates`
  for (const key of ['duplicates', 'rejected', 'other_files', 'unreadable']) {
    const list = r[key] || [];
    acc[key].push(...list);
    acc[`${key}_count`] += Number(r[`${key}_count`]) || list.length;
  }
  acc.data_folders.push(...(r.data_folders || []));   // an import by path: the data folders of the app left out
};

/**
 * The server's rejection reasons are codes (`unsafe_path`, `too_large`...): the text is `reason.<code>`, the code
 * itself when the server is newer
 * @param {any} reason The code of the reason.
 * @returns {string} The text.
 */
const reasonText = (reason) => tr(`reason.${reason}`, String(reason));
/**
 * The name of a file in a report, which may be the name itself or an object with `name`.
 * @param {any} x The entry.
 * @returns {string} The name, or an empty text.
 */
const nameOf = (x) => (typeof x === 'string' ? x : (x && x.name) || '');

/**
 * A list that opens and closes, its summary telling which of the two a click does.
 * @param {HTMLElement[]} rows The items.
 * @returns {HTMLElement} The details element.
 */
function expandable(rows) {
  const summary = el('summary', null, t('images.show_list'));
  const details = el('details', { class: 'expand' }, summary, el('ul', { class: 'plain scroll-box' }, ...rows));
  details.addEventListener('toggle', () => { summary.textContent = t(details.open ? 'images.hide_list' : 'images.show_list'); });
  return details;
}

/**
 * The card that says what an upload did: added, repeated, rejected, why it stopped, annotation files found.
 * @param {object} r The merged report.
 * @param {boolean} incomplete Whether the upload stopped before every file was sent.
 * @param {*} failure Why it stopped (an error), or null.
 * @param {function(): void} onAnnotations What the "go to annotations" button does.
 * @returns {HTMLElement} The card.
 */
export function reportCard(r, incomplete, failure, onAnnotations) {
  const rows = [];
  if (r.added) rows.push(el('p', { class: 'report-line ok' }, icon('check'), tn('images.added', r.added)));
  else rows.push(el('p', { class: 'report-line bad' }, icon('warning'), t('images.none_added')));  // no green mark, no task
  if (failure) rows.push(el('p', { class: 'report-line bad', role: 'alert' }, icon('warning'), String(failure.message || failure)));
  if (r.duplicates_count) {
    rows.push(el('div', { class: 'report-line' }, icon('info'),
      el('div', null, tn('images.duplicates', r.duplicates_count), ': ', el('span', { class: 'muted' }, tn('images.duplicates_note', r.duplicates_count)),
        expandable(r.duplicates.map((d, i) => el('li', null, el('span', null, nameOf(d)),
          (r.duplicate_of || [])[i] ? el('span', { class: 'muted' }, ` — ${t('images.copy_of', { name: r.duplicate_of[i] })}`) : null))))));
  }
  if (r.rejected_count) {
    rows.push(el('div', { class: 'report-line bad' }, icon('warning'),
      el('div', null, tn('images.rejected', r.rejected_count),
        expandable(r.rejected.map((x) => el('li', null, el('span', null, nameOf(x)), ' ', el('span', { class: 'muted' }, `— ${reasonText(x.reason || '')}`)))))));
  }
  if (r.unreadable_count) {  // an import by path: subfolders the system did not let the app list (CL #5106)
    rows.push(el('div', { class: 'report-line bad' }, icon('warning'),
      el('div', null, tn('images.unreadable', r.unreadable_count), ': ', el('span', { class: 'muted' }, t('images.unreadable_hint')),
        expandable(r.unreadable.map((name) => el('li', null, el('span', { translate: 'no' }, name)))))));
  }
  if (r.data_folders && r.data_folders.length) rows.push(el('p', { class: 'muted' }, t('images.data_folders_note', { path: r.data_folders.join(', ') })));
  if (incomplete) rows.push(el('p', { class: 'muted' }, t('images.incomplete')));
  const annotationLike = (r.other_files || []).some((f) => /\.(json|txt|xml|ya?ml|csv)$/i.test(nameOf(f)));
  if (r.other_files_count && annotationLike) {
    rows.push(el('div', { class: 'callout' }, icon('info'),
      el('div', null,
        el('strong', null, t('images.annotations_found')),
        el('p', { class: 'muted' }, tn('images.annotations_found_n', r.other_files_count)),
        el('button', { type: 'button', class: 'btn primary', onclick: onAnnotations }, t('images.go_annotations')))));
  }
  return el('div', { class: 'card report-card' }, el('h3', null, t('images.result')), ...rows);
}
