// @ts-check
/* The similarity map of the Curation step: embeddings of the images (a small network in the training environment),
 * a 2-D map where similar images sit together, and groups of similar images. The same map opens in the FiftyOne
 * App (Embeddings panel). */
import { api, jobFailure } from '../shell/api.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../shell/features.js';
import { el, fill, icon } from '../shell/dom.js';
import { num, parseNumber, t, tn, tr } from '../shell/i18n.js';
import { confirmDialog, openModal, returnFocus } from '../shell/dialogs.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { isActiveJob, poll } from '../shell/poll.js';
import { toast, toastError } from '../shell/toast.js';
import { ALL, drawnOf, drawnScope, scopeGroup, scopeInfo } from './cluster_scope.js';
import { drawnInTask, taskParam } from './map_task.js';
import { NO_GROUP, mapCanvas } from './map_canvas.js';
import { GROUP_LIMIT, changeGroup, clusterList, drawnList, focusRow, loadDrawn, markRows } from './map_groups.js';
import { drawTool } from './map_draw.js';
import { foldList } from './map_fold.js';
import { outdatedGroups, staleAlert, staleRing } from './map_stale.js';
import { summaryPanel } from './map_summary.js';
import { mapPicker } from './map_pick.js';
import { deviceName } from './names.js';

const MAX_GROUPS = 50;     // most groups a person may ask for (the server refuses more)
const MIN_GROUP_SIZE = 2;  // smallest "smallest group" for HDBSCAN

/** The line that says where a computation is. */
export function statusText(state) {
  if (state.status === 'queued') return t('sim.queued');
  if (state.status === 'running') {
    if (state.phase === 'embedding' && state.total) return t('sim.embedding', { done: num(state.done || 0), total: num(state.total) });
    return tr(`sim.phase.${state.phase || 'environment'}`, t('sim.phase.environment'));
  }
  if (state.status === 'failed') return t('sim.failed', { error: failureText(state) });
  if (state.status === 'cancelled') return t('sim.cancelled');
  return '';
}

/** Why a computation failed, in the language of the interface (by the error code, else the text the server wrote). */
function failureText(state) {
  return state.error === 'interrupted' ? t('sim.interrupted') : jobFailure(state) || '';
}

