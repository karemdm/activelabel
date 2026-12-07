// @ts-check
/* The side filters of the gallery (#863): status, classes, object size and objects per image, each value with the
 * number of images the server counts for it (the facets of GET /images, #901), and the chips of the filters in use.
 * The groups combine with AND and the values inside a group with OR, as the server reads them. */
import { classColour } from './viewer_labels.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, t, tn } from '../shell/i18n.js';

/** The object sizes the server knows, smallest first (``AREA_BUCKETS``). */
export const SIZES = ['tiny', 'small', 'medium', 'large'];

/** The buckets of objects per image (``COUNT_BUCKETS``): one is picked at a time, as a range. */
export const OBJECT_BUCKETS = [
  { key: '0', min: 0, max: 0 },
  { key: '1', min: 1, max: 1 },
  { key: '2-3', min: 2, max: 3 },
  { key: '4-10', min: 4, max: 10 },
  { key: '11+', min: 11, max: null },
];

/** Annotation types whose objects have a box: they have a size and a number per image. */
const BOX_TASKS = ['detection', 'segmentation', 'keypoints'];

/** The label of a status value. */
const STATUS_LABEL = { yes: 'gal.annotated', no: 'gal.not_annotated' };

/** The label of an object size. */
const SIZE_LABEL = { tiny: 'dist.area.tiny', small: 'dist.area.small', medium: 'dist.area.medium', large: 'dist.area.large' };

/** The label of a bucket of objects per image. */
const OBJECTS_LABEL = { 0: 'gal.objects_0', 1: 'gal.objects_1', '2-3': 'gal.objects_2_3', '4-10': 'gal.objects_4_10', '11+': 'gal.objects_11' };

/**
 * No filter in use.
 * @returns {{annotated: string[], issue: boolean, classes: string[], size: string[], objects: string|null}} The filters.
 */
export function noFilters() {
  return { annotated: [], issue: false, classes: [], size: [], objects: null };
}

/**
 * What the filters add to the query of the grid: both status values, or none, keep every image.
 * @param {ReturnType<typeof noFilters>} f The filters in use.
 * @returns {{annotated: string, issue: string, classes: string[], size: string[], objectsMin: number|null, objectsMax: number|null}}
 *   The values of the query (empty when not filtered).
 */
export function filterQuery(f) {
  const bucket = OBJECT_BUCKETS.find((b) => b.key === f.objects) || null;
  return {
    annotated: f.annotated.length === 1 ? f.annotated[0] : '',
    issue: f.issue ? 'any' : '',
    classes: [...f.classes],
    size: [...f.size],
    objectsMin: bucket ? bucket.min : null,
    objectsMax: bucket ? bucket.max : null,
  };
}

/**
 * The chips of the filters in use, in the order of the panel.
 * @param {ReturnType<typeof noFilters>} f The filters in use.
 * @returns {{group: string, value: string, label: string}[]} One chip per value.
 */
