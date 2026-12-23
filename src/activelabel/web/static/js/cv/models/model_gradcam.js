// @ts-check
/* Models: Grad-CAM maps of a classification model trained here (#959). The person picks the validation or the
 * test part of the model's dataset version, which images (the first ones, only the wrong ones, or images named
 * one by one) and how many; a queue job draws, for each image, where the model looked for the class it
 * predicted and for the class the image is labelled with. One set of maps per project (the last asked for). */
import { api, jobFailure } from '../../shell/api.js';
import { openModal } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { poll } from '../../shell/poll.js';
import { cancelById } from '../../shell/job_cancel.js';
import { queuedText } from '../../shell/queued.js';

/** Parts of the dataset version the images come from. */
export const PARTS = ['val', 'test'];
/** Which images of the part: the first ones, only those the model gets wrong, or images named one by one. */
export const PICKS = ['first', 'wrong', 'names'];
/** Most images of one set of maps (the server refuses more). */
export const MAX_COUNT = 24;

/**
 * Whether a model can have maps: the server says so (a classifier trained in this project whose family has
 * a target layer; Ultralytics and transformer classifiers have none).
 * @param {object} m The saved model.
 * @returns {boolean} True when the button is offered.
 */
export function offersMaps(m) {
  return m.can_explain === true;
}

/**
 * The count typed, when it is a whole number within the limit.
 * @param {string} value What the field holds.
 * @returns {number|null} The count, or null when it is out of 1..MAX_COUNT.
 */
export function countOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= MAX_COUNT ? n : null;
}

/**
 * The file names typed, one per line or separated by commas.
 * @param {string} text What the field holds.
 * @returns {string[]} The names, without blanks.
 */
export function namesOf(text) {
  return String(text || '').split(/[\n,;]+/).map((name) => name.trim()).filter(Boolean);
}

/**
 * Whether the maps are waiting in the queue or being drawn.
 * @param {object|null} s The state the server answered.
 * @returns {boolean} True while queued or running.
 */
export function isActive(s) {
  return !!s && (s.status === 'queued' || s.status === 'running');
}

/**
 * The line that says where the maps are.
 * @param {object|null} s The state the server answered.
 * @returns {string} The text (empty when there is nothing to say).
 */
export function statusText(s) {
  if (!s || !s.status) return '';
  if (s.status === 'queued') return queuedText(s);
  if (s.status === 'running') {
    if (s.message && s.message.startsWith('train_env_install:')) return t('md.installing', { pkg: s.message.split(':')[1] });
    return t('gc.running', { done: num(s.done || 0), total: num(s.total || 0) });
  }
  if (s.status === 'failed') return s.error === 'interrupted' ? t('gc.interrupted') : t('gc.failed', { error: jobFailure(s) || '' });
  if (s.status === 'cancelled') return t('gc.cancelled');
  if (s.status === 'done' && !(s.images || []).length && s.pick === 'wrong') return t('gc.none_wrong');
  if (s.status === 'done' && (s.missing || []).length) return t('gc.missing', { list: s.missing.join(', ') });
  return '';
}

/**
 * The address of one picture of the maps.
 * @param {number} projectId The project.
 * @param {string} name The picture's file name.
 * @param {string} stamp Changes with each set of maps (the pictures keep their names).
 * @returns {string} The address.
 */
export function pictureUrl(projectId, name, stamp) {
  return `/api/projects/${projectId}/gradcam/pictures/${encodeURIComponent(name)}?v=${encodeURIComponent(stamp)}`;
}

/**
 * One picture with its label.
 * @param {string} src Its address.
 * @param {string} label What it shows.
 * @returns {HTMLElement} The picture.
 */
function shot(src, label) {
  return el('div', { class: 'gc-shot' }, el('img', { src, alt: label, loading: 'lazy' }), el('span', { class: 'muted' }, label));
}

/**
 * The figure of one image: the map of the predicted class, and of the labelled class when it is another; its
 * file name opens the image in the gallery when the dialog was given a way to.
 * @param {number} projectId The project.
 * @param {object} image ``{id, name, predicted, score, truth, files}`` of the state.
 * @param {string} stamp Changes with each set of maps (the pictures keep their names).
 * @param {((ids: string[]) => void)|null} [show] Opens images in the gallery.
 * @returns {HTMLElement} The figure.
 */
export function figure(projectId, image, stamp, show = null) {
  const files = image.files || {};
  const predicted = t('gc.predicted', { name: image.predicted, score: num(Math.round((image.score || 0) * 100)) });
  const wrong = image.truth && image.truth !== image.predicted;
  return el('figure', { class: `gc-figure${wrong ? ' wrong' : ''}`, 'data-id': image.id },
    el('div', { class: 'gc-pair' },
      shot(pictureUrl(projectId, files.predicted, stamp), predicted),
      wrong && files.truth ? shot(pictureUrl(projectId, files.truth, stamp), t('gc.truth', { name: image.truth })) : null),
    el('figcaption', { class: 'muted' },
      show
        ? el('button', { type: 'button', class: 'link-btn', 'data-act': 'gc-image', title: t('gc.open_image'), onclick: () => show([image.id]) }, image.name || image.id)
        : el('span', { translate: 'no' }, image.name || image.id),
      ` · ${image.truth ? (wrong ? t('gc.missed') : t('gc.right')) : t('gc.no_truth')}`));
}

/**
 * Open the dialog of a model.
 * @param {{projectId: number, model: object, trigger?: HTMLElement, showImages?: (ids: string[]) => void}} args
 *   The project, the saved model, the button that opened the dialog (focused again when it closes) and what
 *   opens images in the gallery.
 * @returns {object} The state of the dialog (for the tests).
 */
