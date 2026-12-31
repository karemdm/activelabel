// @ts-check
/* The model a text search reads the images with (#3984), the select before the box: the map's model is one of them,
 * another one makes its own embeddings in the queue the first time (the map stays as it is). The model offered first
 * is the one chosen last in the project, else the one that already read the most images, as in the CL
 * (components/curation/curation-search.js, ml/search/text_report.py). */
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';

/**
 * One model a search can use, as GET /curation/text-search/backbones lists it.
 * @typedef {object} BackboneOption
 * @property {string} model The key of the model.
 * @property {string} label Its name (model names are not translated).
 * @property {string} licence The license of its weights.
 * @property {number} images The active images of the project.
 * @property {number} embedded The active images it already read.
 * @property {number} download_mb What a first search downloads (0 when the weights are here).
 */

/**
 * The answer of GET /curation/text-search/backbones.
 * @typedef {object} Backbones
 * @property {string} default The model offered first.
 * @property {string} map The model of the map ('' without a map).
 * @property {BackboneOption[]} options The models.
 */

/** @type {Backbones} */
export const NO_BACKBONES = { default: '', map: '', options: [] };

/**
 * Reads the models a search can use.
 * @param {number} projectId The project.
 * @returns {Promise<Backbones>} The models (none when the server does not answer).
 */
export async function readBackbones(projectId) {
  try {
    const got = await api('GET', `/projects/${projectId}/curation/text-search/backbones`);
    return got && Array.isArray(got.options) ? got : NO_BACKBONES;
  } catch {
    return NO_BACKBONES;
  }
}

/**
 * The option of a model.
 * @param {Backbones} backbones The models.
 * @param {string} model The key of the model ('' for the one offered first).
 * @returns {BackboneOption|null} Its option, null when it is not listed.
 */
export function optionOf(backbones, model) {
  const key = model || backbones.default;
  return backbones.options.find((o) => o.model === key) || null;
}

/**
 * The name of a model, for the lines of the search.
 * @param {Backbones} backbones The models.
 * @param {string} model The key of the model.
 * @returns {string} Its name, or the key when it is not listed.
 */
export function labelOf(backbones, model) {
  const option = optionOf(backbones, model);
  return option ? option.label : model;
}

/**
 * What the first search with a model does besides the search: the images it reads and the weights it downloads.
 * @param {BackboneOption|null} option The model chosen.
 * @param {string} map The model of the map.
 * @returns {string} The sentence, '' when the model already read every image.
 */
export function firstSearchText(option, map) {
  if (!option) return '';
  const left = Math.max(0, option.images - option.embedded);
  if (!left) return option.model === map ? t('ts.backbone_map') : '';
  const read = tn('ts.backbone_first', left, { model: option.label });
  return option.download_mb ? `${read} ${t('ts.backbone_download', { mb: num(option.download_mb), licence: option.licence })}` : read;
}

/**
 * The line of a search that reads the images with its own model.
 * @param {Record<string, any>} state The search as the server reports it (`done`, `total`).
 * @param {string} label The name of its model.
 * @returns {string} The sentence.
 */
export function embeddingText(state, label) {
  return t('ts.phase.embedding', { model: label, done: num(state.done || 0), total: num(state.total || 0) });
}

/**
 * The select of the model, with its label.
 * @param {Backbones} backbones The models.
 * @param {string} chosen The model chosen ('' for the one offered first).
 * @param {boolean} disabled Whether a search runs.
 * @param {(model: string) => void} onChange Takes the model chosen.
 * @returns {HTMLElement|null} The label holding the select, null when no model is listed.
 */
export function backboneSelect(backbones, chosen, disabled, onChange) {
  if (!backbones.options.length) return null;
  const current = chosen || backbones.default;
  const select = el('select', {
    id: 'ts-backbone', class: 'tr-select', 'data-act': 'ts-backbone', disabled,
    onchange: (e) => onChange(/** @type {HTMLSelectElement} */ (e.target).value),
  }, ...backbones.options.map((o) => el('option', { value: o.model, selected: o.model === current },
    o.model === backbones.map ? t('ts.backbone_of_map', { model: o.label }) : o.label)));
  return el('label', { for: 'ts-backbone', class: 'sim-device ts-backbone' }, t('ts.backbone_label'), ' ', select);
}
