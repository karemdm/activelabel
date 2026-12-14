// @ts-check
/* The one "New project" button of the projects page (#1385): a menu with a blank project, one from CVAT, one from a
 * .zip package and a small example. The first three open the page or dialog that already exists; the example makes
 * a classification project of nine generated images and opens it. */
import { api } from '../shell/api.js';
import { menuButton } from '../shell/dialogs.js';
import { t } from '../shell/i18n.js';
import { toastError } from '../shell/toast.js';
import { openPackageImport } from './package_import.js';

/** The classes of the example and the colour of the images of each, as RGB channels: it is pixel data of the generated
 * images (not interface colour, which comes from tokens.css), and a canvas cannot read a CSS variable. */
export const EXAMPLE_CLASSES = /** @type {const} */ ([['red', [214, 58, 59]], ['green', [24, 128, 43]], ['blue', [47, 111, 214]]]);
/** How many images of each class the example holds. */
const PER_CLASS = 3;
/** How many names the example tries ("Example project", "Example project 2"...) before it gives up. */
const NAME_TRIES = 5;
const IMAGE_SIZE = 96;

/**
 * One plain image of the example, drawn on a canvas.
 * @param {readonly number[]} color The fill colour, as red, green and blue channels.
 * @param {number} index Which image of its class (changes the shade, so the images differ).
 * @returns {Promise<Blob>} The PNG.
 */
function exampleImage(color, index) {
  const canvas = document.createElement('canvas');
  canvas.width = IMAGE_SIZE;
  canvas.height = IMAGE_SIZE;
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
  ctx.fillStyle = `rgb(${color.join(', ')})`;
  ctx.fillRect(0, 0, IMAGE_SIZE, IMAGE_SIZE);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
  ctx.fillRect(10 + index * 20, 10 + index * 20, 36, 36);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas'))), 'image/png'));
}

/**
 * Makes the example project: a classification project with the three classes and their images, not yet labelled.
 * A name already taken gets a number.
 * @returns {Promise<{id: number}>} The new project.
 */
export async function createExample() {
  let project = null;
  for (let n = 1; n <= NAME_TRIES && !project; n += 1) {
    const name = n === 1 ? t('projects.example_name') : `${t('projects.example_name')} ${n}`;
    try {
      project = await api('POST', '/projects', {
        json: { name, description: t('projects.example_description'), task: 'classification', classes: EXAMPLE_CLASSES.map(([c]) => c) },
      });
    } catch (err) {
      if (!(err && err.code === 'project_name_taken') || n === NAME_TRIES) throw err;
    }
  }
  const body = new FormData();
  for (const [name, color] of EXAMPLE_CLASSES) {
    for (let i = 0; i < PER_CLASS; i += 1) body.append('files', await exampleImage(color, i), `${name}-${i + 1}.png`);
  }
  await api('POST', `/projects/${project.id}/images`, { body });
  return project;
}

/**
 * Makes the example project and opens it; a failure is said in a toast.
 * @param {(url: string) => void} [go] Opens a page (replaceable in tests).
 * @returns {Promise<void>} Resolves once the project is open (or the failure said).
 */
export async function openExample(go = (url) => { location.href = url; }) {
  try {
    const project = await createExample();
    go(`/projects/${project.id}`);
  } catch (err) {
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
