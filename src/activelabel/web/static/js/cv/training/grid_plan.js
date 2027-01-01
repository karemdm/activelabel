// @ts-check
/* The count of a grid search before it starts (#730): how many trainings the selection makes, as which factors,
 * how close that is to the limit, and the time the server estimates for it. Same rule as the server:
 * trainings = models x product of the grid lists x folds, refused above the limit. */
import { durationText } from '../../shell/duration.js';
import { nf1, num, t, tn } from '../../shell/i18n.js';

/** Trainings at which the screen starts to warn, and the most a grid may make, until the server's own say so. */
export const DEFAULT_LIMITS = { max: 50, warn_at: 40 };

/**
 * The dimensions of a grid with two or more values, in the order the server runs them.
 *
 * @param {object} p The selection.
 * @param {number} p.models How many models are compared (1 when the model is not a dimension).
 * @param {Object<string, number>} p.lists Hyperparameter name -> how many values it has.
 * @param {number} p.folds Folds trained for every combination (1 for a hold-out version or one fold).
 * @param {number} [p.trials] Combinations a random search draws (#968), in place of the lists.
 * @returns {{name: string, count: number}[]} Model first, then the hyperparameters by name (or the trials), then folds.
 */
export function gridFactors({ models, lists, folds, trials = 1 }) {
  const factors = [];
  if (models > 1) factors.push({ name: 'model', count: models });
  if (trials > 1) factors.push({ name: 'trials', count: trials });
  for (const name of Object.keys(lists).sort()) if (lists[name] > 1) factors.push({ name, count: lists[name] });
  if (folds > 1) factors.push({ name: 'fold', count: folds });
  return factors;
}

/** Trainings a list of factors makes (1 without factors). */
export const trainingsOf = (factors) => factors.reduce((n, f) => n * f.count, 1);

/** How the count stands against the limits: "ok", "warn" (from `warn_at` up to the maximum) or "over".
 *  @param {number} count The trainings counted.
 *  @param {{max: number, warn_at: number}} limits The limits of the server.
 *  @returns {'ok'|'warn'|'over'} The level. */
export function levelOf(count, { max, warn_at: warnAt }) {
  if (count > max) return 'over';
  return count >= warnAt ? 'warn' : 'ok';
}

/**
 * The visible count: "12 treinos = 3 modelos × 2 learning rate × 2 batch size × 2 folds".
 *
 * @param {{name: string, count: number}[]} factors The dimensions with two or more values.
 * @param {function(string): string} paramName The interface's name of a hyperparameter.
 * @returns {string} The sentence; without factors, just the count.
 */
export function countText(factors, paramName) {
  const total = trainingsOf(factors);
  const part = (f) => {
    if (f.name === 'model') return tn('tr.factor_models', f.count);
    if (f.name === 'fold') return tn('tr.factor_folds', f.count);
    if (f.name === 'trials') return tn('tr.factor_trials', f.count);
    return tn('tr.factor_values', f.count, { name: paramName(f.name) });
  };
  return factors.length > 1 ? t('tr.count_eq', { total: tn('tr.trainings', total), parts: factors.map(part).join(' × ') }) : tn('tr.trainings', total);
}

/**
 * The time the server's dry run estimates, as a range ("4 min to 6 min"), or '' without an estimate.
 *
 * @param {object|null} plan The answer of the plan endpoint.
 * @returns {string} The range.
 */
export function estimateRange(plan) {
  const e = plan && plan.valid ? plan.estimate : null;
  if (!e || e.seconds == null) return '';
  return durationText(e.seconds_low) === durationText(e.seconds_high) ? durationText(e.seconds) : t('tr.est_range', { low: durationText(e.seconds_low), high: durationText(e.seconds_high) });
}

/**
 * What the server's dry run says about time and download, as one line, or '' when it has nothing to say.
 * An estimate is shown as a range; without history only the work (trainings x epochs) is named.
 *
 * @param {object|null} plan The answer of the plan endpoint.
 * @returns {string} The line.
 */
export function estimateText(plan) {
  if (!plan || !plan.valid) return '';
  const parts = [];
  const e = plan.estimate;
  const range = estimateRange(plan);
  if (range) {
    parts.push(tn(e.basis === 'history' ? 'tr.est_history' : 'tr.est_similar', e.runs || 0, { range }));
  } else if (plan.epochs) {
    parts.push(t('tr.est_none', { trainings: tn('tr.trainings', plan.count), epochs: tn('tr.est_epochs', plan.epochs) }));
  }
  if (plan.download_mb) parts.push(t('tr.est_download', { mb: nf1.format(plan.download_mb) }));
  return parts.join(' · ');
}

/** The warning of a selection that favours rare classes twice (#884): rebalanced sampling and inverse class
 *  weights both on, in every training or in some combinations of a grid; '' when none does.
 *  @param {{valid?: boolean, double_compensation?: number, count: number}|null} plan The answer of the plan endpoint.
 *  @returns {string} The warning. */
export function doubleCompensationText(plan) {
  const n = plan && plan.valid ? plan.double_compensation || 0 : 0;
  if (!n) return '';
  return n >= plan.count ? t('tr.double_compensation') : t('tr.double_compensation_some', { n: num(n), total: num(plan.count) });
}
