// @ts-check
/* The side filters of the gallery (#863): status, classes, the tags of the images (Apply tag…, #2520), object size and objects per image, each value with the
 * number of images the server counts for it (the facets of GET /images, #901), and the chips of the filters in use.
 * The groups combine with AND and the values inside a group with OR, as the server reads them. The parts of a dataset
 * version (train, validation, test or the folds) are one more group, when the project has a version; the clusters of
 * the similarity map another (one at a time, #1288), when the project has a map. */
import { ALL, NONE, drawnOf, scopeChoices, scopeCluster, scopeExists, scopeName, scopeQuery, scopeSwatch } from '../map/cluster_scope.js';
import { nameSearch } from './gallery_search.js';
import { classFacet, freshClassUi } from './class_facet.js';
import { groupColour } from '../map/map_canvas.js';
import { partName } from '../common/names.js';
import { classColour } from '../common/class_colors.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fullName } from '../../shell/explained.js';
import { num, t, tn } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { can } from '../../shell/capabilities.js';

/** The object sizes the server knows, smallest first (``AREA_BUCKETS``). */
export const SIZES = ['tiny', 'small', 'medium', 'large'];

/** The buckets of objects per image (``COUNT_BUCKETS``): one is picked at a time, as a range. */
const OBJECT_BUCKETS = [
  { key: '0', min: 0, max: 0 },
  { key: '1', min: 1, max: 1 },
  { key: '2-3', min: 2, max: 3 },
  { key: '4-10', min: 4, max: 10 },
  { key: '11+', min: 11, max: null },
];

/** The keys of the buckets of objects per image (what an address may name). */
export const OBJECT_KEYS = OBJECT_BUCKETS.map((b) => b.key);


/** The label of a status value. */
const STATUS_LABEL = { yes: 'gal.annotated', progress: 'gal.in_progress', no: 'gal.status_no', pre: 'gal.preannotated' };

/** The label of an object size. */
const SIZE_LABEL = { tiny: 'dist.area.tiny', small: 'dist.area.small', medium: 'dist.area.medium', large: 'dist.area.large' };

/** The label of a bucket of objects per image. */
const OBJECTS_LABEL = { 0: 'gal.objects_0', 1: 'gal.objects_1', '2-3': 'gal.objects_2_3', '4-10': 'gal.objects_4_10', '11+': 'gal.objects_11' };

/**
 * No filter in use.
 * @returns {{annotated: string[], issue: boolean, flagged: boolean, classes: string[], tags: string[], size: string[], objects: string|null, scope: string, name: string}}
 *   The filters (`scope`: the cluster of the map, see cluster_scope.js; `name`: part of a file name, #1396).
 */
export function noFilters() {
  return { annotated: [], issue: false, flagged: false, classes: [], tags: [], size: [], objects: null, scope: ALL, name: '' };
}

/**
 * What the filters add to the query of the grid: the status values checked (any of them; none keeps every image).
 * @param {ReturnType<typeof noFilters>} f The filters in use.
 * @returns {{annotated: string, issue: string, flagged: boolean, classes: string[], tags: string[], size: string[], objectsMin: number|null, objectsMax: number|null,
 *   group: number|null, name: string}} The values of the query (empty when not filtered).
 */
export function filterQuery(f) {
  const bucket = OBJECT_BUCKETS.find((b) => b.key === f.objects) || null;
  return {
    annotated: f.annotated.join(','),
    issue: f.issue ? 'any' : '',
    flagged: !!f.flagged,
    classes: [...f.classes],
    tags: [...f.tags],
    size: [...f.size],
    objectsMin: bucket ? bucket.min : null,
    objectsMax: bucket ? bucket.max : null,
    name: f.name,
    ...scopeQuery(f.scope),
  };
}

/**
 * The chips of the filters in use, in the order of the panel.
 * @param {ReturnType<typeof noFilters>} f The filters in use.
 * @param {import('../map/cluster_scope.js').ScopeInfo|null} [info] The sizes on the map (a drawn group is named there).
 * @returns {{group: string, value: string, label: string}[]} One chip per value.
 */
