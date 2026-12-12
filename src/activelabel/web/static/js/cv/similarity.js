// @ts-check
/* The similarity map of the Curation step: embeddings of the images (a small network in the training environment),
 * a 2-D map where similar images sit together, and groups of similar images. The same map opens in the FiftyOne
 * App (Embeddings panel). */
import { api } from '../shell/api.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../shell/features.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, parseNumber, t, tn, tr } from '../shell/i18n.js';
import { confirmDialog, openModal, returnFocus } from '../shell/dialogs.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { isActiveJob, poll } from '../shell/poll.js';
import { toast, toastError } from '../shell/toast.js';
import { deviceName } from './names.js';

export const GROUP_COLOURS = 8;   // --group-1..8 in tokens.css; more groups reuse the colours
export const NO_GROUP = -1;       // the images HDBSCAN leaves without a group (noise)
const MAX_GROUPS = 50;     // most groups a person may ask for (the server refuses more)
const MIN_GROUP_SIZE = 2;  // smallest "smallest group" for HDBSCAN
export const MAP_DRAWN = 20000;   // most dots the map draws; a bigger map draws an even sample of its images (#902)

/** The colour token of a group (numbered from 0); the images without a group have a neutral one. */
export function groupColour(group) {
  if (group === NO_GROUP) return 'var(--group-none)';
  return `var(--group-${(group % GROUP_COLOURS) + 1})`;
}

/** The line that says where a computation is. */
export function statusText(state) {
  if (state.status === 'queued') return t('sim.queued');
  if (state.status === 'running') {
    if (state.phase === 'embedding' && state.total) return t('sim.embedding', { done: num(state.done || 0), total: num(state.total) });
    return tr(`sim.phase.${state.phase || 'environment'}`, t('sim.phase.environment'));
  }
  if (state.status === 'failed') return t('sim.failed', { error: state.error === 'interrupted' ? t('sim.interrupted') : state.error || '' });
  if (state.status === 'cancelled') return t('sim.cancelled');
  return '';
}

/** The line that says where a regrouping is. */
export function clusterStatusText(state) {
  if (state.status === 'queued') return t('sim.cluster.queued');
  if (state.status === 'running') return t('sim.cluster.running');
  if (state.status === 'failed') return t('sim.cluster.failed', { error: state.error === 'interrupted' ? t('sim.interrupted') : state.error || '' });
  if (state.status === 'cancelled') return t('sim.cluster.cancelled');
  return '';
}

/** The text of one embedding model in the list: its name, the licence of its weights and their download size. */
export function modelOptionText(model) {
  return t('sim.model_option', { label: model.label, licence: model.licence, size: num(model.size_mb) });
}

/** The model of a map as the person reads it (its name, or the key of a model this version no longer offers). */
export function modelLabel(models, key) {
  const found = (models || []).find((m) => m.key === key);
  return found ? found.label : key;
}

/** The model to use: the one picked, else the one of the map (to compute it again), else the default of the server. */
export function chosenModel(models, picked, state, fallback) {
  const known = (key) => !!key && (models || []).some((m) => m.key === key);
  if (known(picked)) return picked;
  return known(state && state.backbone) ? state.backbone : fallback;
}

/** The images of a map that have no group. */
export function noiseCount(points) {
  return ((points && points.group) || []).filter((g) => g === NO_GROUP).length;
}

