// @ts-check
/* The Shapes tab of the annotator (#1661), as in Continuous Learning (components/shape-list.js): one row per shape of
 * the image on screen (a box, a polygon or a pose), with the swatch and the name of its class, its number and its size
 * or points; a suggestion of a model says so. A click on a row selects the shape on the canvas (and the canvas
 * selecting a shape selects its row). The arrows, Home and End move between the rows; Enter or Space selects; Delete
 * deletes. The class color is only the swatch: rows are never tinted. With hundreds of shapes the list scrolls and the
 * selected row is kept in view. The eye of a row hides its shape (with Shift: shows only its class, shape_visibility.js)
 * and the eye of the header hides every shape, like H. As in Continuous Learning (#4085) a row ends with where the shape
 * came from (you, confirmed, corrected, batch) and the buttons Duplicate and Delete (Reject on a suggestion); the eye
 * and the buttons show on hover, on focus and on the selected row (always on a touch screen). The title counts the
 * shapes and, apart, the suggestions ("2 boxes on this image · 1 suggestion"). A box of a track says its ID after its size,
 * and a box filled between keyframes says "filled" in place of its origin (#4362, as the Shapes tab of Continuous
 * Learning); the group of the track of the selected box (track_panel.js) sits under the list. */
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { isPrediction } from '../common/labels.js';
import { isFilled, trackMark, trackNo } from './box_tracks.js';

/**
 * A row of the list.
 * @typedef {{place: number, name: string, detail: string, suggested: boolean, source: string, track?: number, filled?: boolean}} ShapeRow
 */

/** The icon of where a shape came from (`source` of the label, labels/provenance.py), as Continuous Learning's SOURCE_ICON. */
export const SOURCE_ICON = /** @type {Record<string, string>} */ ({ human: 'person', corrected: 'edit', confirmed: 'check', accepted_batch: 'check' });

/**
 * The size of a box in pixels of the image ("120 × 80 px"), or in percent when the image size is not known.
 * @param {number[]} box The box `[x, y, w, h]`, in fractions of the image.
 * @param {{width: number, height: number}|null} size The image in pixels.
 * @returns {string} The size.
 */
export function boxSize(box, size) {
  if (!size) return `${num(Math.round(box[2] * 100))} × ${num(Math.round(box[3] * 100))} %`;
  return `${num(Math.round(box[2] * size.width))} × ${num(Math.round(box[3] * size.height))} px`;
}

/**
 * What a row says after the class: the size of a box, the points of a polygon, the points placed of a pose.
 * @param {string} task The project type.
 * @param {any} label The label.
 * @param {{width: number, height: number}|null} size The image in pixels.
 * @returns {string|null} The detail, or null when the label has no shape of that type (it gets no row).
 */
export function shapeDetail(task, label, size) {
  if (task === 'detection') return Array.isArray(label.bbox) && label.bbox.length === 4 ? boxSize(label.bbox, size) : null;
  if (task === 'segmentation') {
    const rings = Array.isArray(label.polygons) ? label.polygons.filter((r) => Array.isArray(r) && r.length >= 3) : [];
    return rings.length ? tn('annotator.shape_points', rings.reduce((sum, r) => sum + r.length, 0)) : null;
  }
  if (task === 'keypoints') {
    const points = Array.isArray(label.keypoints) ? label.keypoints : [];
    if (!points.length) return null;
    return t('annotator.shape_placed', { n: num(points.filter((p) => Number(p?.[2]) > 0).length), total: num(points.length) });
  }
  return null;
}

/**
 * The rows of the labels of an image: one per label with a shape of the project type, in the order of the labels; a
 * box of a track also carries its track and whether it was filled between keyframes (#4362).
 * @param {string} task The project type.
 * @param {any[]} labels The labels of the image.
 * @param {{width: number, height: number}|null} size The image in pixels.
 * @returns {ShapeRow[]} The rows.
 */
export function shapeRows(task, labels, size) {
  return labels.flatMap((label, place) => {
    const detail = shapeDetail(task, label, size);
    if (detail === null) return [];
    const row = { place, name: String(label.label ?? ''), detail, suggested: isPrediction(label), source: String(label.source || 'human') };
    return [label.track ? { ...row, track: Number(label.track), filled: isFilled(label) } : row];
  });
}

/**
 * The text of a key for the shapes of the list: `box_*` where the shapes are boxes (detection), `shape_*` otherwise.
 * @param {any} s The state of the list.
 * @param {string} rest The end of the key (duplicate_one, delete_one, reject_one).
 * @returns {string} The key.
 */
const noun = (s, rest) => `annotator.${s.boxes ? 'box' : 'shape'}_${rest}`;

