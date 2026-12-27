// @ts-check
/* Models: Grad-CAM maps of a classification model trained here (#959). The person picks the validation or the
 * test part of the model's dataset version, which images (the first ones, only the wrong ones, or images named
 * one by one) and how many; a queue job draws, for each image, where the model looked for the class it
 * predicted and for the class the image is labeled with. One set of maps per project (the last asked for). */
import { api, jobFailure } from '../../shell/api.js';
import { openModal } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { cancelById } from '../../shell/job_cancel.js';
import { queuedText } from '../../shell/queued.js';

/** Parts of the dataset version the images come from. */
export const PARTS = ['val', 'test'];
/** Which images of the part: the first ones, only those the model gets wrong, or images named one by one. */
const PICKS = ['first', 'wrong', 'names'];
/** Most images of one set of maps (the server refuses more). */
const MAX_COUNT = 24;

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
 * @param {number} [max] The limit (the images of the part, at most MAX_COUNT).
 * @returns {number|null} The count, or null when it is out of 1..max.
 */
export function countOf(value, max = MAX_COUNT) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : null;
}

/**
 * How many maps a part allows: MAX_COUNT, or fewer when the part has fewer images (#2362).
 * @param {{val?: number, test?: number}|null} sizes The images of each part of the model's version, when known.
 * @param {string} part The part.
 * @returns {number} The limit.
 */
export function limitOf(sizes, part) {
  const n = sizes ? sizes[part] : null;
  return typeof n === 'number' && n > 0 ? Math.min(MAX_COUNT, n) : MAX_COUNT;
}

/**
 * The name of a part in the list, with its images when they are known, as Evaluate says it (#2362).
 * @param {{val?: number, test?: number}|null} sizes The images of each part, when known.
 * @param {string} part The part.
 * @returns {string} The text.
 */
export function partLabel(sizes, part) {
  const n = sizes ? sizes[part] : null;
  return typeof n === 'number' ? tn('md.eval_part_images', n, { part: t(`gc.part_${part}`) }) : t(`gc.part_${part}`);
}

/**
 * The color scale of the maps, cold to hot, the colors the server paints them with (#2362).
 * @returns {HTMLElement} The legend.
 */
function legend() {
  return el('div', { class: 'gc-legend', role: 'img', 'aria-label': `${t('gc.legend')}: ${t('gc.legend_low')} → ${t('gc.legend_high')}` },
    el('span', { class: 'muted', 'aria-hidden': 'true' }, t('gc.legend_low')), el('span', { class: 'gc-scale', 'aria-hidden': 'true' }),
    el('span', { class: 'muted', 'aria-hidden': 'true' }, t('gc.legend_high')));
}

/**
 * The part changed: the count keeps within the images it has, and the label says the limit.
 * @param {object} gx The state of the dialog.
 */
export function fitCount(gx) {
  const max = limitOf(gx.sizes, gx.part.value);
  gx.count.max = String(max);
  if (Number(gx.count.value) > max) gx.count.value = String(max);
  gx.countLabel.textContent = t('gc.count', { max: num(max) });
}

/**
 * The fields take the settings of the maps shown, once, so the form never says another part or choice than
 * the maps under it.
 * @param {object} gx The state of the dialog.
 * @param {object|null} s The state the server answered.
 */
