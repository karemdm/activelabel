// @ts-check
/* Segment by click (#1666), the S tool of a segmentation project, on SAM (#1665). A click puts a point inside the
 * object, a right click or Alt + click a point outside it, a drag of more than 4 px a box around it; a click on a point
 * takes it away and Backspace the last one. Each change asks the server for three candidates (part, piece, whole; the
 * best one is chosen) while the prompt has one or two marks, and for a single mask from three on (#3386), shown at
 * half opacity over the image and as thumbnails in the panel; `,` and `.` switch between them. Enter turns the chosen mask into one label of the current class (its separate parts are the
 * polygons of that label, with their holes, simplified as the panel's slider says), selected, in one change, so one
 * Ctrl+Z takes it back; Esc lets the prompt go.
 * The image on screen and the next ones of the queue are prepared ahead (the encoder runs in a job of the queue); the
 * first time, a dialog says the size and the license of the weights and what will be installed, and nothing is
 * downloaded before it is confirmed. While an image is prepared the panel says so, with Cancel. With a model's
 * suggestion selected when the tool is picked, the prompt starts from the box of the suggestion and Enter puts the
 * mask in its place, as a label of the person (#1674: SAM refines a pre-annotated shape).
 * The decoder starts loading as soon as the annotator opens, when its weights are on disk (#3411): until it is
 * loaded the S button and the panel say "Loading SAM…", and a click made meanwhile waits for it.
 * The panel starts with the network, "SAM 2.1 | MobileSAM (fast)", each with the licence of its weights (#4089, as
 * Continuous Learning's components/shapes/sam-paint.js `paintEngines`/`setEngine`): switching prepares the image again
 * and keeps the points. Once the image after this one is prepared, "Next image ready" shows beside the image counter. */
import { el, fill } from '../../../shell/dom.js';
import { confirmDialog } from '../../../shell/dialogs.js';
import { t, tn } from '../../../shell/i18n.js';
import { cancelById } from '../../../shell/job_cancel.js';
import { pointOnImage } from './shape_draw.js';
import { SAM_MODEL } from './sam_api.js';
import { boxOf, candidateName, dragBox, isDrag, maskPixels, MOST_OF_IMAGE, thumbCrop, withRefined, withSamObjects } from './sam_mask.js';
import { listenWhileConnected } from './window_listeners.js';

/** How long to wait before asking again whether the image is prepared, in milliseconds. */
export const POLL_MS = 1500;
/** How many images after the one on screen are prepared ahead. */
export const AHEAD = 2;
/** How many times the load of the decoder is asked about before the button stops saying it loads. */
export const WARM_TRIES = 12;
/** How long one question about the load may wait on the server for it to end, in seconds (#3496: a few long
 * requests instead of one every POLL_MS). */
export const WARM_WAIT_S = 20;
/** The default simplification of the outlines, as a share of their perimeter (as the server's). */
export const SIMPLIFY = 0.004;
/** The text key of the name of each network in the picker (an unknown one shows the server's label). */
export const MODEL_NAMES = { [SAM_MODEL]: 'shapes.sam_network_sam21', mobilesam: 'shapes.sam_network_mobilesam' };