/** The dialog that asks how to group the map again. Resolves with {method, groups, min_size}, or null when cancelled. */
export function regroupDialog({ images, current = /** @type {{method?: string, groups?: number, min_size?: number}} */ ({}) }) {
  const fm = { images, current };

  return new Promise((resolve) => {
    let method = ['auto', 'kmeans', 'hdbscan'].includes(fm.current.method) ? fm.current.method : 'auto';
    let result = null;
    const groupsInput = el('input', { id: 'rg-groups', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: String(fm.current.groups >= 2 ? fm.current.groups : 4), 'aria-describedby': 'rg-error' });
    const sizeInput = el('input', { id: 'rg-size', type: 'text', inputmode: 'numeric', autocomplete: 'off', value: String(fm.current.min_size >= MIN_GROUP_SIZE ? fm.current.min_size : 5), 'aria-describedby': 'rg-error' });
    const error = el('p', { class: 'tr-form-error', id: 'rg-error', role: 'alert', hidden: true });
    const options = el('div', { class: 'rg-options' });
    const choice = (value, extra) => el('div', { class: 'rg-choice' },
      el('label', { class: 'radio-row' },
        el('input', { type: 'radio', name: 'rg-method', value, checked: value === method, onchange: () => { method = value; error.hidden = true; drawOptions(); } }),
        el('span', null, el('strong', null, t(`sim.regroup.${value}`)), el('span', { class: 'muted' }, ` — ${t(`sim.regroup.${value}.help`)}`))),
      value === method ? extra : null);
    const drawOptions = () => {
      fill(options,
        choice('auto', null),
        choice('kmeans', el('div', { class: 'field inline rg-field' }, el('label', { for: 'rg-groups' }, t('sim.regroup.groups')), groupsInput)),
        choice('hdbscan', el('div', { class: 'field inline rg-field' }, el('label', { for: 'rg-size' }, t('sim.regroup.min_size')), sizeInput, el('p', { class: 'hint' }, t('sim.regroup.noise_hint')))));
    };
    const fail = (key, vars, input) => {
      error.textContent = t(key, vars);
      error.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
    };
    const submit = (e) => {
      e.preventDefault();
      error.hidden = true;
      groupsInput.removeAttribute('aria-invalid');
      sizeInput.removeAttribute('aria-invalid');
      const body = { method, groups: 0, min_size: 5 };
      if (method === 'kmeans') {
        const n = parseNumber(groupsInput.value);
        const most = Math.min(MAX_GROUPS, fm.images || MAX_GROUPS);
        if (!Number.isInteger(n) || n < 2 || n > most) return fail('sim.regroup.groups_invalid', { max: num(most) }, groupsInput);
        body.groups = n;
      } else if (method === 'hdbscan') {
        const n = parseNumber(sizeInput.value);
        if (!Number.isInteger(n) || n < MIN_GROUP_SIZE) return fail('sim.regroup.min_size_invalid', { min: num(MIN_GROUP_SIZE) }, sizeInput);
        body.min_size = n;
      }
      result = body;
      dlg.close('ok');
    };
    const dlg = el('dialog', { class: 'dialog', 'aria-label': t('sim.regroup.title') },
      el('form', { class: 'dialog-body', novalidate: true, onsubmit: submit },
        el('h2', null, t('sim.regroup.title')),
        el('p', { class: 'muted' }, t('sim.regroup.intro')),
        options,
        error,
        el('div', { class: 'form-actions' },
          el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel')),
          el('button', { type: 'submit', class: 'btn primary' }, t('sim.regroup.start')))));
    drawOptions();
    dlg.addEventListener('close', () => { dlg.remove(); resolve(dlg.returnValue === 'ok' ? result : null); });
    document.body.appendChild(dlg);
    openModal(dlg);
  });
}


const MAP_SIZE = 400;   // the map is laid out on a square of this side (CSS pixels); the canvas scales it
const MAP_PAD = 8;

/** The radius of a dot (CSS pixels at MAP_SIZE): large for a few images, small when they are many. */
export function dotRadius(count) {
  if (count <= 2000) return 4;
  if (count <= 20000) return 2;
  return 1;
}

/**
 * The position of a point of the map on the canvas of `size` pixels (y grows upwards on the map).
 * @param {number[]} point The point, `[x, y]` in 0..1.
 * @param {number} size The canvas side in pixels.
 * @returns {number[]} The pixel position `[x, y]`.
 */
export function mapPosition([x, y], size) {
  const pad = MAP_PAD * size / MAP_SIZE;
  return [pad + x * (size - 2 * pad), size - pad - y * (size - 2 * pad)];
}

/** The colour a group token has now, in the theme shown (a canvas does not understand `var(--x)`). */
function resolvedColour(token, canvas) {
  const probe = canvas.ownerDocument.createElement('span');
  probe.style.color = token;
  canvas.after(probe);
  const colour = canvas.ownerDocument.defaultView.getComputedStyle(probe).color;
  probe.remove();
  return colour;
}

/**
 * The dots the map draws: all of them up to `most`, else every k-th image in the order of the map (an even
 * sample, so each group keeps about its share and the drawing stays quick with tens of thousands of images).
 * @param {{xy?: number[][], group?: number[]}|null} points The points of the map.
 * @param {number} [most] The most dots drawn.
 * @returns {{xy: number[][], group: number[]}} The dots to draw, with their groups.
 */
