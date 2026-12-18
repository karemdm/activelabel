// @ts-check
/* The Training step, the new-run dialog: the preview of the augmentation (#966). A strip of random variants of a
 * training image of the chosen dataset version, drawn by the training environment with the workers' own code, the
 * boxes, masks and keypoints moved with the image. Redrawing changes the seed of the preview only: no run, seed or
 * queue changes. Without the training environment the button says so instead of installing it. */
import { api } from '../../shell/api.js';
import { el, fill } from '../../shell/dom.js';
import { t, tn, tr } from '../../shell/i18n.js';

/** @typedef {import('./new_run_state.js').NewRunState} NewRunState */

/** Families whose library augments with its own code (the preview could not show what they do). */
export const OWN_ENGINES = ['ultralytics'];

/**
 * The state of the preview of a dialog, made on first use.
 * @param {NewRunState} state The state of the dialog.
 * @returns {{box: HTMLElement, key: string, seed: number, image: (string|null), data: (object|null), busy: boolean, error: string}} The state.
 */
export function previewState(state) {
  if (!state.preview) state.preview = { box: el('div', { class: 'tr-aug-preview', 'data-testid': 'tr-aug-preview' }), key: '', seed: 0, image: null, data: null, busy: false, error: '' };
  return state.preview;
}

/**
 * Why the preview cannot be drawn now, or an empty text.
 * @param {NewRunState} state The state of the dialog.
 * @returns {string} The text the strip shows instead of the button.
 */
export function blockedText(state) {
  const model = state.modelNow();
  if (!model || !state.st.dataset) return t('tr.augp_pick');
  if (OWN_ENGINES.includes(model.family)) return t('tr.augp_own_engine');
  return '';
}

/**
 * Whether the training environment is known to be missing (the button then says it).
 * @param {NewRunState} state The state of the dialog.
 * @returns {boolean} True when the environment answered that it does not exist.
 */
export function envMissing(state) {
  return !!(state.st.env && state.st.env.exists === false);
}

/**
 * The body of the preview request: what a run would get, and the seed of the preview.
 * @param {NewRunState} state The state of the dialog.
 * @param {Array<object>} entries The techniques of the dialog (sent for the level `custom`).
 * @param {number} seed The seed of the variants.
 * @param {string|null} image The image to keep, or null for one picked by the seed.
 * @returns {object} The JSON body.
 */
export function previewBody(state, entries, seed, image) {
  const level = (state.augLevels() || [])[0] || 'none';
  const body = { dataset: state.st.dataset, model: state.st.model, augmentation: level, seed };
  if (level === 'custom') body.augmentations = entries;
  if (image) body.image = image;
  const size = Number(state.st.vals && state.st.vals.image_size);
  if (Number.isInteger(size) && size > 0) body.image_size = size;
  const resize = state.st.sel && state.st.sel.resize && state.st.sel.resize[0];
  if (resize) body.resize = resize;
  return body;
}

/**
 * The caption of one picture of the strip.
 * @param {number} index Position in the strip (0 is the image unchanged).
 * @param {number|null|undefined} objects Objects left in the picture (null for the kinds without objects).
 * @returns {string} The caption.
 */
export function captionText(index, objects) {
  const name = index ? t('tr.augp_variant', { n: index }) : t('tr.augp_original');
  return objects == null ? name : `${name} · ${tn('tr.augp_objects', objects, { n: objects })}`;
}

/**
 * The pictures of an answer, as figures.
 * @param {object} data The answer (`pictures`, `objects`).
 * @returns {Array<HTMLElement>} The figures.
 */
export function strip(data) {
  return (data.pictures || []).map((src, i) => el('figure', { class: 'tr-aug-shot' },
    el('img', { src, alt: captionText(i, (data.objects || [])[i]), loading: 'lazy' }),
    el('figcaption', { class: 'muted' }, captionText(i, (data.objects || [])[i]))));
}

/**
 * Ask the server for variants and draw them (or what went wrong).
 * @param {NewRunState} state The state of the dialog.
 * @param {function(): Array<object>} entriesOf The techniques of the dialog, read when the button is pressed.
 * @param {boolean} keepImage Keep the image of the last preview (a redraw) instead of picking another.
 * @returns {Promise<void>} Resolves when the strip is drawn.
 */
export async function loadPreview(state, entriesOf, keepImage) {
  const pv = previewState(state);
  pv.seed = pv.data ? pv.seed + 1 : pv.seed;
  pv.busy = true;
  pv.error = '';
  drawPreview(state, entriesOf);
  try {
    const path = `/projects/${state.env.projectId}/training/augmentation-preview`;
    pv.data = await api('POST', path, { json: previewBody(state, entriesOf(), pv.seed, keepImage ? pv.image : null) });
    pv.image = pv.data.image;
  } catch (err) {
    if (err && err.code === 'augment_preview_env_missing') state.st.env = { ...(state.st.env || {}), exists: false };
    pv.error = err && err.code === 'augment_preview_env_missing' ? '' : String((err && err.message) || '');
  }
  pv.busy = false;
  drawPreview(state, entriesOf);
}

/**
 * Draw the preview strip: its buttons, its state and the pictures of the last answer.
 * @param {NewRunState} state The state of the dialog.
 * @param {function(): Array<object>} entriesOf The techniques of the dialog, read when a button is pressed.
 * @returns {HTMLElement} The element of the strip (the same one each time).
 */
export function drawPreview(state, entriesOf) {
  const pv = previewState(state);
  const key = `${state.st.dataset}|${state.st.model}`;
  if (pv.key !== key) Object.assign(pv, { key, data: null, image: null, error: '' });   // another version or model: other pictures
  const blocked = blockedText(state);
  const missing = envMissing(state);
  const draw = el('button', { type: 'button', class: 'btn', 'data-testid': 'tr-augp-draw', disabled: pv.busy || missing },
    missing ? t('tr.augp_env_missing') : (pv.data ? t('tr.augp_redraw') : t('tr.augp_draw')));
  draw.addEventListener('click', () => loadPreview(state, entriesOf, true));
  const other = el('button', { type: 'button', class: 'btn', 'data-testid': 'tr-augp-other', disabled: pv.busy, hidden: !pv.data || missing }, t('tr.augp_other'));
  other.addEventListener('click', () => loadPreview(state, entriesOf, false));
  const skipped = pv.data && (pv.data.skipped || []).length
    ? t('tr.augp_skipped', { list: pv.data.skipped.map((n) => tr(`tr.aug.${n}`, n)).join(', ') }) : '';
  const status = pv.busy ? t('tr.augp_busy') : (missing ? t('tr.augp_env_missing_help') : (pv.error || skipped || t('tr.augp_help')));
  fill(pv.box,
    el('div', { class: 'tr-aug-preview-bar' }, el('strong', null, t('tr.augp_title')), ...(blocked ? [] : [draw, other])),
    el('p', { class: `hint${pv.error ? ' warn' : ''}`, role: 'status' }, blocked || status),
    el('div', { class: 'tr-aug-strip' }, ...(pv.data && !blocked ? strip(pv.data) : [])));
  return pv.box;
}