export function activeChips(f, info = null) {
  return [
    ...(f.name ? [{ group: 'name', value: f.name, label: t('gal.search_chip', { name: f.name }) }] : []),
    ...f.annotated.map((v) => ({ group: 'annotated', value: v, label: t(STATUS_LABEL[v]) })),
    ...(f.issue ? [{ group: 'issue', value: 'any', label: t('gal.issue') }] : []),
    ...(f.flagged ? [{ group: 'flagged', value: 'any', label: t('gal.flagged') }] : []),
    ...f.classes.map((v) => ({ group: 'classes', value: v, label: v })),
    ...f.tags.map((v) => ({ group: 'tags', value: v, label: t('gal.tag_chip', { name: v }) })),
    ...f.size.map((v) => ({ group: 'size', value: v, label: t(SIZE_LABEL[v]) })),
    ...(f.objects != null ? [{ group: 'objects', value: f.objects, label: t(OBJECTS_LABEL[f.objects]) }] : []),
    ...(f.scope && f.scope !== ALL ? [{ group: 'scope', value: f.scope, label: drawnOf(f.scope, info) ? t('scope.chip_group', { name: scopeName(f.scope, info) }) : scopeName(f.scope, info) }] : []),
  ];
}

/**
 * The filters without one value (the × of its chip).
 * @param {ReturnType<typeof noFilters>} f The filters in use.
 * @param {string} group The group of the value.
 * @param {string} value The value.
 * @returns {ReturnType<typeof noFilters>} New filters.
 */
export function withoutValue(f, group, value) {
  if (group === 'issue') return { ...f, issue: false };
  if (group === 'flagged') return { ...f, flagged: false };
  if (group === 'objects') return { ...f, objects: null };
  if (group === 'scope') return { ...f, scope: ALL };
  if (group === 'name') return { ...f, name: '' };
  return { ...f, [group]: f[group].filter((v) => v !== value) };
}

/**
 * The filters with one value of a group turned on or off.
 * @param {ReturnType<typeof noFilters>} f The filters in use.
 * @param {string} group annotated, classes, tags or size.
 * @param {string} value The value.
 * @param {boolean} on Whether it is now in use.
 * @returns {ReturnType<typeof noFilters>} New filters.
 */
export function toggled(f, group, value, on) {
  const rest = f[group].filter((v) => v !== value);
  return { ...f, [group]: on ? [...rest, value] : rest };
}

/**
 * One option of a group: a checkbox (or radio) with its label and the number of images.
 * @param {{type: string, name: string, id: string, checked: boolean, label: string, count: number|null, colour?: string, chip?: string,
 *   user?: boolean, dot?: HTMLElement|null, onchange: (on: boolean) => void}} o The option (`dot`: a swatch of its own, instead of
 *   the color; `user`: the label is a name the person wrote, so a change of language leaves it).
 * @returns {HTMLElement} The row.
 */
function option(o) {
  const input = el('input', { type: o.type, name: o.name, id: o.id, checked: o.checked, onchange: (e) => o.onchange(e.target.checked) });
  return el('label', { class: `gf-opt tip-row${o.count === 0 && !o.checked ? ' is-zero' : ''}`, for: o.id },
    input,
    o.dot || (o.colour ? el('span', { class: `gf-dot ${o.chip || ''}`.trim(), style: `background:${o.colour}`, 'aria-hidden': 'true' }) : null),
    fullName(el('span', { class: 'gf-label', translate: o.user ? 'no' : null }, o.label), o.label, null),
    o.count != null ? el('span', { class: 'gf-count' }, num(o.count)) : null);
}

/**
 * The parts of a dataset version a gallery can show, in the order of step 4: train, validation and test, or the folds
 * and test; each with its number of images in the version.
 * @param {*} version The version (its `version` number and `sizes`).
 * @returns {{key: string, label: string, n: number, pick: {n: number, part: string|null, fold: number|null}}[]} The parts.
 */