export function mapSample(points, most = MAP_DRAWN) {
  const xy = (points && points.xy) || [];
  const group = (points && points.group) || [];
  if (xy.length <= most) return { xy, group };
  const picked = Array.from({ length: most }, (_, i) => Math.floor((i * xy.length) / most));
  return { xy: picked.map((i) => xy[i]), group: picked.map((i) => group[i]) };
}

/**
 * The places of the marked images on the map (#865): the images of the filter chosen in the Curation step.
 * @param {{ids?: string[], xy?: number[][]}|null} points The points of the map.
 * @param {Set<string>|null} marked The ids to mark.
 * @returns {number[][]} The points of the marked images that are on the map.
 */
export function markedPoints(points, marked) {
  if (!marked || !marked.size) return [];
  const xy = (points && points.xy) || [];
  return ((points && points.ids) || []).flatMap((id, i) => (marked.has(id) && xy[i] ? [xy[i]] : []));
}

/** Whether two sets of marked ids hold the same ids (a missing set is an empty one). */
const sameMarks = (a, b) => (a ? a.size : 0) === (b ? b.size : 0) && (!a || [...a].every((id) => b.has(id)));

/** Draws the map on `canvas`: one dot per image (a sample above MAP_DRAWN, see mapSample), coloured by group, drawn
 *  group by group (one colour change each), then the `marked` images on top, larger and dark with a light ring.
 *  The canvas takes the size of its box, so it stays sharp on dense screens; nothing is drawn without a 2-D context. */
export function drawMap(canvas, points, marked = null) {
  const { xy, group: groups } = mapSample(points);
  const ratio = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const side = Math.max(1, Math.round((canvas.clientWidth || MAP_SIZE) * ratio));
  if (canvas.width !== side) canvas.width = side;
  if (canvas.height !== side) canvas.height = side;
  const ctx = canvas.getContext && canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, side, side);
  const byColour = new Map();
  xy.forEach((point, i) => {
    const token = groupColour(groups[i] ?? 0);
    if (!byColour.has(token)) byColour.set(token, []);
    byColour.get(token).push(point);
  });
  const r = dotRadius(((points && points.xy) || []).length) * side / MAP_SIZE;   // the size of the whole map, sampled or not
  ctx.globalAlpha = 0.85;
  for (const [token, dots] of byColour) {
    ctx.fillStyle = resolvedColour(token, canvas);
    if (r <= 1.5) {   // tiny dots: squares are as good as circles and far cheaper
      for (const dot of dots) { const [x, y] = mapPosition(dot, side); ctx.fillRect(x - r, y - r, 2 * r, 2 * r); }
    } else {
      ctx.beginPath();
      for (const dot of dots) { const [x, y] = mapPosition(dot, side); ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 2 * Math.PI); }
      ctx.fill();
    }
  }
  const picked = markedPoints(points, marked);
  if (!picked.length) return;
  const big = Math.max(r * 1.6, (3 * side) / MAP_SIZE);
  ctx.globalAlpha = 1;
  ctx.fillStyle = resolvedColour('var(--text-primary)', canvas);
  ctx.strokeStyle = resolvedColour('var(--bg-surface)', canvas);
  ctx.lineWidth = Math.max(1, side / MAP_SIZE);
  ctx.beginPath();
  for (const dot of picked) { const [x, y] = mapPosition(dot, side); ctx.moveTo(x + big, y); ctx.arc(x, y, big, 0, 2 * Math.PI); }
  ctx.fill();
  ctx.stroke();
}

/** The canvas of the map. `canvas.show(points, marked)` draws a map, with the `marked` ids on top; the canvas
 *  redraws itself when its box changes size or the theme changes. Built once per block: its observers are
 *  registered once, however often the block redraws. */
export function mapCanvas() {
  const canvas = el('canvas', { class: 'sim-canvas', role: 'img' });
  let shown = null;
  let marks = null;
  const redraw = () => { if (canvas.isConnected && shown) drawMap(canvas, shown, marks); };
  canvas.show = (points, marked = null) => {
    const same = points === shown && sameMarks(marked, marks);
    shown = points;
    marks = marked;
    const total = ((points && points.xy) || []).length;
    canvas.setAttribute('aria-label', total > MAP_DRAWN
      ? tn('sim.map_label_sample', total, { shown: num(MAP_DRAWN) })
      : tn('sim.map_label', total));
    if (!same) queueMicrotask(redraw);   // after the canvas is in the page, so it has its size
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(redraw).observe(canvas);
  if (typeof MutationObserver === 'function') new MutationObserver(redraw).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  if (typeof window !== 'undefined' && window.matchMedia) window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redraw);
  return canvas;
}

