// @ts-check
/* The two dialogs of the similarity map: "Compute map" (model, device and, under "Advanced", how to group) and
 * "Regroup the map" (only the groups change). */
import { el } from '../../shell/dom.js';
import { openModal } from '../../shell/dialogs.js';
import { num, t } from '../../shell/i18n.js';
import { groupingForm } from './grouping_form.js';
import { deviceName } from '../common/names.js';

/**
 * The weights of a model as the list of the dialog says it: their license and download size, on one line, and
 * whether the model reads text too (text search and zero-shot, #1741).
 * @param {{licence?: string, size_mb: number, text?: string}} model The network.
 * @returns {string} The line.
 */
export function modelFacts(model) {
  const facts = t('sim.model_facts', { licence: model.licence, size: num(model.size_mb) });
  return model.text ? `${facts} · ${t('sim.model_text')}` : facts;
}

/**
 * What the note under the list says of a model: where its weights come from and what it is best for (#1741).
 * @param {{source: string, text?: string, size_mb: number, checkpoint: string}} model The network.
 * @returns {string} The note.
 */
export function modelNote(model) {
  const key = `sim.model_source.${model.source}${model.text ? '_text' : ''}`;
  return t(key, { size: num(model.size_mb), checkpoint: model.checkpoint });
}

/**
 * The model of a map as the person reads it (its name, or the key of a model this version no longer offers).
 * @param {{key: string, label: string}[]|null|undefined} models The networks offered.
 * @param {string} key The key of the model of the map.
 * @returns {string} The name, or the key when the model is not offered.
 */
export function modelLabel(models, key) {
  const found = (models || []).find((m) => m.key === key);
  return found ? found.label : key;
}

/**
 * Shows a form as a modal and resolves with what `read()` gives when it is submitted, or null when canceled.
 * @param {{title: string, label: string, size?: string, body: HTMLElement[], submit: string, read: () => (object|null)}} o
 *   `size` is a class of the dialog (its width); `read()` gives the result, or null to keep the dialog open.
 * @returns {Promise<object|null>} The result, or null.
 */
function formDialog(o) {
  return new Promise((resolve) => {
    let result = null;
    const dlg = el('dialog', { class: `dialog ${o.size || ''}`.trim(), 'aria-label': o.label },
      el('form', {
        class: 'dialog-body', novalidate: true,
        onsubmit: (e) => {
          e.preventDefault();
          result = o.read();
          if (result) dlg.close('ok');
        },
      },
      el('h2', null, o.title), ...o.body,
      el('div', { class: 'form-actions' },
        el('button', { type: 'button', class: 'btn', onclick: () => dlg.close('cancel') }, t('common.cancel')),
        el('button', { type: 'submit', class: 'btn primary' }, o.submit))));
    dlg.addEventListener('close', () => { dlg.remove(); resolve(dlg.returnValue === 'ok' ? result : null); });
    document.body.appendChild(dlg);
    openModal(dlg);
  });
}

/**
 * The dialog that asks how to group the map again, starting from the grouping in use (#1739).
 * @param {object} options What the dialog starts from.
 * @param {number} options.images How many images the map has.
 * @param {{method?: string, groups?: number, min_size?: number}} [options.current] The grouping in use.
 * @param {number} [options.clusters] How many clusters it made.
 * @returns {Promise<object|null>} {method, groups, min_size}, or null when canceled.
 */
export function regroupDialog({ images, current = {}, clusters = 0 }) {
  const form = groupingForm({ images, current, clusters });
  return formDialog({
    title: t('sim.regroup.title'), label: t('sim.regroup.title'), submit: t('sim.regroup.start'), read: form.read,
    body: [el('p', { class: 'muted' }, t('sim.regroup.intro')), form.node],
  });
}

/**
 * What the model list keeps: the models offered, the one chosen and what to tell when it changes.
 * @typedef {object} ModelPick
 * @property {{key: string, label: string, source: string, size_mb: number, checkpoint: string, licence?: string, text?: string}[]} models The offered networks (`text`: it reads text too).
 * @property {string|undefined} model The one chosen.
 * @property {string|undefined} mapModel The model of the map now.
 * @property {(key: string) => void} onModel Told when another model is picked.
 */

/**
 * The list of the models of the dialog: one radio each, with the license and size under its name.
 * @param {ModelPick} pick The models and the one chosen.
 * @returns {HTMLElement} The fieldset.
 */
function modelList(pick) {
  const note = el('p', { class: 'hint', id: 'sim-model-note', 'aria-live': 'polite' });
  const show = () => {
    const chosen = pick.models.find((m) => m.key === pick.model);
    const replaces = chosen && pick.mapModel && chosen.key !== pick.mapModel;
    note.textContent = chosen ? `${modelNote(chosen)}${replaces ? ` ${t('sim.model_replaces', { old: modelLabel(pick.models, pick.mapModel), new: chosen.label })}` : ''}` : '';
  };
  const rows = pick.models.map((m) => el('label', { class: 'radio-row sim-model-row' },
    el('input', { type: 'radio', name: 'sim-model', value: m.key, checked: m.key === pick.model, onchange: () => { pick.model = m.key; show(); pick.onModel(m.key); } }),
    el('span', null, el('strong', null, m.label), el('span', { class: 'hint sim-model-facts' }, modelFacts(m)))));
  show();
  return el('fieldset', { class: 'sim-models', 'aria-describedby': 'sim-model-note' }, el('legend', null, t('sim.model_label')), ...rows, note);
}

/**
 * The dialog that asks what to compute the map with. Resolves with {model, device, grouping} (`grouping` is the
 * choice under "Advanced": {method, groups, min_size}), or null when canceled.
 * @param {{models: ModelPick['models'], devices: string[], model?: string, device: string, mapModel?: string, images?: number,
 *   current?: object, onModel?: (key: string) => void}} o `models` are the offered networks, `model` the one
 *   chosen first, `mapModel` the model of the map now (a map of another model is replaced), `images` how many images
 *   a group count may reach, `current` the grouping in use and `onModel` is told when another model is picked.
 * @returns {Promise<{model: string|undefined, device: string, grouping: {method: string, groups: number, min_size: number}}|null>}
 */
export function computeDialog(o) {
  /** @type {ModelPick} */
  const pick = { models: o.models || [], model: o.model, mapModel: o.mapModel, onModel: o.onModel || (() => {}) };
  const form = groupingForm({ images: o.images, current: o.current || {} });
  const advanced = el('details', { class: 'sim-advanced' }, el('summary', null, t('sim.advanced')), form.node);
  const device = el('select', { id: 'sim-device', class: 'tr-select' },
    ...(o.devices || ['auto', 'cpu']).map((d) => el('option', { value: d, selected: d === o.device }, deviceName(d))));
  return formDialog({
    title: t('sim.compute'), label: t('sim.compute'), size: 'map-compute', submit: t('sim.compute_start'),
    body: [
      pick.models.length ? modelList(pick) : null,
      el('div', { class: 'field' }, el('label', { for: 'sim-device' }, t('tr.device_label')), device),
      advanced,
    ].filter(Boolean),
    read: () => {
      const grouping = form.read();
      if (!grouping) advanced.open = true;
      return grouping && { model: pick.model, device: device.value, grouping };
    },
  });
}