export function splitParts(version) {
  const sizes = (version && version.sizes) || {};
  const n = version ? version.version : 0;
  const parts = Array.isArray(sizes.folds)
    ? sizes.folds.map((size, i) => ({ key: `fold${i}`, label: t('ds.fold', { n: i + 1 }), n: Number(size) || 0, pick: { n, part: null, fold: i } }))
    : ['train', 'val'].filter((p) => Number(sizes[p]) > 0)
      .map((p) => ({ key: p, label: partName(p), n: Number(sizes[p]), pick: { n, part: p, fold: null } }));
  if (Number(sizes.test) > 0) parts.push({ key: 'test', label: partName('test'), n: Number(sizes.test), pick: { n, part: 'test', fold: null } });
  return parts;
}

/**
 * Whether two parts of a version are the same (a part sent by step 4 may say `fold` or `part` only).
 * @param {*} a A part, or null.
 * @param {*} b A part, or null.
 * @returns {boolean} The same part of the same version.
 */
function samePart(a, b) {
  if (!a || !b) return false;
  return a.n === b.n && (a.fold ?? null) === (b.fold ?? null) && (a.fold != null || (a.part || null) === (b.part || null));
}

/**
 * The group of the parts of a version: one picked at a time, "every part" first and the images outside the version
 * last (#4600). Each part counts the images the other filters keep, as Status and Classes do (#4583).
 * @param {{version: () => *, current: () => *, choose: (part: *) => void}} s The version shown, the part in use and what
 *   picks one (the gallery reloads).
 * @param {(key: string) => number|null} counted The images of a part (`train`, `fold0`, ..., `none`) the server counts
 *   with the other filters; null until it says.
 * @param {boolean} filtered Whether another filter is in use: the size of a part in the version is then not its count.
 * @returns {HTMLElement} The group.
 */
function splitGroup(s, counted, filtered) {
  const version = s.version();
  const current = s.current();
  const outside = { n: version.version, part: 'none', fold: null };
  return group('gf-h-split', t('gal.split', { n: version.version }), !!current, () => s.choose(null), [
    option({ type: 'radio', name: 'gf-split', id: 'gf-split-any', checked: !current, label: t('gal.split_any'), count: null, onchange: () => s.choose(null) }),
    ...splitParts(version).map((p) => option({ type: 'radio', name: 'gf-split', id: `gf-split-${p.key}`, checked: samePart(current, p.pick), label: p.label, count: counted(p.key) ?? (filtered ? null : p.n), onchange: () => s.choose(p.pick) })),
    option({ type: 'radio', name: 'gf-split', id: 'gf-split-none', checked: samePart(current, outside), label: t('ds.part_none'), count: counted('none'), onchange: () => s.choose(outside) }),
  ]);
}

/**
 * The group of the clusters of the similarity map (#1288): one picked at a time, every image first, with the sizes on
 * the map; the list scrolls when the clusters are many.
 * @param {{scope: string}} f The filters in use.
 * @param {import('../map/cluster_scope.js').ScopeInfo} info The sizes on the map.
 * @param {(scope: string) => void} choose Picks a scope (the gallery reloads).
 * @param {(scope: string) => number|null} counted The images the gallery shows for a scope (the server counts the active
 *   images the other filters keep); null until it says, then the size on the map.
 * @returns {HTMLElement} The group.
 */
function scopeGroupBox(f, info, choose, counted) {
  const id = (value) => `gf-scope-${value.replace(':', '-')}`;
  const dot = (value) => (value === NONE ? el('span', { class: 'gf-dot is-hollow', 'aria-hidden': 'true' })
    : drawnOf(value, info) ? scopeSwatch(value, info) : null);
  return group('gf-h-scope', t('scope.label'), f.scope !== ALL, () => choose(ALL), [
    el('div', { class: 'gf-scroll' }, ...scopeChoices(info).map((c) => option({
      type: 'radio', name: 'gf-scope', id: id(c.value), checked: f.scope === c.value, label: c.label, user: c.kind === 'drawn', count: counted(c.value) ?? c.count, dot: dot(c.value),
      colour: c.kind === 'cluster' ? groupColour(scopeCluster(c.value) ?? 0) : undefined, onchange: () => choose(c.value),
    }))),
  ]);
}

