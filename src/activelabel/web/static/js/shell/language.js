// @ts-check
/* The language switch of the header and of the settings page. The page is NOT reloaded: the texts of the new language
 * are fetched, the texts on the screen are swapped in place (shell/retranslate.js) and later screens are built in the
 * new language, so filters, selection, scroll, open dialogs and running jobs stay as they are. When the texts cannot
 * be fetched, the page reloads in the language (the old behaviour). */
import { api } from './api.js';
import { I18N, LOCALE, setMessages } from './i18n.js';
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

/** Marks the language in the header switch and drops a stale `?lang=` from the address. */
function paintSwitch(code) {
  for (const link of document.querySelectorAll('.lang-switch a[data-lang]')) {
    if (link.getAttribute('data-lang') === code) link.setAttribute('aria-current', 'true');
    else link.removeAttribute('aria-current');
  }
  const url = new URL(location.href);
  if (url.searchParams.has('lang')) {
    url.searchParams.delete('lang');
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }
}

/** Points the links that carry the language (the CSV exports) at the new one. */
function retargetLinks(from, to) {
  for (const link of document.querySelectorAll('a[href*="lang="]')) {
    if (link.closest('.lang-switch')) continue;
    link.setAttribute('href', (link.getAttribute('href') || '').replace(`lang=${from}`, `lang=${to}`));
  }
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
  document.title = translate(document.title) ?? document.title;
  retargetLinks(from.slice(0, 2), code);
  paintSwitch(code);
  document.dispatchEvent(new CustomEvent(LANGUAGE_EVENT, { detail: { language: code } }));
}

/** Makes the language links of the header switch in place (without JavaScript they still reload the page). */
export function initLanguage() {
  for (const link of document.querySelectorAll('.lang-switch a[data-lang]')) {
    link.addEventListener('click', (event) => {
      event.preventDefault();
      switchLanguage(link.getAttribute('data-lang') || 'en');
    });
  }
}
