// @ts-check
/* What a label says about itself, shared by the annotator, its shapes and the review queue. */

/**
 * Whether a label is a model's guess waiting for review (it has a score or a model).
 * @param {{score?: number|null, model?: string|null}} label The label.
 * @returns {boolean} True for a pre-annotation.
 */
export const isPrediction = (label) => label.score != null || label.model != null;