/**
 * The state of the tool.
 * @typedef {object} SamState
 * @property {*} o What the tool was made with.
 * @property {boolean} on Whether the tool is in use.
 * @property {'idle'|'consent'|'preparing'|'ready'|'decoding'|'error'} phase Where it stands.
 * @property {string} message The text of an error.
 * @property {Set<string>} ready The images prepared.
 * @property {boolean} consented Whether the download was confirmed.
 * @property {boolean} asking Whether the consent dialog is open (the panel then offers nothing behind it).
 * @property {*} job The prepare job.
 * @property {number} timer The next poll.
 * @property {boolean|null} loaded Whether a click is answered without a network to load (null: not known; #3411).
 * @property {number} warmTimer The next question about the load of the decoder.
 * @property {number} warmTries How many times the load was asked about.
 * @property {boolean} warming A question about the load is under way or follows (prepare does not poll for it, #3496).
 * @property {number} asked The number of the last decode (older answers are dropped).
 * @property {number[][]} points The points, `[x, y, 1|0]`.
 * @property {number[]|null} box The box.
 * @property {*} gesture The press in progress.
 * @property {boolean} tracing Whether the chosen mask is being turned into polygons (a second Enter waits, #4363).
 * @property {any[]} candidates The masks.
 * @property {number} chosen The chosen one.
 * @property {number} simplify The simplification.
 * @property {{place: number, label: any}|null} refine The suggestion being refined (null: the mask makes new polygons).
 * @property {Array<{key: string, label: string, licence: string}>} engines The networks the server offers (#4089).
 * @property {boolean} nextShown Whether "Next image ready" shows.
 * @property {Record<string, HTMLElement>} ui The panel.
 */

/**
 * Paints the prompt and the chosen mask on the `suggestions` layer.
 * @param {SamState} s The state.
 */
function paint(s) {
  const host = s.o.canvas.layer('suggestions');
  if (!host) return;
  if (!s.on) { fill(host); return; }
  const marks = s.points.map((p, i) => el('button', { type: 'button', class: `sam-point${p[2] ? '' : ' is-negative'}`, 'data-index': String(i), style: `left:${p[0] * 100}%;top:${p[1] * 100}%`, 'aria-label': t(p[2] ? 'shapes.sam_point_in' : 'shapes.sam_point_out'), tabindex: '-1' }));
  const box = s.box ? [el('div', { class: 'sam-box', style: `left:${s.box[0] * 100}%;top:${s.box[1] * 100}%;width:${(s.box[2] - s.box[0]) * 100}%;height:${(s.box[3] - s.box[1]) * 100}%`, 'aria-hidden': 'true' })] : [];
  const mask = s.candidates[s.chosen];
  fill(host, ...(mask ? [maskCanvas(mask.mask, 'sam-preview')] : []), ...box, ...marks);
}

/**
 * A mask drawn on a canvas, in the color of the tool.
 * @param {{size: number[], counts: number[]}} mask The mask.
 * @param {string} cls The class of the canvas.
 * @param {{x: number, y: number, side: number}|null} [crop] Only this square of the image (a thumbnail); null: all of it.
 * @returns {HTMLCanvasElement} The canvas (empty where it cannot draw).
 */
function maskCanvas(mask, cls, crop = null) {
  const [height, width] = mask.size;
  const canvas = /** @type {HTMLCanvasElement} */ (el('canvas', { class: cls, width: String(crop ? crop.side : width), height: String(crop ? crop.side : height), 'aria-hidden': 'true' }));
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return canvas;
  const image = ctx.createImageData(canvas.width, canvas.height);
  const { x = 0, y = 0 } = crop || {};
  maskPixels(mask).forEach((on, k) => {
    if (!on) return;
    const col = (k % width) - x;
    const row = Math.floor(k / width) - y;
    if (col >= 0 && row >= 0 && col < canvas.width && row < canvas.height) image.data.set([37, 99, 235, 255], (row * canvas.width + col) * 4);
  });
  ctx.putImageData(image, 0, 0);
  return canvas;
}

/**
 * Draws the panel again: the status, the candidates and the buttons.
 * @param {SamState} s The state.
 */