/**
 * The group of the tags the images carry (Apply tag…, #2520): every tag the server counts, plus the ones in use; the list
 * scrolls when the tags are many. Nothing while no image has a tag and none is in use.
 * @param {GalleryFilters} filters The filters.
 * @returns {HTMLElement|null} The group, or null without tags.
 */
function tagGroup(filters) {
  const names = [...new Set([...Object.keys((filters.facets && filters.facets.tags) || {}), ...filters.f.tags])].sort((a, b) => a.localeCompare(b));
  if (!names.length) return null;
  return group('gf-h-tags', t('gal.tags'), filters.f.tags.length > 0, () => change(filters, { ...filters.f, tags: [] }), [
    el('div', { class: 'gf-scroll' }, ...names.map((v, i) => option({ type: 'checkbox', name: 'gf-tag', id: `gf-tag-${i}`, checked: filters.f.tags.includes(v), label: v, user: true, count: counted(filters, 'tags', v) ?? 0, onchange: (on) => change(filters, toggled(filters.f, 'tags', v, on)) }))),
  ]);
}

/**
 * One group of the panel: its title, an optional Clear and its options.
 * @param {string} id The id of the title.
 * @param {string} title The title.
 * @param {boolean} inUse Whether a value of the group is in use (shows Clear).
 * @param {() => void} clear Clears the group.
 * @param {(HTMLElement|null)[]} options The options (a null one is left out).
 * @returns {HTMLElement} The group.
 */
function group(id, title, inUse, clear, options) {
  const clearGroup = (/** @type {Event} */ e) => {
    const panel = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.currentTarget).closest('.gf-panel'));   // the button goes away with the redraw
    clear();
    if (panel) focusAfterClear(panel, id);
  };
  return el('fieldset', { class: 'gf-group', 'aria-labelledby': id },
    el('legend', { class: 'gf-title', id }, el('span', null, title),
      inUse ? el('button', { type: 'button', class: 'gf-clear', onclick: clearGroup }, t('gal.clear_group')) : null),
    ...options);
}

/**
 * After Clear this filter the focus stays in the panel (#4584): on the first control of the group, or on the first one of
 * the panel when the group went away; so Escape still closes the drawer.
 * @param {HTMLElement} panel The panel.
 * @param {string} id The id of the title of the group.
 */
function focusAfterClear(panel, id) {
  const box = panel.querySelector(`fieldset[aria-labelledby="${id}"]`);
  const controls = 'input:not(:disabled), button:not(:disabled)';
  const next = /** @type {HTMLElement|null} */ ((box && box.querySelector(controls)) || panel.querySelector(controls));
  if (next) next.focus();
}

/**
 * What the filters of the gallery keep.
 * @typedef {object} GalleryFilters
 * @property {{project: () => (Record<string, any>|null), classes: () => string[], colors?: () => Record<string, string>, onChange: () => void,
 *   tools?: HTMLElement, lead?: HTMLElement, saved?: HTMLElement, split?: {version: () => *, current: () => *, choose: (part: *) => void}}} o What
 *   galleryFilters was given.
 * @property {*} f The filters in use (see noFilters).
 * @property {ReturnType<typeof freshClassUi>} classUi The search, page and folded part of the Classes list.
 * @property {*} facets How many images each option would give; null until the grid says.
 * @property {number|null} total The images the filters give; null until the grid says.
 * @property {import('../map/cluster_scope.js').ScopeInfo|null} map The sizes on the similarity map (#1288); null without one.
 * @property {*} search The name search (its bar and its place in the panel).
 * @property {HTMLElement} panel The side panel.
 * @property {HTMLElement|null} [backdrop] The dim layer behind the open drawer (null while it is closed).
 * @property {HTMLElement} toggle The Filters button.
 * @property {HTMLElement} chips The chips of the filters in use.
 * @property {HTMLElement} count The number of results.
 * @property {HTMLElement} clearAll Clear filters.
 * @property {HTMLElement} bar The bar over the grid.
 */

