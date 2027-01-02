// @ts-check
/* The image window of the grids: one image large, with its labels, its position among the images of the filter, its
 * facts, the zoom and the actions of the step that opened it (Edit in FiftyOne, Show similar, Exclude / Include).
 * Its foot has "Flag for review" with a reason (#4599) and the tags of the image shown, editable when a grid opened it
 * (#4120), as in the Continuous Learning's components/lightbox.js, then Close and Open in annotator. */
import { shown, score, valueLine } from './grid.js';
import { annotatorPath, placeOf } from '../annotator/annotator_queue.js';
import { imageFileUrl } from '../common/image_urls.js';
import { breakableName, issueTag } from '../common/names.js';
import { exclusionReason } from './exclusion_reason.js';
import { flagRow } from './lightbox_flag.js';
import { applyTagChange, createTagEditor } from './tag_editor.js';
import { fmtClock } from './video_time.js';
import { imageInSearch, leaveImageAddress, showImageInAddress } from './lightbox_address.js';
import { followImage, mountAnnotations } from './viewer_labels.js';
import { mountEvaluation } from './viewer_evaluation.js';
import { MAX_ZOOM, ZOOM_STEP, zoomable } from './zoom.js';
import { api } from '../../shell/api.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fmtBytes, nf1, num, t, tr } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toastError } from '../../shell/toast.js';

let lightbox = null;  // one lightbox dialog, reused

/**
 * The state of the image window while it is open, shared by its helpers.
 * @typedef {object} LightboxState
 * @property {number} projectId The project.
 * @property {((img: object) => void)|null} edit "Edit in FiftyOne", when the step offers it.
 * @property {((img: object) => void)|null} similar "Show similar", when the step offers it.
 * @property {(() => void)|null} changed Called after Exclude / Include, when the step offers them.
 * @property {boolean} annotate Whether "Open in annotator" is offered.
 * @property {((offset: number) => Promise<{items: object[], total: number}>)|null} fetchPage Reads a page of the filter.
 * @property {number} size The images of one page of `fetchPage`.
 * @property {string|null} listStatus The status of the images the filter lists (`active`, `excluded`, `all`), or null.
 * @property {number} left The images of `items` that left the filter in the window (excluded from a list of active images).
 * @property {((shown: {position: number, id: string, tagged?: boolean}) => void)|null} onClose Told the image shown
 *   last, and whether the window changed tags.
 * @property {boolean} tagged Whether a tag was added, taken off or renamed in the window.
 * @property {any[]} items The page of images the window goes through.
 * @property {number} start Where `items` begin among the `count` images of the filter.
 * @property {number} count The images of the filter.
 * @property {boolean} turning Whether a neighbor page is being read.
 * @property {boolean} gallery Opened from the Images gallery: the image is in the address and "Not analyzed" links to Curation.
 * @property {number|null} evaluation The model whose evaluation the images are the worst of (#2545): the window draws what it found on each image instead of the annotations.
 * @property {string[]|null} targets The targets of a regression project: the window has a field for each (#3573).
 * @property {(() => void)|null} onValue Called after a value is saved in the window.
 * @property {boolean} added Whether the window added a history entry for its address.
 * @property {number} i The image shown, in `items`.
 * @property {AbortController|null} reading The request for the labels of the image shown.
 * @property {*} zoom The zoom of the image shown (zoom.js); null until it is drawn.
 */

/**
 * The position the lightbox says ("9 of 105"): `items` is one page of the grid, which starts at `offset` among
 * `total` images (all of them when `total` is not given).
 * @param {number} offset Images before this page.
 * @param {number} index The index in the page.
 * @param {number} count Images in the page.
 * @param {number|null} [total] Images in all.
 * @returns {{n: number, total: number}} The number of the image (from 1) and the total.
 */
export const lightboxPosition = (offset, index, count, total = null) => ({ n: (offset || 0) + index + 1, total: total ?? count });
/**
 * The position of the image in the lightbox, as the text of its two numbers.
 * @param {number} offset Images before this page.
 * @param {number} index The index in the page.
 * @param {number} count Images in the page.
 * @param {number|null} total Images in all.
 * @returns {object} The position and the total.
 */
const lightboxPositionText = (offset, index, count, total) => {
  const p = lightboxPosition(offset, index, count, total);
  return { n: num(p.n), total: num(p.total) };
};

