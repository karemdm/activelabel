// @ts-check
/* Whether the validation result of a model is too poor to trust its pre-annotations (#2489). */
import { fmtMetric, t } from '../../shell/i18n.js';
import { metricName } from './names.js';

/** Metrics where a lower value is better: the loss and the error metrics (catalog.LOWER_IS_BETTER, #619); no fixed
 *  limit tells a poor one from a good one. */
export const LOWER_IS_BETTER = ['loss', 'mae', 'rmse', 'mae_norm', 'rmse_norm'];
/** A score under this is poor for the metrics that go from 0 to 1 (mAP, accuracy, F1, mIoU, R2). */
export const WEAK_BELOW = 0.3;

/**
 * Says whether a model's validation result is poor or missing.
 * @param {{metric?: string|null, value?: number|null}|null|undefined} model The model card (`metric`: its selection metric, `value`: its result on the validation images, as the Validation column of Models).
 * @returns {'weak'|'unknown'|null} `weak` under the limit, `unknown` when the model has no validation result, null when it is fine (or an error metric, which has no fixed limit).
 */
export function modelQuality(model) {
  if (!model) return null;
  if (typeof model.value !== 'number' || !model.metric) return 'unknown';
  if (LOWER_IS_BETTER.includes(model.metric)) return null;
  return model.value < WEAK_BELOW ? 'weak' : null;
}

/**
 * The one-line warning for a model whose validation result is poor or missing, with the result shown.
 * @param {{metric?: string|null, value?: number|null}|null|undefined} model The model card.
 * @param {string} [name] The name of the model (`Model 2`), said when several are warned about.
 * @returns {string} The sentence, or '' when there is nothing to warn about.
 */
export function qualityWarning(model, name = '') {
  const q = modelQuality(model);
  if (!q || !model) return '';
  const prefix = name ? `${name}: ` : '';
  if (q === 'unknown') return prefix + t('quality.unknown');
  return prefix + t('quality.weak', { metric: metricName(model.metric), value: fmtMetric(/** @type {number} */ (model.value)) });
}

/**
 * The warnings of several models (those of the review queue): the models with no validation result are named in one
 * sentence (#3203), each of the weak ones has its own line since the results differ.
 * @param {Array<[string, {metric?: string|null, value?: number|null}|undefined]>} models `[name, card]` pairs.
 * @returns {string} The sentences joined by a space, '' when every model is fine.
 */
export function qualityWarnings(models) {
  if (models.length < 2) return models.map(([, card]) => qualityWarning(card)).filter(Boolean).join(' ');
  const unknown = models.filter(([, card]) => modelQuality(card) === 'unknown').map(([name]) => name);
  const weak = models.filter(([, card]) => modelQuality(card) === 'weak').map(([name, card]) => qualityWarning(card, name));
  return [unknown.length ? t('quality.unknown_named', { names: unknown.join(', ') }) : '', ...weak].filter(Boolean).join(' ');
}