export function seedFields(gx, s) {
  if (gx.seeded || !s || s.model !== gx.model.number || !PARTS.includes(s.part)) return;
  gx.seeded = true;
  const option = [...gx.part.options].find((o) => o.value === s.part);
  if (option && !option.disabled) gx.part.value = s.part;
  if (PICKS.includes(s.pick)) gx.pick.value = s.pick;
  if (Number.isInteger(s.count) && s.count > 0) gx.count.value = String(s.count);
  gx.names.value = (s.names || []).join('\n');
  gx.namesField.hidden = gx.pick.value !== 'names';
  fitCount(gx);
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
 * The state of the maps on the row of their model, once the dialog is closed (#2362).
 * @param {object|null} s The state the server answered.
 * @param {number} n The model of the row.
 * @returns {{kind: string, text: string}|null} The kind of badge and its text, or null when the row has nothing to say.
 */
export function rowState(s, n) {
  if (!s || s.model !== n) return null;
  if (s.status === 'queued') return { kind: 'running', text: t('gc.row_queued') };
  if (s.status === 'running') return { kind: 'running', text: t('gc.row_running', { done: num(s.done || 0), total: num(s.total || 0) }) };
  if (s.status === 'failed') return { kind: 'failed', text: t('gc.row_failed') };
  if (s.status === 'done' && (s.images || []).length) return { kind: 'done', text: t('gc.row_done') };
  return null;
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
  /* a square frame of its own size before the picture comes, so the dialog does not jump and every map is as big (#2362) */
  return el('div', { class: 'gc-shot' }, el('img', { src, alt: label, loading: 'lazy', width: '256', height: '256' }), el('span', { class: 'muted' }, label));
}

/**
 * The figure of one image: the map of the predicted class, and of the labeled class when it is another; its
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
 * @param {object} args What the dialog needs.
 * @param {number} args.projectId The project.
 * @param {object} args.model The saved model.
 * @param {HTMLElement} [args.trigger] The button that opened the dialog (focused again when it closes).
 * @param {(ids: string[]) => void} [args.showImages] What opens images in the gallery.
 * @param {{val?: number, test?: number}|null} [args.sizes] The images of each part of the model's version, when known.
 * @param {((s: object|null) => void)|null} [args.onChange] What is told the state of the maps each time it changes (the
 *   model's row shows it after the dialog closes).
 * @returns {object} The state of the dialog (for the tests).
 */
export function openGradcam({ projectId, model, trigger, showImages, sizes = null, onChange = null }) {
  const gx = { projectId, model, trigger, sizes, onChange, state: null, error: '' };
  gx.show = showImages ? (/** @type {string[]} */ ids) => { gx.dlg.close(); showImages(ids); } : null;
  gx.path = `/projects/${projectId}/gradcam`;
  gx.part = el('select', { id: 'gc-part' }, ...PARTS.map((p) => el('option', { value: p, disabled: sizes && sizes[p] === 0 ? '' : null }, partLabel(sizes, p))));
  if (sizes && !sizes[gx.part.value] && sizes.test) gx.part.value = 'test';
  gx.pick = el('select', { id: 'gc-pick' }, ...PICKS.map((p) => el('option', { value: p }, t(`gc.pick_${p}`))));
  gx.count = el('input', { type: 'number', id: 'gc-count', min: '1', max: String(MAX_COUNT), step: '1', value: '8' });
  gx.names = el('textarea', { id: 'gc-names', rows: '3', placeholder: t('gc.names_placeholder') });
  gx.namesField = el('div', { class: 'field gc-names', hidden: true }, el('label', { for: 'gc-names' }, t('gc.names')), gx.names);
  gx.pick.addEventListener('change', () => { gx.namesField.hidden = gx.pick.value !== 'names'; });
  gx.countLabel = el('label', { for: 'gc-count' });
  gx.part.addEventListener('change', () => fitCount(gx));
  gx.status = el('p', { class: 'hint', role: 'status', 'data-testid': 'gc-status' });
  gx.grid = el('div', { class: 'gc-grid', 'data-testid': 'gc-grid' });
  gx.actions = el('div', { class: 'form-actions' });
  gx.dlg = el('dialog', { class: 'dialog gc-dialog', 'aria-labelledby': 'gc-t', 'data-testid': 'gc-dialog' },   // as wide as Evaluate (#2362)
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'gc-t' }, t('gc.title', { n: model.number })),
      el('p', { class: 'muted' }, t('gc.help')), legend(),
      el('div', { class: 'gc-fields' },
        el('div', { class: 'field' }, el('label', { for: 'gc-part' }, t('gc.part')), gx.part),
        el('div', { class: 'field' }, el('label', { for: 'gc-pick' }, t('gc.pick')), gx.pick),
        el('div', { class: 'field' }, gx.countLabel, gx.count)),
      gx.namesField,
      gx.status, gx.grid, gx.actions));
  gx.poller = poll(() => read(gx), { every: 2000, node: gx.dlg });
  fitCount(gx);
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
    seedFields(gx, gx.state);
  } catch (err) {
    gx.error = String((err && err.message) || '');
  }
  draw(gx);
  if (gx.onChange) gx.onChange(gx.state);
  if (!isActiveJob(gx.state)) gx.poller.stop();
}

/**
 * Queue the maps of the model.
 * @param {object} gx The state of the dialog.
 * @returns {Promise<void>} Resolves when queued (or with the refusal shown).
 */
export async function start(gx) {
  gx.error = '';
  const max = limitOf(gx.sizes, gx.part.value);
  const count = countOf(gx.count.value, max);
  const names = namesOf(gx.names.value);
  if (count == null || (gx.pick.value === 'names' && !names.length)) {
    gx.error = count == null ? t('error.gradcam_count_invalid', { max: num(max) }) : t('error.gradcam_no_names');
    draw(gx);
    return;
  }
  gx.seeded = true;  // what was asked stays in the fields
  try {
    gx.state = await api('POST', gx.path, { json: { model: gx.model.number, part: gx.part.value, pick: gx.pick.value, count, names } });
  } catch (err) {
    gx.error = String((err && err.message) || '');
  }
  draw(gx);
  if (gx.onChange) gx.onChange(gx.state);
  if (isActiveJob(gx.state)) gx.poller.start(2000);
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
  if (gx.onChange) gx.onChange(gx.state);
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
  const active = isActiveJob(s);
  const mine = s && s.model === gx.model.number;
  gx.status.textContent = [statusText(s), active && !mine ? t('gc.other_model', { n: s.model }) : '', gx.error].filter(Boolean).join(' ');
  gx.status.classList.toggle('warn', !!gx.error);
  const images = s && s.status === 'done' && mine ? s.images || [] : [];
  fill(gx.grid, ...images.map((image) => figure(gx.projectId, image, s.finished || '', gx.show)));
  fill(gx.actions,
    images.length && gx.show ? el('button', { type: 'button', class: 'btn', 'data-act': 'gc-grid', onclick: () => gx.show(images.map((i) => i.id)) }, t('gc.open_all')) : null,
    active ? el('button', { type: 'button', class: 'btn', 'data-act': 'cancel', onclick: () => cancel(gx) }, t('gc.cancel')) : null,
    /* while the maps are made, Close says the job goes on: Cancel is the one that stops it (#2362) */
    el('button', { type: 'button', class: 'btn', 'data-act': 'close', title: active ? t('gc.close_keeps') : null, onclick: () => gx.dlg.close() }, t('common.close')),
    active ? null : el('button', { type: 'button', class: 'btn primary', 'data-act': 'start', onclick: () => start(gx) }, t('gc.start')));
}
