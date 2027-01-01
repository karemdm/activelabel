// @ts-check
/* The minimum confidence of the review as an exact number, as in Continuous Learning (#4283): a step of the slider is
 * a hundredth at or below a score (`stepBelow`), so the suggestion a step stands on stays shown at it; a typed score
 * keeps up to four decimals, cut and never rounded up (`parseCutoff`); and the number written in the field, on
 * "Accept all above" and in its question is always the cutoff sent (`cutoffText`). A suggestion counts from a cutoff
 * at or below its score on the screen and on the server alike. The summary of the queue counts scores per hundredth,
 * so the counts of a typed cutoff between two hundredths come from the server, with the same "at least" as the batch
 * (`serverCounts`). */
import { api } from '../../shell/api.js';
import { LOCALE } from '../../shell/i18n.js';

/** The most decimals a typed score keeps (and the field writes back). */
export const TYPED_DIGITS = 4;

/**
 * Rounds a score down to some decimals, never above it.
 * @param {number} score The score, from 0 to 1.
 * @param {number} [digits] The decimals to keep (2: a step of the slider).
 * @returns {number} The highest number of that many decimals not above the score.
 */
export function stepBelow(score, digits = 2) {
  const scale = 10 ** digits;
  let units = Math.round(score * scale);   // 0.29 * 100 is 28.999…: a score that already has the decimals keeps them
  if (units / scale > score) units -= 1;
  return Math.max(units, 0) / scale;
}

/**
 * Whether a cutoff is a hundredth, as the steps of the slider and the summary of the queue are.
 * @param {number} value The cutoff.
 * @returns {boolean} True for 0.88, false for 0.8859.
 */
export const onHundredth = (value) => stepBelow(value) === value;

/**
 * Writes a cutoff with the decimal mark of the language and every decimal it has: two for a step, up to four typed.
 * @param {number} value The cutoff.
 * @returns {string} For example "0,88" or "0,8859" in pt.
 */
export function cutoffText(value) {
  let digits = 2;
  while (digits < TYPED_DIGITS && stepBelow(value, digits) !== value) digits += 1;
  return new Intl.NumberFormat(LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(stepBelow(value, digits));
}

/**
 * Reads a typed score, with a comma or a point as the decimal mark.
 * @param {string} text What the person typed.
 * @returns {number|null} The score from 0 to 1 with at most four decimals (more are cut, never rounded up), or null
 *   when it is not one.
 */
export function parseCutoff(text) {
  const clean = String(text).trim().replace(',', '.');
  const value = Number(clean);
  return clean !== '' && Number.isFinite(value) && value >= 0 && value <= 1 ? stepBelow(value, TYPED_DIGITS) : null;
}

/** The number of the last call of `serverCounts` or `dropCounts`: an older answer that comes late is left out. */
let asked = 0;

/**
 * Leaves out the answers of every `serverCounts` still on its way: the cutoff changed to one counted here (#4372).
 */
export function dropCounts() {
  asked += 1;
}

/**
 * Asks the server how many suggestions a batch would accept and reject at a cutoff, without writing anything (the
 * same count as the question of the batch), and gives them to `set` unless a newer call was made meanwhile.
 * @param {string} base The address of the batches of the project (`/projects/<id>/preannotations`).
 * @param {(accept: boolean) => Record<string, any>} bodyOf The body of the accept (true) or the reject (false).
 * @param {(above: number, below: number) => void} set What takes the two counts.
 * @returns {Promise<void>} Done when the counts are set (or left, when the server did not answer).
 */
export async function serverCounts(base, bodyOf, set) {
  asked += 1;
  const mine = asked;
  try {
    const [up, down] = await Promise.all([true, false].map((accept) => api('POST', `${base}/${accept ? 'accept' : 'reject'}`, { json: { ...bodyOf(accept), dry_run: true } })));
    if (mine === asked) set(up.labels, down.labels);
  } catch {
    /* the counts of the bar stay as they were; the batch asks the server again before it writes */
  }
}
