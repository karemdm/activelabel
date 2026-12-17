// @ts-check
/* The media queries the scripts use. They are the same widths as the CSS (see the list in tokens.css), because a
 * query cannot use a variable: phone 480 (CSS only), small 767, drawer 960, wide 1279. */

/** A small screen (up to 767 px): the shapes are read only, the lists fold. */
export const SMALL_QUERY = '(max-width: 767px)';
/** The sidebar is a drawer (up to 960 px). */
export const DRAWER_QUERY = '(max-width: 960px)';
/** Not yet wide (up to 1279 px): the queue opens over the canvas. */
export const MEDIUM_QUERY = '(max-width: 1279px)';
