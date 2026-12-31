// @ts-check
/* The theme button of the top bar and the theme choice of the settings page (system, light or dark, #867), as in
 * Continuous Learning (web/static/js/shell/theme.js and topbar.js): the button cycles System, Light and Dark, its icon
 * shows the theme in use and its tooltip names it and the next one (#4053). The choice is kept in localStorage
 * (al-theme); no saved choice follows the system. */
import { fill, icon } from './dom.js';
import { t } from './i18n.js';
import { LANGUAGE_EVENT } from './language.js';
import { removeItem, writeItem } from './storage.js';

/** The theme choices, in the order the button of the top bar cycles through them. */
export const THEMES = ['system', 'light', 'dark'];

/** The icon of each choice on the button. */
const ICONS = { system: 'monitor', light: 'sun', dark: 'moon' };

const KEY = 'al-theme';

/** The event the document gets when the theme changes, so a radio group of the settings page can follow the header button. */
export const THEME_EVENT = 'al-theme';

/**
 * The saved choice: 'light', 'dark', or 'system' when none is saved.
 * @returns {string} "light", "dark" or "system".
 */
export function themeChoice() {
  const saved = document.documentElement.dataset.theme;
  return saved === 'light' || saved === 'dark' ? saved : 'system';
}

/**
 * The choice that comes after another one on the button.
 * @param {string} choice "system", "light" or "dark".
 * @returns {string} The next choice of the cycle.
 */
export function nextTheme(choice) {
  return THEMES[(THEMES.indexOf(choice) + 1) % THEMES.length];
}

/** The button of the top bar shows the choice in use and names it and the next one */
function paint() {
  const button = document.getElementById('theme-toggle');
  if (!button) return;
  const choice = themeChoice();
  const text = t('nav.theme_tip', { current: t(`settings.theme_${choice}`), next: t(`settings.theme_${nextTheme(choice)}`) });
  fill(button, icon(ICONS[choice], 16));
  button.setAttribute('aria-label', text);
  button.setAttribute('title', text);
}

/**
 * Applies and keeps a theme choice.
 * @param {string} choice 'light', 'dark' or 'system' (the system's theme, nothing saved).
 */
export function setTheme(choice) {
  const root = document.documentElement;
  const fixed = choice === 'light' || choice === 'dark';
  if (fixed) root.dataset.theme = choice;
  else delete root.dataset.theme;
  if (fixed) writeItem(KEY, choice);   // blocked storage: the choice lasts for this page only
  else removeItem(KEY);
  paint();
  document.dispatchEvent(new window.Event(THEME_EVENT));
}

/**
 * Connects the theme button of the top bar and paints the choice in use; the tooltip follows the language.
 * @returns {void}
 */
export function initTheme() {
  const button = document.getElementById('theme-toggle');
  if (button) button.addEventListener('click', () => setTheme(nextTheme(themeChoice())));
  document.addEventListener(LANGUAGE_EVENT, paint);
  paint();
}