/**
 * Opens image `index` of `pageItems` in the lightbox, which says its position among the images of the filter and the
 * name of its Task.
 * @param {number} projectId The project.
 * @param {object[]} pageItems One page of the grid (the images the window starts with).
 * @param {number} index The image of the page to show first.
 * @param {object} [options] What the step that opens the window adds to it.
 * @param {(img: object) => void} [options.edit] Adds "Edit in FiftyOne" for the image shown (the App opens on it,
 *   ready to edit); left out for an excluded image.
 * @param {(img: object) => void} [options.similar] Adds "Show similar" (#613): the images closest to it on the map.
 * @param {number} [options.offset] Where the page begins among the images of the filter.
 * @param {number|null} [options.total] The images of the filter (the page length when not given).
 * @param {() => void} [options.changed] Adds Exclude / Include (the exclude and restore calls of the Curation step);
 *   called after one is done.
 * @param {boolean} [options.annotate] Adds "Open in annotator" (#1483): a link to the full-screen annotator on the image
 *   shown, where its points, boxes and polygons are edited.
 * @param {string[]|null} [options.targets] The targets of a regression project (#3573): the window shows a field for each, to
 *   type the value of the image shown.
 * @param {(() => void)|null} [options.onValue] Called after a value is saved in the window.
 * @param {(offset: number) => Promise<{items: object[], total: number}>} [options.fetchPage] Answers a page of the
 *   filter the grid had when it opened; with it the window goes on past the page, `size` images at a time (#851).
 * @param {number} [options.size] The images of one page of `fetchPage`.
 * @param {string|null} [options.listStatus] The status of the images the filter lists: an image the window moves out of
 *   it leaves the filter, so the next page starts that much earlier (#4531).
 * @param {boolean} [options.gallery] Opened from the Images gallery (#2516): the image shown is in the address (Back
 *   closes the window, F5 reopens the image) and an image not analyzed links to Curation.
 * @param {number|null} [options.evaluation] The model whose worst images these are (#2545): the window draws what its
 *   evaluation found on each image (right, false positive, missed) instead of the annotations.
 * @param {(shown: {position: number, id: string, tagged?: boolean}) => void} [options.onClose] Gets the position and id
 *   of the image shown last, and whether tags changed; given by a grid, the window also edits the tags of the image.
 * @returns {void}
 */
export function openLightbox(projectId, pageItems, index, { edit = null, similar = null, offset = 0, total = null, changed = null, annotate = false, fetchPage = null, size = 0, listStatus = null, onClose = null, gallery = false, evaluation = null, targets = null, onValue = null } = {}) {
  /** @type {LightboxState} */
  const state = {
    projectId, edit, similar, changed, annotate, fetchPage, size, listStatus, onClose, gallery, evaluation, targets, onValue,
    added: false, // the window put a history entry in the address (Back closes it)
    tagged: false, // a tag changed in the window: the grid reads its page again when it closes
    items: pageItems.slice(), // the grid redraws its own list when the filter changes: the window keeps this page
    start: offset, // where `items` begin among the `count` images of the filter
    count: total ?? pageItems.length,
    turning: false, // a neighbor page is being read
    left: 0, // images of this page that left the filter: the server's next page starts that much earlier (#4531)
    i: index,
    reading: null, // the request for the labels of the image shown: one per image opened
    zoom: null, // the zoom of the image shown: the buttons and the keys use it
  };
  if (!lightbox || !lightbox.isConnected) {   // made again when something took it out of the page
    lightbox = el('dialog', { class: 'lightbox', 'aria-label': t('lightbox.title') });
    document.body.appendChild(lightbox);
    lightbox.addEventListener('click', (e) => { if (e.target === lightbox) lightbox.close(); });
    onLanguage(lightbox, () => { if (openState && lightbox.open) draw(openState); });   // its labels, numbers and tags join names and counts
  }
  openState = state;
  draw(state);
  if (!lightbox.open) {
    lightbox.showModal();
    /* the focus starts on a control (the next image, or Close), so the arrow keys and Esc work at once (#864) */
    const first = /** @type {HTMLElement} */ (lightbox.querySelector('[data-nav="next"]:not(:disabled)') || lightbox.querySelector('.lightbox-head .icon-btn'));
    if (first) first.focus();
  }
  bindDialog(state);
}

/** Whether the image window is open.
 *  @returns {boolean} */
export const lightboxIsOpen = () => Boolean(lightbox && lightbox.open);