/**
 * A button of a row (Duplicate, Delete, Reject): it acts on its shape without selecting the row first.
 * @param {string} kind Its class (`annot-shape-copy`, `annot-shape-remove`, `annot-shape-reject`).
 * @param {string} name Its icon.
 * @param {string} label Its accessible name and tooltip.
 * @param {string} tab Its tabindex: "0" on the row the Tab key lands on, as Continuous Learning.
 * @param {() => void} act What it does.
 * @returns {HTMLElement} The button.
 */
function rowButton(kind, name, label, tab, act) {
  return el('button', { type: 'button', class: `icon-btn small ${kind}`, tabindex: tab, 'aria-label': label, title: label,
    onclick: (/** @type {MouseEvent} */ event) => { event.stopPropagation(); act(); } }, icon(name, 16));
}

/**
 * The buttons at the end of a row: Duplicate and Delete for a shape, Reject for a suggestion (#4085, Continuous Learning actionsOf).
 * @param {any} s The state of the list.
 * @param {ShapeRow} row The row.
 * @param {string} number Its number ("#2").
 * @param {string} tab The tabindex of the buttons.
 * @returns {HTMLElement} The group of buttons.
 */
function rowActions(s, row, number, tab) {
  const words = { name: row.name, number };
  const buttons = row.suggested
    ? [rowButton('annot-shape-reject', 'close', t(noun(s, 'reject_one'), words), tab, () => s.onDelete(row.place))]
    : [rowButton('annot-shape-copy', 'copy', t(noun(s, 'duplicate_one'), words), tab, () => s.onDuplicate(row.place)),
      rowButton('annot-shape-remove', 'trash', t(noun(s, 'delete_one'), words), tab, () => s.onDelete(row.place))];
  return el('span', { class: 'annot-shape-actions' }, ...buttons);
}

/**
 * Where a shape came from, after its name: the icon of its origin, or the word "suggestion" for a model's suggestion
 * ("filled" for a box filled between keyframes, with what it counts as and how to make it a keyframe in its tooltip).
 * @param {ShapeRow} row The row.
 * @returns {HTMLElement} The mark.
 */
function sourceMark(row) {
  if (row.suggested) return el('span', { class: 'annot-shape-tag' }, t('annotator.shape_suggested'));
  if (row.filled) {   // the dashed swatch of the legend of the track, as narrow as the origin icon so the buttons of the row cover it whole
    return el('span', { class: 'annot-shape-source is-filled', title: t('tracks.filled_note') },
      el('span', { class: 'annot-track-swatch is-filled', 'aria-hidden': 'true' }), el('span', { class: 'sr-only' }, t('tracks.filled_short')));
  }
  const said = t(`annotator.shape_source_${row.source in SOURCE_ICON ? row.source : 'human'}`);
  return el('span', { class: 'annot-shape-source muted', title: said }, icon(SOURCE_ICON[row.source] ?? 'person', 14), el('span', { class: 'sr-only' }, said));
}

/**
 * The eye of a row: it hides or shows the shape (with Shift: shows only its class) without selecting the row.
 * @param {any} s The state of the list.
 * @param {ShapeRow} row The row.
 * @param {string} number Its number ("#2").
 * @param {boolean} off Whether the shape is hidden.
 * @returns {HTMLElement} The button.
 */
function eyeButton(s, row, number, off) {
  const label = t('annotator.shape_hide_one', { name: row.name, number });
  return el('button', {
    type: 'button', class: 'icon-btn small annot-shape-eye', tabindex: '-1', 'aria-pressed': String(off), 'aria-label': label,
    title: `${label} (${t('annotator.shape_hide_hint')})`,
    onclick: (/** @type {MouseEvent} */ event) => { event.stopPropagation(); s.onEye(row.place, event.shiftKey); },
  }, icon(off ? 'eye_off' : 'eye', 16));
}

/**
 * The row of a shape.
 * @param {any} s The state of the list.
 * @param {ShapeRow} row The row.
 * @param {number} index Its place in the list.
 * @returns {HTMLElement} The row.
 */
