// @ts-check
/* The integrity check of a project (#847), the Integrity section of its settings (#1392): images whose file is
 * gone, dataset versions with images that left the project or lost their file, and annotations of ids the project
 * does not have. The check only reads (the report is the one GET /api/projects/<id>/integrity returns, so a
 * diagnostic package can carry the same data); two repairs, each after a confirmation, remove the images without
 * file and rebuild the thumbnails. */
import { api, errorParams } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fmtDateTime, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** Most rows a list of the report shows (the count in its title is always the full one). */
export const MAX_ROWS = 200;

/** A collapsible list: the title with the count, then at most MAX_ROWS rows and a "more" line. */
export function problemList(title, rows) {
  const shown = rows.slice(0, MAX_ROWS).map((row) => el('li', null, row));
  if (rows.length > MAX_ROWS) shown.push(el('li', { class: 'muted' }, t('integrity.more', { n: rows.length - MAX_ROWS })));
  return el('details', { class: 'expand integrity-list' }, el('summary', null, title), el('ul', { class: 'plain scroll-box' }, ...shown));
}

/** One line per dataset version with problems: images out of the project and images without file. */
export function versionRow(v) {
  const parts = [];
  if (v.not_in_project.length) parts.push(tn('integrity.version_not_in_project', v.not_in_project.length));
  if (v.missing_files.length) parts.push(tn('integrity.version_missing_files', v.missing_files.length));
  return `${t('integrity.version', { n: v.version })}: ${parts.join(' · ')}`;
}

/** The report drawn: a "nothing to fix" line, or one list per kind of problem. */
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
    thumbs,
  ];
}

/** The text of the second confirmation when dataset versions use the images without file (the 409
 *  `missing_used_by_versions`, same rule as deleting a task, #875). */
export function versionsText(params) {
  const p = params || {};
  return [
    tn('integrity.remove_versions_text', p.images || 0, errorParams({ versions: p.versions || [] })),
    p.runs && p.runs.length ? t('tasks.delete_versions_runs', errorParams({ runs: p.runs })) : null,
    p.models && p.models.length ? t('tasks.delete_versions_models', errorParams({ models: p.models })) : null,
  ].filter(Boolean).join(' ');
}

/**
 * The integrity card of a project: help text, "Check now", the two repairs, the date of the last check and its report.
 * `run()` checks; nothing is read until it is called.
 * @param {object} page The project page (`projectId`, `ctx`, `jobStarted`, `kindActive`).
 * @param {function} [onRemoved] Called after images were removed (the gallery and counts redraw).
 * @returns {{node: HTMLElement, run: function(): Promise<void>}} The card and the way to check now.
 */
export function integrityCard(page, onRemoved = () => {}) {
  const fm = { page, onRemoved };
  fm.runFn = () => run(fm);

  integrityCardStage1(fm);
  return { node: fm.node, run: fm.runFn };
}

function integrityCardStage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.jobStarted = fm.page.jobStarted;
  fm.kindActive = fm.page.kindActive;
  fm.projectId = fm.page.projectId;
  fm.base = `/projects/${fm.projectId}/integrity`;
  fm.result = el('div', { class: 'integrity-result', 'aria-live': 'polite' });
  fm.button = el('button', { type: 'button', class: 'btn primary', onclick: () => run(fm) }, icon('refresh', 16), t('integrity.check'));
  fm.thumbsBtn = el('button', { type: 'button', class: 'btn', onclick: () => rebuildThumbnails(fm) }, t('integrity.thumbs'));
  fm.last = el('p', { class: 'muted integrity-last' }, t('integrity.never'));
  fm.rebuilding = false;
  /* the thumbnails job: its button waits while it runs, and the report is read again when it ends */
  fm.ctx.watchers.push(() => {
    const active = fm.kindActive('rebuild_thumbnails');
    fm.thumbsBtn.disabled = active;
    if (fm.rebuilding && !active) run(fm);
    fm.rebuilding = active;
  });
  fm.node = el('div', { class: 'integrity' },
    el('p', { class: 'muted' }, t('integrity.help')),
    el('p', { class: 'integrity-actions' }, fm.button, fm.thumbsBtn),
    fm.last,
    fm.result);
}

/** "Remove records without file", shown only when the report has some. */
function removeButton(fm, count) {
  return el('button', { type: 'button', class: 'btn danger', onclick: () => removeMissing(fm, count) }, icon('trash', 16), t('integrity.remove'));
}
/** Checks the project and draws the report under the date of the check. */
async function run(fm) {
  fm.button.disabled = true;
  fill(fm.result, el('p', { class: 'muted' }, t('integrity.checking')));
  try {
    const report = await api('GET', fm.base);
    fm.last.textContent = t('integrity.last', { date: fmtDateTime(new Date().toISOString()) });
    fill(fm.result, ...reportNodes(report),
      report.missing_files.length ? el('p', null, removeButton(fm, report.missing_files.length)) : null);
  } catch (err) {
    fill(fm.result);
    toastError(err);
  } finally {
    fm.button.disabled = false;
  }
}
async function removeMissing(fm, count) {
  const ok = await confirmDialog({ title: t('integrity.remove_title'), text: tn('integrity.remove_text', count), confirmLabel: t('integrity.remove') });
  if (!ok) return;
  const send = (extra) => api('POST', `${fm.base}/remove-missing`, { json: { confirm: true, ...extra } });
  try {
    let r;
    try {
      r = await send({});
    } catch (err) {
      if (err.code !== 'missing_used_by_versions') throw err;
      const again = await confirmDialog({ title: t('integrity.remove_versions_title'), text: versionsText(err.params), confirmLabel: t('integrity.remove_versions_confirm') });
      if (!again) return;
      r = await send({ delete_versions: true });
    }
    toast(tn('integrity.removed', Number(r && r.deleted) || 0), 'success', 5000);
    fm.onRemoved(r);
  } catch (err) {
    toastError(err);
  }
  await run(fm);
}
async function rebuildThumbnails(fm) {
  const ok = await confirmDialog({ title: t('integrity.thumbs_title'), text: t('integrity.thumbs_text'), confirmLabel: t('integrity.thumbs'), danger: false });
  if (!ok) return;
  try {
    await fm.jobStarted(await api('POST', `${fm.base}/thumbnails`));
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
