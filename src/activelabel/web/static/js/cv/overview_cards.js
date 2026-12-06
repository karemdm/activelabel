/* The cards of the overview (#861) drawn from GET /projects/{id}/summary: the health of the data (annotated
 * images, coverage, objects, the rarest class and the objects per class in the colours of the classes) and the
 * open problems of the curation by kind. Each card leads to its step and says it briefly when it has nothing. */
import { barList, SHOWN } from './distributions.js';
import { issueName, ISSUES } from './names.js';
import { classColour } from './viewer_labels.js';
import { el, icon } from '../shell/dom.js';
import { nf1, num, t, tn } from '../shell/i18n.js';
import { emptyState, statusBadge } from '../shell/widgets.js';

const percent = (part, whole) => (whole > 0 ? `${nf1.format((part / whole) * 100)}%` : '—');

/**
 * The head of a card: its title with an optional badge under it, and the link to its step (none in a project
 * without images, whose one way on is the "Add images" of the overview).
 * @param {string} title The title.
 * @param {HTMLElement|null} badge A badge beside the title, or null.
 * @param {{label: string, step: string}|null} link What the link says and the step it opens, or null.
 * @param {(step: string) => void} showTab Opens a step.
 * @returns {HTMLElement} The head.
 */
function cardHead(title, badge, link, showTab) {
  return el('div', { class: 'ov-card-h' },
    el('div', { class: 'ov-card-t' }, el('h3', null, title), badge),
    link ? el('button', { type: 'button', class: 'btn small', 'data-step': link.step, onclick: () => showTab(link.step) },
      link.label, icon('chevron', 14)) : null);
}

/** One number of the health card: what it is, the number and the line under it. */
function stat(label, value, note) {
  return el('div', { class: 'ov-stat' },
    el('span', { class: 'ov-stat-l' }, label),
    el('span', { class: 'ov-stat-v' }, value),
    note ? el('span', { class: 'ov-stat-d' }, note) : null);
}

/**
 * The numbers of the health card: annotated images, coverage, objects (classes in a classification project) and
 * the rarest class; a regression project, without classes, has only the first two. Images marked as having no
 * objects count as annotated, as in the Annotations step (`counts.empty` of the project).
 * @param {object} s The answer of /summary.
 * @param {object} project The project.
 * @returns {HTMLElement[]} The numbers.
 */
export function healthStats(s, project) {
  const active = (s.totals && s.totals.active) || 0;
  const empty = (project.counts && project.counts.empty) || 0;
  const done = Math.min(active, (s.annotated || 0) + empty);
  const out = [
    stat(t('ovc.annotated'), num(s.annotated), empty ? tn('status.empty', empty) : null),
    stat(t('ovc.coverage'), percent(done, active), tn('ovc.without', active - done)),
  ];
  const classes = s.classes || [];
  if (project.task === 'regression' || !classes.length) return out;
  const objects = classes.reduce((sum, c) => sum + (c.objects || 0), 0);
  if (project.task === 'classification') out.push(stat(t('ovc.classes'), num(classes.length), tn('ovc.with_images', classes.filter((c) => c.images).length)));
  else out.push(stat(t('ovc.objects'), num(objects), s.annotated ? t('ovc.per_image', { n: nf1.format(objects / s.annotated) }) : null));
  if (classes.length > 1) {
    const unit = project.task === 'classification' ? 'images' : 'objects';
    const rarest = classes.reduce((low, c) => ((c[unit] || 0) < (low[unit] || 0) ? c : low));
    const total = classes.reduce((sum, c) => sum + (c[unit] || 0), 0);
    out.push(stat(t('ovc.rarest'), el('span', { class: 'ov-stat-name', title: rarest.name }, rarest.name),`${tn(`ovc.${unit}`, rarest[unit] || 0)} · ${percent(rarest[unit] || 0, total)}`));
  }
  return out;
}

/**
 * The bars of the classes (objects, or images in a classification project), each in the colour of its class,
 * the first SHOWN of them and a line with how many more there are.
 * @param {object} s The answer of /summary.
 * @param {object} project The project.
 * @returns {HTMLElement|null} The figure, or null without classes.
 */
export function classBars(s, project) {
  const classes = s.classes || [];
  if (project.task === 'regression' || !classes.length) return null;
  const unit = project.task === 'classification' ? 'images' : 'objects';
  const rows = classes.slice(0, SHOWN).map((c) => ({ label: c.name, value: c[unit] || 0, colour: classColour(project.classes, c.name) }));
  const more = classes.length - rows.length;
  return el('figure', { class: 'ov-bars' },
    el('figcaption', null, el('strong', null, t(`ovc.by_class_${unit}`))),
    barList(rows),
    more > 0 ? el('p', { class: 'muted ov-more' }, tn('ovc.more_classes', more)) : null);
}

/**
 * The health card of the data.
 * @param {object|null} s The answer of /summary, or null while it is not read.
 * @param {object} project The project.
 * @param {(step: string) => void} showTab Opens a step.
 * @returns {HTMLElement} The card.
 */
export function healthCard(s, project, showTab) {
  const images = ((project.counts || {}).active || 0) > 0;
  const head = cardHead(t('ovc.health'), null, images ? { label: t('ovc.open_images'), step: 'images' } : null, showTab);
  if (!s) return el('section', { class: 'card ov-card ov-health', 'aria-busy': 'true' }, head, el('p', { class: 'muted' }, t('common.loading')));
  const active = (s.totals && s.totals.active) || 0;
  if (!active) return el('section', { class: 'card ov-card ov-health' }, head, emptyState('images', { text: t('ovc.health_none'), compact: true }));
  return el('section', { class: 'card ov-card ov-health' }, head,
    el('div', { class: 'ov-stats' }, ...healthStats(s, project)),
    classBars(s, project));
}

/**
 * The curation card: the images with each kind of problem (only the kinds that have any), or a short line while
 * the images are not analysed or have no problem.
 * @param {object|null} s The answer of /summary, or null while it is not read.
 * @param {object} counts The counts of the project (active, analyzed, with_issues).
 * @param {(step: string) => void} showTab Opens a step.
 * @returns {HTMLElement} The card.
 */
export function curationCard(s, counts, showTab) {
  const open = counts.analyzed > 0 ? counts.with_issues || 0 : null;
  const badge = open ? statusBadge('warn', tn('status.issues', open)) : open === 0 ? statusBadge('ok', t('ovc.no_issues')) : null;
  const head = cardHead(t('step.curation'), badge, counts.active > 0 ? { label: t('ovc.review'), step: 'curation' } : null, showTab);
  const card = (...body) => el('section', { class: 'card ov-card ov-curation' }, head, ...body);
  if (!s) return card(el('p', { class: 'muted' }, t('common.loading')));
  if (!(s.totals && s.totals.measured)) return card(emptyState('search', { text: t('ovc.curation_none'), compact: true }));
  const kinds = ISSUES.filter((issue) => (s.issues || {})[issue] > 0);
  if (!kinds.length) return card(emptyState('check', { text: t('ovc.curation_clean'), compact: true }));
  return card(el('ul', { class: 'ov-list' }, ...kinds.map((issue) =>
    el('li', null, el('span', null, issueName(issue)), el('span', { class: 'ov-n' }, num(s.issues[issue]))))));
}