function rowElement(s, row, index) {
  const chosen = row.place === s.selected;
  const number = `#${num(index + 1)}`;
  const focusable = chosen || (s.selected === null && index === 0);
  const off = s.hidden.has(row.place);
  const origin = row.suggested ? t('annotator.shape_suggested') : row.filled ? t('tracks.filled') : t(`annotator.shape_source_${row.source in SOURCE_ICON ? row.source : 'human'}`);
  const mark = row.track ? trackMark(row) : '';
  const track = row.track ? `, ${t('tracks.named', { track: trackNo(row.track) })}` : '';
  return el('li', {
    class: `annot-shape${row.suggested ? ' is-suggestion' : ''}${off ? ' is-hidden' : ''}`, role: 'option', tabindex: focusable ? '0' : '-1', 'aria-selected': String(chosen), 'data-place': String(row.place),
    'aria-label': `${row.name} ${number}, ${row.detail}, ${origin}${track}${off ? `, ${t('annotator.shape_hidden')}` : ''}`, title: `${row.name} ${number}, ${row.detail}`,
    onclick: () => s.onSelect(row.place),
  },
  eyeButton(s, row, number, off),
  el('span', { class: 'annot-shape-swatch', style: `--c:${s.colorOf(row.name)}`, 'aria-hidden': 'true' }),
  el('span', { class: 'annot-shape-name' }, el('span', { translate: 'no' }, row.name), ' ', el('span', { class: 'annot-shape-meta muted' }, [number, row.detail, mark].filter(Boolean).join(' · '))),   // the name and its details wrap, never cut (#4085)
  sourceMark(row),
  rowActions(s, row, number, focusable ? '0' : '-1'));
}

/**
 * Moves between the rows with the arrows, Home and End; selects with Enter or Space; deletes with Delete.
 * @param {any} s The state of the list.
 * @param {KeyboardEvent} event The key.
 */
function onKey(s, event) {
  const rows = /** @type {HTMLElement[]} */ ([...s.list.children]);
  const at = rows.indexOf(/** @type {HTMLElement} */ (event.target));
  if (at < 0) return;
  const moves = /** @type {Record<string, number>} */ ({ ArrowDown: Math.min(rows.length - 1, at + 1), ArrowUp: Math.max(0, at - 1), Home: 0, End: rows.length - 1 });
  const place = Number(rows[at].dataset.place);
  if (event.key in moves) {
    rows.forEach((row, i) => { row.tabIndex = i === moves[event.key] ? 0 : -1; });
    rows[moves[event.key]].focus();
  } else if (event.key === 'Enter' || event.key === ' ') s.onSelect(place);
  else if (event.key === 'Delete' || event.key === 'Backspace') s.onDelete(place);
  else return;
  event.preventDefault();
  event.stopPropagation();   // the keys of the list, not the shortcuts of the canvas
}

/**
 * Copies the values of a new attribute form into the one on screen, control by control (same `data-attr`).
 * @param {HTMLElement} shown The form on screen.
 * @param {HTMLElement} next The form of the labels now.
 */
function syncControls(shown, next) {
  const mineByName = new Map([...shown.querySelectorAll('[data-attr]')].map((c) => [c.getAttribute('data-attr'), /** @type {HTMLInputElement} */ (c)]));
  for (const control of /** @type {NodeListOf<HTMLInputElement>} */ (next.querySelectorAll('[data-attr]'))) {
    const mine = mineByName.get(control.getAttribute('data-attr'));
    if (!mine) continue;
    mine.disabled = control.disabled;
    if (mine.type === 'checkbox') mine.checked = control.checked;
    else if (mine !== document.activeElement) mine.value = control.value;   // what is being typed stays
  }
}

/**
 * Shows what belongs to the selected shape under the list. A form with the same `data-key` as the one on screen (the
 * same class and attributes) only takes the new values, so a change saved while Tab moves the focus, or while the
 * person types, never loses the control in use; another one replaces it, and the control that had the focus (by its
 * `data-attr`) keeps it.
 * @param {HTMLElement} box The place under the list.
 * @param {HTMLElement|null} node What to show, or null for nothing.
 */
function setDetails(box, node) {
  const shown = /** @type {HTMLElement|null} */ (box.firstElementChild);
  if (node && shown && node.dataset.key && shown.dataset.key === node.dataset.key) {
    syncControls(shown, node);
    box.hidden = false;
    return;
  }
  const focused = /** @type {HTMLElement|null} */ (box.contains(document.activeElement) ? document.activeElement : null);
  const name = focused?.getAttribute('data-attr') ?? null;
  fill(box, node);
  box.hidden = !node;
  if (name === null) return;
  const same = [...box.querySelectorAll('[data-attr]')].find((control) => control.getAttribute('data-attr') === name);
  /** @type {HTMLElement|undefined} */ (same)?.focus({ preventScroll: true });
}

/**
 * Draws the eye of the header: closed while every shape is hidden (H).
 * @param {any} s The state of the list.
 */
function paintEyeAll(s) {
  const label = t(s.all ? 'annotator.shapes_show_all' : 'annotator.shapes_hide_all');
  s.eyeAll.setAttribute('aria-pressed', String(s.all));
  s.eyeAll.setAttribute('aria-label', label);
  s.eyeAll.title = label;
  fill(s.eyeAll, icon(s.all ? 'eye_off' : 'eye', 16));
}