function render(s) {
  const { ui } = s;
  ui.panel.hidden = !s.on;
  paintNext(s);
  if (!s.on) return;
  ui.status.textContent = statusText(s);
  ui.cancel.hidden = s.phase !== 'preparing' || !s.job?.job;
  ui.retry.hidden = s.asking || (s.phase !== 'consent' && s.phase !== 'error');
  ui.retry.textContent = t(s.phase === 'consent' ? 'shapes.sam_download' : 'shapes.sam_retry');   // after a No, the download is asked again
  const many = s.candidates.length;
  const crop = thumbCrop(s.candidates.map((c) => c.mask));   // the same square in every thumbnail, so they compare
  fill(ui.thumbs, ...s.candidates.map((c, i) => el('button', {
    type: 'button', class: 'sam-thumb', 'aria-pressed': String(i === s.chosen), title: `${t(candidateName(i, many))} · ${Math.round(c.score * 100)}%`,
    onclick: () => { choose(s, i); s.ui.accept.focus(); },
  }, maskCanvas(c.mask, 'sam-thumb-mask', crop), el('span', {}, t(candidateName(i, many))))));
  const mask = s.candidates[s.chosen];
  ui.warning.hidden = !(mask && mask.area > MOST_OF_IMAGE);
  /** @type {HTMLButtonElement} */ (ui.accept).disabled = !mask || s.tracing;
  /** @type {HTMLInputElement} */ (ui.slider).disabled = !mask;   // the outline detail applies to a mask kept
  const prompt = s.points.length > 0 || !!s.box;
  /** @type {HTMLButtonElement} */ (ui.discard).disabled = !prompt;
  ui.simplifyBox.hidden = !mask;   // while it loads or nothing was clicked they would do nothing (#3527)
  ui.actions.hidden = !mask && !prompt;
}

/**
 * Tells the page whether the image after this one is prepared ("Next image ready" beside the counter); only while the
 * tool is in use, as in Continuous Learning (sam-paint.js `paintNext`).
 * @param {SamState} s The state.
 */
function paintNext(s) {
  const image = s.o.image();
  const next = s.o.upcoming().find((id) => id !== image) ?? null;
  const now = s.on && next !== null && s.ready.has(next);
  if (now === s.nextShown) return;
  s.nextShown = now;
  s.o.nextReady?.(now);
}

/**
 * The picker of the network: one button per network with the licence of its weights; hidden with fewer than two.
 * @param {SamState} s The state.
 */
function paintEngines(s) {
  const picker = s.ui.engines;
  picker.hidden = s.engines.length < 2;
  const current = s.o.api.model?.() ?? SAM_MODEL;
  fill(picker, el('span', { class: 'sam-engines-label' }, t('shapes.sam_network')), ...s.engines.map((item) => el('button', {
    type: 'button', class: 'btn small sam-engine', 'data-engine': item.key, 'aria-pressed': String(item.key === current),
    onclick: () => { if (item.key !== (s.o.api.model?.() ?? SAM_MODEL)) setEngine(s, item.key); },
  }, el('span', {}, MODEL_NAMES[item.key] ? t(MODEL_NAMES[item.key]) : item.label), item.licence ? el('span', { class: 'sam-engine-licence' }, item.licence) : null)));
}

/**
 * Asks the server once which networks it offers, then draws the picker.
 * @param {SamState} s The state.
 */
async function loadEngines(s) {
  if (s.engines.length || !s.o.api.models) return;
  try {
    const answer = await s.o.api.models();
    s.engines = (answer?.models ?? []).map((m) => ({ key: m.key, label: m.label, licence: m.licence }));
  } catch { return; }   // no picker: the tool keeps the network in use
  paintEngines(s);
}

/**
 * Switches the network: the images prepared by the other one do not apply, so the image on screen is prepared again
 * (a download is asked for again, for the weights of this one) and the points stay, decoded once it is ready.
 * @param {SamState} s The state.
 * @param {string} key The network.
 */
function setEngine(s, key) {
  s.o.api.setModel?.(key);
  clearTimeout(s.timer);
  if (s.phase === 'preparing' && s.job?.job) cancelById(s.job.job).catch(() => {});
  Object.assign(s, { job: null, candidates: [], phase: 'idle', consented: false, loaded: null, warmTries: 0 });
  s.ready.clear();
  s.asked += 1;
  paintEngines(s);
  paint(s);
  render(s);
  prepare(s);
  warmUp(s);
}