export function activeChips(f) {
  return [
    ...f.annotated.map((v) => ({ group: 'annotated', value: v, label: t(STATUS_LABEL[v]) })),
    ...(f.issue ? [{ group: 'issue', value: 'any', label: t('gal.issue') }] : []),
    ...f.classes.map((v) => ({ group: 'classes', value: v, label: v })),
    ...f.size.map((v) => ({ group: 'size', value: v, label: t(SIZE_LABEL[v]) })),
    ...(f.objects != null ? [{ group: 'objects', value: f.objects, label: t(OBJECTS_LABEL[f.objects]) }] : []),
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
  if (group === 'objects') return { ...f, objects: null };
  return { ...f, [group]: f[group].filter((v) => v !== value) };
}

/**
 * The filters with one value of a group turned on or off.
 * @param {ReturnType<typeof noFilters>} f The filters in use.
 * @param {string} group annotated, classes or size.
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
 * @param {{type: string, name: string, id: string, checked: boolean, label: string, count: number|null, colour?: string,
 *   onchange: (on: boolean) => void}} o The option.
 * @returns {HTMLElement} The row.
 */
function option(o) {
  const input = el('input', { type: o.type, name: o.name, id: o.id, checked: o.checked, onchange: (e) => o.onchange(e.target.checked) });
  return el('label', { class: `gf-opt${o.count === 0 && !o.checked ? ' is-zero' : ''}`, for: o.id },
    input,
    o.colour ? el('span', { class: 'gf-dot', style: `background:${o.colour}`, 'aria-hidden': 'true' }) : null,
    el('span', { class: 'gf-label' }, o.label),
    o.count != null ? el('span', { class: 'gf-count' }, num(o.count)) : null);
}

/**
 * One group of the panel: its title, an optional Clear and its options.
 * @param {string} id The id of the title.
 * @param {string} title The title.
 * @param {boolean} inUse Whether a value of the group is in use (shows Clear).
 * @param {() => void} clear Clears the group.
 * @param {HTMLElement[]} options The options.
 * @returns {HTMLElement} The group.
 */
function group(id, title, inUse, clear, options) {
  return el('fieldset', { class: 'gf-group', 'aria-labelledby': id },
    el('legend', { class: 'gf-title', id }, el('span', null, title),
      inUse ? el('button', { type: 'button', class: 'gf-clear', onclick: clear }, t('gal.clear_group')) : null),
    ...options);
}

/**
 * The filters of the gallery: the side panel, and the bar with the Filters button (narrow screens), the chips in use,
 * the number of results and Clear filters.
 * @param {{task: () => string, classes: () => string[], onChange: () => void, tools?: HTMLElement}} o The annotation
 *   type and the classes of the project, what runs when a filter changes (the grid reloads), and the view controls
 *   that end the bar.
 * @returns {{panel: HTMLElement, bar: HTMLElement, query: () => ReturnType<typeof filterQuery>, active: () => boolean,
 *   setFacets: (facets: *, total: number) => void, clear: () => void}} The filters.
 */
export function galleryFilters(o) {
  let f = noFilters();
  let facets = null;
  let total = null;
  const panel = el('aside', { class: 'gf-panel card', id: 'gallery-filters', 'aria-label': t('gal.filters') });
  const toggle = el('button', { type: 'button', class: 'btn gf-toggle', id: 'gallery-filters-toggle', 'aria-controls': 'gallery-filters', 'aria-expanded': 'false' });
  const chips = el('ul', { class: 'gf-chips', 'aria-label': t('gal.in_use') });
  const count = el('span', { class: 'gf-results muted', role: 'status' });
  const clearAll = el('button', { type: 'button', class: 'btn small', id: 'gallery-filters-clear', hidden: true }, t('gal.clear'));
  const bar = el('div', { class: 'gf-bar' }, toggle, chips, count, clearAll, o.tools || null);
  const counted = (groupName, key) => (facets && facets[groupName] && key in facets[groupName] ? facets[groupName][key] : null);
  const change = (next) => { f = next; draw(); o.onChange(); };

  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true';
    toggle.setAttribute('aria-expanded', String(open));
    panel.classList.toggle('is-open', open);
  });
  clearAll.addEventListener('click', () => {
    change(noFilters());
    const first = document.getElementById('gf-annotated-yes');   // the button goes away: focus the panel, or its button
    if (first && first.offsetParent) first.focus(); else toggle.focus();
  });

  function draw() {
    const task = o.task();
    const classes = o.classes() || [];
    const boxes = BOX_TASKS.includes(task);
    const groups = [
      group('gf-h-status', t('gal.status'), f.annotated.length > 0 || f.issue, () => change({ ...f, annotated: [], issue: false }), [
        ...['yes', 'no'].map((v) => option({ type: 'checkbox', name: 'gf-annotated', id: `gf-annotated-${v}`, checked: f.annotated.includes(v), label: t(STATUS_LABEL[v]), count: counted('annotated', v), onchange: (on) => change(toggled(f, 'annotated', v, on)) })),
        option({ type: 'checkbox', name: 'gf-issue', id: 'gf-issue', checked: f.issue, label: t('gal.issue'), count: null, onchange: (on) => change({ ...f, issue: on }) }),
      ]),
      task !== 'regression' && classes.length
        ? group('gf-h-classes', t('gal.classes'), f.classes.length > 0, () => change({ ...f, classes: [] }),
          classes.map((c, i) => option({ type: 'checkbox', name: 'gf-class', id: `gf-class-${i}`, checked: f.classes.includes(c), label: c, colour: classColour(classes, c), count: counted('classes', c), onchange: (on) => change(toggled(f, 'classes', c, on)) })))
        : null,
      boxes
        ? group('gf-h-size', t('gal.size'), f.size.length > 0, () => change({ ...f, size: [] }),
          SIZES.map((v) => option({ type: 'checkbox', name: 'gf-size', id: `gf-size-${v}`, checked: f.size.includes(v), label: t(SIZE_LABEL[v]), count: counted('size', v), onchange: (on) => change(toggled(f, 'size', v, on)) })))
        : null,
      boxes
        ? group('gf-h-objects', t('gal.objects'), f.objects != null, () => change({ ...f, objects: null }), [
          option({ type: 'radio', name: 'gf-objects', id: 'gf-objects-any', checked: f.objects == null, label: t('gal.objects_any'), count: null, onchange: () => change({ ...f, objects: null }) }),
          ...OBJECT_BUCKETS.map((b) => option({ type: 'radio', name: 'gf-objects', id: `gf-objects-${b.key.replace('+', 'p')}`, checked: f.objects === b.key, label: t(OBJECTS_LABEL[b.key]), count: counted('objects', b.key), onchange: () => change({ ...f, objects: b.key }) })),
        ])
        : null,
    ];
    const focused = document.activeElement && panel.contains(document.activeElement) ? document.activeElement.id : null;
    fill(panel, ...groups);
    if (focused) { const again = document.getElementById(focused); if (again) again.focus(); }
    const inUse = activeChips(f);
    fill(toggle, icon('list', 16), t('gal.filters'), inUse.length ? el('span', { class: 'badge' }, num(inUse.length)) : null);
    fill(chips, ...inUse.map((c) => el('li', null, el('span', { class: 'chip filter-chip' }, c.label,
      el('button', { type: 'button', class: 'chip-x', 'aria-label': t('gal.remove', { name: c.label }), title: t('gal.remove', { name: c.label }), onclick: () => change(withoutValue(f, c.group, c.value)) }, icon('close', 14))))));
    chips.hidden = !inUse.length;
    clearAll.hidden = inUse.length < 2;
    count.textContent = total == null || !inUse.length ? '' : tn('gal.results', total, { n: num(total) });   // the grid says the total of all
  }

  draw();
  return {
    panel,
    bar,
    query: () => filterQuery(f),
    active: () => activeChips(f).length > 0,
    setFacets: (next, n) => { facets = next || null; total = n; draw(); },
    clear: () => { f = noFilters(); draw(); },
  };
}
