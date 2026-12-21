// @ts-check
/* The limits the server puts on what a person types in the split and training steps (the server answers with a
   code when one is crossed; the fields stop the typing at the same number). */

/** The seeds the server accepts (numpy's generators take 32-bit unsigned integers). */
export const MAX_SEED = 4294967295;
/** The longest note of a data split version (characters). */
export const MAX_VERSION_NOTE = 1000;
/** The longest name of a run (characters). */
export const MAX_RUN_NAME = 80;
/** The longest note of a run (characters). */
export const MAX_RUN_NOTE = 500;
/** The longest note of a model (characters). */
export const MAX_MODEL_NOTE = 500;