/** The state of the window that is open: it is drawn again when the language changes. @type {LightboxState|null} */
let openState = null;

/** Back (or a link) left the image out of the address: the window closes. */
function onBack() {
  if (lightbox.open && !imageInSearch(window.location.search)) { if (openState) openState.added = false; lightbox.close(); }
}

/** closing tells where the window was; the arrows turn the images and 0, + and - zoom
 *  @param {LightboxState} state */
function bindDialog(state) {
  window.removeEventListener('popstate', onBack);
  if (state.gallery) window.addEventListener('popstate', onBack);
  lightbox.onclose = () => {
    window.removeEventListener('popstate', onBack);
    if (state.gallery) leaveImageAddress(state.added);
    if (state.reading) state.reading.abort();
    if (state.onClose) state.onClose({ position: state.start + state.i, id: state.items[state.i].id, tagged: state.tagged });
  };
  lightbox.onkeydown = (e) => {
    /* a field keeps its keys: the arrows move the caret of the tag box (#4120), not the image */
    const from = /** @type {Element} */ (e.target);
    const typing = from && typeof from.closest === 'function' && from.closest('input, textarea, select, [contenteditable="true"]');
    if (e.key === 'ArrowLeft' && !typing && !atStart(state)) go(state, -1);
    if (e.key === 'ArrowRight' && !typing && !atEnd(state)) go(state, 1);
    /* 0 fits the image, + and - zoom around the center (#864) */
    const zoomKey = { 0: () => state.zoom.fit(), '+': () => state.zoom.zoomBy(ZOOM_STEP), '=': () => state.zoom.zoomBy(ZOOM_STEP), '-': () => state.zoom.zoomBy(1 / ZOOM_STEP) }[e.key];
    if (state.zoom && zoomKey && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); zoomKey(); }
  };
}

/**
 * @param {LightboxState} state
 * @returns {boolean} Whether the image shown is the first one of the filter.
 */
function atStart(state) {
  return state.i === 0 && (!state.fetchPage || state.start === 0);
}
/**
 * @param {LightboxState} state
 * @returns {boolean} Whether the image shown is the last one of the filter.
 */
function atEnd(state) {
  return state.i >= state.items.length - 1 && (!state.fetchPage || state.start + state.items.length >= state.count);
}
/**
 * Moves one image; past the end of the page it reads the neighbor page of the same filter (#851).
 * @param {LightboxState} state
 * @param {number} step 1 for the next image, -1 for the previous one.
 * @returns {Promise<void>} Settles when the move is done.
 */
function go(state, step) {
  const next = state.i + step;
  if (next >= 0 && next < state.items.length) { state.i = next; draw(state, step < 0 ? 'prev' : 'next'); return Promise.resolve(); }
  return state.fetchPage && !state.turning ? turn(state, step) : Promise.resolve();
}
/**
 * Reads the neighbor page of the filter and shows its first (or last) image.
 * @param {LightboxState} state
 * @param {number} step 1 for the next page, -1 for the previous one.
 */
async function turn(state, step) {
  const pageSize = state.size || state.items.length;
  const from = step > 0 ? state.start + state.items.length - state.left : Math.max(0, state.start - pageSize);
  state.turning = true;
  try {
    const page = await state.fetchPage(from);
    if (!page.items.length) return;
    const before = state.start;
    state.items = page.items;
    state.count = page.total;
    state.start = from;
    state.left = 0;
    state.i = step > 0 ? 0 : before - from - 1;   // the first page back may be shorter than the others
    draw(state, step < 0 ? 'prev' : 'next');
  } catch (err) { toastError(err); } finally { state.turning = false; }
}
/**
 * Leaves the image out of the project, or brings it back (the same calls as the Curation toolbar).
 * @param {LightboxState} state
 * @param {*} img The image shown.
 */
async function toggleExclusion(state, img) {
  const out = img.status !== 'excluded';
  try {
    await api('POST', `/projects/${state.projectId}/images/${out ? 'exclude' : 'restore'}`, { json: out ? { ids: [img.id], reason: 'manual' } : { ids: [img.id] } });
    img.status = out ? 'excluded' : 'active';
    img.excluded_reason = out ? 'manual' : '';
    if (state.listStatus && state.listStatus !== 'all') state.left += img.status === state.listStatus ? -1 : 1;   // #4531
    draw(state, 'exclusion');
    state.changed();
  } catch (err) { toastError(err); }
}
/**
 * The actions the step that opened the window offers on the image shown (none: no line).
 * @param {LightboxState} state The state of the window.
 * @param {*} img The image shown.
 * @returns {HTMLElement|null} The line of buttons, or null.
 */
