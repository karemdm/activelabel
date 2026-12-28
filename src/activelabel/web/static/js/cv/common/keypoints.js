// @ts-check
/* The keypoint schema in the project dialog (#315): the name of each point, the left/right pairs that swap places when
   an image is mirrored, and the skeleton lines the image viewer draws. Indexes are 0-based, as in project.json. */
import { el, fill } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

const SIDE_WORDS = 'left|right|l|r|esquerdo|esquerda|direito|direita';
const SIDE_FIRST = new RegExp(`^(${SIDE_WORDS})[ _.-]+(.+)$`);
const SIDE_LAST = new RegExp(`^(.+)[ _.-]+(${SIDE_WORDS})$`);
const LEFT_SIDES = new Set(['left', 'l', 'esquerdo', 'esquerda']);

/**
 * The point names typed one per line: spaces around are cut and empty lines dropped.
 * @param {string|null|undefined} text What was typed.
 * @returns {string[]} The names.
 */
export function parseNames(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * The side of the body a point name says (`left_wrist`, `eye_R`, `olho_esquerdo`...), by the same rule as the pairs.
 * @param {string|null|undefined} name The point name.
 * @returns {'left'|'right'|null} The side, or null for a point of the middle (or a name with no side).
 */
export function pointSide(name) {
  const low = String(name ?? '').trim().toLowerCase();
  const match = SIDE_FIRST.exec(low);
  const side = match ? match[1] : SIDE_LAST.exec(low)?.[2];
  if (!side) return null;
  return LEFT_SIDES.has(side) ? 'left' : 'right';
}

/**
 * The left/right pairs the names suggest (`left_eye`/`right_eye`, `eye_L`/`eye_R`, `L-wrist`, `olho_esquerdo`/`olho_direito`...), as
 * `[left, right]` indexes by left index; the same rule as `infer_pairs` in keypoints.py.
 * @param {string[]} names The point names.
 * @returns {number[][]} The pairs, sorted by the left index.
 */
export function suggestPairs(names) {
  const sides = new Map();
  names.forEach((name, index) => {
    const low = String(name).trim().toLowerCase();
    const first = SIDE_FIRST.exec(low);
    const last = first ? null : SIDE_LAST.exec(low);
    const base = first ? first[2] : last ? last[1] : null;
    const side = first ? first[1] : last ? last[2] : null;
    if (base === null) return;
    const entry = sides.get(base) || {};
    const key = LEFT_SIDES.has(side) ? 'left' : 'right';
    if (!(key in entry)) entry[key] = index;
    sides.set(base, entry);
  });
  return [...sides.values()].filter((e) => 'left' in e && 'right' in e).map((e) => [e.left, e.right]).sort((a, b) => a[0] - b[0]);
}

/**
 * A row `[a, b]` that names two different points of a list of `count` points.
 * @param {(number|null)[]} row The two indexes.
 * @param {number} count How many points the list has.
 * @returns {boolean} True when the row is complete.
 */
const complete = (row, count) => row.every((i) => Number.isInteger(i) && i >= 0 && i < count) && row[0] !== row[1];

/**
 * The rows to keep from a list the person edited: the complete ones.
 * @param {(number|null)[][]} rows The rows as edited.
 * @param {number} count How many points the list has.
 * @returns {number[][]} Copies of the complete rows.
 */
export const usableRows = (rows, count) => rows.filter((row) => complete(row, count)).map((row) => [...row]);

/**
 * A list of point pairs: a row of two selects (the points) and a remove button for each, and an "add" button.
 * @param {object} o The options of the list.
 * @param {string} o.id The id prefix of the list.
 * @param {string} o.title The title of the list.
 * @param {string} o.hint The help under the title.
 * @param {string} o.addLabel The text of the "add" button.
 * @param {(number|null)[][]} o.rows The rows (`[a, b]` indexes, null while not chosen), edited in place.
 * @param {() => string[]} o.getNames Gives the names to choose from.
 * @param {string} o.between The sign shown between the two selects.
 * @param {() => void} o.onchange Called after each edit.
 * @param {Node} [o.extra] One more node for the buttons.
 * @returns {{node: HTMLElement, draw: () => void}} The block; `draw` shows the rows again, after the names changed.
 */
function pairList({ id, title, hint, addLabel, rows, getNames, between, onchange, extra }) {
  const list = el('ul', { class: 'kp-rows' });
  const select = (row, side, label) => {
    const names = getNames();
    const node = el('select', { 'aria-label': label },
      el('option', { value: '' }, t('kp.choose')),
      ...names.map((name, i) => el('option', { value: String(i) }, name)));
    node.value = Number.isInteger(row[side]) && row[side] < names.length ? String(row[side]) : '';
    node.addEventListener('change', () => { row[side] = node.value === '' ? null : Number(node.value); onchange(); });
    return node;
  };
  const draw = () => {
    fill(list, ...rows.map((row, n) => el('li', { class: 'kp-row' },
      select(row, 0, t('kp.point_a', { title, n: n + 1 })),
      el('span', { class: 'kp-between', 'aria-hidden': 'true' }, between),
      select(row, 1, t('kp.point_b', { title, n: n + 1 })),
      el('button', { type: 'button', class: 'btn small', 'aria-label': t('kp.remove', { title, n: n + 1 }),
        onclick: () => { rows.splice(n, 1); draw(); onchange(); } }, t('kp.remove_short')))));
  };
  const add = el('button', { type: 'button', class: 'btn small', id: `${id}-add`,
    onclick: () => { rows.push([null, null]); draw(); onchange(); list.querySelector('li:last-child select').focus(); } }, addLabel);
  const node = el('div', { class: 'kp-block' }, el('h4', null, title), el('p', { class: 'hint' }, hint), list,
    el('div', { class: 'kp-actions' }, add, extra || null));
  draw();
  return { node, draw };
}

/** The keypoint editor of the project dialog.
 *  @param {{names: string[], flip_pairs: (number[][]|null), skeleton: number[][]}} initial The project's schema.
 *  @returns {{node: HTMLElement, get: function(): object}} `get()` gives the fields of the project API:
 *  `keypoint_names`, `keypoint_flip_pairs` (null: not defined; `[]`: no point has a twin) and `keypoint_skeleton`. */
export function keypointEditor(initial) {
  const pairs = (initial.flip_pairs || []).map((p) => [...p]);
  const lines = (initial.skeleton || []).map((p) => [...p]);
  let none = Array.isArray(initial.flip_pairs) && initial.flip_pairs.length === 0;
  const names = el('textarea', { id: 'e-kp-names', rows: '8', spellcheck: 'false', 'aria-describedby': 'e-kp-names-hint',
    placeholder: t('kp.names_ph') }, (initial.names || []).join('\n'));
  const current = () => parseNames(names.value);
  const note = el('p', { class: 'hint', role: 'status', id: 'e-kp-note' });
  const noneBox = el('input', { type: 'checkbox', id: 'e-kp-none' });
  noneBox.checked = none;
  const state = el('p', { class: 'hint kp-state', id: 'e-kp-state' });
  const refresh = () => {
    noneBox.checked = none && !pairs.length;
    state.textContent = pairs.length || none ? '' : t('kp.pairs_undefined');
    state.hidden = !state.textContent;
  };
  const suggest = el('button', { type: 'button', class: 'btn small', id: 'e-kp-suggest', onclick: () => {
    const found = suggestPairs(current());
    note.textContent = found.length ? t('kp.suggested', { n: found.length }) : t('kp.suggest_none');
    if (!found.length) return;
    pairs.splice(0, pairs.length, ...found);
    none = false;
    pairsList.draw();
    refresh();
  } }, t('kp.suggest'));
  const pairsList = pairList({ id: 'e-kp-pairs', title: t('kp.pairs_title'), hint: t('kp.pairs_hint'), addLabel: t('kp.add_pair'), rows: pairs,
    getNames: current, between: '↔', extra: suggest, onchange: () => { none = false; refresh(); } });
  const linesList = pairList({ id: 'e-kp-lines', title: t('kp.skeleton_title'), hint: t('kp.skeleton_hint'), addLabel: t('kp.add_line'), rows: lines,
    getNames: current, between: '—', onchange: () => {} });
  noneBox.addEventListener('change', () => {
    none = noneBox.checked;
    if (none) pairs.splice(0, pairs.length);
    pairsList.draw();
    refresh();
  });
  pairsList.node.append(
    el('label', { class: 'ds-check kp-none', for: 'e-kp-none' }, noneBox, el('span', null, t('kp.pairs_none'))), state, note);
  const detail = el('div', { class: 'kp-details' }, pairsList.node, linesList.node);
  const needNames = el('p', { class: 'hint' }, t('kp.need_names'));
  const sync = () => {
    const have = current().length > 0;
    detail.hidden = !have;
    needNames.hidden = have;
    pairsList.draw();
    linesList.draw();
  };
  names.addEventListener('input', sync);
  const node = el('fieldset', { class: 'field kp-editor', id: 'e-kp' }, el('legend', null, t('kp.title')),
    el('div', { class: 'kp-grid' },
      el('div', { class: 'kp-block' }, el('label', { for: 'e-kp-names' }, t('kp.names')), names,
        el('p', { class: 'hint', id: 'e-kp-names-hint' }, t('kp.names_hint'))),
      el('div', { class: 'kp-block-wide' }, needNames, detail)));
  sync();
  refresh();
  return {
    node,
    get() {
      const count = current().length;
      const kept = usableRows(pairs, count);
      return {
        keypoint_names: current(),
        keypoint_flip_pairs: kept.length ? kept : none ? [] : null,
        keypoint_skeleton: usableRows(lines, count),
      };
    },
  };
}