/**
 * The status line of the panel.
 * @param {SamState} s The state.
 * @returns {string} The text.
 */
function statusText(s) {
  if (s.phase === 'consent') return t('shapes.sam_needs_consent');
  if (s.phase === 'error') return s.message;
  if (s.phase === 'preparing' && s.job?.status === 'queued') return t('shapes.sam_queued');   // behind another heavy job (a training)
  if (s.phase === 'preparing' && s.job?.phase === 'environment') return t('shapes.sam_installing');
  if (s.phase === 'preparing') return t(s.job?.phase === 'weights' ? 'shapes.sam_downloading' : 'shapes.sam_preparing');   // only the weights: nothing is installed (#3491)
  if ((s.phase === 'decoding' || s.phase === 'ready') && s.loaded === false) return t('shapes.sam_loading');   // #3411
  if (s.phase === 'decoding') return t('shapes.sam_decoding');
  if (s.phase === 'idle') return t('shapes.sam_preparing');
  if (s.refine) return t('shapes.sam_refine', { label: s.refine.label.label });
  if (s.candidates.length) return t(s.candidates.length > 1 ? 'shapes.sam_choose' : 'shapes.sam_choose_one', { label: s.o.currentClass() ?? '' });   // one mask from three marks on (#3386): no candidate to switch to
  return t('shapes.sam_hint');
}

/**
 * Chooses a candidate.
 * @param {SamState} s The state.
 * @param {number} index Its place.
 */
function choose(s, index) {
  if (!s.candidates.length) return;
  s.chosen = (index + s.candidates.length) % s.candidates.length;
  paint(s);
  render(s);
}

/**
 * Asks whether the download may start: the size and license of the weights and the packages to install.
 * @param {{params?: Record<string, any>}} err The 409 answer.
 * @returns {Promise<boolean>} True when confirmed.
 */
function askConsent(err) {
  const p = err.params || {};
  const parts = [p.weights_mb ? t('shapes.sam_consent_weights', { model: p.model || '', mb: p.weights_mb, licence: p.licence || '' }) : '',
    p.packages?.length ? tn('shapes.sam_consent_packages', p.packages.length, { packages: p.packages.map((x) => String(x).split(' @')[0]).join(', ') }) : ''];
  return confirmDialog({ title: t('shapes.sam_consent_title'), text: parts.filter(Boolean).join(' '), confirmLabel: t('shapes.sam_consent_ok'), danger: false });
}

/**
 * Makes sure the image on screen is prepared (and the next ones are on their way); polls until it is.
 * @param {SamState} s The state.
 * @param {boolean} [asking] Whether the consent dialog may open (not on a poll).
 */
async function prepare(s, asking = true) {
  clearTimeout(s.timer);
  const image = s.o.image();
  if (!s.on || !image) return;
  const ahead = s.o.upcoming().filter((id) => id !== image && !s.ready.has(id)).slice(0, AHEAD);
  if (s.ready.has(image)) {
    if (s.phase !== 'decoding') s.phase = 'ready';
    render(s);
    if (!ahead.length && s.loaded !== false) return;   // otherwise the next ones (or the load) are still asked for, while this one is used
  }
  const images = [image, ...ahead];
  try {
    const answer = await s.o.api.prepare(images, s.consented);
    for (const [id, done] of Object.entries(answer.ready || {})) if (done) s.ready.add(id);
    s.job = answer.job || null;
    if (typeof answer.loaded === 'boolean') setLoaded(s, answer.loaded);
  } catch (err) {
    if (/** @type {any} */ (err).code !== 'sam_consent_required') { fail(s, err); return; }
    s.phase = 'consent';
    s.asking = asking;
    render(s);
    const yes = asking && await (s.o.ask ?? askConsent)(/** @type {any} */ (err));
    s.asking = false;
    render(s);
    if (yes) { s.consented = true; prepare(s); }
    return;
  }
  settle(s, image);
}

