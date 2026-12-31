// @ts-check
/* The cards of the overview (#861). From GET /projects/{id}/summary: the health of the data (annotated images,
 * coverage, objects, the rarest class and the objects per class in the colors of the classes) and the open
 * problems of the curation by kind. From the lists the steps already read (ctx.versions, ctx.models): the newest
 * versions of the dataset with their split, and the models with the current one first; from ctx.runs and
 * ctx.jobs: the training going on (or the last one) with a mini curve of its validation metric, and the newest
 * jobs of the project. Each card leads to its step; the overview draws only the cards that have data. */
import { barList, SHOWN } from '../datasets/distributions.js';
import { histBars } from '../datasets/target_stats.js';
import { FOLD_COLOURS, INFORMATIVE, issueName, ISSUES, partName } from '../common/names.js';
import { LOWER_IS_BETTER } from '../common/model_quality.js';
import { isOwn } from '../models/own_model.js';
import { phaseText } from '../training/run_format.js';
import { classColour } from '../common/class_colors.js';
import { CLASS_GOAL, classesUnderGoal } from '../annotations/class_bars.js';
import { el, icon, svgEl } from '../../shell/dom.js';
import { explained } from '../../shell/explained.js';
import { fmtMetric, nf1, num, t, tn, tr } from '../../shell/i18n.js';
import { isActiveJob } from '../../shell/poll.js';
import { emptyState, statusBadge } from '../../shell/widgets.js';
import { can } from '../../shell/capabilities.js';

export const CARD_ROWS = 3;   // the newest versions and the models a card lists; the step has them all
/**
 * A part of a whole as a percent with one decimal, a dash for an empty whole.
 * @param {number} part The part.
 * @param {number} whole The whole.
 * @returns {string} The text.
 */
const percent = (part, whole) => (whole > 0 ? `${nf1.format((part / whole) * 100)}%` : '—');

/**
 * Moves the focus to the title of the step just opened, so a keyboard or a screen reader goes on from there (#3651).
 * @returns {void}
 */
function focusStepTitle() {
  const title = /** @type {HTMLElement|null} */ (document.querySelector('.step-title-row h1'));
  if (!title) return;
  title.tabIndex = -1;
  title.focus();
}

/**
 * Follows a link to a step: a plain click opens the step in place and focuses its title; Ctrl, Shift, the middle
 * button and the other modifiers are left to the browser (a new tab or window at the step's address).
 * @param {MouseEvent} e The click.
 * @param {string} step The step.
 * @param {(step: string) => void} showTab Opens a step.
 * @returns {void}
 */
export function followStepLink(e, step, showTab) {
  if (e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  showTab(step);
  focusStepTitle();
}

/**
 * A link to a step of the project, with the step's address, as the Continuous Learning leads from its overview (#3651).
 * @param {string} step The step.
 * @param {string|null} cls Its class, or null for a plain link.
 * @param {(step: string) => void} showTab Opens a step.
 * @param {...(Node|string|null)} children What it says.
 * @returns {HTMLAnchorElement} The link.
 */
export function stepLink(step, cls, showTab, ...children) {
  return /** @type {HTMLAnchorElement} */ (el('a', { class: cls, href: `#${step}`, 'data-step': step, onclick: (/** @type {MouseEvent} */ e) => followStepLink(e, step, showTab) }, ...children));
}

/**
 * The line under a card that lists only the newest rows: "See all 4", leading to the step. Nothing when all are shown.
 * @param {number} total How many there are.
 * @param {string} step The step that lists them all.
 * @param {(step: string) => void} showTab Opens a step.
 * @returns {HTMLElement|null} The line, or null when the card shows every one.
 */
function seeAll(total, step, showTab) {
  if (total <= CARD_ROWS) return null;
  return el('p', { class: 'muted ov-more' },
    stepLink(step, null, showTab, t('ovc.see_all', { n: num(total) })));
}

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
    el('div', { class: 'ov-card-t' }, el('h2', null, title), badge),
    link ? stepLink(link.step, 'btn small', showTab, link.label, icon('chevron', 14)) : null);
}