/**
 * The filters of the gallery: the side panel, and the bar with the Filters button (narrow screens), the chips in use,
 * the number of results and Clear filters.
 * @param {{project: () => (Record<string, any>|null), classes: () => string[], colors?: () => Record<string, string>, onChange: () => void, tools?: HTMLElement, lead?: HTMLElement, saved?: HTMLElement,
 *   split?: {version: () => *, current: () => *, choose: (part: *) => void}}} o The annotation type, the classes of
 *   the project and the color each was given (`colors`), what runs when a filter changes (the grid reloads), the view controls that end the bar, `lead` (the Task and Job pickers) that sit beside the search, `saved` (the chip of the saved filters, #3993) after them, and the
 *   dataset version whose parts the panel offers (the gallery keeps the part in use and shows its chip).
 * @returns {{panel: HTMLElement, bar: HTMLElement, query: () => ReturnType<typeof filterQuery>, active: () => boolean,
 *   setFacets: (facets: *, total: number) => void, setMap: (info: import('../map/cluster_scope.js').ScopeInfo|null) => void,
 *   clear: () => void, redraw: () => void, state: () => ReturnType<typeof noFilters>,
 *   restore: (f: ReturnType<typeof noFilters>) => void}} The filters (`setMap` with the sizes on the similarity map, null without
 *   one: a cluster the map no longer has is dropped and the grid reloads).
 */
export function galleryFilters(o) {
  /** @type {GalleryFilters} */
  const filters = /** @type {*} */ ({ o, f: noFilters(), facets: null, total: null, map: null, classUi: freshClassUi() });
  buildFilters(filters);
  return {
    panel: filters.panel,
    bar: filters.bar,
    query: () => filterQuery(filters.f),
    active: () => activeChips(filters.f).length > 0,
    setFacets: (next, n) => { filters.facets = next || null; filters.total = n; draw(filters); },
    setMap: (info) => setMap(filters, info),
    clear: () => { filters.f = noFilters(); filters.classUi = freshClassUi(); draw(filters); },
    redraw: () => draw(filters),
    state: () => filters.f,
    restore: (f) => { filters.f = f; draw(filters); },   // the filters of an address: whoever restores them loads the grid
  };
}

/** the panel, the bar (Filters button, name search, chips, count, Clear filters) and their events; then the first draw
 *  @param {GalleryFilters} filters */
function buildFilters(filters) {
  filters.search = nameSearch({ value: () => filters.f.name, apply: (name) => change(filters, { ...filters.f, name }) });
  filters.panel = el('aside', { class: 'gf-panel card', id: 'gallery-filters', 'aria-label': t('gal.filters') });
  filters.toggle = el('button', { type: 'button', class: 'btn gf-toggle', id: 'gallery-filters-toggle', 'aria-controls': 'gallery-filters', 'aria-expanded': 'false' });
  filters.chips = el('ul', { class: 'gf-chips', 'aria-label': t('gal.in_use') });
  filters.count = el('span', { class: 'gf-results muted', role: 'status' });
  filters.clearAll = el('button', { type: 'button', class: 'btn small', id: 'gallery-filters-clear', hidden: true }, t('gal.clear'));
  filters.bar = el('div', { class: 'gf-bar' }, filters.toggle, filters.search.bar, filters.o.lead || null, filters.o.saved || null, filters.chips, filters.count, filters.clearAll, filters.o.tools || null);
  onLanguage(filters.bar, () => draw(filters));   // the count of results joins a number and words
  filters.toggle.addEventListener('click', () => setOpen(filters, filters.toggle.getAttribute('aria-expanded') !== 'true'));
  /* on a medium screen the panel is a drawer over the page (#1395): Escape closes it */
  filters.panel.addEventListener('keydown', (e) => { if (e.key === 'Escape' && filters.panel.classList.contains('is-open')) { setOpen(filters, false); filters.toggle.focus(); } });
  filters.clearAll.addEventListener('click', () => {
    change(filters, noFilters());
    const first = document.getElementById('gf-annotated-yes');   // the button goes away: focus the panel, or its button
    if (first && first.offsetParent) first.focus(); else filters.toggle.focus();
  });
  draw(filters);
}

