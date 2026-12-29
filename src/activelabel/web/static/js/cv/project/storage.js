// @ts-check
/* The Storage section of the project settings (#892, #1392): what the project takes on disk by category, the removal of
 * the zips of its exports and of the checkpoints of the runs that were not saved as a model, and the deletion of the old ones. */
import { api } from '../../shell/api.js';
import { dataTable } from '../../shell/data_table.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { fmtBytes, num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { TRASH_HREF } from '../../shell/trash_undo.js';

const CATEGORIES = ['images', 'datasets', 'runs', 'checkpoints', 'models', 'exports', 'downloads', 'backups', 'analyses', 'other'];
const DEFAULT_DAYS = 30;

/**
 * The rows of the usage table: the categories that hold something (all of them when the project is empty), then the total.
 * @param {{total: number, categories: Record<string, number>}} usage What GET /storage gives.
 * @returns {{cat: string, bytes: number}[]} One row per category and the last one with the total.
 */
export function usageRows(usage) {
  const used = CATEGORIES.filter((c) => usage.categories[c] > 0);
  return [...(used.length ? used : CATEGORIES).map((c) => ({ cat: c, bytes: usage.categories[c] || 0 })), { cat: 'total', bytes: usage.total || 0 }];
}

/**
 * The usage as a table in the shared style (#1479): the category and its size.
 * @param {{total: number, categories: Record<string, number>}} usage What GET /storage gives.
 * @returns {HTMLElement} The table in its box.
 */
export function usageTable(usage) {
  return dataTable({
    rows: usageRows(usage), rowKey: (r) => r.cat, rowClass: (r) => (r.cat === 'total' ? 'total' : ''), className: 'storage-table', caption: t('storage.title'),
    columns: [
      { key: 'cat', label: t('storage.col_category'), cell: (r) => (r.cat === 'total' ? t('storage.total') : t(`storage.cat.${r.cat}`)) },
      { key: 'size', label: t('md.col_size'), numeric: true, cell: (r) => fmtBytes(r.bytes) },
    ],
  });
}

/** What the checkpoint line says: the finished runs that lose theirs, and the resume points of the failed and canceled ones that stay (#3113).
 *  @param {{runs: number, bytes: number, resume_runs: number, resume_bytes: number}} cp What GET /storage gives under `checkpoints`.
 *  @returns {string} The line. */
function checkpointsText(cp) {
  const parts = [];
  if (cp.runs) parts.push(tn('storage.checkpoints_hint', cp.runs, { size: fmtBytes(cp.bytes) }));
  if (cp.resume_runs) parts.push(tn('storage.checkpoints_resume_hint', cp.resume_runs, { size: fmtBytes(cp.resume_bytes) }));
  return parts.length ? parts.join(' ') : t('storage.checkpoints_none');
}

/**
 * Reads the usage and draws it: the table, the checkpoint line and button, the trash line.
 * @param {any} panel The storage panel (the project id, its elements and the numbers read).
 * @returns {Promise<void>}
 */
async function load(panel) {
  try {
    const usage = await api('GET', `/projects/${panel.projectId}/storage`);
    fill(panel.table, usageTable(usage));
    panel.checkpoints = { runs: 0, bytes: 0, resume_runs: 0, resume_bytes: 0, ...usage.checkpoints };
    panel.checkpointsHint.textContent = checkpointsText(panel.checkpoints);
    panel.checkpointsBtn.disabled = !(panel.checkpoints.runs || panel.checkpoints.resume_runs);
    const zips = usage.export_zips || { files: 0, bytes: 0 };
    panel.zipsHint.textContent = zips.files ? tn('storage.zips_hint', zips.files, { size: fmtBytes(zips.bytes) }) : t('storage.zips_none');
    panel.zipsBtn.disabled = !zips.files;
    panel.trash.hidden = !usage.trash;
    fill(panel.trash, t('storage.trash', { size: fmtBytes(usage.trash || 0) }), ' ', el('a', { href: TRASH_HREF }, t('trash.open')));
    panel.status.textContent = '';
  } catch (err) {
    panel.status.textContent = t('storage.load_failed');
  }
}