/**
 * One number of the health card: what it is, the number and the line under it.
 * @param {string} label What the number is.
 * @param {string} value The number, as shown.
 * @param {string|null} note The line under it, or null for none.
 * @returns {HTMLElement} The stat.
 */
function stat(label, value, note) {
  return el('div', { class: 'ov-stat' },
    el('span', { class: 'ov-stat-l' }, label),
    el('span', { class: 'ov-stat-v' }, value),
    note ? el('span', { class: 'ov-stat-d' }, note) : null);
}

/**
 * The numbers of the health card: the coverage (what is left to annotate and the suggestions to review under it),
 * objects (classes in a classification project) and the rarest class; a regression project, without classes, has
 * only the coverage (its targets are drawn by :func:`targetValues`). How many images are annotated is in the summary beside the title, so it is not repeated here.
 * Images marked as having no objects count as annotated (`counts.annotated` of the project includes them) and are
 * named apart (`counts.empty`); the images in progress in the annotator are neither annotated nor not annotated (`counts.in_progress`).
 * When several classes share the lowest count, the first is named with "+N" and the title lists them all.
 * @param {object} s The answer of /summary.
 * @param {object} project The project.
 * @returns {HTMLElement[]} The numbers.
 */
export function healthStats(s, project) {
  const active = (s.totals && s.totals.active) || 0;
  const empty = (project.counts && project.counts.empty) || 0;
  const done = Math.min(active, (project.counts && project.counts.annotated) || 0);
  const toReview = Math.min(active - done, s.preannotated || 0);   // suggestions are counted apart, never twice (#1806): the gallery facets add up to the images
  const drawing = Math.min(active - done - toReview, (project.counts && project.counts.in_progress) || 0);   // a third state, apart from both (#3671)
  const out = [
    stat(t('ovc.coverage'), percent(done, active), [tn('ovc.without', active - done - toReview - drawing), drawing ? tn('ovc.in_progress', drawing) : '', empty ? tn('ovc.empty', empty) : '', toReview ? tn('ovc.to_review', toReview) : ''].filter(Boolean).join(' · ')),
  ];
  const classes = s.classes || [];
  if (can(project, 'numeric_targets') || !classes.length) return out;
  const objects = classes.reduce((sum, c) => sum + (c.objects || 0), 0);
  if (can(project, 'single_class')) out.push(stat(t('ovc.classes'), num(classes.length), tn('ovc.with_images', classes.filter((c) => c.images).length)));
  else out.push(stat(t('ovc.objects'), num(objects), done ? t('ovc.per_image', { n: nf1.format(objects / done) }) : null));
  const unit = can(project, 'single_class') ? 'images' : 'objects';
  const used = classes.filter((c) => (c[unit] || 0) > 0);   // a class nobody uses is not the rarest: it is unused (#2159)
  if (used.length > 1) {
    const rarest = used.reduce((low, c) => (c[unit] < low[unit] ? c : low));
    const tied = used.filter((c) => c[unit] === rarest[unit]);
    const total = used.reduce((sum, c) => sum + c[unit], 0);
    const name = tied.length > 1 ? `${rarest.name} +${num(tied.length - 1)}` : rarest.name;
    const note = `${tn(`ovc.${unit}`, rarest[unit])} · ${percent(rarest[unit], total)}${tied.length > 1 ? ` ${t('ovc.each')}` : ''}`;
    if (tied.length === used.length) {   // every class has the same count: none is the rarest (#3592)
      out.push(stat(t('ovc.balanced_title'), t('ovc.balanced'), `${tn(`ovc.${unit}`, rarest[unit])} ${t('ovc.each')}`));
      return out;
    }
    out.push(stat(tied.length > 1 ? t('ovc.rarest_tied') : t('ovc.rarest'), explained(el('span', { class: 'ov-stat-name', translate: 'no' }, name), tied.map((c) => c.name).join(', ')), note));
  }
  return out;
}

