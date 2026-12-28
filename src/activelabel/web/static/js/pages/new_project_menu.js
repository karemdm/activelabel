// @ts-check
/* The one "New project" button of the projects page (#1385): a menu with a blank project, one from CVAT, one from a
 * .zip package and a small example. The first three open the page or dialog that already exists; the example makes
 * a classification project of real photos, part of them labeled, and opens it. */
import { api } from '../shell/api.js';
import { menuButton } from '../shell/dialogs.js';
import { t } from '../shell/i18n.js';
import { closeToast, toast, toastError } from '../shell/toast.js';
import { openPackageImport } from './package_import.js';

/**
 * Makes the example project: the backend creates a classification project from a small public dataset shipped with the
 * package (real photos in four classes, part of them already labeled). A name already taken gets a number there.
 * @returns {Promise<{id: number}>} The new project.
 */
export function createExample() {
  return api('POST', '/projects/example', { json: { name: t('projects.example_name'), description: t('projects.example_description') } });
}

/** The example being made now, so a second click while it is made opens the same one, not a second project (#3221). */
let making = /** @type {Promise<void>|null} */ (null);

/**
 * Makes the example project and opens it; it says at once that the project is being made (the backend takes a few
 * seconds) and a failure is said in a toast.
 * @param {(url: string) => void} [go] Opens a page (replaceable in tests).
 * @returns {Promise<void>} Resolves once the project is open (or the failure said).
 */
export function openExample(go = (url) => { location.href = url; }) {
  if (!making) making = makeExample(go).finally(() => { making = null; });
  return making;
}

/**
 * The work of {@link openExample}: the notice, the request and the page that follows.
 * @param {(url: string) => void} go Opens a page.
 * @returns {Promise<void>} Resolves once the project is open (or the failure said).
 */
async function makeExample(go) {
  const notice = toast(t('projects.example_making'), 'info', 0);
  try {
    const project = await createExample();
    go(`/projects/${project.id}`);
  } catch (err) {
    closeToast(notice);
    toastError(err);
  }
}

/**
 * The "New project" menu button: one primary button that opens the four ways to start.
 * @param {(url: string) => void} [go] Opens a page (replaceable in tests).
 * @returns {HTMLElement} The button with its menu.
 */
export function newProjectMenu(go = (url) => { location.href = url; }) {
  const entry = (key, onclick) => ({ label: t(`projects.new_${key}`), reason: t(`projects.new_${key}_hint`), onclick });
  return menuButton('plus', t('projects.new'), () => [
    entry('blank', () => go('/projects/new')),
    entry('cvat', () => go('/projects/import')),
    entry('package', () => openPackageImport(go)),
    entry('example', () => openExample(go)),
  ], 'primary new-project-menu', { text: `${t('projects.new')} ▾` });
}
