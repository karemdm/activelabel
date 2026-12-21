// @ts-check
/* Step 4, Data split: the fields of the new-version dialog that depend on each other: the shares and the number of
 * folds, what is drawn from them, and the body the preview and the new version are asked with. */
import { baseBody } from './inherit_ui.js';
import { partName } from '../common/names.js';
import { MAX_SEED, wholeNumber, kfoldSumText } from './split_math.js';
import { el, fill } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';

/** @typedef {import('./new_version.js').NewVersionState} NewVersionState */

/**
 * A number input of the form.
 * @param {string} id The id.
 * @param {number} value The first value.
 * @param {number} min The least value.
 * @param {number} max The most.
 * @returns {HTMLInputElement} The input.
 */
export function numInput(id, value, min, max) {
  return el('input', { type: 'number', id, inputmode: 'numeric', min: String(min), max: String(max), step: '1', value: String(value) });
}

/**
 * The most folds allowed: 10, or fewer when the images allow fewer (from the preview).
 * @param {NewVersionState} state The dialog.
 * @returns {number} The most folds.
 */
export function kLimit(state) {
  return (state.st.maxK == null ? 10 : Math.min(10, state.st.maxK));
}

/**
 * Whether the K typed is allowed.
 * @param {NewVersionState} state The dialog.
 * @returns {boolean} True when K is in range.
 */
export function kValid(state) { const k = wholeNumber(state.kInput.value); return k >= 2 && k <= kLimit(state); }

/**
 * Whether not even two folds are possible, so the K-fold mode is off.
 * @param {NewVersionState} state The dialog.
 * @returns {boolean} True when the mode is off.
 */
export function kOff(state) {
  return state.st.maxK != null && state.st.maxK < 2;
} // not even two folds: the K-fold mode is off

/**
 * A percentage as typed: a negative or a too big value stays visible.
 * @param {NewVersionState} state The dialog.
 * @param {HTMLInputElement} inp The input.
 * @returns {number} The number, NaN when it is not whole.
 */
export function raw(state, inp) {
  return wholeNumber(inp.value);
} // as typed: a negative or a too big value stays visible

/**
 * A percentage kept between 0 and 100.
 * @param {NewVersionState} state The dialog.
 * @param {HTMLInputElement} inp The input.
 * @returns {number} The number, NaN when it is not whole.
 */
export function int(state, inp) { const n = raw(state, inp); return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : NaN; }

/**
 * Whether a percentage is a whole number from 0 to 100.
 * @param {NewVersionState} state The dialog.
 * @param {HTMLInputElement} inp The input.
 * @returns {boolean} True when valid.
 */
export function validPct(state, inp) {
  return Number.isFinite(raw(state, inp)) && raw(state, inp) >= 0 && raw(state, inp) <= 100;
}

/**
 * A labelled number field.
 * @param {string} label The label.
 * @param {HTMLInputElement|HTMLSelectElement} input The input.
 * @returns {HTMLElement} The field.
 */
export function field(label, input) {
  return el('div', { class: 'field ds-num' }, el('label', { for: input.id }, label), input);
}

/**
 * Draws the bar of the shares and the line with their sum.
 * @param {NewVersionState} state The dialog.
 */
export function drawRatios(state) {
  const parts = state.st.mode === 'split'
    ? [['train', int(state, state.train)], ['val', int(state, state.val)], ['test', int(state, state.test)]]
    : [['fold-0', 100 - (int(state, state.ktestInput) || 0)], ['test', int(state, state.ktestInput) || 0]];
  fill(state.ratioBar, ...parts.map(([cl, n]) => el('span', { class: `ds-seg ds-${cl}`, style: `flex-grow:${Number.isFinite(n) ? n : 0}` })));
  if (state.st.mode === 'split') {
    const sum = [state.train, state.val, state.test].reduce((a, i) => a + (raw(state, i) || 0), 0);
    state.sumText.className = `ds-sum ${sum === 100 && [state.train, state.val, state.test].every((inp) => validPct(state, inp)) ? 'ok' : 'bad'}`;
    state.sumText.textContent = t('ds.sum', { n: sum });
  } else {
    const k = kValid(state) ? wholeNumber(state.kInput.value) : NaN;   // no green sum line while K is not allowed
    state.sumText.className = `ds-sum ${Number.isFinite(k) ? 'ok' : 'bad'}`;
    state.sumText.textContent = kfoldSumText(k, 100 - (int(state, state.ktestInput) || 0), int(state, state.ktestInput) || 0);
  }
}

/**
 * Draws the fields of the chosen mode (shares, or K and test share).
 * @param {NewVersionState} state The dialog.
 */