/**
 * What the list shows of the shapes hidden: the places hidden one by one and whether every shape is hidden (H).
 * @typedef {{hidden?: Set<number>, all?: boolean}} ShapeView
 */

/**
 * Makes the list.
 * @param {object} o The color of a class, what selecting and deleting a row do (with the place of its label), the
 *   eye of a row pressed (with Shift: `alone`) and the eye of the header pressed.
 * @param {(name: string) => string} o.colorOf The color of a class.
 * @param {(place: number) => void} o.onSelect Runs when a row is selected (with the place of its label).
 * @param {(place: number) => void} o.onDelete Runs when a row is deleted (with the place of its label).
 * @param {(place: number, alone: boolean) => void} [o.onEye] Runs when the eye of a row is pressed (`alone`: with Shift).
 * @param {() => void} [o.onEyeAll] Runs when the eye of the header is pressed.
 * @param {(place: number) => void} [o.onDuplicate] Runs when Duplicate of a row is pressed (with the place of its label).
 * @param {boolean} [o.boxes] Whether the shapes are boxes (detection): the title and the buttons say "box".
 * @param {HTMLElement|null} [o.extra] A group shown at the end of the panel (the track of the selected box, #4362).
 * @returns {{element: HTMLElement, update: (rows: ShapeRow[], selected: number|null, view?: ShapeView) => void, count: () => number, setDetails: (node: HTMLElement|null) => void}}
 *   The list, its redraw (the rows of the image, the place selected and what is hidden), how many rows it has, and the
 *   place under the list for what belongs to the selected shape (its attributes, #1667; a control that had the focus keeps it).
 */
export function createShapeList({ colorOf, onSelect, onDelete, onEye = () => {}, onEyeAll = () => {}, onDuplicate = () => {}, boxes = false, extra = null }) {
  const s = { colorOf, onSelect, onDelete, onEye, onDuplicate, boxes, rows: /** @type {ShapeRow[]} */ ([]), selected: /** @type {number|null} */ (null),
    hidden: /** @type {Set<number>} */ (new Set()), all: false,
    title: el('p', { class: 'annot-shapes-title' }), empty: el('p', { class: 'annot-shapes-empty muted' }, t('annotator.shapes_empty')),
    eyeAll: el('button', { type: 'button', class: 'icon-btn small annot-shapes-eye', onclick: () => onEyeAll() }),
    list: el('ul', { class: 'annot-shapes', role: 'listbox', 'aria-label': t('annotator.tab_shapes') }) };
  s.list.addEventListener('keydown', (event) => onKey(s, event));
  const details = el('div', { class: 'annot-shape-details' });
  const head = el('div', { class: 'annot-shapes-head' }, s.title, s.eyeAll);
  const element = el('div', { class: 'annot-shapes-panel' }, head, s.empty, s.list, details, extra);
  const update = (/** @type {ShapeRow[]} */ rows, /** @type {number|null} */ selected, /** @type {ShapeView} */ view = {}) => {
    Object.assign(s, { rows, selected, hidden: view.hidden ?? new Set(), all: Boolean(view.all) });
    const focused = s.list.contains(document.activeElement);
    const kept = focused ? /** @type {HTMLElement|null} */ (document.activeElement?.closest('[data-place]') ?? null)?.dataset.place ?? null : null;   // the row whose eye was pressed keeps the focus (#3175)
    const guesses = rows.filter((row) => row.suggested).length;
    s.title.textContent = [tn(boxes ? 'annotator.boxes_count' : 'annotator.shapes_count', rows.length - guesses), guesses ? tn('annotator.shapes_suggestions', guesses) : ''].filter(Boolean).join(' · ');
    head.hidden = rows.length === 0;
    paintEyeAll(s);
    s.empty.hidden = rows.length > 0;
    fill(s.list, ...rows.map((row, index) => rowElement(s, row, index)));
    const current = /** @type {HTMLElement|null} */ (s.list.querySelector('[aria-selected="true"]'));
    current?.scrollIntoView?.({ block: 'nearest' });
    if (!focused) return;
    const same = kept === null ? null : /** @type {HTMLElement|null} */ (s.list.querySelector(`[data-place="${kept}"]`));
    const target = same ?? current ?? /** @type {HTMLElement|null} */ (s.list.firstElementChild);
    for (const row of /** @type {HTMLElement[]} */ ([...s.list.children])) row.tabIndex = row === target ? 0 : -1;
    target?.focus({ preventScroll: true });
  };
  update([], null);
  return { element, update, count: () => s.rows.length, setDetails: (node) => setDetails(details, node) };
}
