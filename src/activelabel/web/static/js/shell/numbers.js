// @ts-check
/* Small number helpers the screens share: keeping a value inside limits and a rounded percentage. */

/**
 * Keeps a number between two limits.
 * @param {number} value The number.
 * @param {number} low The lowest value.
 * @param {number} high The highest value.
 * @returns {number} The number, inside the limits.
 */
export const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

/**
 * How much of a whole is done, as a whole percentage.
 * @param {number|null|undefined} done The part done (missing counts as 0).
 * @param {number|null|undefined} total The whole.
 * @returns {number} A whole number from 0 to 100; 0 when the whole is not known or not above 0.
 */
export const percent = (done, total) => (total && total > 0 ? clamp(Math.round(((done || 0) / total) * 100), 0, 100) : 0);

/**
 * Keeps a relative coordinate on the image, rounded like the server stores it.
 * @param {number} value The coordinate.
 * @returns {number} A number between 0 and 1.
 */
export const unit = (value) => Math.round(clamp(Number(value) || 0, 0, 1) * 1e6) / 1e6;