/**
 * The line "N classes without objects" under the bars, a link to Curation when the overview can open it.
 * @param {number} n How many classes have no object (no image in a classification project).
 * @param {string} unit `images` or `objects`.
 * @param {((step: string) => void)|null} showTab Opens a step, or null.
 * @returns {HTMLElement|null} The line, or null when every class is used.
 */
function unusedLine(n, unit, showTab) {
  if (!n) return null;
  const text = unit === 'images' ? tn('ovc.unused_images', n) : tn('ovc.unused_objects', n);
  return el('p', { class: 'muted ov-more ov-unused' },
    showTab ? stepLink('curation', null, showTab, text) : text);
}

/**
 * The line of the classes with fewer images than the goal, as Annotate says it (#4065), with the link that shows
 * their images.
 * @param {object[]} classes The classes of /summary, each with its `images`.
 * @param {((names: string[]) => void)|null} showClasses Opens Images with only those classes, or null.
 * @returns {HTMLElement|null} The line, or null when every class reached the goal.
 */
export function goalLine(classes, showClasses) {
  const images = Object.fromEntries(classes.map((c) => [c.name, c.images || 0]));
  const under = classesUnderGoal(classes.map((c) => c.name), images);
  if (!under.length) return null;
  const text = tn('ann.goal_under', under.length, { goal: CLASS_GOAL });
  return el('p', { class: 'muted ov-more ov-goal' }, text, showClasses ? ' ' : null,
    showClasses ? el('button', { type: 'button', class: 'link-btn', 'data-act': 'goal-show', onclick: () => showClasses(under) }, t('ann.goal_show')) : null);
}

/**
 * The bars of the classes (objects, or images in a classification project), each in the color of its class,
 * the first SHOWN of the classes in use and a line with how many more there are; the classes with no object are
 * only counted in the line under the bars.
 * @param {object} s The answer of /summary.
 * @param {object} project The project.
 * @param {((step: string) => void)|null} [showTab] Opens a step: the line of the classes with no objects leads to Curation.
 * @param {((names: string[]) => void)|null} [showClasses] Opens Images with only some classes: the goal line's link.
 * @returns {HTMLElement|null} The figure, or null without classes.
 */
export function classBars(s, project, showTab = null, showClasses = null) {
  const classes = s.classes || [];
  if (can(project, 'numeric_targets') || !classes.length) return null;
  const unit = can(project, 'single_class') ? 'images' : 'objects';
  const used = classes.filter((c) => (c[unit] || 0) > 0);
  const rows = used.slice(0, SHOWN).map((c) => ({ label: c.name, user: true, value: c[unit], colour: classColour(project, c.name).color }));
  const more = used.length - rows.length;
  return el('figure', { class: 'ov-bars' },
    el('figcaption', null, el('strong', null, t(`ovc.by_class_${unit}`))),
    barList(rows),
    more > 0 ? el('p', { class: 'muted ov-more' }, tn('ovc.more_classes', more)) : null,
    unusedLine(classes.length - used.length, unit, showTab),
    goalLine(classes, showClasses));
}

/**
 * The values of each target of a regression project, where the other types show the counts per class (#2964): the
 * minimum, maximum and mean, a small histogram and, when there are any, the images without a value.
 * @param {object} s The answer of /summary.
 * @param {object} project The project.
 * @returns {HTMLElement|null} The figure, or null when the project has no numeric targets or the summary has none.
 */
export function targetValues(s, project) {
  const targets = s.targets || [];
  if (!can(project, 'numeric_targets') || !targets.length) return null;
  return el('figure', { class: 'ov-bars ov-targets' },
    el('figcaption', null, el('strong', null, t('ovc.by_target'))),
    ...targets.map((x) => el('div', { class: 'ov-target' },
      el('span', { class: 'ov-target-name', translate: 'no' }, x.name),
      x.count
        ? el('span', { class: 'ov-target-figures' }, t('ovc.target_values', { min: num(x.min), max: num(x.max), mean: num(x.mean) }))
        : null,
      x.count ? histBars(x.hist, 'train', x.edges) : null,
      x.without ? el('span', { class: 'muted ov-target-gap' }, tn('ovc.target_without', x.without)) : null)));
}

