// @ts-check
/* The integrity check of a project (#847), the Integrity section of its settings (#1392): images whose file is
 * gone, dataset versions with images that left the project or lost their file, and annotations of ids the project
 * does not have, files of images without a record and tasks that list images the project lacks. The check only reads (the report is the one GET /api/projects/<id>/integrity returns, so a
 * diagnostic package can carry the same data); three repairs, each after a confirmation, remove the images without
 * file, remove the files no image points to and rebuild the thumbnails. */
import { api, errorParams } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { can } from '../../shell/capabilities.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fmtBytes, fmtDateTime, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** Most rows a list of the report shows (the count in its title is always the full one). */
export const MAX_ROWS = 200;

/**
 * A collapsible list: the title with the count, then at most MAX_ROWS rows and a "more" line.
 * @param {string} title The title, with the count.
 * @param {Array<string|Node>} rows The rows.
 * @returns {HTMLElement} The list.
 */
export function problemList(title, rows) {
  const shown = rows.slice(0, MAX_ROWS).map((row) => el('li', null, row));
  if (rows.length > MAX_ROWS) shown.push(el('li', { class: 'muted' }, t('integrity.more', { n: rows.length - MAX_ROWS })));
  return el('details', { class: 'expand integrity-list' }, el('summary', null, title), el('ul', { class: 'plain scroll-box' }, ...shown));
}

/**
 * One line per dataset version with problems: images out of the project and images without file.
 * @param {{version: number, not_in_project: any[], missing_files: any[]}} v The version of the report.
 * @returns {string} The line.
 */
export function versionRow(v) {
  const parts = [];
  if (v.not_in_project.length) parts.push(tn('integrity.version_not_in_project', v.not_in_project.length));
  if (v.missing_files.length) parts.push(tn('integrity.version_missing_files', v.missing_files.length));
  return `${t('integrity.version', { n: v.version })}: ${parts.join(' · ')}`;
}

/**
 * The report drawn: a "nothing to fix" line, or one list per kind of problem.
 * @param {any} report The report of the integrity API.
 * @returns {Array<HTMLElement|null>} The nodes (null where a kind has no problem).
 */
export function reportNodes(report) {
  const thumbs = report.orphan_thumbnails
    ? el('p', { class: 'muted' }, tn('integrity.orphan_thumbnails', report.orphan_thumbnails))
    : null;
  if (report.ok) {
    return [el('p', { class: 'integrity-ok' }, icon('check', 18), tn('integrity.ok', report.images)), thumbs];
  }
  return [
    el('p', { class: 'integrity-bad' }, icon('warning', 18), tn('integrity.checked', report.images)),
    report.missing_files.length
      ? problemList(tn('integrity.missing_files', report.missing_files.length), report.missing_files.map((m) => m.name))
      : null,
    report.versions.length
      ? problemList(tn('integrity.versions', report.versions.length), report.versions.map(versionRow))
      : null,
    report.orphan_annotations.length
      ? problemList(tn('integrity.orphan_annotations', report.orphan_annotations.length), report.orphan_annotations)
      : null,
    (report.point_count_mismatch || []).length
      ? problemList(tn('integrity.point_count_mismatch', report.point_count_mismatch.length), report.point_count_mismatch)
      : null,
    (report.orphan_files || []).length
      ? problemList(tn('integrity.orphan_files', report.orphan_files.length), report.orphan_files)
      : null,
    (report.tasks_missing_images || []).length
      ? problemList(tn('integrity.tasks_missing_images', report.tasks_missing_images.length), report.tasks_missing_images.map(taskRow))
      : null,
    thumbs,
  ];
}

/**
 * One line per task that lists images the project does not have.
 * @param {{name: string, missing: number}} task The task of the report.
 * @returns {string} The line.
 */
function taskRow(task) {
  return `${task.name}: ${tn('integrity.task_missing', task.missing)}`;
}

/**
 * The text of the second confirmation when dataset versions use the images without file (the 409
 * `missing_used_by_versions`, same rule as deleting a task, #875).
 * @param {any} params The parameters of the error (`images`, `versions`, `runs`, `models`).
 * @returns {string} The text.
 */