function actionsOf(state, img) {
  const canAnnotate = state.annotate && img.status !== 'excluded';   // Open in annotator is the main action, in the foot
  return (state.edit && img.status !== 'excluded') || state.similar
    ? el('p', { class: 'lightbox-actions' },
      state.edit && img.status !== 'excluded'
        ? el('button', { type: 'button', class: canAnnotate ? 'btn' : 'btn primary', 'data-action': 'edit-fo', onclick: () => { lightbox.close(); state.edit(img); } },
          icon('fiftyone', 18), t('lightbox.edit_fo'))
        : null,
      state.similar
        ? el('button', { type: 'button', class: 'btn', 'data-action': 'similar', onclick: () => { lightbox.close(); state.similar(img); } },
          t('lightbox.similar'))
        : null)
    : null;
}
/**
 * The foot of the window (#4120): "Flag for review" with a reason for an image in the project (#4599) and the tags of
 * the image shown, editable when a grid opened it, then Close and Open in annotator (the main action).
 * @param {LightboxState} state The state of the window.
 * @param {*} img The image shown.
 * @returns {HTMLElement} The foot.
 */
function footOf(state, img) {
  let tags = null;
  if (state.onClose) {
    const editor = createTagEditor({ projectId: state.projectId, onChange: (change) => { applyTagChange([img], change); state.tagged = true; } });
    editor.show([img]);
    tags = el('section', { class: 'lightbox-tags', 'aria-label': t('tags.title') }, editor.node);
  }
  /* the server flags only the images in the project; a grid reads its page again after a flag (its filter may have one) */
  const flag = img.status === 'excluded' ? null : flagRow(state.projectId, img, () => { state.tagged = true; });
  const canAnnotate = state.annotate && img.status !== 'excluded';
  return el('div', { class: 'lightbox-foot' }, el('div', { class: 'lightbox-extra' }, flag, tags),
    el('div', { class: 'lightbox-foot-actions' },
      el('button', { type: 'button', class: 'btn', 'data-action': 'close', onclick: () => lightbox.close() }, t('common.close')),
      canAnnotate
        ? el('a', { class: 'btn primary', 'data-action': 'annotate', href: annotatorPath(state.projectId, { image: img.id }, false, placeOf(window.location.hash), window.location.search) },
          icon('edit', 18), t('lightbox.annotate'))
        : null));
}
/** Leaving the image out of the project (or bringing it back) apart from the actions, at the end of the panel: it is
 *  not the way on, and leaving out looks like what it is.
 *  @param {LightboxState} state The state of the window.
 *  @param {*} img The image shown.
 *  @returns {HTMLElement|null} The button in its own block, or null where the step cannot follow the change. */
function exclusionOf(state, img) {
  if (!state.changed) return null;
  const out = img.status === 'excluded';
  return el('div', { class: 'lightbox-danger' },
    el('button', { type: 'button', class: `btn ${out ? '' : 'danger-outline'}`.trim(), 'data-action': 'exclusion', onclick: () => toggleExclusion(state, img) },
      out ? t('lightbox.include') : t('lightbox.exclude')));
}
/** "Analyze in Curation": the next step of an image that no check has seen (#2516); the window closes first.
 *  @returns {HTMLElement} The link. */
function analyzeLink() {
  return el('a', { href: '#curation', 'data-action': 'analyze', onclick: (/** @type {Event} */ e) => {
    e.preventDefault();
    const go = () => { window.location.hash = '#curation'; };
    if (openState && openState.added) { window.addEventListener('popstate', go, { once: true }); lightbox.close(); }   // Back over the image's entry first
    else { lightbox.close(); go(); }
  } }, t('lightbox.analyze'));
}
/** What the window says of the image shown: its values, the suggested ones, its issues, the zero-shot class, its
 *  uniqueness and its metrics; each title only when there is something under it.
 *  @param {*} img The image shown.
 *  @param {Array<[string, number]>} metrics Its metrics that are numbers.
 *  @param {boolean} gallery Whether the window was opened from the gallery (an image not analyzed links to Curation).
 *  @param {HTMLElement|null} [typing] The fields of the values of a regression project (#3573), shown in place of the read-only values.
 *  @returns {Array<HTMLElement|null>} The titles and their content, in order (null for what is left out). */