/**
 * Runs the action of a button that switches itself off while it works (and stays off when nothing is left to do) and
 * keeps the keyboard where it was: the button when it is on again, the text of its result when it stays off, so the focus
 * does not fall to the page and a screen reader reads the result (#3115).
 * @param {HTMLButtonElement} button The button of the action.
 * @param {HTMLElement} note The text under it that tells the result.
 * @param {() => Promise<void>} action What the click does (it disables the button and reads the numbers again).
 */
async function keepingFocus(button, note, action) {
  const had = document.activeElement === button;
  await action();
  const now = document.activeElement;
  const lost = !now || now === document.body || (now === button && button.disabled);   // a field the action focused itself (the days) keeps it
  if (had && lost) (button.disabled ? note : button).focus({ preventScroll: true });
}

/**
 * Asks, then removes the checkpoints of the completed runs that were not saved (and the resume points of the failed and
 *  canceled ones when the person ticks the box, #3113), then reads the usage again.
 * @param {any} panel The storage panel (the project id, its elements and the numbers read).
 * @returns {Promise<void>}
 */
async function removeCheckpoints(panel) {
  await keepingFocus(panel.checkpointsBtn, panel.checkpointsHint, async () => {
    const cp = panel.checkpoints;
    const option = cp.resume_runs ? { label: t('storage.cp_resume_option'), checked: false, required: !cp.runs } : null;   // with nothing else to remove, the box is what confirms
    const ok = await confirmDialog({
      title: t('storage.cp_title'),
      text: cp.runs ? tn('storage.cp_text', cp.runs, { size: fmtBytes(cp.bytes) }) : t('storage.checkpoints_none'),
      lines: cp.resume_runs ? [tn('storage.cp_resume_line', cp.resume_runs, { size: fmtBytes(cp.resume_bytes) })] : [],
      confirmLabel: t('storage.cp_confirm'),
      option,
    });
    if (!ok) return;
    panel.checkpointsBtn.disabled = true;
    try {
      const done = await api('POST', `/projects/${panel.projectId}/storage/remove-checkpoints`, { json: { confirm: true, resume_points: !!(option && option.checked) } });
      toast(tn('storage.checkpoints_done', done.runs, { size: fmtBytes(done.bytes) }), 'success', 5000);
    } catch (err) {
      toastError(err);
    }
    await load(panel);
  });
}

/**
 * Removes the zips of the project's exports, then reads the usage again.
 * @param {any} panel The storage panel (the project id, its elements and the numbers read).
 * @returns {Promise<void>}
 */
async function removeZips(panel) {
  await keepingFocus(panel.zipsBtn, panel.zipsHint, async () => {
    panel.zipsBtn.disabled = true;
    try {
      const done = await api('POST', `/projects/${panel.projectId}/storage/remove-export-zips`);
      toast(tn('storage.zips_done', done.files, { size: fmtBytes(done.bytes) }), 'success', 5000);
    } catch (err) {
      toastError(err);
    }
    await load(panel);
  });
}

/**
 * Deletes the old runs that were not saved: checks the days, shows what would go and asks first.
 * @param {any} panel The storage panel (the project id, its elements and the numbers read).
 * @returns {Promise<void>}
 */
function deleteOldRuns(panel) {
  return keepingFocus(panel.oldBtn, panel.oldHint, () => deleteOld(panel));
}

/**
 * The steps of {@link deleteOldRuns}, with the button off while they run.
 * @param {any} panel The storage panel (the project id, its elements and the numbers read).
 * @returns {Promise<void>}
 */
