/* The integrity check of a project (#847): images whose file is gone, dataset versions with images that left
 * the project or lost their file, and annotations of ids the project does not have. It only reads. The report
 * is the one GET /api/projects/<id>/integrity returns, so a diagnostic package can carry the same data. */
import { api } from '../shell/api.js';
import { el, fill, icon } from '../shell/dom.js';
import { t, tn } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';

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
    thumbs,
  ];
}

/** The integrity card of a project: help text, the "Check now" button and the last report. `run()` checks;
 *  `showOnce()` checks the first time the tab is shown and then returns that same check. */
export function integrityCard(projectId) {
  const result = el('div', { class: 'integrity-result', 'aria-live': 'polite' });
  const button = el('button', { type: 'button', class: 'btn primary', onclick: () => run() }, icon('refresh', 16), t('integrity.check'));
  let first = null;  // the check made when the tab is first shown

  async function run() {
    button.disabled = true;
    fill(result, el('p', { class: 'muted' }, t('integrity.checking')));
    try {
      fill(result, ...reportNodes(await api('GET', `/projects/${projectId}/integrity`)));
    } catch (err) {
      fill(result);
      toastError(err);
    } finally {
      button.disabled = false;
    }
  }

  const node = el('div', { class: 'integrity' },
    el('h3', { class: 'section-title' }, t('integrity.title')),
    el('p', { class: 'muted' }, t('integrity.help')),
    el('p', null, button),
    result);
  return { node, run, showOnce: () => { first = first || run(); return first; } };
}
