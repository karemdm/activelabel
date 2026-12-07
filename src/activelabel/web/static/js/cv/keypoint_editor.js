// @ts-check
/* The point editor of the lightbox (#807): the keypoints of one image, edited inside ActiveLabel, because the
   FiftyOne App cannot edit keypoints. Drag a point to move it; each point's state (visible, hidden, not labeled)
   is a select in the side panel. Every change is saved at once (PUT .../labels with the revision read) and can
   be undone, so there is no separate review step; the server then marks the image for CVAT and rewrites its
   FiftyOne sample (docs/ANNOTATION.md). The label logic is plain functions; the DOM part only places them. */
import { api } from '../shell/api.js';
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { classColour } from './viewer_labels.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
/** The states of a point, in the order of the select: COCO visibility 2 (visible), 1 (hidden), 0 (not labeled). */
export const VISIBILITY = [2, 1, 0];

const unit = (v) => Math.round(Math.min(1, Math.max(0, Number(v) || 0)) * 1e6) / 1e6;
const copy = (labels) => labels.map((lb) => ({ ...lb, ...(Array.isArray(lb.keypoints) ? { keypoints: lb.keypoints.map((p) => p.slice()) } : {}) }));

/** The objects of the image that have points: `[{at, label}]`, `at` being the place of the label in `labels`. */
export const posed = (labels) => (labels || []).map((label, at) => ({ at, label })).filter(({ label }) => Array.isArray(label.keypoints) && label.keypoints.length);

/** A copy of `labels` where point `pi` of label `li` is at `x, y` (relative 0..1, kept inside the image); a point
 *  that was not labeled becomes visible. */
export function movePoint(labels, li, pi, x, y) {
  const out = copy(labels);
  const p = out[li].keypoints[pi];
  out[li].keypoints[pi] = [unit(x), unit(y), p[2] > 0 ? p[2] : 2];
  return out;
}

/** Where a point that was not labeled is put when it is given a state: the centre of its object's box, or of the
 *  image when the object has no box. */
export function placeFor(label) {
  const b = label.bbox;
  return Array.isArray(b) && b.length === 4 ? [unit(b[0] + b[2] / 2), unit(b[1] + b[3] / 2)] : [0.5, 0.5];
}

/** A copy of `labels` where point `pi` of label `li` has visibility `v` (2, 1 or 0). A point that was not labeled
 *  is placed at `placeFor` (then dragged where it belongs); one that becomes "not labeled" is reset to 0, 0. */
export function setVisibility(labels, li, pi, v) {
  const out = copy(labels);
  const p = out[li].keypoints[pi];
  if (v === 0) out[li].keypoints[pi] = [0, 0, 0];
  else out[li].keypoints[pi] = p[2] > 0 ? [p[0], p[1], v] : [...placeFor(out[li]), v];
  return out;
}

/** The relative place (0..1, inside the image) of a pointer at `clientX, clientY` over a layer whose box is `rect`. */
export function pointAt(rect, clientX, clientY) {
  if (!(rect && rect.width > 0 && rect.height > 0)) return [0, 0];
  return [unit((clientX - rect.left) / rect.width), unit((clientY - rect.top) / rect.height)];
}

/** The body of the PUT: every label as GET gave it (track, score, model, tags and attributes kept), only the
 *  fields the API takes. */
export function forSave(labels) {
  const keys = ['label', 'bbox', 'polygons', 'keypoints', 'track', 'score', 'model', 'tags', 'attributes'];
  return labels.map((lb) => Object.fromEntries(keys.filter((k) => lb[k] !== undefined && lb[k] !== null).map((k) => [k, lb[k]])));
}

/** The name of point `i` (the project's names, or its number counted from 1). */
export const pointName = (names, i) => (names && names[i]) || t('kpedit.point_n', { n: i + 1 });

const svg = (tag, attrs) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
};

/** Edits the points of image `imageId` in `host` (the layer over the photo) and `panel` (the side panel). `onClose()`
 *  is called by *Done*; `onSaved()` after each save. Returns `{abort}`, which stops the reading of the labels. */
