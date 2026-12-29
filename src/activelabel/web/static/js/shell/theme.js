// @ts-check
/* The light/dark switch in the header, and the theme choice of the settings page (light, dark or the system's,
 * #867); the choice is kept in localStorage (al-theme), and no saved choice follows the system. */
import { fill, icon } from './dom.js';
import { removeItem, writeItem } from './storage.js';

/** The theme choices of the settings page. */
export const THEMES = ['light', 'dark', 'system'];

const KEY = 'al-theme';

/** The event the document gets when the theme changes, so a radio group of the settings page can follow the header button. */
export const THEME_EVENT = 'al-theme';

/**
 * The theme shown now: the chosen one, or the system's.
 * @returns {string} "dark" or "light".
 */
function shown() {
  const root = document.documentElement;
  if (root.dataset.theme) return root.dataset.theme;
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** The header button shows the other theme's icon and says whether dark is on */
function paint() {
  const button = document.getElementById('theme-toggle');
  if (!button) return;
  fill(button, icon(shown() === 'dark' ? 'sun' : 'moon', 20));
  button.setAttribute('aria-pressed', shown() === 'dark' ? 'true' : 'false');
}

/**
 * The saved choice: 'light', 'dark', or 'system' when none is saved.
 * @returns {string} "light", "dark" or "system".
 */
export function themeChoice() {
  const saved = document.documentElement.dataset.theme;
  return saved === 'light' || saved === 'dark' ? saved : 'system';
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
 * Connects the theme button of the top bar and paints the theme chosen (or the system one).
 * @returns {void}
 */
export function initTheme() {
  const button = document.getElementById('theme-toggle');
  if (button) button.addEventListener('click', () => setTheme(shown() === 'dark' ? 'light' : 'dark'));
  paint();
}