/** The line that says where a regrouping is. */
export function clusterStatusText(state) {
  if (state.status === 'queued') return t('sim.cluster.queued');
  if (state.status === 'running') return t('sim.cluster.running');
  if (state.status === 'failed') return t('sim.cluster.failed', { error: failureText(state) });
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


/** The similarity block. `page` gives {projectId, ctx, jobStarted, onMap, tools, scope, onScope, onView, onOpen,
 *  actions}:
 *  `tools` is a bar the step puts above the map (the scope of the map, #1288), `scope()` the scope in use,
 *  `onScope(scope)` what a pick on the map does (#1289), `onView(scope)` what "View the N images" of the summary does
 *  and `onOpen(image)` what a click on its typical image does, `actions` the "Actions" menu of the summary (#1291);
 *  `onMap({ready, noise, model, total, clusters})`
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
  return { node: fm.node, load: fm.loadFn, ready: fm.hasMapFn, points: fm.mapPointsFn, compute: (button) => start(fm, button), refresh: () => showMap(fm), drawing: () => fm.drawTool.active(), cancelDraw: () => fm.drawTool.cancel() };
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
  fm.list = null; // the lists of the clusters and of the drawn groups (map_groups.js), drawn with the map
  fm.drawn = []; // the groups drawn on the map (#1290)
  fm.limit = GROUP_LIMIT; // the most groups a project has
  fm.summary = summaryPanel({ projectId: fm.projectId, task: () => taskOf(fm), onView: (scope) => fm.page.onView?.(scope), onOpen: (image) => fm.page.onOpen?.(image), actions: fm.page.actions });
  fm.picker = mapPicker({
    canvas: fm.canvas, points: fm.mapPointsFn, info: () => infoOf(fm), scope: () => scopeOf(fm),
    onPick: (scope) => pick(fm, scope), draw: () => showMap(fm),
  });
  fm.drawTool = drawTool({
    points: fm.mapPointsFn, groups: () => fm.drawn, limit: () => fm.limit, onDraft: () => showMap(fm),
    onSave: (body) => saveGroup(fm, body), onSaveOutline: (group, polygon) => changeGroup(fm.projectId, group.id, { polygon }),
    onChanged: (id) => groupsChanged(fm, drawnScope(id)), onMode: (on) => { fm.list?.toggleAttribute('inert', on); showMap(fm); },
  });
  fm.picker.node.append(fm.drawTool.overlay);
  fm.canvas.addEventListener('keydown', (e) => {   // D draws a group, as the spec of the map keys says
    if (e.key.toLowerCase() === 'd' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); fm.drawTool.start(); }
  });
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
/** The query that tells the server which model is chosen (a map of another model is outdated), once one is picked. */
const pickedQuery = (fm, joiner) => (fm.picked ? `${joiner}model=${encodeURIComponent(fm.picked)}` : '');
/** The task whose map is shown (#1293; null: every image). */
const taskOf = (fm) => (fm.page.task ? fm.page.task() : null);
/** Reads the points when the map has some this page does not have yet (a new map or a regrouping), else keeps them. */
async function loadPoints(fm) {
  if (!(fm.state.points_count > 0) || (fm.map && fm.map.version === fm.state.points_version)) return;
  const full = (await api('GET', `/projects/${fm.projectId}/curation/similarity${pickedQuery(fm, '?')}${taskParam(taskOf(fm), fm.picked ? '&' : '?')}`)) || {};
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
/** The sizes on the map, with the groups drawn on it. */
function infoOf(fm) {
  return { ...scopeInfo(fm.state), drawn: drawnInTask(fm.drawn, taskOf(fm), mapPoints(fm).ids) };
}
/** Reads the drawn groups (a toast says when some of their images left the project). */
async function readDrawn(fm) {
  const answer = await loadDrawn(fm.projectId);
  fm.drawn = answer.groups;
  fm.limit = answer.limit;
  if (answer.gone) toast(tn('groups.gone', answer.gone), 'info', 6000);
}
function scopeOf(fm) {
  return fm.page.scope ? fm.page.scope() : ALL;
}
/** Draws the map with the scope standing out (and the group under the pointer while nothing is picked); the images of
 *  a drawn group, or inside the outline being drawn, are marked on a faded map; those of a group without an outline on
 *  this map (or of the group drawn again) are ringed. */
function showMap(fm) {
  if (!hasMap(fm)) return;
  const group = drawnOf(scopeOf(fm), infoOf(fm));
  const ring = fm.drawTool.guide() || (fm.drawTool.active() ? null : staleRing(group));
  const marked = fm.drawTool.draft() || (group && !ring ? new Set(group.ids || []) : null);
  fm.canvas.show(mapPoints(fm), marked, { scope: scopeGroup(scopeOf(fm)), hover: fm.picker.hover(), dim: !!(marked || ring), ring });
  fm.drawTool.outline(fm.drawn, group ? group.id : '');
  if (fm.list) markRows(fm.list, scopeOf(fm), fm.picker.hover());
  fm.summary.show(scopeOf(fm), infoOf(fm), String(fm.state.points_version || ''));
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
    fm.state = (await api('GET', `/projects/${fm.projectId}/curation/similarity?points=0${pickedQuery(fm, '&')}${taskParam(taskOf(fm), '&')}`)) || {};   // while it runs: the state only
    const before = fm.map && fm.map.version;
    await loadPoints(fm);
    if (fm.drawTool.active() && fm.map && fm.map.version !== before) fm.drawTool.cancel(t('groups.draft_dropped'));
    if (hasMap(fm)) await readDrawn(fm);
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
/** The lists of the clusters and of the drawn groups, drawn again with the map; showMap marks the scope on them. */
function groupList(fm) {
  const typical = new Map((fm.state.groups || []).map((g) => [g.group, g.typical]));
  const onPick = (scope) => pick(fm, scope);
  fm.list = el('div', { class: 'sim-lists', inert: fm.drawTool.active() }, clusterList({ projectId: fm.projectId, info: infoOf(fm), typical, onPick }),
    drawnList({
      info: infoOf(fm), onPick, onNew: () => fm.drawTool.start(), blocked: fm.state.provisional ? 'sim-draw-reason' : '', limit: fm.limit, projectId: fm.projectId,
      onChanged: (id) => groupsChanged(fm, drawnScope(id)), onDeleted: (g) => groupDeleted(fm, g), onEdit: (g) => fm.drawTool.edit(g),
      onRedraw: (g) => fm.drawTool.redraw(g),
    }));
  return fm.list;
}
/** Saves a group drawn on the map and picks it. */
async function saveGroup(fm, body) {
  const group = await api('POST', `/projects/${fm.projectId}/curation/groups`, { json: body });
  await readDrawn(fm);
  draw(fm);   // the step learns of the new group before it is picked
  pick(fm, drawnScope(group.id));
  toast(t('groups.saved', { name: group.name }), 'success', 4000);
  return group;
}
/** Reads the groups again after one changed, and puts the focus back on its row. */
async function groupsChanged(fm, focus) {
  await readDrawn(fm);
  draw(fm);
  focusRow(fm.list, focus);
}
/** After a group is deleted: every image again when it was the scope, and the focus on "New group". */
async function groupDeleted(fm, group) {
  if (scopeOf(fm) === drawnScope(group.id)) pick(fm, ALL);
  await readDrawn(fm);
  draw(fm);
  /** @type {HTMLElement|null} */ (fm.list && fm.list.querySelector('.sim-new'))?.focus();
}
function pick(fm, scope) {
  if (fm.page.onScope) fm.page.onScope(scope);
}
function draw(fm) {
  const active = isActiveJob(fm.state);
  const regrouping = isActiveJob(fm.cluster);
  const done = hasMap(fm);
  if (fm.onMap) fm.onMap({ ready: done, noise: done ? noiseCount(mapPoints(fm)) : 0, model: fm.state.backbone || '', total: mapPoints(fm).ids.length, clusters: done ? fm.state.groups || [] : [], drawn: done ? infoOf(fm).drawn : [] });   // sized in the task of the map, as the list is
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
  fm.drawTool.allow(!active && !regrouping && !fm.state.provisional, fm.state.provisional ? 'sim-draw-reason' : '');   // no drawing while the map is computed or provisional
  const status = statusText(fm.state) || clusterStatusText(fm.cluster);
  fm.live.textContent = status;
  const chosen = models.find((m) => m.key === modelKey);
  const replaces = done && fm.state.backbone && modelKey !== fm.state.backbone;   // a map of another model is replaced, never mixed
  const modelNote = chosen ? el('p', { class: 'hint', id: 'sim-model-note' },
    t('sim.model_licence', { licence: chosen.licence }), ' ', t(`sim.model_source.${chosen.source}`, { size: num(chosen.size_mb), checkpoint: chosen.checkpoint }),
    replaces ? ` ${t('sim.model_replaces', { old: modelLabel(models, fm.state.backbone), new: chosen.label })}` : '') : null;
  const body = [];
  if (done) {
    groupList(fm);
    showMap(fm);
    const groups = (fm.state.groups || []).length;
    body.push(el('p', null, tn('sim.summary', mapPoints(fm).ids.length, { groups: num(groups), method: tr(`sim.method.${fm.state.method}`, fm.state.method || '') }),
      fm.state.backbone ? ` ${t('sim.model_used', { model: modelLabel(models, fm.state.backbone) })}` : ''));
    if (fm.cluster.status === 'done' && fm.cluster.method && !fm.state.provisional) body.push(el('p', null, t(`sim.regroup.done.${fm.cluster.method}`, { groups: num(fm.cluster.groups || 0), min_size: num(fm.cluster.min_size || 0), noise: num(fm.cluster.noise || 0) })));
    if (fm.state.provisional) body.push(el('p', { class: 'sim-note', id: 'sim-provisional' }, icon('info'), t('sim.provisional')), el('p', { class: 'hint', id: 'sim-draw-reason' }, t('groups.draw_reason')));
    else if (fm.state.outdated) body.push(el('p', { class: 'sim-note' }, icon('info'), t('sim.outdated')));
    if (fm.state.fiftyone_error) body.push(el('p', { class: 'sim-note' }, icon('info'), t('sim.fo_failed', { error: fm.state.fiftyone_error })));
    const stale = staleAlert({ groups: fm.drawn, projectId: fm.projectId, onDone: () => groupsChanged(fm, drawnScope(outdatedGroups(fm.drawn)[0].id)) });
    body.push(fm.page.tools || null, stale, fm.drawTool.bar, el('div', { class: 'sim-stage' }, fm.picker.node, foldList({ list: fm.list, title: t('sim.lists'), open: !!fm.foldOpen, onToggle: (open) => { fm.foldOpen = open; } }), fm.summary.node));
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