export function drawMode(state) {
  fill(state.modeBox,
    state.st.mode === 'split'
      ? el('div', { class: 'ds-nums' }, field(t('ds.pct_train'), state.train), field(t('ds.pct_val'), state.val), field(t('ds.pct_test'), state.test))
      : el('div', { class: 'ds-nums' }, field(t('ds.k'), state.kInput), field(t('ds.pct_test'), state.ktestInput)),
    state.st.mode === 'split' && !kOff(state) ? null : state.kHelp,
    state.ratioBar, state.sumText, state.adjustNote);
  drawRatios(state);
}

/**
 * The three percentages stay linked: changing one adjusts the next so the sum is 100; the note says what moved.
 * @param {NewVersionState} state The dialog.
 * @param {() => void} apply Changes the other fields.
 */
export function linkShares(state, apply) {
  const before = [int(state, state.val), int(state, state.test)];
  apply();
  const after = [int(state, state.val), int(state, state.test)];
  const moved = before[0] !== after[0] || before[1] !== after[1];
  state.adjustNote.textContent = [
    moved ? t('ds.adjusted', { val: after[0], test: after[1] }) : '',
    after[1] === 0 ? t('ds.no_test') : '',
  ].filter(Boolean).join(' ');
  state.adjustNote.hidden = !state.adjustNote.textContent;
}

/**
 * The request body, or the reason it cannot be sent.
 * @param {NewVersionState} state The dialog.
 * @returns {{error?: string, body?: Record<string, any>}} The body, or the error text.
 */
export function options(state) {
  if (!state.st.tasks.size) return { error: t('ds.err_tasks') };
  const sd = wholeNumber(state.seed.value);
  if (!(sd >= 0 && sd <= MAX_SEED)) return { error: t('ds.err_seed', { max: num(MAX_SEED) }) };
  const gap = state.gapBox.checked ? parseFloat(String(state.gapInput.value).replace(',', '.')) : 0;
  const badGap = !(gap >= 0 && gap <= 3600) || (state.gapBox.checked && gap === 0);
  if (badGap) state.gapInput.setAttribute('aria-invalid', 'true'); else state.gapInput.removeAttribute('aria-invalid');
  if (badGap) return { error: t('ds.err_gap') };
  /** @type {Record<string, any>} */
  const body = { tasks: [...state.st.tasks], background: state.cls ? false : state.st.bg, seed: sd, videos: state.videosSel.value, gap_seconds: gap, group_by: state.groupSel.value, balance_map: state.balanceBox.checked };
  if (body.group_by === 'folder') {
    const level = wholeNumber(state.levelInput.value);
    if (!(level >= 1 && level <= 10)) return { error: t('ds.err_folder_level') };
    body.folder_level = level;
  }
  if (body.group_by === 'csv') {
    if (!state.st.csv) return { error: t('ds.err_group_csv') };
    Object.assign(body, state.st.csv);   // the token of the file read once, or the version whose pairs are kept
  }
  if (state.st.mode === 'split') {
    const s = { train: raw(state, state.train), val: raw(state, state.val), test: raw(state, state.test) };
    const bad = ['train', 'val', 'test'].find((k) => !validPct(state, { train: state.train, val: state.val, test: state.test }[k]));
    if (bad) return { error: t('ds.err_pct_range', { part: partName(bad) }) };
    if (s.train < 1) return { error: t('ds.err_train_min') };
    if (s.train + s.val + s.test !== 100) return { error: t('ds.err_sum_is', { n: s.train + s.val + s.test }) };
    body.split = s;
    body.kfold = null;
  } else {
    const k = wholeNumber(state.kInput.value);
    const tp = int(state, state.ktestInput);
    if (state.st.maxK != null && state.st.maxK < 2) return { error: t('ds.k_none') };
    if (state.st.maxK != null && k > state.st.maxK) return { error: t('ds.err_k_max', { max: num(state.st.maxK) }) };
    if (!(k >= 2 && k <= 10)) return { error: t('ds.err_k') };
    if (!validPct(state, state.ktestInput) || tp > 90) return { error: t('ds.err_test_range') };
    body.split = { train: 100 - tp, val: 0, test: tp };
    body.kfold = k;
  }
  baseBody(state, body);
  return { body };
}

/**
 * The most folds the images allow (from the preview): limits K in the field and says why; a K above it is brought down to it.
 * @param {NewVersionState} state The dialog.
 * @param {number} maxK The most folds the preview says.
 * @returns {boolean} True when K was brought down, so the caller asks the preview again.
 */
export function limitK(state, maxK) {
  state.st.maxK = Number.isFinite(maxK) ? maxK : null;
  if (state.st.maxK == null) return false;
  const cap = Math.max(2, kLimit(state));
  state.kInput.max = String(cap);
  state.kHelp.textContent = state.st.maxK < 2 ? t('ds.k_none') : t('ds.k_max', { max: num(state.st.maxK) });
  state.kfoldRadio.disabled = kOff(state);
  if (!(wholeNumber(state.kInput.value) > cap)) return false;
  state.kInput.value = String(cap);
  return true;
}