/**
 * The health card of the data.
 * @param {object|null} s The answer of /summary, or null while it is not read.
 * @param {object} project The project.
 * @param {(step: string) => void} showTab Opens a step.
 * @param {((names: string[]) => void)|null} [showClasses] Opens Images with only some classes.
 * @returns {HTMLElement} The card.
 */
export function healthCard(s, project, showTab, showClasses = null) {
  const images = ((project.counts || {}).active || 0) > 0;
  const head = cardHead(t('ovc.health'), null, images ? { label: t('ovc.open_images'), step: 'images' } : null, showTab);
  if (!s) return el('section', { class: 'card ov-card ov-health', 'aria-busy': 'true' }, head, el('p', { class: 'muted' }, t('common.loading')));
  const active = (s.totals && s.totals.active) || 0;
  if (!active) return el('section', { class: 'card ov-card ov-health' }, head, emptyState('images', { text: t('ovc.health_none'), compact: true }));
  return el('section', { class: 'card ov-card ov-health' }, head,
    el('div', { class: 'ov-stats' }, ...healthStats(s, project)),
    classBars(s, project, showTab, showClasses),
    targetValues(s, project));
}

/**
 * The curation card: the images with each kind of problem (only the kinds that have any), or a short line while
 * the images are not analyzed or have no problem.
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
  const present = ISSUES.filter((issue) => (s.issues || {})[issue] > 0);
  const kinds = present.filter((issue) => !INFORMATIVE.includes(issue));   // the same rule as the badge and the menu (#2159)
  const notes = present.filter((issue) => INFORMATIVE.includes(issue));
  const info = notes.length ? el('p', { class: 'muted ov-more ov-info' }, `${t('ovc.informative')}: ${notes.map((issue) => `${issueName(issue)} ${num(s.issues[issue])}`).join(', ')}`) : null;
  if (!kinds.length) return card(emptyState('check', { text: t('ovc.curation_clean'), compact: true }), info);
  return card(curationStats(s, counts), el('ul', { class: 'ov-list' }, ...kinds.map((issue) =>
    el('li', null, el('span', null, issueName(issue)), el('span', { class: 'ov-n' }, num(s.issues[issue]))))), info);
}

/**
 * The two numbers on top of the curation card, as the health card has its own: the images analyzed (with the excluded
 * ones noted) and the share of them without a problem.
 * @param {object} s The answer of /summary.
 * @param {object} counts The counts of the project (`with_issues`).
 * @returns {HTMLElement} The numbers.
 */
function curationStats(s, counts) {
  const measured = s.totals.measured || 0;
  const clean = Math.max(0, measured - (counts.with_issues || 0));
  return el('div', { class: 'ov-stats' },
    stat(t('ovc.analyzed'), num(measured), s.totals.excluded ? tn('ovc.excluded', s.totals.excluded) : null),
    stat(t('ovc.clean'), percent(clean, measured), tn('ovc.images', clean)));
}

/**
 * Where a part goes in the legend: train, validation, the folds in turn, then test.
 * @param {string} cls The color class of a part (`train`, `val`, `test` or `fold-N`).
 * @returns {number} Its place in the legend.
 */
const partOrder = (cls) => (cls === 'train' ? 0 : cls === 'val' ? 1 : cls === 'test' ? 99 : 2 + Number(cls.slice(5)));

/**
 * The parts of a version as the Data split step draws them: train, val and test, or the folds and test.
 * @param {object} v The version.
 * @returns {{cls: string, label: string, n: number}[]} The parts, with their color class and images.
 */
export function versionParts(v) {
  const sizes = v.sizes || {};
  const count = (x) => (Array.isArray(x) ? x.length : Number(x) || 0);
  const parts = Array.isArray(sizes.folds)
    ? sizes.folds.map((n, i) => ({ cls: `fold-${i % FOLD_COLOURS}`, label: t('ds.fold', { n: i + 1 }), n: count(n) }))
    : ['train', 'val'].filter((p) => sizes[p] != null).map((p) => ({ cls: p, label: partName(p), n: count(sizes[p]) }));
  if (sizes.test != null) parts.push({ cls: 'test', label: partName('test'), n: count(sizes.test) });
  return parts;
}