function factsOf(img, metrics, gallery, typing = null) {
  return [
    typing || Object.keys(img.values || {}).length ? el('h3', null, t('lightbox.values')) : null,
    typing,
    !typing && Object.keys(img.values || {}).length
      ? el('dl', { class: 'facts compact' }, ...Object.entries(img.values).map(([k, v]) => el('div', null, el('dt', null, k), el('dd', null, shown(v)))))
      : null,
    Object.keys(img.suggested || {}).length ? el('h3', null, t('lightbox.suggested')) : null,
    Object.keys(img.suggested || {}).length
      ? el('dl', { class: 'facts compact' }, ...Object.entries(img.suggested).map(([k, s]) => el('div', null, el('dt', null, k), el('dd', null, `${shown(s.value)} · ${s.model || ''}`))))
      : null,
    el('h3', null, t('lightbox.issues')),
    (img.issues || []).length
      ? el('p', { class: 'thumb-tags' }, ...img.issues.map((x) => el('span', { class: `tag tag-${x}`, title: tr(`issue.${x}.help`, '') }, issueTag(x))))
      : el('p', { class: 'muted' }, t(metrics.length ? 'lightbox.no_issues' : 'lightbox.not_analyzed'), ...(metrics.length || !gallery ? [] : [' ', analyzeLink()])),
    img.zero_shot ? el('h3', null, t('lightbox.zero_shot')) : null,
    img.zero_shot
      ? el('p', null, el('strong', null, img.zero_shot.label), ' ', `${num(Math.round(img.zero_shot.confidence * 100))}%`, ' ', el('span', { class: 'muted' }, t('lightbox.zero_shot_help')))
      : null,
    typeof img.uniqueness === 'number' ? el('h3', null, t('lightbox.uniqueness')) : null,
    typeof img.uniqueness === 'number'
      ? el('p', null, el('strong', null, score(img.uniqueness)), ' ', el('span', { class: 'muted' }, t('lightbox.uniqueness_help')))
      : null,
    metrics.length ? el('h3', null, t('lightbox.metrics')) : null,
    metrics.length
      ? el('dl', { class: 'facts compact' }, ...metrics.map(([k, v]) => el('div', null, el('dt', null, tr(`metric.${k}`, k)), el('dd', null, nf1.format(v)))))
      : null,
  ];
}
/**
 * Draws the image shown. `focus` names the button that was used: the body is rebuilt, so focus is put back on it (or on the
 * other one at the ends) and the arrow keys, which listen on the dialog, keep working.
 * @param {LightboxState} state
 * @param {string|null} [focus] The button that was used (`prev`, `next`, `exclusion`...), or null.
 */
