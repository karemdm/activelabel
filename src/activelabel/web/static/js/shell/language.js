// @ts-check
/* The language switch of the header and of the settings page. The page is NOT reloaded: the texts of the new language
 * are fetched, the texts on the screen are swapped in place (shell/retranslate.js) and later screens are built in the
 * new language, so filters, selection, scroll, open dialogs and running jobs stay as they are. When the texts cannot
 * be fetched, the page reloads in the language (the old behaviour). */
import { api } from './api.js';
import { el } from './dom.js';
import { I18N, LOCALE, setMessages, t } from './i18n.js';
import { makeTranslator, retranslate } from './retranslate.js';

/** The event the document gets after the language changed (`detail.language`), for a screen that draws its own text. */
export const LANGUAGE_EVENT = 'al-language';

/** The locale each language uses for numbers and dates. */
const LOCALES = { pt: 'pt-BR', en: 'en' };

/** Reloads the page in a language: the way out when the in-place change cannot happen. */
function reloadIn(code) {
  const url = new URL(location.href);
  url.searchParams.set('lang', code);
  location.href = url.toString();
}

/** Drops a `?lang=` from the address: the server already kept the language in a cookie, and the parameter would follow
 *  into every tab and step of the page. */
function dropLangParam() {
  const url = new URL(location.href);
  if (!url.searchParams.has('lang')) return;
  url.searchParams.delete('lang');
  history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

/** Marks the language in the header switch and drops a stale `?lang=` from the address. */
function paintSwitch(code) {
  for (const link of document.querySelectorAll('.lang-switch a[data-lang]')) {
    if (link.getAttribute('data-lang') === code) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
  dropLangParam();
}

/** Points the links that carry the language (the CSV exports) at the new one. */
function retargetLinks(from, to) {
  for (const link of document.querySelectorAll('a[href*="lang="]')) {
    if (link.closest('.lang-switch')) continue;
    link.setAttribute('href', (link.getAttribute('href') || '').replace(`lang=${from}`, `lang=${to}`));
  }
}

/** @type {(() => string) | null} How the open screen writes its own title, when its title has a name the person wrote. */
let titleBuilder = null;

/**
 * Writes the title of the page and keeps how it is written, so a change of language writes it again from the
 * interface texts and the names, instead of swapping words of the old title (a project named "Explore" would turn
 * into "Explorar").
 * @param {() => string} build Gives the title in the language on the screen.
 * @returns {void}
 */
export function setPageTitle(build) {
  titleBuilder = build;
  document.title = build();
}

/**
 * Shows the interface in another language without reloading the page.
 * @param {string} code `pt` or `en`.
 * @returns {Promise<void>} Resolves when the screen shows the language.
 */
export async function switchLanguage(code) {
  const from = document.documentElement.lang || 'en';
  if (code === from) return;
  /** @type {Record<string, string>} */
  let next;
  try {
    next = await api('GET', `/i18n/${code}`);
  } catch {
    reloadIn(code);
    return;
  }
  const translate = makeTranslator(/** @type {Record<string, string>} */ (I18N), next, LOCALE, LOCALES[code] || 'en');
  setMessages(next, LOCALES[code] || 'en');
  window.I18N = next;
  if (window.AL) { window.AL.lang = code; window.AL.locale = LOCALES[code] || 'en'; }
  document.documentElement.lang = code;
  retranslate(document.body, translate);
  document.title = titleBuilder ? titleBuilder() : translate(document.title) ?? document.title;
  retargetLinks(from.slice(0, 2), code);
  paintSwitch(code);
  document.dispatchEvent(new CustomEvent(LANGUAGE_EVENT, { detail: { language: code } }));
}

/**
 * Runs a screen's own redraw each time the language changes, for a screen that joins interface texts ("hint (default 5)")
 * that the in-place swap cannot match. The listener goes away by itself once the screen is no longer on the page.
 * @param {Element} node The root of the screen: the listener stops when it is no longer in the document.
 * @param {(language: string) => void} redraw Draws the screen again in the new language.
 * @returns {void}
 */
export function onLanguage(node, redraw) {
  const listener = (/** @type {Event} */ event) => {
    if (!node.isConnected) { document.removeEventListener(LANGUAGE_EVENT, listener); return; }
    redraw(/** @type {CustomEvent} */ (event).detail.language);
  };
  document.addEventListener(LANGUAGE_EVENT, listener);
}

/**
 * Makes the language links under a node switch in place (without JavaScript they still reload the page).
 * @param {ParentNode} [root] The part of the page that has the links (the whole page by default).
 * @returns {void}
 */
export function initLanguage(root = document) {
  dropLangParam();     // a link with `?lang=` set the language on the server: the address does not keep it
  for (const link of root.querySelectorAll('.lang-switch a[data-lang]')) {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      switchLanguage(link.getAttribute('data-lang') || 'en');
    });
  }
}

/**
 * The language switch for a screen that has no header (the annotator): the same links as the header's, which change
 * the language in place, so the image, the scope and the drawing stay.
 * @returns {HTMLElement} The switch.
 */
export function languageSwitch() {
  const now = (document.documentElement.lang || 'en').slice(0, 2);
  const box = el('div', { class: 'lang-switch', role: 'group', 'aria-label': t('nav.language') },
    ...Object.keys(LOCALES).sort().map((code) => el('a', { href: `?lang=${code}`, hreflang: code, lang: code, 'data-lang': code, 'aria-current': code === now ? 'true' : null }, code.toUpperCase())));
  initLanguage(box);
  return box;
}
