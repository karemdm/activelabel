// @ts-check
/* The Training step, the new-run dialog: the texts and the rules of its form that need no page (how a list of numbers
 * is written, what a way of starting does, which schedule cannot fit the epochs). */
import { decimalSign, listSeparator, t } from '../../shell/i18n.js';

/** Whether a text that is not a number looks like several numbers written without the list separator of the
 *  language: "0,1,0,2" where the comma is the decimal sign (two commas, digits around them). */
export const listWithoutSeparator = (text) => decimalSign() === ',' && /^\s*-?\d*,\d+,\d/.test(text);

/** Two values as a list of the interface language: "0,1; 0,2" or "0.1, 0.2"; whole numbers ("8; 16") for a setting
 *  that takes only those. */
export const listExample = (whole = false) => (whole ? [8, 16] : [0.1, 0.2]).map((v) => String(v).replace('.', decimalSign())).join(listSeparator());

/** What a way of starting does with this model (#653): the general sentence, then only what is true of it. The
 *  proposal network is in the two-stage R-CNN models only; Ultralytics freezes its first layers for transfer and
 *  trains the whole network at one rate when fine-tuning (no backbone factor); the trainable-layers setting exists
 *  only where the catalog gives it. `m` is a catalog model, `start` transfer, finetune or scratch.
 *  @param {{family?: string, arch?: string, label?: string, params?: {name: string}[]}} m The catalog model.
 *  @param {string} start How the run starts.
 *  @returns {string} The text. */
export function startHelpText(m, start) {
  const yolo = m.family === 'ultralytics';
  const has = (name) => (m.params || []).some((p) => p.name === name);
  const parts = [t(`tr.start_${start}_help`)];
  if (start === 'transfer') {
    if (/R-CNN/.test(m.arch || m.label || '')) parts.push(t('tr.start_transfer_rcnn'));
    if (yolo) parts.push(t('tr.start_transfer_yolo'));
  } else if (start === 'finetune') {
    if (yolo) parts.push(t('tr.start_finetune_yolo'));
    else {
      parts.push(t('tr.start_finetune_factor'));
      if (has('trainable_backbone_layers')) parts.push(t('tr.start_finetune_layers'));
    }
  }
  return parts.join(' ');
}

/** The first warmup or patience that cannot fit in the epochs, over every value of the lists (a grid): same rule as the server's
 *  `_check_schedule`. `reads` maps a parameter to its list of numbers. Returns {field, key, value, epochs} or null.
 *  @param {Object<string, number[]>} reads The numbers read for each parameter.
 *  @returns {{field: string, key: string, value: number, epochs: number}|null} The clash, or null. */
export function scheduleClash(reads) {
  const epochs = reads.epochs || [];
  if (!epochs.length) return null;
  const shortest = Math.min(...epochs);
  const warmup = reads.warmup_epochs || [];
  if (warmup.length && Math.max(...warmup) > shortest) return { field: 'warmup_epochs', key: 'error.warmup_exceeds_epochs', value: Math.max(...warmup), epochs: shortest };
  const patience = reads.patience || [];
  if (patience.length && Math.max(...patience) >= shortest && Math.max(...patience) > 0) return { field: 'patience', key: 'error.patience_exceeds_epochs', value: Math.max(...patience), epochs: shortest };
  return null;
}

/** Learning rate from which Adam and AdamW often make a network without batch normalization predict one class (#981). */
const SINGLE_CLASS_LR = 1e-3;

/** The models of a request (the body sent to the server) that train without batch normalization (VGG without BN,
 *  AlexNet: `no_batch_norm` in the catalog) with Adam or AdamW at SINGLE_CLASS_LR or more, in some training of it.
 *  A setting left out of the body takes each model's own default, as on the server. `models` is the catalog list.
 *  Returns those models, in the order of the request.
 *  @param {object} body The request body.
 *  @param {{id: string, no_batch_norm?: boolean}[]} models The catalog list.
 *  @returns {object[]} The models at risk. */
export function singleClassRisk(body, models) {
  const ids = body.models || [body.model];
  return ids.map((id) => models.find((m) => m.id === id)).filter((m) => m && m.no_batch_norm
    && requestValues(body, m, 'optimizer').some((o) => o === 'adam' || o === 'adamw')
    && requestValues(body, m, 'lr').some((lr) => Number(lr) >= SINGLE_CLASS_LR));
}

/** The values a request trains a model with for one setting: its grid list, the list or the limits of its range in a
 *  random search, its fixed value, else the model's default. */
function requestValues(body, model, name) {
  if (body.grid[name]) return body.grid[name];
  const searched = body.search && body.search.space[name];
  if (searched) return Array.isArray(searched) ? searched : [searched.min, searched.max];
  if (name in body.params) return [body.params[name]];
  const spec = (model.params || []).find((p) => p.name === name);
  return spec ? [spec.default] : [];
}

/** Wait after the last change of the new-run form before the server's dry run is asked (milliseconds). */
export const PLAN_DELAY_MS = 400;
