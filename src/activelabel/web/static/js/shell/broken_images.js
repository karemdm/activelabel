// @ts-check
/* A placeholder in place of a project image the server cannot send: its file is missing or unreadable (#847).
 * One capturing listener covers every thumbnail and the lightbox, so no page has to handle it on its own. */
import { el, icon } from './dom.js';
import { t } from './i18n.js';
import { errorMessage } from './api.js';

/** The image routes whose failure gets a placeholder: `/api/projects/<id>/images/<image id>/thumb|file`. */
const IMAGE_ROUTE = /^\/api\/projects\/\d+\/images\/[^/]+\/(thumb|file)$/;

/**
 * True when `node` is an <img> loading one of the project's image routes.
 * @param {any} node The node that failed.
 * @returns {boolean} Whether it is such an image.
 */
export function isProjectImage(node) {
  if (!node || node.tagName !== 'IMG' || !node.src) return false;
  return IMAGE_ROUTE.test(new URL(node.src, document.baseURI).pathname);
}

/**
 * The placeholder that stands in for a broken image: same classes (so the same size), a warning icon and a
 *  short label. `reason` (the translated server error) goes to the tooltip.
 * @param {HTMLImageElement} img The image that failed.
 * @param {string} [reason] The translated reason, for the tooltip.
 * @returns {HTMLElement} The placeholder.
 */
export function brokenImage(img, reason = '') {
  const label = t('grid.image_unavailable');
  return el('span', { class: `img-missing ${img.className}`.trim(), role: 'img', 'aria-label': reason || label, title: reason || null },
    icon('warning', 22), el('span', { class: 'img-missing-text' }, label));
}

/**
 * Why the image failed, in the interface language (the API answers 404 `image_file_missing` or 422
 *  `image_file_unreadable`); empty when the server cannot be reached.
 * @param {string} src The address of the image.
 * @returns {Promise<string>} The reason, or empty.
 */
export async function failureReason(src) {
  try {
    const answer = await fetch(src);
    if (answer.ok) return '';
    return errorMessage(await answer.json().catch(() => null), answer.status);
  } catch {
    return '';
  }
}

/**
 * Replaces a project image that failed to load with the placeholder, then names the reason in its tooltip.
 * @param {any} img The image that failed (an `<img>`).
 * @returns {Promise<HTMLElement>} The placeholder that replaced it.
 */
export async function replaceBroken(img) {
  const box = brokenImage(img);
  img.replaceWith(box);
  const reason = await failureReason(img.src);
  if (reason) {
    box.title = reason;
    box.setAttribute('aria-label', reason);
  }
  return box;
}

/**
 * Watches `root` for project images that fail to load ("error" does not bubble, so it listens while capturing).
 * @param {Document|HTMLElement} [root] Where to listen (the document by default).
 */
export function watchBrokenImages(root = document) {
  root.addEventListener('error', (event) => { if (isProjectImage(event.target)) replaceBroken(event.target); }, true);
}
