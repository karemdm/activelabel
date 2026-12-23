// @ts-check
/* The Training step, the size suggestions of the new-run dialog (#977): from the median sizes of the version's
 * images and objects (GET /datasets/{n}/sizes, read without opening an image), a smaller input size when the
 * photos are much smaller than the model's, and tiles when a resize to the input size leaves most objects at
 * a few pixels. A suggestion is never applied by itself: "Apply" fills the field, and it shows only while the
 * field still holds the model's default, so it goes away once the value changes. */
import { el, icon } from '../../shell/dom.js';
import { nf1, t } from '../../shell/i18n.js';

/** Objects whose shorter side falls below this many pixels after the resize are hard to find. */
export const SMALL_OBJECT_PX = 16;
/** A median shorter side below this share of the model's input size is well below it. */
const SMALL_IMAGE_SHARE = 0.5;

/**
 * A value rounded up to a multiple.
 * @param {number} v The value.
 * @param {number} m The multiple.
 * @returns {number} The rounded value.
 */
const roundUp = (v, m) => Math.ceil(v / m) * m;
/**
 * Whether a parameter still has its default value.
 * @param {any} spec The parameter.
 * @param {any} values The values typed.
 * @returns {boolean} True when it is the default.
 */
const unchanged = (spec, values) => String(values[spec.name] ?? spec.default).trim() === String(spec.default);

/**
 * The suggestions for a model and the version's sizes.
 * @param {{short_side?: number|null, object_px?: number|null, object_scale?: number|null}|null|undefined} stats The sizes of the version.
 * @param {Array<{name: string, default: any, min?: number, max?: number, multiple?: number}>} params The specs of the model's parameters.
 * @param {Record<string, any>} values The field values of the form, by parameter name.
 * @returns {Array<{name: string, value: number, text: string}>} One entry per field to change, with its new value and the line that says why.
 */
export function sizeHints(stats, params, values) {
  const hints = [];
  if (!stats) return hints;
  const image = params.find((p) => p.name === 'image_size');
  const tile = params.find((p) => p.name === 'tile_size');
  /* a model with a fixed input (ViT, Swin) takes one size only: nothing to suggest */
  if (image && image.min !== image.max && unchanged(image, values) && stats.short_side && stats.short_side < image.default * SMALL_IMAGE_SHARE) {
    const size = Math.max(Number(image.min) || 0, roundUp(stats.short_side, image.multiple || 32));
    if (size < image.default) hints.push({ name: 'image_size', value: size, text: t('tr.size_hint_image', { side: stats.short_side, size }) });
  }
  const input = Number(values.image_size ?? (image && image.default));
  const after = stats.object_scale && input > 0 ? stats.object_scale * input : null;
  /* tiles help only when the photos are larger than the input: the objects then keep more of their pixels */
  if (tile && unchanged(tile, values) && after != null && after < SMALL_OBJECT_PX && (stats.object_px || 0) > after) {
    const size = roundUp(input, tile.multiple || 32);
    hints.push({ name: 'tile_size', value: size, text: t('tr.size_hint_tile', { px: nf1.format(after), size }) });
  }
  return hints;
}

/**
 * The lines of the suggestions, each with its "Apply" button.
 * @param {Array<{name: string, value: number, text: string}>} hints See sizeHints.
 * @param {(hint: {name: string, value: number, text: string}) => void} apply Fills the field of a suggestion.
 * @returns {HTMLElement[]} One paragraph per suggestion.
 */
export function sizeHintNodes(hints, apply) {
  return hints.map((h) => el('p', { class: 'hint tr-size-hint', 'data-testid': `tr-size-hint-${h.name}` }, icon('info', 14), ` ${h.text} `,
    el('button', { type: 'button', class: 'btn small', 'data-act': `apply-${h.name}`, onclick: () => apply(h) }, t('tr.size_hint_apply'))));
}