/**
 * Opens or closes the panel behind the Filters button (an inline block on a phone, a drawer on a medium screen).
 * @param {GalleryFilters} filters
 * @param {boolean} open Whether the panel is open.
 */
function setOpen(filters, open) {
  filters.toggle.setAttribute('aria-expanded', String(open));
  filters.panel.classList.toggle('is-open', open);
  if (open && !filters.backdrop && filters.panel.parentNode) {   // the dim layer of the drawer: a click on it closes it (the style shows it only on a medium screen)
    filters.backdrop = el('div', { class: 'gf-backdrop', onclick: () => { setOpen(filters, false); filters.toggle.focus(); } });
    filters.panel.before(filters.backdrop);
  } else if (!open && filters.backdrop) {
    filters.backdrop.remove();
    filters.backdrop = null;
  }
}
/**
 * @param {GalleryFilters} filters
 * @param {string} groupName The group of facets (`annotated`, `classes`, ...).
 * @param {string} key The option inside the group.
 * @returns {number|null} How many images the option would give, or null when unknown.
 */
function counted(filters, groupName, key) {
  return (filters.facets && filters.facets[groupName] && key in filters.facets[groupName] ? filters.facets[groupName][key] : null);
}
/**
 * @param {GalleryFilters} filters
 * @param {ReturnType<typeof noFilters>} next The new filters in use.
 */
function change(filters, next) { filters.f = next; draw(filters); filters.o.onChange(); }
/**
 * @param {GalleryFilters} filters
 * @param {import('../map/cluster_scope.js').ScopeInfo|null|undefined} info The sizes on the similarity map, null without one.
 */
function setMap(filters, info) {
  filters.map = info && info.total ? info : null;
  if (scopeExists(filters.f.scope, filters.map || { total: 0, clusters: [], noise: 0 })) draw(filters);
  else change(filters, { ...filters.f, scope: ALL });
}
/**
 * Takes one chip away; the chip of the cluster gives the focus back to its group (or to the Filters button).
 * @param {GalleryFilters} filters
 * @param {{group: string, value: *}} c The chip to take away: its group and value.
 */