function draw(state, focus = null) {
  const img = state.items[state.i];
  if (state.gallery) state.added = showImageInAddress(img.id) || state.added;
  lightbox.setAttribute('aria-label', `${t('lightbox.title')}: ${img.name}`);   // the name of the image shown (#2064)
  const metrics = Object.entries(img.metrics || {}).filter(([, v]) => typeof v === 'number');
  const photo = el('img', { src: imageFileUrl(state.projectId, img.id), alt: img.name });
  const host = el('div', { class: 'lb-host' });   // the annotations, over the image (#339)
  const annots = el('div', { class: 'lb-annots', 'aria-live': 'polite', tabindex: '-1' });
  /* zoom and pan (#864): the image and its annotations move together */
  const zoomBox = el('div', { class: 'lb-zoom' }, photo, host);
  const view = el('div', { class: 'lb-view' }, zoomBox);
  state.zoom = null;
  const zoomButton = (label, text, keys, action, disabled) => el('button', { type: 'button', class: 'btn', 'aria-label': t(label), title: `${t(label)} (${keys})`, 'aria-keyshortcuts': keys, 'data-zoom': text, disabled, onclick: () => state.zoom && action(state.zoom) }, text);
  const zoomOut = zoomButton('lightbox.zoom_out', '−', '-', (z) => z.zoomBy(1 / ZOOM_STEP), true);
  const zoomIn = zoomButton('lightbox.zoom_in', '+', '+', (z) => z.zoomBy(ZOOM_STEP), false);
  const zoomFit = el('button', { type: 'button', class: 'btn', 'data-zoom': 'fit', title: `${t('lightbox.zoom_fit')} (0)`, 'aria-keyshortcuts': '0', disabled: true, onclick: () => state.zoom && state.zoom.fit() }, t('lightbox.zoom_fit'));
  /* the class of an image: shown unless the list of annotations already names them (a box or a mask has its own class) */
  const classBox = (img.classes || []).length
    ? el('div', { class: 'lb-classes' }, el('h3', null, t('lightbox.classes')),
      el('p', { class: 'thumb-tags' }, ...img.classes.map((c) => el('span', { class: 'chip static', translate: 'no' }, c))))
    : null;
  const tagBox = !state.onClose && (img.tags || []).length   // the tags of Apply tag… (#2520); a grid edits them in the foot (#4120)
    ? el('div', { class: 'lb-tags' }, el('h3', null, t('lightbox.tags')),
      el('p', { class: 'thumb-tags' }, ...img.tags.map((x) => el('span', { class: 'tag tag-user', translate: 'no' }, x))))
    : null;
  fill(lightbox,
    el('div', { class: 'lightbox-body' },
      el('div', { class: 'lightbox-stage' },
        el('button', { type: 'button', class: 'btn lb-nav', 'aria-label': t('lightbox.prev'), 'data-nav': 'prev', disabled: atStart(state), onclick: () => go(state, -1) }, '‹'),
        el('div', { class: 'lb-frame' }, view),
        el('div', { class: 'lb-zoom-bar', role: 'group', 'aria-label': t('lightbox.zoom') }, zoomOut, zoomIn, zoomFit),
        el('button', { type: 'button', class: 'btn lb-nav', 'aria-label': t('lightbox.next'), 'data-nav': 'next', disabled: atEnd(state), onclick: () => go(state, 1) }, '›')),
      el('aside', { class: 'lightbox-side' },
        el('div', { class: 'lightbox-head' },
          el('h2', { title: img.name }, ...breakableName(img.name)),
          el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), onclick: () => lightbox.close() }, icon('close'))),
        el('p', { class: 'muted lb-where' },
          el('span', { class: 'lb-position' }, t('lightbox.position', lightboxPositionText(state.start, state.i, state.items.length, state.count))),
          img.task && img.task.name ? el('span', { class: 'lb-task' }, ' · ', el('span', { class: 'sr-only' }, `${t('lightbox.task')}: `), img.task.name) : null,
          img.video && typeof img.time === 'number' ? el('span', { class: 'lb-time' }, ' · ', fmtClock(img.time), ' · ', t('video.frame_alt', { n: img.frame })) : null,
          /* an ignored image says so in the head, beside where it is (#4599) */
          img.status === 'excluded' ? el('span', { class: 'lb-excluded' }, ' ', el('span', { class: 'tag tag-excluded' }, exclusionReason(img.excluded_reason) || t('grid.excluded'))) : null),
        actionsOf(state, img),
        typeof img.distance === 'number' && img.distance > 0
          ? el('p', { class: 'muted small' }, t('lightbox.distance', { d: nf1.format(img.distance * 100) }))
          : null,
        img.width ? el('p', { class: 'muted' }, `${img.width} × ${img.height} px · ${fmtBytes(img.size_bytes || 0)}`) : null,
        annots,
        classBox,
        tagBox,
        ...factsOf(img, metrics, state.gallery, state.targets && state.targets.length ? valueLine(state.projectId, img, state.targets, state.onValue || undefined) : null),
        exclusionOf(state, img))),
    footOf(state, img));
  followImage(photo, host, { w: img.width, h: img.height });
  state.zoom = zoomable(view, zoomBox, {
    onChange: (v) => { zoomOut.disabled = v.s <= 1; zoomFit.disabled = v.s <= 1; zoomIn.disabled = v.s >= MAX_ZOOM; },
  });
  if (state.reading) state.reading.abort();
  const listed = () => { if (classBox) classBox.hidden = true; };
  state.reading = state.targets && state.targets.length ? null : state.evaluation == null ? mountAnnotations(state.projectId, img.id, host, annots, listed) : mountEvaluation(state.projectId, state.evaluation, img.id, host, annots, listed);
  if (focus === 'exclusion') {
    lightbox.querySelector('[data-action="exclusion"]').focus();
  } else if (focus) {
    const target = [focus, focus === 'prev' ? 'next' : 'prev'].map((k) => lightbox.querySelector(`[data-nav="${k}"]:not(:disabled)`)).find(Boolean);
    (target || lightbox.querySelector('.icon-btn')).focus();
  }
}