/**
 * The images a version left out (not annotated, without objects, to review, new since its base): the warnings of the
 * version that end in `_left_out` (#3651).
 * @param {any} v The version (`warnings`).
 * @returns {number} How many images.
 */
export const leftOutImages = (v) => (v.warnings || []).filter((w) => String(w.code).endsWith('_left_out')).reduce((sum, w) => sum + (Number(w.images) || 0), 0);

/**
 * One version: its number, its images (and those it left out, so the count is not read as the whole project) and its
 * split as a bar (the parts and their images in words for a reader).
 * @param {any} v The version (`version`, `sizes`, `warnings`).
 * @returns {HTMLElement} The row.
 */
function versionRow(v) {
  const parts = versionParts(v);
  const total = parts.reduce((sum, p) => sum + p.n, 0);
  const label = parts.map((p) => `${p.label} ${num(p.n)}`).join(', ');
  const out = leftOutImages(v);
  return el('li', null,
    el('span', { class: 'ov-key' }, `v${v.version}`),
    el('span', { class: 'ov-sub' }, tn('ovc.images', total), out ? ` · ${tn('ovc.left_out', out)}` : null),
    el('span', { class: 'ds-bar ov-split', role: 'img', 'aria-label': label },
      ...parts.filter((p) => p.n > 0).map((p) => el('span', { class: `ds-seg ds-${p.cls}`, style: `flex-grow:${p.n}`, title: `${p.label}: ${num(p.n)}` }))));
}

/**
 * The versions card: the newest CARD_ROWS versions with their split and, under them, what the colors are.
 * @param {object[]} versions The versions of the project (at least one).
 * @param {object} counts The counts of the project (active).
 * @param {(step: string) => void} showTab Opens a step.
 * @returns {HTMLElement} The card.
 */
export function versionsCard(versions, counts, showTab) {
  const head = cardHead(t('ovc.versions'), null, null, showTab);
  const card = (...body) => el('section', { class: 'card ov-card ov-versions' }, head, ...body);
  const shown = versions.slice().sort((a, b) => b.version - a.version).slice(0, CARD_ROWS);
  const kinds = [...new Map(shown.flatMap(versionParts).filter((p) => p.n > 0).map((p) => [p.cls, p])).values()]   // the colors drawn,
    .sort((a, b) => partOrder(a.cls) - partOrder(b.cls));   // in the order of a split, whichever version has them
  return card(
    el('ul', { class: 'ov-list ov-rows' }, ...shown.map(versionRow)),
    el('ul', { class: 'ds-legend ov-legend' }, ...kinds.map((p) => el('li', null, el('span', { class: `ds-dot ds-${p.cls}`, 'aria-hidden': 'true' }), p.label))),
    seeAll(versions.length, 'datasets', showTab));
}

/**
 * What made a model: trained here, public or sent (own), as in the Models step.
 * @param {any} m The model.
 * @returns {string} `own`, `public` or `trained`.
 */
const modelKind = (m) => (isOwn(m) ? 'own' : m.source === 'public' ? 'public' : 'trained');

/**
 * The validation value of a model on its own metric, or undefined without one.
 * @param {any} m The model (`results`, `metric`).
 * @returns {number|undefined} The value.
 */
const modelValue = (m) => ((m.results || {}).val || {})[m.metric];

/**
 * The order of the models card: the current model, then the best result on the validation part (the lowest for
 * a loss or an error), then the newest; a model with no value comes after those that have one.
 * @param {object} a A model.
 * @param {object} b Another.
 * @returns {number} Negative when `a` goes first.
 */
