// @ts-check
/* The image of the lightbox in the address (#2516): `?image=<id>`, so F5 and a link reopen the image, and Back closes
 * the window instead of leaving the gallery. Opening adds one history entry; moving through the images replaces it;
 * closing goes back over that entry (or, for an address that was opened by F5 or a link, takes the parameter out). */

/**
 * The image an address names.
 * @param {string} search The query string (`location.search`).
 * @returns {string} The image id, or an empty string.
 */
export const imageInSearch = (search) => new URLSearchParams(search).get('image') || '';

/**
 * An address with the image set (or taken out, with an empty id); every other parameter and the hash stay.
 * @param {string} href The address now.
 * @param {string} id The image id, or an empty string.
 * @returns {string} The address, as a path with its query and hash.
 */
export function withImageParam(href, id) {
  const url = new URL(href);
  if (id) url.searchParams.set('image', id); else url.searchParams.delete('image');
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Puts the image shown in the address: a new history entry the first time, the same entry afterwards.
 * @param {string} id The image shown.
 * @returns {boolean} Whether a history entry was added (Back closes the window).
 */
export function showImageInAddress(id) {
  const now = imageInSearch(window.location.search);
  if (now === id) return Boolean(window.history.state && window.history.state.lbImage);
  const href = withImageParam(window.location.href, id);
  if (now) { window.history.replaceState(window.history.state, '', href); return Boolean(window.history.state && window.history.state.lbImage); }
  window.history.pushState({ lbImage: true }, '', href);
  return true;
}

/**
 * Takes the image out of the address when the window closes: Back over the entry the window added, or the
 * parameter removed in place.
 * @param {boolean} added Whether the window added a history entry.
 */
export function leaveImageAddress(added) {
  if (!imageInSearch(window.location.search)) return;
  if (added && window.history.state && window.history.state.lbImage) window.history.back();
  else window.history.replaceState(null, '', withImageParam(window.location.href, ''));
}