export function keypointEditor(projectId, imageId, host, panel, { onClose = () => {}, onSaved = () => {} } = {}) {
  const controller = new AbortController();
  const path = `/projects/${projectId}/images/${encodeURIComponent(imageId)}/labels`;
  let data = null;          // GET's answer; `labels` and `revision` follow each save
  const undo = [];          // the labels before each save, newest last
  let saving = Promise.resolve();
  let selected = null;      // `${li}:${pi}` of the point last touched (outlined)

  /** Saves `next` (the whole list of the image); `remember` keeps the labels before it for *Undo*. */
  function save(next, remember = true) {
    const before = data.labels;
    data.labels = next;
    draw();
    saving = saving.then(async () => {
      try {
        const r = await api('PUT', path, { json: { labels: forSave(next), revision: data.revision } });
        data.revision = r.revision;
        if (remember) undo.push(before);
        drawPanel();
        onSaved();
      } catch (err) {
        if (err.status === 409) toast(t('kpedit.changed'), 'error', 8000); else toastError(err);
        await reload();
      }
    });
    return saving;
  }

  async function reload() {
    try {
      const fresh = await api('GET', path, { signal: controller.signal });
      data = fresh;
      undo.length = 0;
      draw();
    } catch (err) {
      if (!err || err.name !== 'AbortError') fill(panel, el('p', { class: 'muted' }, t('lightbox.annot_error')));
    }
  }

  function dragHandle(handle, li, pi) {
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      selected = `${li}:${pi}`;
      handle.setPointerCapture(e.pointerId);
      const rect = host.getBoundingClientRect();
      let last = null;
      const move = (ev) => {
        last = pointAt(rect, ev.clientX, ev.clientY);
        Object.assign(handle.style, { left: `${last[0] * 100}%`, top: `${last[1] * 100}%` });
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        handle.removeEventListener('pointercancel', up);
        if (last) save(movePoint(data.labels, li, pi, last[0], last[1]));
        else draw();
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
      handle.addEventListener('pointercancel', up);
    });
  }

  function drawLayer() {
    const names = (data.keypoints && data.keypoints.names) || [];
    const skeleton = (data.keypoints && data.keypoints.skeleton) || [];
    const drawing = svg('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', class: 'lb-svg', 'aria-hidden': 'true' });
    const layer = el('div', { class: 'lb-layer kpe-layer' }, drawing);
    for (const { at, label } of posed(data.labels)) {
      const colour = classColour(data.classes, label.label);
      const pts = label.keypoints;
      for (const [a, b] of skeleton) {
        if (pts[a] && pts[b] && pts[a][2] > 0 && pts[b][2] > 0) {
          drawing.appendChild(svg('line', { class: 'lb-line', style: `--c:${colour}`, 'vector-effect': 'non-scaling-stroke',
            x1: pts[a][0] * 100, y1: pts[a][1] * 100, x2: pts[b][0] * 100, y2: pts[b][1] * 100 }));
        }
      }
      pts.forEach((p, pi) => {
        if (!(p[2] > 0)) return;
        const handle = el('span', {
          class: `kpe-handle${p[2] === 1 ? ' is-hidden' : ''}${selected === `${at}:${pi}` ? ' is-selected' : ''}`,
          role: 'img', 'aria-label': `${label.label} · ${pointName(names, pi)}`, title: pointName(names, pi),
          'data-point': `${at}:${pi}`, style: `--c:${colour};left:${p[0] * 100}%;top:${p[1] * 100}%`,
        });
        dragHandle(handle, at, pi);
        layer.appendChild(handle);
      });
    }
    host.classList.add('is-editing');
    fill(host, layer);
  }

  function drawPanel() {
    const names = (data.keypoints && data.keypoints.names) || [];
    const objects = posed(data.labels);
    const seen = new Map();
    const undoBtn = el('button', { type: 'button', class: 'btn', 'data-action': 'kp-undo', disabled: !undo.length,
      onclick: () => { if (undo.length) save(undo.pop(), false); } }, t('kpedit.undo'));
    fill(panel,
      el('div', { class: 'lb-annots-head' }, el('h3', null, t('kpedit.title')),
        el('button', { type: 'button', class: 'btn primary small', 'data-action': 'kp-done', onclick: () => onClose() }, t('kpedit.done'))),
      objects.length ? el('p', { class: 'muted small' }, t('kpedit.hint')) : null,
      objects.length
        ? el('div', { class: 'kpe-objects' }, ...objects.map(({ at, label }) => {
          const n = (seen.get(label.label) || 0) + 1;
          seen.set(label.label, n);
          return el('fieldset', { class: 'kpe-object' },
            el('legend', null, el('span', { class: 'lb-swatch', style: `--c:${classColour(data.classes, label.label)}`, 'aria-hidden': 'true' }), `${label.label} ${n}`),
            ...label.keypoints.map((p, pi) => {
              const id = `kpe-${at}-${pi}`;
              const select = el('select', { id, 'data-point': `${at}:${pi}`,
                onchange: () => { selected = `${at}:${pi}`; save(setVisibility(data.labels, at, pi, Number(select.value))); } },
                ...VISIBILITY.map((v) => el('option', { value: String(v), selected: (p[2] || 0) === v }, t(`kpedit.v${v}`))));
              return el('div', { class: 'kpe-row' }, el('label', { for: id }, pointName(names, pi)), select);
            }));
        }))
        : el('p', { class: 'muted', 'data-empty': 'kpedit' }, t('kpedit.none')),
      el('div', { class: 'kpe-actions' }, undoBtn));
  }

  function draw() {
    if (!data) return;
    drawLayer();
    drawPanel();
  }

  fill(panel, el('p', { class: 'muted' }, t('common.loading')));
  reload();
  return {
    abort: () => { controller.abort(); host.classList.remove('is-editing'); },
    /** Resolves when the saves asked so far are done (tests and the lightbox's *Done*). */
    settled: () => saving,
  };
}
