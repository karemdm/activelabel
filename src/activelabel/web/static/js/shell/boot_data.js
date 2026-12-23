// @ts-check
/* The data the server writes into the page: the interface texts and the page settings (language, locale, project).
 * They come in a JSON block (<script type="application/json" id="al-boot">) that the browser never runs, so the
 * Content-Security-Policy, which refuses inline scripts, allows it (#2102). */

/**
 * Reads the page data into `window.I18N` (the texts) and `window.AL` (the page settings); a page without the block
 * keeps the values it already has.
 * @param {Document} [doc] The page (the current one by default).
 * @returns {void}
 */
export function readBootData(doc = document) {
  const block = doc.getElementById('al-boot');
  if (!block) return;
  /** @type {{messages?: Record<string, string>, vl?: Record<string, any>}} */
  let data;
  try {
    data = JSON.parse(block.textContent || '{}') || {};
  } catch {
    data = {};  // a damaged block: the page still starts, with the keys as texts
  }
  window.I18N = data.messages || {};
  window.AL = data.vl || {};
}