async function deleteOld(panel) {
  const n = Math.floor(Number(panel.days.value));
  if (!(n >= 1 && n <= 3650)) { panel.days.setAttribute('aria-invalid', 'true'); panel.days.focus(); panel.oldHint.textContent = t('storage.days_invalid'); return; }
  panel.days.removeAttribute('aria-invalid');
  panel.oldBtn.disabled = true;
  try {
    const plan = await api('GET', `/projects/${panel.projectId}/storage/old-runs?days=${n}`);
    if (!plan.runs.length) { panel.oldHint.textContent = t('storage.old_none', { days: num(n) }); return; }
    panel.oldHint.textContent = '';
    const ok = await confirmDialog({
      title: t('storage.old_title'),
      text: tn('storage.old_text', plan.runs.length, { days: num(n), size: fmtBytes(plan.bytes) }),
      confirmLabel: t('storage.old_confirm'),
    });
    if (!ok) return;
    const done = await api('POST', `/projects/${panel.projectId}/storage/delete-old-runs`, { json: { days: n, confirm: true } });
    toast(tn('storage.old_done', done.deleted.length, { size: fmtBytes(done.bytes) }), 'success', 5000);
    panel.onRunsDeleted();   // the Training count of the menu and its list follow, as after deleting a run there
    await load(panel);
  } catch (err) {
    toastError(err);
  } finally {
    panel.oldBtn.disabled = false;
  }
}

/**
 * The Storage section of the project settings.
 * @param {number} projectId Id of the project.
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @param {() => void} [onRunsDeleted] Called when old runs were deleted (the page reads the runs again for the menu count and the list).
 * @returns {{node: HTMLElement, refresh: () => void}} The section, which loads the numbers when it is made, and `refresh`, which reads them again (the page calls it when a job ends or the page is shown again).
 */
export function storageSection(projectId, id, onRunsDeleted = () => {}) {
  const panel = {
    projectId,
    onRunsDeleted,
    table: el('div', { class: 'storage-box' }),
    trash: el('p', { class: 'hint', hidden: true }),
    checkpointsHint: el('p', { class: 'hint', id: 'st-checkpoints-hint', tabindex: '-1' }),
    checkpointsBtn: el('button', { type: 'button', class: 'btn', 'data-act': 'remove-checkpoints', 'aria-describedby': 'st-checkpoints-hint' }, t('storage.checkpoints_button')),
    zipsHint: el('p', { class: 'hint', id: 'st-zips-hint', tabindex: '-1' }),
    zipsBtn: el('button', { type: 'button', class: 'btn', 'data-act': 'remove-export-zips', 'aria-describedby': 'st-zips-hint' }, t('storage.zips_button')),
    days: el('input', { id: 'st-days', type: 'number', min: '1', max: '3650', step: '1', value: String(DEFAULT_DAYS), inputmode: 'numeric' }),
    oldBtn: el('button', { type: 'button', class: 'btn danger-outline', 'data-act': 'delete-old-runs' }, t('storage.old_button')),
    oldHint: el('p', { class: 'hint', role: 'status', tabindex: '-1' }),   // what the delete of the old runs answers, under its button like the hints of the other two
    status: el('p', { class: 'hint', role: 'status' }),
  };
  panel.checkpointsBtn.addEventListener('click', () => removeCheckpoints(panel));
  panel.zipsBtn.addEventListener('click', () => removeZips(panel));
  panel.oldBtn.addEventListener('click', () => deleteOldRuns(panel));
  load(panel);
  const node = el('section', { class: 'settings-section ps-section storage-section', id, 'aria-labelledby': 'st-title' },
    el('h2', { id: 'st-title' }, t('storage.title')),
    el('p', { class: 'hint' }, t('storage.help')),
    panel.table,
    panel.trash,
    el('div', { class: 'storage-actions' },
      el('div', { class: 'storage-action' }, panel.checkpointsBtn, panel.checkpointsHint),
      el('div', { class: 'storage-action' }, panel.zipsBtn, panel.zipsHint),
      el('div', { class: 'storage-action' },
        el('label', { for: 'st-days' }, t('storage.old_label')), el('span', { class: 'storage-days' }, panel.days, el('span', null, t('storage.days_unit'))), panel.oldBtn, panel.oldHint)),
    panel.status);
  return { node, refresh: () => { load(panel); } };
}