function modelOrder(a, b) {
  const [va, vb] = [modelValue(a), modelValue(b)];
  const [na, nb] = [typeof va === 'number', typeof vb === 'number'];
  const byValue = na && nb && va !== vb ? (LOWER_IS_BETTER.includes(a.metric) ? va - vb : vb - va) : Number(nb) - Number(na);
  return (Number(!!b.current) - Number(!!a.current)) || byValue || b.number - a.number;
}

/**
 * One model: its number, its kind, its name, "current" and its validation metric (named) when it has one.
 * @param {any} m The model.
 * @param {(id: string) => string} labelOf The catalog name of a model id, '' when unknown.
 * @returns {HTMLElement} The row.
 */
function modelRow(m, labelOf) {
  const kind = modelKind(m);
  const val = modelValue(m);
  const label = m.label || labelOf(m.model) || m.model || '';
  return el('li', null,
    el('span', { class: 'ov-key' }, `m${m.number}`),
    el('span', { class: `md-kind kind-${kind}` }, t(`md.${kind}_badge`)),
    el('span', { class: 'ov-sub ov-name' }, label),
    m.current ? statusBadge('ok', t('md.current')) : null,
    typeof val === 'number' ? el('span', { class: 'ov-n' }, `${tr(`tr.metric.${m.metric}`, String(m.metric))} ${fmtMetric(val)}`) : null);
}

/**
 * The models card: the current model first, then the best results, CARD_ROWS of them and a link to all.
 * @param {object[]} models The models of the project (at least one).
 * @param {object} counts The counts of the project (active).
 * @param {(step: string) => void} showTab Opens a step.
 * @param {(id: string) => string} [labelOf] The catalog name of a model id, '' when unknown (the same name as the Training step).
 * @returns {HTMLElement} The card.
 */
export function modelsCard(models, counts, showTab, labelOf = () => '') {
  const head = cardHead(t('step.models'), null, null, showTab);
  const card = (...body) => el('section', { class: 'card ov-card ov-models' }, head, ...body);
  const shown = models.slice().sort(modelOrder).slice(0, CARD_ROWS);
  return card(el('ul', { class: 'ov-list ov-rows' }, ...shown.map((m) => modelRow(m, labelOf))), seeAll(models.length, 'models', showTab));
}

const SPARK = { w: 160, h: 40, pad: 3 };   // the box of the mini curve, in its own units

/**
 * The run the training card shows: the one training or waiting, else the newest (the list is newest first).
 * @param {object[]|undefined} runs The runs of the project.
 * @returns {object|null} The run, or null without runs.
 */
export function shownRun(runs) {
  if (!runs || !runs.length) return null;
  return runs.find(isActiveJob) || runs[0];
}

/**
 * The metric of a run: the one its configuration chose, else the one of its results.
 * @param {any} r The run.
 * @returns {string} The metric, '' when it has none.
 */
const runMetric = (r) => r.metric || (r.results && r.results.metric) || '';

/**
 * The points of the mini curve: the validation metric of the run per epoch (its own key, else the first
 * validation value that is not the loss), only the finite ones.
 * @param {object[]|null} rows The metrics per epoch (GET /projects/{id}/runs/{n}).
 * @param {string} metric The metric of the run.
 * @returns {{key: string, points: number[][]}} The key read and its [epoch, value] points.
 */
export function curvePoints(rows, metric) {
  const list = Array.isArray(rows) ? rows : [];
  const key = list.some((x) => `val_${metric}` in x) ? `val_${metric}`
    : (Object.keys(list[list.length - 1] || {}).find((k) => k.startsWith('val_') && k !== 'val_loss') || '');
  const points = key ? list.map((x, i) => [x.epoch ?? i + 1, x[key]]).filter(([e, v]) => Number.isFinite(e) && Number.isFinite(v)) : [];
  return { key, points };
}

/**
 * A mini curve: a line through the points, scaled to its box, with the last point marked; null with fewer
 * than two points. It is a picture for the eye; its words are in `label`.
 * @param {number[][]} points The [x, y] points.
 * @param {string} label What the curve shows, for a screen reader.
 * @returns {SVGElement|null} The curve.
 */