function removeChip(filters, c) {
  change(filters, withoutValue(filters.f, c.group, c.value));
  if (c.group !== 'scope') return;
  const first = document.getElementById('gf-scope-all');
  if (first && first.offsetParent) first.focus(); else filters.toggle.focus();
}
/** @param {GalleryFilters} filters */
function draw(filters) {
  const project = filters.o.project();
  const classes = filters.o.classes() || [];
  const colors = (filters.o.colors && filters.o.colors()) || {};
  const boxes = can(project, 'objects');   // objects with a box have a size and a number per image
  const groups = [
    group('gf-h-status', t('gal.status'), filters.f.annotated.length > 0 || filters.f.issue || filters.f.flagged, () => change(filters, { ...filters.f, annotated: [], issue: false, flagged: false }), [
      ...Object.keys(STATUS_LABEL).map((v) => option({ type: 'checkbox', name: 'gf-annotated', id: `gf-annotated-${v}`, checked: filters.f.annotated.includes(v), label: t(STATUS_LABEL[v]), count: counted(filters, 'annotated', v), onchange: (on) => change(filters, toggled(filters.f, 'annotated', v, on)) })),
      option({ type: 'checkbox', name: 'gf-issue', id: 'gf-issue', checked: filters.f.issue, label: t('gal.issue'), count: counted(filters, 'issue', 'any'), onchange: (on) => change(filters, { ...filters.f, issue: on }) }),
      option({ type: 'checkbox', name: 'gf-flagged', id: 'gf-flagged', checked: !!filters.f.flagged, label: t('gal.flagged'), count: counted(filters, 'flagged', 'any'), onchange: (on) => change(filters, { ...filters.f, flagged: on }) }),   // flagged for review in the annotator (#4078)
    ]),
    !can(project, 'numeric_targets') && classes.length
      ? group('gf-h-classes', t('gal.classes'), filters.f.classes.length > 0, () => change(filters, { ...filters.f, classes: [] }),
        [classFacet({
          classes, ui: filters.classUi, count: (c) => counted(filters, 'classes', c), checked: (c) => filters.f.classes.includes(c),
          row: (c, i) => {
            const { color, dashed } = classColour({ classes, class_colors: colors }, c);
            return option({ type: 'checkbox', name: 'gf-class', id: `gf-class-${i}`, checked: filters.f.classes.includes(c), label: c, user: true, colour: color, chip: dashed ? 'is-repeat' : '', count: counted(filters, 'classes', c), onchange: (on) => change(filters, toggled(filters.f, 'classes', c, on)) });
          },
        })])
      : null,
    tagGroup(filters),
    boxes
      ? group('gf-h-size', t('gal.size'), filters.f.size.length > 0, () => change(filters, { ...filters.f, size: [] }),
        [filters.f.classes.length ? el('p', { class: 'gf-note muted', id: 'gf-size-scope' }, t('gal.size_of_classes')) : null,   // the same object has the class and the size (#3133)
          ...SIZES.map((v) => option({ type: 'checkbox', name: 'gf-size', id: `gf-size-${v}`, checked: filters.f.size.includes(v), label: t(SIZE_LABEL[v]), count: counted(filters, 'size', v), onchange: (on) => change(filters, toggled(filters.f, 'size', v, on)) }))])
      : null,
    boxes
      ? group('gf-h-objects', t('gal.objects'), filters.f.objects != null, () => change(filters, { ...filters.f, objects: null }), [
        option({ type: 'radio', name: 'gf-objects', id: 'gf-objects-any', checked: filters.f.objects == null, label: t('gal.objects_any'), count: null, onchange: () => change(filters, { ...filters.f, objects: null }) }),
        ...OBJECT_BUCKETS.map((b) => option({ type: 'radio', name: 'gf-objects', id: `gf-objects-${b.key.replace('+', 'p')}`, checked: filters.f.objects === b.key, label: t(OBJECTS_LABEL[b.key]), count: counted(filters, 'objects', b.key), onchange: () => change(filters, { ...filters.f, objects: b.key }) })),
      ])
      : null,
    filters.o.split && filters.o.split.version() ? splitGroup(filters.o.split, (key) => counted(filters, 'split', key), activeChips(filters.f).length > 0) : null,
  ];
  if (filters.map) groups.splice(2, 0, scopeGroupBox(filters.f, filters.map, (scope) => change(filters, { ...filters.f, scope }), (scope) => counted(filters, 'scope', scope)));   // after the classes
  const focused = document.activeElement && filters.panel.contains(document.activeElement) ? document.activeElement.id : null;
  fill(filters.panel,
    el('div', { class: 'gf-head' },
      el('h2', { class: 'gf-title' }, t('gal.filters')),   // the title of the drawer (hidden while the panel is a column)
      el('button', { type: 'button', class: 'icon-btn small gf-close', id: 'gallery-filters-close', 'aria-label': t('common.close'), title: t('common.close'), onclick: () => { setOpen(filters, false); filters.toggle.focus(); } }, icon('close', 16))),
    filters.search.panel, ...groups);
  filters.search.sync();
  if (focused) { const again = document.getElementById(focused); if (again) again.focus(); }
  const inUse = activeChips(filters.f, filters.map);
  fill(filters.toggle, icon('list', 16), t('gal.filters'), inUse.length ? el('span', { class: 'badge' }, num(inUse.length)) : null);
  fill(filters.chips, ...inUse.map((c) => el('li', null, el('span', { class: 'chip filter-chip' }, c.group === 'scope' ? scopeSwatch(c.value, filters.map) : null, c.label,
    el('button', {
      type: 'button', class: 'chip-x', 'aria-label': t('gal.remove', { name: c.label }), title: t('gal.remove', { name: c.label }),
      onclick: () => removeChip(filters, c), onkeydown: (e) => { if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeChip(filters, c); } },
    }, icon('close', 14))))));
  filters.chips.hidden = !inUse.length;
  filters.clearAll.hidden = inUse.length < 2;
  filters.count.textContent = filters.total == null || !inUse.length ? '' : tn('gal.results', filters.total, { n: num(filters.total) });   // the grid says the total of all
}
