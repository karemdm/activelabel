// @ts-check
/* Models: Grad-CAM maps of a classification model trained here (#959). The person picks the validation or the
 * test part of the model's dataset version and how many images; a queue job draws, for each image, where the
 * model looked for the class it predicted and for the class the image is labelled with. One set of maps per
 * project (the last asked for). */
import { api } from '../../shell/api.js';
import { openModal } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { poll } from '../../shell/poll.js';

/** Parts of the dataset version the images come from. */
export const PARTS = ['val', 'test'];

/**
 * Whether a model can have maps: a classifier trained in this project (the server refuses the families
 * without a target layer, with the reason).
 * @param {object} m The saved model.
 * @returns {boolean} True when the button is offered.
 */
export function offersMaps(m) {
  return m.task_kind === 'classification' && m.source !== 'public' && m.source !== 'own';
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
  if (s.status === 'queued') return t('gc.queued');
  if (s.status === 'running') {
    if (s.message && s.message.startsWith('train_env_install:')) return t('md.installing', { pkg: s.message.split(':')[1] });
    return t('gc.running', { done: num(s.done || 0), total: num(s.total || 0) });
  }
  if (s.status === 'failed') return s.error === 'interrupted' ? t('gc.interrupted') : t('gc.failed', { error: s.error || '' });
  if (s.status === 'cancelled') return t('gc.cancelled');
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
 * The figure of one image: the map of the predicted class, and of the labelled class when it is another.
 * @param {number} projectId The project.
 * @param {object} image ``{id, predicted, score, truth, files}`` of the state.
 * @param {string} stamp Changes with each set of maps (the pictures keep their names).
 * @returns {HTMLElement} The figure.
 */
export function figure(projectId, image, stamp) {
  const files = image.files || {};
  const predicted = t('gc.predicted', { name: image.predicted, score: num(Math.round((image.score || 0) * 100)) });
  const wrong = image.truth && image.truth !== image.predicted;
  return el('figure', { class: `gc-figure${wrong ? ' wrong' : ''}`, 'data-id': image.id },
    el('div', { class: 'gc-pair' },
      shot(pictureUrl(projectId, files.predicted, stamp), predicted),
      wrong && files.truth ? shot(pictureUrl(projectId, files.truth, stamp), t('gc.truth', { name: image.truth })) : null),
    el('figcaption', { class: 'muted' }, image.truth ? (wrong ? t('gc.missed') : t('gc.right')) : t('gc.no_truth')));
}

/**
 * Open the dialog of a model.
 * @param {{projectId: number, model: object, trigger?: HTMLElement}} args The project, the saved model and the
 *   button that opened the dialog (focused again when it closes).
 * @returns {object} The state of the dialog (for the tests).
 */
export function openGradcam({ projectId, model, trigger }) {
  const gx = { projectId, model, trigger, state: null, error: '' };
  gx.path = `/projects/${projectId}/gradcam`;
  gx.part = el('select', { id: 'gc-part' }, ...PARTS.map((p) => el('option', { value: p }, t(`gc.part_${p}`))));
  gx.count = el('input', { type: 'number', id: 'gc-count', min: '1', max: '24', step: '1', value: '8' });
  gx.status = el('p', { class: 'hint', role: 'status', 'data-testid': 'gc-status' });
  gx.grid = el('div', { class: 'gc-grid', 'data-testid': 'gc-grid' });
  gx.actions = el('div', { class: 'form-actions' });
  gx.dlg = el('dialog', { class: 'dialog wide', 'aria-labelledby': 'gc-t', 'data-testid': 'gc-dialog' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'gc-t' }, t('gc.title', { n: model.number })),
      el('p', { class: 'muted' }, t('gc.help')),
      el('div', { class: 'gc-fields' },
        el('div', { class: 'field' }, el('label', { for: 'gc-part' }, t('gc.part')), gx.part),
        el('div', { class: 'field' }, el('label', { for: 'gc-count' }, t('gc.count')), gx.count)),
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
  gx.state = await api('GET', gx.path);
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
  try {
    const count = Math.max(1, Math.min(24, parseInt(String(gx.count.value), 10) || 8));
    gx.state = await api('POST', gx.path, { json: { model: gx.model.number, part: gx.part.value, count } });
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
  gx.state = await api('POST', `${gx.path}/cancel`);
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
  fill(gx.grid, ...images.map((image) => figure(gx.projectId, image, s.finished || '')));
  fill(gx.actions,
    active ? el('button', { type: 'button', class: 'btn', 'data-act': 'cancel', onclick: () => cancel(gx) }, t('gc.cancel')) : null,
    el('button', { type: 'button', class: 'btn', onclick: () => gx.dlg.close() }, t('common.close')),
    active ? null : el('button', { type: 'button', class: 'btn primary', 'data-act': 'start', onclick: () => start(gx) }, t('gc.start')));
}