/**
 * After a prepare answer: ready, still preparing (poll again), or failed.
 * @param {SamState} s The state.
 * @param {string} image The image asked for.
 */
function settle(s, image) {
  if (image !== s.o.image()) return;   // another image came meanwhile: its own prepare follows
  if (s.ready.has(image)) {
    const asking = s.phase === 'decoding';   // a decode of the prompt already waits (for the decoder to load): its answer ends the wait (#3491)
    if (!asking) s.phase = 'ready';
    render(s);
    if (asking) return;
    if (s.points.length || s.box) decode(s);   // a prompt given while it was prepared
    else if (s.loaded === false && !s.warming) s.timer = Number(setTimeout(() => prepare(s, false), POLL_MS));   // until the decoder is loaded (#3411); a warm question says it (#3496)
    return;
  }
  const status = s.job?.status;
  if (status === 'failed') { fail(s, { message: s.job.error || t('shapes.sam_failed') }); return; }
  if (status === 'cancelled') { s.phase = 'error'; s.message = t('shapes.sam_cancelled'); render(s); return; }
  s.phase = 'preparing';
  render(s);
  s.timer = Number(setTimeout(() => prepare(s, false), POLL_MS));
}

/**
 * Notes whether the decoder is loaded; the S button says it loads while it does not (#3411).
 * @param {SamState} s The state.
 * @param {boolean} loaded Whether a click is answered without a load.
 */
function setLoaded(s, loaded) {
  s.loaded = loaded;
  if (loaded) clearTimeout(s.warmTimer);
  s.o.loading?.(!loaded);
}

/**
 * Starts loading the decoder when the annotator opens, and asks again until it is loaded (#3411); without the
 * weights on disk nothing loads and nothing is said.
 * @param {SamState} s The state.
 */
async function warmUp(s) {
  clearTimeout(s.warmTimer);
  s.warming = false;
  if (!s.o.api.warm || s.loaded) return;
  s.warming = true;
  const asked = Date.now();
  let answer;
  try {
    answer = await s.o.api.warm(WARM_WAIT_S);
  } catch {
    s.warming = false;
    return;   // the first click loads it and says why it could not
  }
  s.warming = false;
  if (s.loaded) return;   // a decode answered meanwhile
  if (answer.loaded) { setLoaded(s, true); render(s); return; }
  if (!answer.loading || ++s.warmTries >= WARM_TRIES) { s.loaded = null; s.o.loading?.(false); render(s); return; }   // not known: no weights, or a load that does not end
  setLoaded(s, false);
  render(s);
  s.warming = true;
  const waited = Date.now() - asked >= POLL_MS;   // the server waited for the load: ask again at once
  s.warmTimer = Number(setTimeout(() => warmUp(s), waited ? 0 : POLL_MS));
}

/**
 * Shows a failure in the panel.
 * @param {SamState} s The state.
 * @param {*} err The error.
 */
function fail(s, err) {
  s.phase = 'error';
  s.message = err?.message || t('shapes.sam_failed');
  render(s);
}

/**
 * Asks for the candidates of the prompt (an empty prompt clears them).
 * @param {SamState} s The state.
 */
async function decode(s) {
  const image = s.o.image();
  const asked = ++s.asked;
  if (!s.points.length && !s.box) { s.candidates = []; paint(s); render(s); return; }
  if (!image || !s.ready.has(image)) { render(s); return; }
  s.phase = 'decoding';
  render(s);
  try {
    const answer = await s.o.api.decode(image, { points: s.points, box: s.box });
    if (asked !== s.asked) return;
    s.candidates = answer.candidates || [];
    s.chosen = Math.max(0, answer.best ?? 0);
    s.phase = 'ready';
    setLoaded(s, true);   // the network answered: it is loaded
  } catch (err) {
    if (asked !== s.asked) return;
    if (/** @type {any} */ (err).code === 'sam_not_prepared') { s.ready.delete(image); s.phase = 'idle'; prepare(s); return; }
    fail(s, err);
    return;
  }
  paint(s);
  render(s);
}