export function versionsText(params) {
  const p = params || {};
  return [
    tn('integrity.remove_versions_text', p.images || 0, errorParams({ versions: p.versions || [] })),
    p.runs && p.runs.length ? tn('tasks.delete_versions_runs', p.runs.length, errorParams({ runs: p.runs })) : null,
    p.models && p.models.length ? tn('tasks.delete_versions_models', p.models.length, errorParams({ models: p.models })) : null,
  ].filter(Boolean).join(' ');
}

/**
 * The state of the integrity card, shared by its helpers.
 * @typedef {object} IntegrityCheck
 * @property {*} ctx The context of the project page.
 * @property {(job: object) => *} jobStarted Follows a job that was started.
 * @property {(kind: string) => boolean} kindActive Whether a job of this kind runs.
 * @property {number|string} projectId The project.
 * @property {Function} onRemoved Called after images were removed (with the answer of the server).
 * @property {string} base The address of the integrity API of the project.
 * @property {HTMLElement} result The report.
 * @property {HTMLButtonElement} button Check.
 * @property {HTMLButtonElement} thumbsBtn Rebuild the thumbnails.
 * @property {HTMLElement} last The date of the last check.
 * @property {boolean} rebuilding Whether the thumbnails job ran at the last redraw of the activity strip.
 */

/**
 * The integrity card of a project: help text, "Check now", the two repairs, the date of the last check and its report.
 * `run()` checks; nothing is read until it is called.
 * @param {object} page The project page (`projectId`, `ctx`, `jobStarted`, `kindActive`).
 * @param {function} [onRemoved] Called after images were removed (the gallery and counts redraw).
 * @returns {{node: HTMLElement, run: function(): Promise<void>}} The card and the way to check now.
 */
export function integrityCard(page, onRemoved = () => {}) {
  /** @type {IntegrityCheck} */
  const check = {
    ctx: page.ctx,
    jobStarted: page.jobStarted,
    kindActive: page.kindActive,
    projectId: page.projectId,
    onRemoved,
    base: `/projects/${page.projectId}/integrity`,
    result: el('div', { class: 'integrity-result', 'aria-live': 'polite' }),
    button: el('button', { type: 'button', class: 'btn primary', onclick: () => run(check) }, icon('refresh', 16), t('integrity.check')),
    thumbsBtn: el('button', { type: 'button', class: 'btn', onclick: () => rebuildThumbnails(check) }, t('integrity.thumbs')),
    last: el('p', { class: 'muted integrity-last' }, t('integrity.never')),
    rebuilding: false,
  };
  /* the thumbnails job: its button waits while it runs, and the report is read again when it ends */
  check.ctx.watchers.push(() => {
    const active = check.kindActive('rebuild_thumbnails');
    check.thumbsBtn.disabled = active;
    if (check.rebuilding && !active) run(check);
    check.rebuilding = active;
  });
  const node = el('div', { class: 'integrity' },
    el('p', { class: 'muted' }, t(can(page.ctx.project, 'keypoint_schema') ? 'integrity.help_pose' : 'integrity.help')),   // the pose check is said only where it applies
    el('p', { class: 'integrity-actions' }, check.button, check.thumbsBtn),
    check.last,
    check.result);
  return { node, run: () => run(check) };
}

/**
 * "Remove records without file", shown only when the report has some.
 * @param {IntegrityCheck} check The state of the card.
 * @param {number} count How many images lack their file.
 * @returns {HTMLButtonElement} The button.
 */
function removeButton(check, count) {
  return el('button', { type: 'button', class: 'btn danger', onclick: () => removeMissing(check, count) }, icon('trash', 16), t('integrity.remove'));
}
/**
 * "Remove the stray files", shown only when the report has files no image points to.
 * @param {IntegrityCheck} check The state of the card.
 * @param {number} count How many files have no record.
 * @returns {HTMLButtonElement} The button.
 */
function strayButton(check, count) {
  return el('button', { type: 'button', class: 'btn danger', onclick: () => removeStray(check, count) }, icon('trash', 16), t('integrity.stray'));
}
/**
 * Checks the project and draws the report under the date of the check.
 * @param {IntegrityCheck} check The state of the card.
 * @returns {Promise<void>} Resolves when the report is drawn.
 */
