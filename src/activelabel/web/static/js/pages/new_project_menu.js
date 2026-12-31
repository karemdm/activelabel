// @ts-check
/* The buttons of the head of the projects page, as in Continuous Learning (#4061; CL `index.html` view-projects and
 * `pages/projects.js`): Import a project (the .zip an Export wrote; a CVAT project is offered inside its dialog),
 * Example project and New project, the primary one last. The example makes a classification project of real photos,
 * part of them labeled, and opens it. */
import { api } from '../shell/api.js';
import { el, icon } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { closeToast, toast, toastError } from '../shell/toast.js';
import { openNewProject } from './new.js';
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
 * The New project button (primary): it opens the New project dialog over the list (#4063).
 * @param {(url: string) => void} [go] Opens a page (replaceable in tests): the new project once it is made.
 * @returns {HTMLButtonElement} The button.
 */
export function newProjectButton(go = (url) => { location.href = url; }) {
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn primary', 'data-act': 'new-project', onclick: () => openNewProject(go) },
    icon('plus', 16), el('span', null, t('projects.new'))));
}

/**
 * The Example project button (secondary): it makes the example project and opens it.
 * @param {(url: string) => void} [go] Opens a page (replaceable in tests).
 * @returns {HTMLButtonElement} The button.
 */
export function exampleButton(go = (url) => { location.href = url; }) {
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', 'data-act': 'example-project', onclick: () => openExample(go) }, t('projects.example_button')));
}

/**
 * The Import a project button (secondary, with its icon): it opens the dialog of a .zip package, which also leads
 * to the import from CVAT.
 * @param {(url: string) => void} [go] Opens a page (replaceable in tests).
 * @returns {HTMLButtonElement} The button.
 */
export function importButton(go = (url) => { location.href = url; }) {
  return /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn', 'data-act': 'import-project', onclick: () => openPackageImport(go) },
    icon('upload', 16), el('span', { class: 'pl-import-text' }, t('projects.import_project'))));
}

/**
 * The buttons of the head of the list, in the order of Continuous Learning: Import a project, Example project and
 * New project (the primary one, last).
 * @param {(url: string) => void} [go] Opens a page (replaceable in tests).
 * @returns {HTMLButtonElement[]} The three buttons.
 */
export function headButtons(go = (url) => { location.href = url; }) {
  return [importButton(go), exampleButton(go), newProjectButton(go)];
}