/**
 * Turns the chosen mask into polygons of the current class, in one change. While the outline is traced a second
 * accept does nothing, and Esc, Discard or another prompt drop it (#4363, as Continuous Learning's sam-keep.js
 * `keepAsPolygon`: `tracing` and the number of the prompt).
 * @param {SamState} s The state.
 * @returns {Promise<boolean>} Whether polygons were added.
 */
async function accept(s) {
  const mask = s.candidates[s.chosen];
  const name = s.refine?.label.label ?? s.o.currentClass();
  if (!mask || !name || s.tracing) return false;
  const image = s.o.image();
  const mine = s.asked;
  s.tracing = true;
  render(s);
  let objects;
  try {
    ({ objects } = await s.o.api.outline(mask.mask, s.simplify));
  } catch (err) {
    s.tracing = false;
    if (mine === s.asked) fail(s, err); else render(s);
    return false;
  }
  s.tracing = false;
  if (image !== s.o.image() || mine !== s.asked) { render(s); return false; }
  if (!objects.length) { s.phase = 'error'; s.message = t('shapes.sam_nothing'); render(s); return false; }
  const labels = s.o.labels();
  const place = s.refine && labels[s.refine.place] === s.refine.label ? s.refine.place : -1;   // the suggestion is still there, unchanged
  if (place >= 0) s.o.commit(withRefined(labels, place, objects), place);
  else s.o.commit(withSamObjects(labels, name, objects), labels.length);   // selected: a number key gives it another class
  clear(s);
  return true;
}

/**
 * Starts the prompt from the box of the suggestion to refine, when one is selected (#1674).
 * @param {SamState} s The state.
 */
function seed(s) {
  const target = s.o.target?.() ?? null;
  const box = target ? boxOf(target.label) : null;
  if (!target || !box) return;
  s.refine = target;
  s.box = box;
  paint(s);
  decode(s);
}

/**
 * Lets the prompt and the candidates go.
 * @param {SamState} s The state.
 * @returns {boolean} Whether there was one.
 */
function clear(s) {
  const had = s.points.length > 0 || s.box !== null || s.candidates.length > 0;
  s.points = [];
  s.box = null;
  s.candidates = [];
  s.refine = null;
  s.gesture = null;   // a press on the image left behind asks nothing (#4363)
  s.asked += 1;
  if (s.phase === 'decoding' || (s.phase === 'error' && s.ready.has(s.o.image() ?? ''))) s.phase = 'ready';
  paint(s);
  render(s);
  return had;
}

/**
 * A press on the canvas: a point (taken away when it is on one) or the start of a box.
 * @param {SamState} s The state.
 * @param {PointerEvent} event The press.
 * @returns {boolean} Whether the tool took it.
 */
function down(s, event) {
  if (!s.on || (event.button !== 0 && event.button !== 2)) return false;
  const marker = /** @type {HTMLElement} */ (event.target)?.closest?.('.sam-point');
  if (marker) {
    s.points = s.points.filter((_, i) => i !== Number(/** @type {HTMLElement} */ (marker).dataset.index));
    paint(s);
    decode(s);
    return true;
  }
  const at = pointOnImage(event, s.o.canvas.layer('labels'));
  if (!at) return false;
  s.gesture = { id: event.pointerId, screen: [event.clientX, event.clientY], at, positive: event.button === 0 && !event.altKey, dragging: false, box: s.box };
  return true;
}

/**
 * The pointer moves: a press that went far enough draws a box.
 * @param {SamState} s The state.
 * @param {PointerEvent} event The move.
 */
function move(s, event) {
  const g = s.gesture;
  if (!g || g.id !== event.pointerId) return;
  if (!g.dragging && !isDrag(g.screen, [event.clientX, event.clientY])) return;
  const at = pointOnImage(event, s.o.canvas.layer('labels'));
  if (!at) return;
  g.dragging = true;
  s.box = dragBox(g.at, at);
  paint(s);
}

