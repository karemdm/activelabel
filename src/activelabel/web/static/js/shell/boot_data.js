// @ts-check
/* The data the server writes into the page: the page settings (language, locale, project) and the address of the
 * interface texts, which are a file of their own that the browser keeps per version (#2655).
 * They come in a JSON block (<script type="application/json" id="al-boot">) that the browser never runs, so the
 * Content-Security-Policy, which refuses inline scripts, allows it (#2102). */

/** The address of the texts of the page, read by {@link readBootData}; empty when the page has none. */
let messagesUrl = '';

/**
 * Reads the page settings into `window.AL` and the address of the texts; a page without the block keeps the values
 * it already has. {@link loadMessages} then fetches the texts.
 * @param {Document} [doc] The page (the current one by default).
 * @returns {void}
 */
export function readBootData(doc = document) {
  const block = doc.getElementById('al-boot');
  if (!block) return;
  /** @type {{messages_url?: string, vl?: Record<string, any>}} */
  let data;
  try {
    data = JSON.parse(block.textContent || '{}') || {};
  } catch {
    data = {};  // a damaged block: the page still starts, with the keys as texts
  }
  messagesUrl = data.messages_url || '';
  window.AL = data.vl || {};
}

/**
 * Fetches the texts of the page (kept by the browser: their address carries the version) into `window.I18N`. A page
 * with no address keeps the texts it has; a failed request leaves none, so the page still starts with the keys.
 * @returns {Promise<void>} Resolves when the texts are in `window.I18N`.
 */
export async function loadMessages() {
  if (!messagesUrl) return;
  try {
    const response = await fetch(messagesUrl, { headers: { Accept: 'application/json' } });   // the server compresses a JSON answer only for a client that asks for JSON: 350 KB become 70 KB
    if (!response.ok) throw new Error(String(response.status));
    window.I18N = await response.json();
  } catch {
    window.I18N = {};
  }
}
