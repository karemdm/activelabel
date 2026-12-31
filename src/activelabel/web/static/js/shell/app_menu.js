// @ts-check
/* The menu of the top bar on a phone (#4068), as in Continuous Learning (templates/base.html `#app-menu` and
 * web/static/js/shell/topbar.js `initTopbar`, `syncMenu`): under 768 px the language switch and the theme button leave
 * the bar, which keeps one line, and this menu offers the theme (System, Light, Dark) and the language (Português,
 * English) as choices, the one in use checked. From 768 px the menu is hidden and the bar keeps both. */
import { el, fill, icon } from './dom.js';
import { t } from './i18n.js';
import { LANGUAGE_EVENT, switchLanguage } from './language.js';
import { createPopover } from './popover.js';
import { THEMES, THEME_EVENT, setTheme, themeChoice } from './theme.js';

/** The languages of the menu, each named in itself. */
const LANGUAGES = ['pt', 'en'];

/**
 * A choice of the menu: a check (shown when it is in use) and its name.
 * @param {string} label The name.
 * @param {Record<string, string>} data Its data attribute (`data-theme-choice` or `data-lang-choice`).
 * @returns {HTMLElement} The item.
 */
function choice(label, data) {
  return el('button', { type: 'button', class: 'menu-item popover-item app-menu-item', role: 'menuitemradio', 'aria-checked': 'false', ...data },
    el('span', { class: 'app-menu-check', 'aria-hidden': 'true' }, icon('tick', 16)), el('span', { class: 'menu-label' }, label));
}

/**
 * Fills the panel with the two groups, each under its name.
 * @param {HTMLElement} panel The panel of the menu.
 * @returns {void}
 */
function drawPanel(panel) {
  fill(panel,
    el('p', { class: 'menu-head', id: 'app-menu-theme' }, t('nav.theme')),
    el('div', { role: 'group', 'aria-labelledby': 'app-menu-theme' },
      ...THEMES.map((name) => choice(t(`settings.theme_${name}`), { 'data-theme-choice': name }))),
    el('p', { class: 'menu-head', id: 'app-menu-lang' }, t('nav.language')),
    el('div', { role: 'group', 'aria-labelledby': 'app-menu-lang' },
      ...LANGUAGES.map((code) => choice(t(`nav.lang_${code}`), { 'data-lang-choice': code, lang: code }))));
}

/**
 * Checks the theme and the language in use.
 * @param {ParentNode} panel The panel of the menu.
 * @returns {void}
 */
export function syncMenu(panel) {
  const theme = themeChoice();
  for (const item of panel.querySelectorAll('[data-theme-choice]')) item.setAttribute('aria-checked', String(/** @type {HTMLElement} */ (item).dataset.themeChoice === theme));
  const language = (document.documentElement.lang || 'en').slice(0, 2);
  for (const item of panel.querySelectorAll('[data-lang-choice]')) item.setAttribute('aria-checked', String(/** @type {HTMLElement} */ (item).dataset.langChoice === language));
}

/**
 * Connects the menu (#app-menu in the top bar): its button, the panel and the choices. Does nothing on a page
 * without it.
 * @returns {{open: () => void, close: (refocus?: boolean) => void, isOpen: () => boolean} | null} The menu, or null.
 */
export function initAppMenu() {
  const wrapper = document.getElementById('app-menu');
  if (!wrapper) return null;
  const button = el('button', { type: 'button', class: 'icon-btn topbar-btn', id: 'app-menu-button', 'aria-haspopup': 'menu', 'aria-controls': 'app-menu-panel' }, icon('more', 16));
  const panel = el('div', { class: 'menu app-menu-panel', id: 'app-menu-panel', role: 'menu', 'aria-labelledby': 'app-menu-button', hidden: true });
  const name = () => { button.setAttribute('aria-label', t('nav.app_menu')); button.setAttribute('title', t('nav.app_menu')); };
  name();
  fill(wrapper, button, panel);
  const menu = createPopover({ wrapper, button, panel, onOpen: () => { drawPanel(panel); syncMenu(panel); } });
  panel.addEventListener('click', (event) => {
    const item = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target).closest('[data-theme-choice], [data-lang-choice]'));
    if (!item) return;
    menu.close(true);
    if (item.dataset.themeChoice) setTheme(item.dataset.themeChoice);
    else switchLanguage(item.dataset.langChoice || 'en');
  });
  document.addEventListener(LANGUAGE_EVENT, name);
  document.addEventListener(THEME_EVENT, () => syncMenu(panel));
  return menu;
}