export function openGradcam({ projectId, model, trigger, showImages }) {
  const gx = { projectId, model, trigger, state: null, error: '' };
  gx.show = showImages ? (/** @type {string[]} */ ids) => { gx.dlg.close(); showImages(ids); } : null;
  gx.path = `/projects/${projectId}/gradcam`;
  gx.part = el('select', { id: 'gc-part' }, ...PARTS.map((p) => el('option', { value: p }, t(`gc.part_${p}`))));
  gx.pick = el('select', { id: 'gc-pick' }, ...PICKS.map((p) => el('option', { value: p }, t(`gc.pick_${p}`))));
  gx.count = el('input', { type: 'number', id: 'gc-count', min: '1', max: String(MAX_COUNT), step: '1', value: '8' });
  gx.names = el('textarea', { id: 'gc-names', rows: '3', placeholder: t('gc.names_placeholder') });
  gx.namesField = el('div', { class: 'field gc-names', hidden: true }, el('label', { for: 'gc-names' }, t('gc.names')), gx.names);
  gx.pick.addEventListener('change', () => { gx.namesField.hidden = gx.pick.value !== 'names'; });
  gx.status = el('p', { class: 'hint', role: 'status', 'data-testid': 'gc-status' });
  gx.grid = el('div', { class: 'gc-grid', 'data-testid': 'gc-grid' });
  gx.actions = el('div', { class: 'form-actions' });
  gx.dlg = el('dialog', { class: 'dialog wide', 'aria-labelledby': 'gc-t', 'data-testid': 'gc-dialog' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'gc-t' }, t('gc.title', { n: model.number })),
      el('p', { class: 'muted' }, t('gc.help')),
      el('div', { class: 'gc-fields' },
        el('div', { class: 'field' }, el('label', { for: 'gc-part' }, t('gc.part')), gx.part),
        el('div', { class: 'field' }, el('label', { for: 'gc-pick' }, t('gc.pick')), gx.pick),
        el('div', { class: 'field' }, el('label', { for: 'gc-count' }, t('gc.count', { max: num(MAX_COUNT) })), gx.count)),
      gx.namesField,
      gx.status, gx.grid, gx.actions));
  gx.poller = poll(() => read(gx), { every: 2000, node: gx.dlg });
  gx.dlg.addEventListener('close', () => close(gx));
  document.body.appendChild(gx.dlg);
  openModal(gx.dlg);
  draw(gx);
  gx.poller.start();
  return gx;
}

/**
 * Read the state and draw it; the polling stops when nothing runs.
 * @param {object} gx The state of the dialog.
 * @returns {Promise<void>} Resolves when drawn.
 */
export async function read(gx) {
  try {
    gx.state = await api('GET', gx.path);
  } catch (err) {
    gx.error = String((err && err.message) || '');
  }
  draw(gx);
  if (!isActive(gx.state)) gx.poller.stop();
}

/**
 * Queue the maps of the model.
 * @param {object} gx The state of the dialog.
 * @returns {Promise<void>} Resolves when queued (or with the refusal shown).
 */
export async function start(gx) {
  gx.error = '';
  const count = countOf(gx.count.value);
  const names = namesOf(gx.names.value);
  if (count == null || (gx.pick.value === 'names' && !names.length)) {
    gx.error = count == null ? t('error.gradcam_count_invalid', { max: num(MAX_COUNT) }) : t('error.gradcam_no_names');
    draw(gx);
    return;
  }
  try {
    gx.state = await api('POST', gx.path, { json: { model: gx.model.number, part: gx.part.value, pick: gx.pick.value, count, names } });
  } catch (err) {
    gx.error = String((err && err.message) || '');
  }
  draw(gx);
  if (isActive(gx.state)) gx.poller.start(2000);
}

/**
 * Cancel the maps being drawn.
 * @param {object} gx The state of the dialog.
 * @returns {Promise<void>} Resolves when drawn.
 */
export async function cancel(gx) {
  try {
    await cancelById(gx.state && gx.state.job);
    gx.state = await api('GET', gx.path);
  } catch (err) {
    gx.error = String((err && err.message) || '');
  }
  draw(gx);
}

/**
 * The dialog closes: the polling stops.
 * @param {object} gx The state of the dialog.
 */
export function close(gx) {
  gx.poller.stop();
  gx.dlg.remove();
  if (gx.trigger) gx.trigger.focus();
}

/**
 * Draw the status, the maps of this model and the buttons of what can be done now.
 * @param {object} gx The state of the dialog.
 */
export function draw(gx) {
  const s = gx.state;
  const active = isActive(s);
  const mine = s && s.model === gx.model.number;
  gx.status.textContent = [statusText(s), active && !mine ? t('gc.other_model', { n: s.model }) : '', gx.error].filter(Boolean).join(' ');
  gx.status.classList.toggle('warn', !!gx.error);
  const images = s && s.status === 'done' && mine ? s.images || [] : [];
  fill(gx.grid, ...images.map((image) => figure(gx.projectId, image, s.finished || '', gx.show)));
  fill(gx.actions,
    images.length && gx.show ? el('button', { type: 'button', class: 'btn', 'data-act': 'gc-grid', onclick: () => gx.show(images.map((i) => i.id)) }, t('gc.open_all')) : null,
    active ? el('button', { type: 'button', class: 'btn', 'data-act': 'cancel', onclick: () => cancel(gx) }, t('gc.cancel')) : null,
    el('button', { type: 'button', class: 'btn', onclick: () => gx.dlg.close() }, t('common.close')),
    active ? null : el('button', { type: 'button', class: 'btn primary', 'data-act': 'start', onclick: () => start(gx) }, t('gc.start')));
}