/**
 * The press ends: a point, or the box drawn.
 * @param {SamState} s The state.
 * @param {PointerEvent} event The release.
 */
function up(s, event) {
  const g = s.gesture;
  if (!g || g.id !== event.pointerId) return;
  s.gesture = null;
  if (!g.dragging) s.points = [...s.points, [g.at.x, g.at.y, g.positive ? 1 : 0]];
  else if (!(s.box && s.box[2] > s.box[0] && s.box[3] > s.box[1])) s.box = null;
  paint(s);
  decode(s);
}

/**
 * The press is cut short: the box goes back to the one the candidates were asked for (#4363).
 * @param {SamState} s The state.
 */
function cancelPress(s) {
  if (!s.gesture) return;
  s.box = s.gesture.box;
  s.gesture = null;
  paint(s);
}

/**
 * The keys of the tool, before the page's: Enter, Esc, Backspace, `,` and `.`.
 * @param {SamState} s The state.
 * @param {KeyboardEvent} event The key.
 * @returns {boolean} Whether the tool took it.
 */
function key(s, event) {
  const target = /** @type {HTMLElement|null} */ (event.target);
  if (!s.on || event.ctrlKey || event.metaKey || target?.closest?.('input, textarea, select, [contenteditable="true"], dialog')) return false;
  if (event.key === 'Enter' && s.candidates.length) { accept(s); return true; }
  if (event.key === 'Escape') return clear(s);
  if (event.key === 'Backspace' && s.points.length) { s.points = s.points.slice(0, -1); paint(s); decode(s); return true; }
  if ((event.key === ',' || event.key === '.') && s.candidates.length > 1) { choose(s, s.chosen + (event.key === '.' ? 1 : -1)); return true; }
  return false;
}

/**
 * The panel of the tool (status, candidates, slider and buttons).
 * @param {SamState} s The state.
 * @returns {Record<string, HTMLElement>} Its parts.
 */
function panel(s) {
  const ui = /** @type {Record<string, any>} */ ({});
  ui.engines = el('div', { class: 'sam-engines', role: 'group', 'aria-label': t('shapes.sam_network'), hidden: true });
  ui.status = el('p', { class: 'sam-status', role: 'status', 'aria-live': 'polite' });
  ui.thumbs = el('div', { class: 'sam-thumbs', role: 'group', 'aria-label': t('shapes.sam_candidates') });
  ui.warning = el('p', { class: 'sam-warning', hidden: true }, t('shapes.sam_most_of_image'));
  ui.slider = el('input', { type: 'range', min: '0', max: '0.02', step: '0.001', value: String(SIMPLIFY), oninput: () => { s.simplify = Number(ui.slider.value); } });
  ui.accept = el('button', { type: 'button', class: 'btn primary', onclick: () => accept(s) }, t('shapes.sam_accept'), ' ', el('kbd', { 'aria-hidden': 'true' }, 'Enter'));   // the key in small type: the button keeps one line (#3528)
  ui.discard = el('button', { type: 'button', class: 'btn', onclick: () => clear(s) }, t('shapes.sam_discard'), ' ', el('kbd', { 'aria-hidden': 'true' }, 'Esc'));
  ui.cancel = el('button', { type: 'button', class: 'btn', hidden: true, onclick: () => cancelById(s.job?.job).then(() => prepare(s, false)).catch((err) => fail(s, err)) }, t('shapes.sam_cancel'));
  ui.retry = el('button', { type: 'button', class: 'btn', hidden: true, onclick: () => { s.ready.delete(s.o.image() ?? ''); s.job = null; prepare(s); } }, t('shapes.sam_retry'));
  ui.simplifyBox = el('label', { class: 'sam-simplify', hidden: true }, t('shapes.sam_simplify'), ui.slider);
  ui.actions = el('div', { class: 'sam-actions', hidden: true }, ui.accept, ui.discard);
  ui.panel = el('section', { class: 'sam-panel', 'aria-label': t('shapes.tool_sam'), hidden: true },
    ui.engines, ui.status, ui.cancel, ui.retry, ui.thumbs, ui.warning, ui.simplifyBox, ui.actions);
  return ui;
}