/** The similarity block. `page` gives {projectId, ctx, jobStarted, onMap, tools}: `tools` is a bar the step puts above
 *  the map (the scope of the map, #1288); `onMap({ready, noise, model, total, clusters})`
 *  tells the step whether a map exists, how many images have no group, which model made it, how many images the map
 *  has and its clusters (`{group, size}`). Returns {node, load, ready,
 *  points, compute}: `points()` gives the points of the map (`{ids, xy, group}`), for the compact map of the step
 *  (#865); `compute(button)` starts a map as its own button does (the class pairs offer it, #969). */
export function similarityBlock(page) {
  const fm = { page };
  fm.readFn = () => read(fm);
  fm.cancelFn = () => cancel(fm);
  fm.cancelRegroupFn = () => cancelRegroup(fm);
  fm.openAppFn = () => openApp(fm);
  fm.loadFn = () => load(fm);
  fm.hasMapFn = () => hasMap(fm);
  fm.mapPointsFn = () => mapPoints(fm);

  similarityBlockStage1(fm);
  return { node: fm.node, load: fm.loadFn, ready: fm.hasMapFn, points: fm.mapPointsFn, compute: (button) => start(fm, button) };
}

function similarityBlockStage1(fm) {
  fm.projectId = fm.page.projectId;
  fm.ctx = fm.page.ctx;
  fm.jobStarted = fm.page.jobStarted;
  fm.onMap = fm.page.onMap;
  fm.node = el('section', { class: 'sim', 'aria-labelledby': 'h-sim' });
  fm.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.state = {}; // the state of the computation, without the points (#814)
  fm.map = null; // {version, points}: the points, read once per map and kept
  fm.cluster = {}; // the regrouping of the map (#614)
  fm.reqs = null; // what the map needs (#664): packages to install, devices, images
  fm.device = 'auto';
  fm.picked = null; // the embedding model the person chose (#627); null: the map's own, else the default
  fm.canvas = mapCanvas();
  fm.poller = poll(fm.readFn, { every: 2000, node: fm.node });
  draw(fm);
}