async function run(check) {
  check.button.disabled = true;
  check.last.hidden = true;   // "Not checked yet" and "Checking…" must not stand together
  fill(check.result, el('p', { class: 'muted' }, t('integrity.checking')));
  try {
    const report = await api('GET', check.base);
    check.last.textContent = t('integrity.last', { date: fmtDateTime(new Date().toISOString()) });
    fill(check.result, ...reportNodes(report),
      report.missing_files.length ? el('p', null, removeButton(check, report.missing_files.length)) : null,
      (report.orphan_files || []).length ? el('p', null, strayButton(check, report.orphan_files.length)) : null);
  } catch (err) {
    fill(check.result);
    toastError(err);
  } finally {
    check.button.disabled = false;
    check.last.hidden = false;
  }
}
/**
 * Removes the images without file after a confirmation (and a second one when dataset versions use them), then checks again.
 * @param {IntegrityCheck} check The state of the card.
 * @param {number} count How many images lack their file.
 * @returns {Promise<void>} Resolves when done.
 */
async function removeMissing(check, count) {
  const send = (extra) => api('POST', `${check.base}/remove-missing`, { json: { confirm: true, ...extra } });
  /** @type {any} */
  let r = null;
  try {
    const ok = await confirmDialog({
      title: t('integrity.remove_title'), text: tn('integrity.remove_text', count), confirmLabel: t('integrity.remove'),
      work: async () => { r = await send({}); },
    }).catch(async (err) => {
      if (err.code !== 'missing_used_by_versions') throw err;
      return confirmDialog({
        title: t('integrity.remove_versions_title'), text: versionsText(err.params), confirmLabel: t('integrity.remove_versions_confirm'),
        work: async () => { r = await send({ delete_versions: true }); },
      });
    });
    if (!ok) return;
    check.onRemoved(r);
    await run(check);
    toast(tn('integrity.removed', Number(r && r.deleted) || 0), 'success', 5000);
  } catch (err) {
    toastError(err);
    await run(check);
  }
}
/**
 * Removes the files no image points to after a confirmation, then checks again.
 * @param {IntegrityCheck} check The state of the card.
 * @param {number} count How many files have no record.
 * @returns {Promise<void>} Resolves when done.
 */
async function removeStray(check, count) {
  /** @type {any} */
  let r = null;
  try {
    const ok = await confirmDialog({
      title: t('integrity.stray_title'), text: tn('integrity.stray_text', count), confirmLabel: t('integrity.stray'),
      work: async () => { r = await api('POST', `${check.base}/remove-orphan-files`, { json: { confirm: true } }); },
    });
    if (!ok) return;
    await run(check);
    toast(tn('integrity.stray_removed', Number(r && r.removed) || 0, { size: fmtBytes(Number(r && r.bytes) || 0) }), 'success', 5000);
    if (r && r.left) toast(tn('integrity.stray_left', r.left), 'warning', 8000);
  } catch (err) {
    toastError(err);
    await run(check);
  }
}
/**
 * Rebuilds the thumbnails after a confirmation (a job the activity strip follows).
 * @param {IntegrityCheck} check The state of the card.
 * @returns {Promise<void>} Resolves when the job was started or the person declined.
 */
async function rebuildThumbnails(check) {
  const ok = await confirmDialog({ title: t('integrity.thumbs_title'), text: t('integrity.thumbs_text'), confirmLabel: t('integrity.thumbs'), danger: false });
  if (!ok) return;
  try {
    await check.jobStarted(await api('POST', `${check.base}/thumbnails`));
    toast(t('integrity.thumbs_started'), 'info', 3000);
  } catch (err) {
    toastError(err);
  }
}

/**
 * The Integrity section of the project settings: its own heading over the card of the check.
 * @param {object} page The project page.
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @returns {{node: HTMLElement, run: function(): Promise<void>}} The section; `run` checks now (the address of the section does it).
 */
export function integritySection(page, id) {
  const card = integrityCard(page, async () => {
    await page.refreshProject();
    Object.values(page.ctx.panels).forEach((panel) => { if (panel.mounted && panel.refresh && panel !== page.ctx.panels.settings) panel.refresh(); });
  });
  const node = el('section', { class: 'settings-section ps-section', id, 'aria-labelledby': `${id}-title` },
    el('h2', { id: `${id}-title` }, t('integrity.title')), card.node);
  return { node, run: card.run };
}