/**
 * Listens to the pointer and the keys on the canvas (before the canvas pans and the polygons take the press).
 * @param {SamState} s The state.
 */
function listen(s) {
  const { element } = s.o.canvas;
  element.addEventListener('pointerdown', (/** @type {PointerEvent} */ e) => { if (down(s, e)) { e.stopPropagation(); e.preventDefault(); } }, true);
  element.addEventListener('contextmenu', (/** @type {Event} */ e) => { if (s.on) e.preventDefault(); });
  listenWhileConnected(element, [   // the canvas leaving the page takes them off the window
    ['pointermove', (/** @type {PointerEvent} */ e) => move(s, e)],
    ['pointerup', (/** @type {PointerEvent} */ e) => up(s, e)],
    ['pointercancel', () => cancelPress(s)],
    ['keydown', (/** @type {KeyboardEvent} */ e) => { if (key(s, e)) { e.stopImmediatePropagation(); e.preventDefault(); } }, true],
  ]);
}

/**
 * Makes the tool.
 * @param {object} o What it works with.
 * @param {{element: HTMLElement, layer: (name: string) => HTMLElement|undefined}} o.canvas The canvas.
 * @param {ReturnType<typeof import('./sam_api.js').samApi>} o.api The requests of the project.
 * @param {() => string|null} o.image The image on screen.
 * @param {() => string[]} o.upcoming The next images of the queue.
 * @param {() => string|null} o.currentClass The class of the new polygons.
 * @param {() => object[]} o.labels The labels of the image on screen.
 * @param {(labels: object[], place?: number) => void} o.commit Hands over the new labels (one change); `place`: where
 *   the refined suggestion was.
 * @param {() => ({place: number, label: any}|null)} [o.target] The model's suggestion to refine when the tool is
 *   picked (a selected polygon with a `model` or `score`), or null.
 * @param {(err: object) => Promise<boolean>} [o.ask] Asks for the consent to download (default: a dialog).
 * @param {(loading: boolean) => void} [o.loading] Shows on the S button whether the decoder still loads (#3411).
 * @param {(ready: boolean) => void} [o.nextReady] Shows beside the image counter whether the next image is prepared (#4089).
 * @returns {{panel: HTMLElement, setOn: (on: boolean) => void, imageChanged: () => void, classChanged: () => void, clear: () => boolean, close: () => void, state: SamState}}
 *   The tool: its panel (placed at the top of the side panel) and its commands (`classChanged`: the panel names the new class).
 */
export function createSamTool(o) {
  /** @type {SamState} */
  const s = { o, on: false, phase: 'idle', message: '', ready: new Set(), consented: false, asking: false, job: null, timer: 0, loaded: null, warmTimer: 0, warmTries: 0, warming: false, asked: 0, points: [], box: null, gesture: null, tracing: false, candidates: [], chosen: 0, simplify: SIMPLIFY, refine: null, engines: [], nextShown: false, ui: {} };
  s.ui = panel(s);
  listen(s);
  warmUp(s);
  return {
    panel: s.ui.panel,
    state: s,
    setOn(on) {
      if (on === s.on) return;
      s.on = on;
      o.canvas.element.classList.toggle('is-sam', on);
      clear(s);
      if (on) { loadEngines(s); seed(s); prepare(s); } else { clearTimeout(s.timer); render(s); }
    },
    imageChanged() { clear(s); if (s.on) { s.phase = 'idle'; prepare(s); } },
    classChanged() { if (s.on) render(s); },
    clear: () => clear(s),
    close() { clearTimeout(s.timer); clearTimeout(s.warmTimer); s.on = false; o.api.close().catch(() => {}); },
  };
}
