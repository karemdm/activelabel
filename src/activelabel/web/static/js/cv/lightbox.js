// @ts-check
/* The image window of the grids: one image large, with its labels, its position among the images of the filter, its
 * facts, the zoom and the actions of the step that opened it (Edit in FiftyOne, Show similar, Exclude / Include,
 * Edit points). */
import { shown, score } from './grid.js';
import { keypointEditor } from './keypoint_editor.js';
import { breakableName, issueTag } from './names.js';
import { followImage, mountAnnotations } from './viewer_labels.js';
import { MAX_ZOOM, ZOOM_STEP, zoomable } from './zoom.js';
import { api } from '../shell/api.js';
import { el, fill, icon } from '../shell/dom.js';
import { fmtBytes, nf1, num, t, tr } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';

let lightbox = null;  // one lightbox dialog, reused

/** The position the lightbox says ("9 of 105"): `items` is one page of the grid, which starts at `offset` among
 *  `total` images (all of them when `total` is not given). */
export const lightboxPosition = (offset, index, count, total = null) => ({ n: (offset || 0) + index + 1, total: total ?? count });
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
 *   called after one is done, and when the window closes after points were saved.
 * @param {boolean} [options.points] Adds "Edit points" (a keypoints project, #807): the points become draggable and
 *   each change is saved at once (see keypoint_editor.js).
 * @param {boolean} [options.editing] Opens the window with the point editor on (the link of "Editar no ActiveLabel"
 *   in the FiftyOne App).
 * @param {(offset: number) => Promise<{items: object[], total: number}>} [options.fetchPage] Answers a page of the
 *   filter the grid had when it opened; with it the window goes on past the page, `size` images at a time (#851).
 * @param {number} [options.size] The images of one page of `fetchPage`.
 * @param {(shown: {position: number, id: string}) => void} [options.onClose] Gets the position and id of the image
 *   shown last.
 * @returns {void}
 */
export function openLightbox(projectId, pageItems, index, { edit = null, similar = null, offset = 0, total = null, changed = null, points = false, editing = false, fetchPage = null, size = 0, onClose = null } = {}) {
  let items = pageItems.slice();   // the grid redraws its own list when the filter changes: the window keeps this page
  let start = offset;              // where `items` begin among the `count` images of the filter
  let count = total ?? items.length;
  let turning = false;             // a neighbour page is being read
  if (!lightbox) {
    lightbox = el('dialog', { class: 'lightbox', 'aria-label': t('lightbox.title') });
    document.body.appendChild(lightbox);
    lightbox.addEventListener('click', (e) => { if (e.target === lightbox) lightbox.close(); });
  }
  let i = index;
  let reading = null;  // the request for the labels of the image shown (or its point editor): one per image opened
  let editingPoints = points && editing;   // the point editor stays on from one image to the next
  let pointsSaved = false;
  let zoom = null;   // the zoom of the image shown (none while its points are edited): the buttons and the keys use it
  const atStart = () => i === 0 && (!fetchPage || start === 0);
  const atEnd = () => i >= items.length - 1 && (!fetchPage || start + items.length >= count);
  /** Moves one image; past the end of the page it reads the neighbour page of the same filter (#851). */
  function go(step) {
    const next = i + step;
    if (next >= 0 && next < items.length) { i = next; draw(step < 0 ? 'prev' : 'next'); return Promise.resolve(); }
    return fetchPage && !turning ? turn(step) : Promise.resolve();
  }
  async function turn(step) {
    const pageSize = size || items.length;
    const from = step > 0 ? start + items.length : Math.max(0, start - pageSize);
    turning = true;
    try {
      const page = await fetchPage(from);
      if (!page.items.length) return;
      const before = start;
      items = page.items;
      count = page.total;
      start = from;
      i = step > 0 ? 0 : before - from - 1;   // the first page back may be shorter than the others
      draw(step < 0 ? 'prev' : 'next');
    } catch (err) { toastError(err); } finally { turning = false; }
  }
  /** Leaves the image out of the project, or brings it back (the same calls as the Curation toolbar). */
  async function toggleExclusion(img) {
    const out = img.status !== 'excluded';
    try {
      await api('POST', `/projects/${projectId}/images/${out ? 'exclude' : 'restore'}`, { json: out ? { ids: [img.id], reason: 'manual' } : { ids: [img.id] } });
      img.status = out ? 'excluded' : 'active';
      if (!out) img.excluded_reason = '';
      draw('exclusion');
      changed();
    } catch (err) { toastError(err); }
  }
  /* `focus` names the button that was used: the body is rebuilt, so focus is put back on it (or on the other
     one at the ends) and the arrow keys, which listen on the dialog, keep working */
  function draw(focus = null) {
    const img = items[i];
    const metrics = Object.entries(img.metrics || {}).filter(([, v]) => typeof v === 'number');
    const canPoints = points && img.status !== 'excluded';
    if (!canPoints) editingPoints = false;
    const photo = el('img', { src: `/api/projects/${projectId}/images/${img.id}/file`, alt: img.name });
    const host = el('div', { class: 'lb-host' });   // the annotations, over the image (#339)
    const annots = el('div', { class: 'lb-annots', 'aria-live': 'polite', tabindex: '-1' });
    /* zoom and pan (#864): the image and its annotations move together; the point editor keeps the whole image */
    const zoomBox = el('div', { class: 'lb-zoom' }, photo, host);
    const view = el('div', { class: 'lb-view' }, zoomBox);
    zoom = null;
    const zoomButton = (label, text, keys, action, disabled) => el('button', { type: 'button', class: 'btn', 'aria-label': t(label), title: `${t(label)} (${keys})`, 'aria-keyshortcuts': keys, 'data-zoom': text, disabled, onclick: () => zoom && action(zoom) }, text);
    const zoomOut = zoomButton('lightbox.zoom_out', '−', '-', (z) => z.zoomBy(1 / ZOOM_STEP), true);
    const zoomIn = zoomButton('lightbox.zoom_in', '+', '+', (z) => z.zoomBy(ZOOM_STEP), false);
    const zoomFit = el('button', { type: 'button', class: 'btn', 'data-zoom': 'fit', title: `${t('lightbox.zoom_fit')} (0)`, 'aria-keyshortcuts': '0', disabled: true, onclick: () => zoom && zoom.fit() }, t('lightbox.zoom_fit'));
    fill(lightbox,
      el('div', { class: 'lightbox-body' },
        el('div', { class: 'lightbox-stage' },
          el('button', { type: 'button', class: 'btn lb-nav', 'aria-label': t('lightbox.prev'), 'data-nav': 'prev', disabled: atStart(), onclick: () => go(-1) }, '‹'),
          el('div', { class: 'lb-frame' }, view),
          editingPoints ? null : el('div', { class: 'lb-zoom-bar', role: 'group', 'aria-label': t('lightbox.zoom') }, zoomOut, zoomIn, zoomFit),
          el('button', { type: 'button', class: 'btn lb-nav', 'aria-label': t('lightbox.next'), 'data-nav': 'next', disabled: atEnd(), onclick: () => go(1) }, '›')),
        el('aside', { class: 'lightbox-side' },
          el('div', { class: 'lightbox-head' },
            el('h2', { title: img.name }, ...breakableName(img.name)),
            el('button', { type: 'button', class: 'icon-btn', 'aria-label': t('common.close'), onclick: () => lightbox.close() }, icon('close'))),
          el('p', { class: 'muted lb-where' },
            el('span', { class: 'lb-position' }, t('lightbox.position', lightboxPositionText(start, i, items.length, count))),
            img.task ? el('span', { class: 'lb-task' }, ' · ', el('span', { class: 'sr-only' }, `${t('lightbox.task')}: `), img.task.name) : null),
          (edit && img.status !== 'excluded') || (canPoints && !editingPoints) || similar || changed
            ? el('p', { class: 'lightbox-actions' },
              canPoints && !editingPoints
                ? el('button', { type: 'button', class: 'btn primary', 'data-action': 'edit-points', onclick: () => { editingPoints = true; draw('points'); } },
                  icon('edit', 18), t('lightbox.edit_points'))
                : null,
              edit && img.status !== 'excluded'
                ? el('button', { type: 'button', class: 'btn primary', 'data-action': 'edit-fo', onclick: () => { lightbox.close(); edit(img); } },
                  icon('fiftyone', 18), t('lightbox.edit_fo'))
                : null,
              similar
                ? el('button', { type: 'button', class: 'btn', 'data-action': 'similar', onclick: () => { lightbox.close(); similar(img); } },
                  t('lightbox.similar'))
                : null,
              changed
                ? el('button', { type: 'button', class: 'btn', 'data-action': 'exclusion', onclick: () => toggleExclusion(img) },
                  img.status === 'excluded' ? t('lightbox.include') : t('lightbox.exclude'))
                : null)
            : null,
          typeof img.distance === 'number' && img.distance > 0
            ? el('p', { class: 'muted small' }, t('lightbox.distance', { d: nf1.format(img.distance * 100) }))
            : null,
          img.width ? el('p', { class: 'muted' }, `${img.width} × ${img.height} px · ${fmtBytes(img.size_bytes || 0)}`) : null,
          annots,
          img.status === 'excluded' ? el('p', null, el('span', { class: 'tag tag-excluded' }, t('grid.excluded')), img.excluded_reason ? ` ${img.excluded_reason}` : '') : null,
          (img.classes || []).length ? el('h3', null, t('lightbox.classes')) : null,
          (img.classes || []).length ? el('p', { class: 'thumb-tags' }, ...img.classes.map((c) => el('span', { class: 'chip static' }, c))) : null,
          Object.keys(img.values || {}).length ? el('h3', null, t('lightbox.values')) : null,
          Object.keys(img.values || {}).length
            ? el('dl', { class: 'facts compact' }, ...Object.entries(img.values).map(([k, v]) => el('div', null, el('dt', null, k), el('dd', null, shown(v)))))
            : null,
          Object.keys(img.suggested || {}).length ? el('h3', null, t('lightbox.suggested')) : null,
          Object.keys(img.suggested || {}).length
            ? el('dl', { class: 'facts compact' }, ...Object.entries(img.suggested).map(([k, s]) => el('div', null, el('dt', null, k), el('dd', null, `${shown(s.value)} · ${s.model || ''}`))))
            : null,
          el('h3', null, t('lightbox.issues')),
          (img.issues || []).length
            ? el('p', { class: 'thumb-tags' }, ...img.issues.map((x) => el('span', { class: `tag tag-${x}`, title: tr(`issue.${x}.help`, '') }, issueTag(x))))
            : el('p', { class: 'muted' }, t(metrics.length ? 'lightbox.no_issues' : 'lightbox.not_analyzed')),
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
            : null)));
    followImage(photo, host, { w: img.width, h: img.height });
    if (!editingPoints) {
      zoom = zoomable(view, zoomBox, {
        onChange: (v) => { zoomOut.disabled = v.s <= 1; zoomFit.disabled = v.s <= 1; zoomIn.disabled = v.s >= MAX_ZOOM; },
      });
    }
    if (reading) reading.abort();
    reading = editingPoints
      ? keypointEditor(projectId, img.id, host, annots, {
        onClose: () => { editingPoints = false; draw('points-done'); },
        onSaved: () => { pointsSaved = true; },
      })
      : mountAnnotations(projectId, img.id, host, annots);
    if (focus === 'points') {
      lightbox.querySelector('.lb-annots').focus();
    } else if (focus === 'points-done') {
      const again = lightbox.querySelector('[data-action="edit-points"]');
      if (again) again.focus();
    } else if (focus === 'exclusion') {
      lightbox.querySelector('[data-action="exclusion"]').focus();
    } else if (focus) {
      const target = [focus, focus === 'prev' ? 'next' : 'prev'].map((k) => lightbox.querySelector(`[data-nav="${k}"]:not(:disabled)`)).find(Boolean);
      (target || lightbox.querySelector('.icon-btn')).focus();
    }
  }
  draw();
  if (!lightbox.open) {
    lightbox.showModal();
    /* the focus starts on a control (the next image, or Close), so the arrow keys and Esc work at once (#864) */
    const first = /** @type {HTMLElement} */ (lightbox.querySelector('[data-nav="next"]:not(:disabled)') || lightbox.querySelector('.lightbox-head .icon-btn'));
    if (first) first.focus();
  }
  lightbox.onclose = () => {
    if (reading) reading.abort();
    if (pointsSaved && changed) changed();
    if (onClose) onClose({ position: start + i, id: items[i].id });
  };
  lightbox.onkeydown = (e) => {
    if (e.key === 'ArrowLeft' && !atStart()) go(-1);
    if (e.key === 'ArrowRight' && !atEnd()) go(1);
    /* 0 fits the image, + and - zoom around the centre (#864); a field keeps its keys */
    const from = /** @type {Element} */ (e.target);
    const typing = from && typeof from.closest === 'function' && from.closest('input, textarea, select, [contenteditable="true"]');
    const zoomKey = { 0: () => zoom.fit(), '+': () => zoom.zoomBy(ZOOM_STEP), '=': () => zoom.zoomBy(ZOOM_STEP), '-': () => zoom.zoomBy(1 / ZOOM_STEP) }[e.key];
    if (zoom && zoomKey && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); zoomKey(); }
  };
}
