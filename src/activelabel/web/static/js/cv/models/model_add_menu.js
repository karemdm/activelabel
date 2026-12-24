// @ts-check
/* The one "Add model" button of the Models step (#1430): a menu with the three ways to bring in a model (a public one,
 * one of your own, a package). The step wires each way to the dialog that already exists. */
import { menuButton } from '../../shell/dialogs.js';
import { t } from '../../shell/i18n.js';

/**
 * The "Add model" menu button.
 * @param {object} ways What each entry does.
 * @param {() => boolean} ways.publicAvailable Whether the catalogue has public models for this project type (read each time the menu opens).
 * @param {(trigger: HTMLElement) => void} ways.onPublic Opens the public-model dialog.
 * @param {(trigger: HTMLElement) => void} ways.onOwn Opens the dialog to send an own model.
 * @param {(trigger: HTMLElement) => void} ways.onPackage Opens the package import dialog.
 * @returns {HTMLElement} The primary button with its menu.
 */
export function addModelMenu(ways) {
  const wrap = menuButton('plus', t('md.add_model'), () => {
    const trigger = /** @type {HTMLElement} */ (wrap.querySelector('button'));
    const noPublic = !ways.publicAvailable();
    return [
      { label: t('md.add_public'), reason: noPublic ? t('md.add_public_none') : t('md.add_public_hint'), disabled: noPublic, onclick: () => ways.onPublic(trigger) },
      { label: t('md.add_own'), reason: t('md.add_own_hint'), onclick: () => ways.onOwn(trigger) },
      { label: t('md.add_package'), reason: t('md.add_package_hint'), onclick: () => ways.onPackage(trigger) },
    ];
  }, 'primary add-model-menu', { text: `${t('md.add_model')} ▾`, icon: true });
  return wrap;
}