function model(fm) {
  return chosenModel(fm.reqs && fm.reqs.models, fm.picked, fm.state, fm.reqs && fm.reqs.default_model);
}
async function requirements(fm) {
  try {
    const query = fm.reqs ? `?model=${encodeURIComponent(model(fm))}` : '';   // the packages to install depend on the model
    fm.reqs = await api('GET', `/projects/${fm.projectId}/curation/similarity/requirements${query}`);
  } catch (err) {
    if (err.status !== 404) toastError(err);
  }
  return fm.reqs;
}
/** Reads the points when the map has some this page does not have yet (a new map or a regrouping), else keeps them. */
async function loadPoints(fm) {
  if (!(fm.state.points_count > 0) || (fm.map && fm.map.version === fm.state.points_version)) return;
  const full = (await api('GET', `/projects/${fm.projectId}/curation/similarity`)) || {};
  fm.map = { version: full.points_version, points: full.points || { ids: [], xy: [], group: [] } };
}
/** The state a POST answers with, without its points (they are read by `loadPoints`). */
function takeState(fm, answer) {
  const { points, ...rest } = answer || {};
  fm.state = rest;
}
function mapPoints(fm) {
  return (fm.map && fm.map.points) || { ids: [], xy: [], group: [] };
}
function hasMap(fm) {
  return mapPoints(fm).ids.length > 0;
}
async function read(fm) {
  try {
    fm.cluster = (await api('GET', `/projects/${fm.projectId}/curation/similarity/clustering`)) || {};   // first: the groups it made are in the map read next
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return false;
  }
  try {
    fm.state = (await api('GET', `/projects/${fm.projectId}/curation/similarity?points=0`)) || {};   // while it runs: the state only
    await loadPoints(fm);
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return false;
  }
  if (!fm.reqs) await requirements(fm);
  draw(fm);
  return isActiveJob(fm.state) || isActiveJob(fm.cluster);
}
function load(fm) {
  return fm.poller.start();
}
async function regroup(fm, button) {
  const body = await regroupDialog({ images: mapPoints(fm).ids.length, current: fm.cluster });
  if (!body) { returnFocus(button); return; }
  try {
    fm.cluster = await api('POST', `/projects/${fm.projectId}/curation/similarity/clustering`, { json: body });
    toast(t('sim.regroup.started'), 'info', 4000);
    draw(fm);
    fm.poller.start(1000);
  } catch (err) {
    toastError(err);
    load(fm);   // a 409 means the state shown was old
  }
}
async function cancelRegroup(fm) {
  try {
    fm.cluster = await api('POST', `/projects/${fm.projectId}/curation/similarity/clustering/cancel`);
    load(fm);
  } catch (err) { toastError(err); }
}
/* the first map installs PyTorch in the training environment: confirm it like the training dialog does (#664) */
async function ready(fm) {
  const need = await requirements(fm);
  if (!need) return true;
  if (need.images < need.min_images) {
    toast(t('sim.too_few', { min: num(need.min_images), n: num(need.images) }), 'error', 6000);
    return false;
  }
  if (!need.install_needed) return true;
  return confirmDialog({
    title: t('sim.install_title'),
    text: t('tr.packages_note', { list: need.missing.join(', ') }),
    confirmLabel: t('sim.install_confirm'),
    danger: false,
  });
}
async function start(fm, button) {
  button.disabled = true;
  try {
    if (!(await ready(fm))) { button.disabled = false; return; }
    takeState(fm, await api('POST', `/projects/${fm.projectId}/curation/similarity`, { json: { device: fm.device, model: model(fm) } }));
    toast(t('sim.started'), 'info', 4000);
    draw(fm);
    fm.poller.start(1000);
  } catch (err) {
    toastError(err);
    button.disabled = false;
  }
}
async function cancel(fm) {
  try {
    takeState(fm, await api('POST', `/projects/${fm.projectId}/curation/similarity/cancel`));
    load(fm);
  } catch (err) { toastError(err); }
}
async function openApp(fm) {
  if (sayFiftyoneMissing()) return;   // #675
  const tab = fm.ctx ? reserveTab(t('cur.fo_waiting')) : null;
  try {
    const job = await api('POST', `/projects/${fm.projectId}/fiftyone`, { json: {} });
    if (job && job.id && fm.ctx) fm.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('sim.fo_starting'), 'info', 6000);
    if (fm.jobStarted) await fm.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
function groupList(fm) {
  const noise = noiseCount(mapPoints(fm));
  return el('ul', { class: 'sim-groups' }, noise ? el('li', { class: 'sim-group sim-nogroup' },
    el('span', { class: 'sim-swatch', style: `background:${groupColour(NO_GROUP)}`, 'aria-hidden': 'true' }),
    el('span', null, el('strong', null, t('sim.no_group')), ' ', el('span', { class: 'muted' }, tn('sim.images_n', noise)))) : null,
    ...(fm.state.groups || []).map((g) =>
    el('li', { class: 'sim-group' },
      el('img', { src: `/api/projects/${fm.projectId}/images/${g.typical}/thumb`, alt: t('sim.typical', { n: g.group + 1 }), loading: 'lazy', width: '64', height: '64' }),
      el('span', { class: 'sim-swatch', style: `background:${groupColour(g.group)}`, 'aria-hidden': 'true' }),
      el('span', null, el('strong', null, t('sim.group', { n: g.group + 1 })), ' ', el('span', { class: 'muted' }, tn('sim.images_n', g.size))))));
}
function draw(fm) {
  const active = isActiveJob(fm.state);
  const regrouping = isActiveJob(fm.cluster);
  const done = hasMap(fm);
  if (fm.onMap) fm.onMap({ ready: done, noise: done ? noiseCount(mapPoints(fm)) : 0, model: fm.state.backbone || '', total: mapPoints(fm).ids.length, clusters: done ? fm.state.groups || [] : [] });
  /* an optional part of the curation: outlined, the step's one primary is the analysis or its exclusion (#336) */
  const startBtn = el('button', { type: 'button', class: 'btn', disabled: active || regrouping, onclick: (e) => start(fm, e.currentTarget) },
    done ? t('sim.recompute') : t('sim.compute'));
  const few = fm.reqs && fm.reqs.images < fm.reqs.min_images;
  if (few) startBtn.disabled = true;
  const devices = (fm.reqs && fm.reqs.devices) || ['auto', 'cpu'];
  const deviceSel = el('select', { id: 'sim-device', class: 'tr-select', disabled: active, onchange: (e) => { fm.device = e.target.value; } },
    ...devices.map((d) => el('option', { value: d, selected: d === fm.device }, deviceName(d))));
  const deviceField = el('label', { class: 'sim-device', for: 'sim-device' }, t('tr.device_label'), ' ', deviceSel);
  const models = (fm.reqs && fm.reqs.models) || [];
  const modelKey = model(fm);
  const modelSel = el('select', { id: 'sim-model', class: 'tr-select', disabled: active, 'aria-describedby': 'sim-model-note', onchange: async (e) => { fm.picked = e.target.value; await requirements(fm); draw(fm); } },
    ...models.map((m) => el('option', { value: m.key, selected: m.key === modelKey }, modelOptionText(m))));
  const modelField = models.length ? el('label', { class: 'sim-device', for: 'sim-model' }, t('sim.model_label'), ' ', modelSel) : null;
  const actions = el('div', { class: 'cur-actions' }, modelField, deviceField, startBtn,
    active ? el('button', { type: 'button', class: 'btn', onclick: fm.cancelFn }, t('sim.cancel')) : null,
    done && !regrouping ? el('button', { type: 'button', class: 'btn', id: 'sim-regroup', disabled: active, 'aria-describedby': active ? 'sim-regroup-reason' : null, onclick: (e) => regroup(fm, e.currentTarget) }, t('sim.regroup')) : null,
    regrouping ? el('button', { type: 'button', class: 'btn', onclick: fm.cancelRegroupFn }, t('sim.regroup.cancel')) : null,
    done && !active ? fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: fm.openAppFn }, t('sim.open_fo'))) : null);
  const status = statusText(fm.state) || clusterStatusText(fm.cluster);
  fm.live.textContent = status;
  const chosen = models.find((m) => m.key === modelKey);
  const replaces = done && fm.state.backbone && modelKey !== fm.state.backbone;   // a map of another model is replaced, never mixed
  const modelNote = chosen ? el('p', { class: 'hint', id: 'sim-model-note' },
    t('sim.model_licence', { licence: chosen.licence }), ' ', t(`sim.model_source.${chosen.source}`, { size: num(chosen.size_mb), checkpoint: chosen.checkpoint }),
    replaces ? ` ${t('sim.model_replaces', { old: modelLabel(models, fm.state.backbone), new: chosen.label })}` : '') : null;
  const body = [];
  if (done) {
    fm.canvas.show(mapPoints(fm));
    const groups = (fm.state.groups || []).length;
    body.push(el('p', null, tn('sim.summary', mapPoints(fm).ids.length, { groups: num(groups), method: tr(`sim.method.${fm.state.method}`, fm.state.method || '') }),
      fm.state.backbone ? ` ${t('sim.model_used', { model: modelLabel(models, fm.state.backbone) })}` : ''));
    if (fm.cluster.status === 'done' && fm.cluster.method) body.push(el('p', null, t(`sim.regroup.done.${fm.cluster.method}`, { groups: num(fm.cluster.groups || 0), min_size: num(fm.cluster.min_size || 0), noise: num(fm.cluster.noise || 0) })));
    if (fm.state.outdated) body.push(el('p', { class: 'sim-note' }, icon('info'), t('sim.outdated')));
    if (fm.state.fiftyone_error) body.push(el('p', { class: 'sim-note' }, icon('info'), t('sim.fo_failed', { error: fm.state.fiftyone_error })));
    body.push(fm.page.tools || null, el('div', { class: 'sim-body' }, el('div', { class: 'sim-map' }, fm.canvas), groupList(fm)));
    body.push(el('p', { class: 'muted' }, t('sim.fo_hint')));
  }
  fill(fm.node,
    el('h3', { id: 'h-sim' }, t('sim.title')),
    el('p', { class: 'muted' }, t('sim.intro')),
    actions,
    modelNote,
    few ? el('p', { class: 'hint' }, t('sim.too_few', { min: num(fm.reqs.min_images), n: num(fm.reqs.images) })) : null,
    done && active ? el('p', { class: 'hint', id: 'sim-regroup-reason' }, t('sim.regroup.wait')) : null,
    status ? el('p', { class: active || regrouping ? 'muted' : 'sim-note' }, status) : null,
    ...body,
    fm.live);
}