export function sparkline(points, label) {
  if (!points || points.length < 2) return null;
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
  const X = (x) => SPARK.pad + ((x - x0) / ((x1 - x0) || 1)) * (SPARK.w - 2 * SPARK.pad);
  const Y = (y) => (y1 === y0 ? SPARK.h / 2 : SPARK.h - SPARK.pad - ((y - y0) / (y1 - y0)) * (SPARK.h - 2 * SPARK.pad));
  const svg = svgEl('svg', { class: 'ov-spark', viewBox: `0 0 ${SPARK.w} ${SPARK.h}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label });
  svg.append(svgEl('polyline', { points: points.map(([x, y]) => `${X(x).toFixed(1)},${Y(y).toFixed(1)}`).join(' ') }));
  const [lx, ly] = points[points.length - 1];   // a round cap of no length: a dot the stretched box keeps round
  svg.append(svgEl('path', { class: 'ov-spark-end', d: `M${X(lx).toFixed(1)} ${Y(ly).toFixed(1)}h0` }));
  return svg;
}

/**
 * The training card: the run going on (or the last one) with its state, its model, its best validation value
 * and a mini curve of that metric per epoch when it has two epochs or more.
 * @param {object[]} runs The newest runs of the project (at least one).
 * @param {object} counts The counts of the project (active).
 * @param {(step: string) => void} showTab Opens a step.
 * @param {object[]|null} [metrics] The metrics per epoch of the run shown, when read.
 * @param {string} [modelLabel] The name of its model in the catalog, when read (else its id).
 * @param {number} [total] How many runs the project has (the list may be one page of them).
 * @returns {HTMLElement} The card.
 */
export function trainingCard(runs, counts, showTab, metrics = null, modelLabel = '', total = runs.length) {
  const head = cardHead(t('step.training'), null, null, showTab);
  const card = (...body) => el('section', { class: 'card ov-card ov-training' }, head, ...body);
  const r = shownRun(runs);
  const metric = runMetric(r);
  const name = tr(`tr.metric.${metric}`, String(metric || '').replace(/_/g, ' '));
  const best = r.best && Number.isFinite(r.best.value) ? r.best.value : null;
  const { points } = curvePoints(metrics, metric);
  const curve = sparkline(points, tn('ovc.curve_label', points.length, { metric: name }));
  return card(
    el('ul', { class: 'ov-list ov-rows' }, el('li', null,
      el('span', { class: 'ov-key' }, t('tr.run_n', { n: r.number })),
      statusBadge(r.status, phaseText(r)),
      el('span', { class: 'ov-sub ov-name' }, modelLabel || r.model || ''),
      best != null ? el('span', { class: 'ov-n' }, `${name} ${fmtMetric(best)}`) : null)),
    curve ? el('figure', { class: 'ov-curve' }, curve,
      el('figcaption', { class: 'ov-sub' }, t('ovc.curve_caption', { metric: name }))) : null,
    total > 1 ? el('p', { class: 'muted ov-more' },
      stepLink('training', null, showTab, t('ovc.see_all', { n: num(total) }))) : null);
}

/**
 * The recent activity card: only the summary, how many jobs of the project are running, waiting, failed or done
 * (the list is the activity bar and its panel, not repeated here).
 * @param {object[]} jobs The jobs of the project (at least one).
 * @returns {HTMLElement} The card.
 */
export function activityCard(jobs) {
  const head = cardHead(t('ovc.activity'), null, null, () => {});
  const going = jobs.filter(isActiveJob).length;
  /** @type {[string, number][]} */
  const counts = [['going', going], ['failed', jobs.filter((j) => j.status === 'failed').length],
    ['done', jobs.filter((j) => j.status === 'done').length]];
  return el('section', { class: 'card ov-card ov-activity' }, head,
    el('div', { class: 'ov-stats' }, ...counts.filter(([, n]) => n > 0)
      .map(([k, n]) => stat(tr(`job.status.${k === 'going' ? 'running' : k}`, k), num(n), null))));
}
