// @ts-check
/* The steps of the project page load on demand (#2463): the page loads the shell, the project frame and the step it
 * opens on; each other step's module is asked for with import() the first time the step is needed. Until then the
 * step is a stand-in with the same `node`, `mount` and `count`, and with the commands the other steps send to it
 * (show these images, reveal that session...), which wait for the module and then reach the real panel. The server
 * names each step's modules (web/core/module_graph.py), so a step's whole graph is asked for at once. */
import { countModels, countRuns, countVersions } from './step_counts.js';
import { el } from '../../shell/dom.js';
import { toastError } from '../../shell/toast.js';

/** The module of each step and the function in it that builds the step's panel from the page object. */
export const STEP_MODULES = {
  overview: () => import('./overview.js').then((m) => m.overviewPanel),
  images: () => import('../images/images.js').then((m) => m.imagesPanel),
  explore: () => import('../explore/explore.js').then((m) => m.explorePanel),
  curation: () => import('../curation/curation.js').then((m) => m.curationPanel),
  annotations: () => import('../annotations/annotations.js').then((m) => m.annotationsPanel),
  datasets: () => import('../datasets/datasets.js').then((m) => m.datasetsPanel),
  training: () => import('../training/training.js').then((m) => m.trainingPanel),
  models: () => import('../models/models.js').then((m) => m.modelsPanel),
  settings: () => import('./project_settings.js').then((m) => m.settingsPanel),
};

/** What one step asks of another (each one waits for the module of the step it calls). */
export const COMMANDS = ['showIds', 'showTask', 'showDataset', 'showClasses', 'forgetDataset', 'showExcluded', 'showPicks', 'reveal', 'openFiles', 'preannotateWith', 'startWith'];

/** The steps a step reads synchronously while it is built and shown: Curation and Annotations ask Explore, which
 *  holds the similarity map, whether the map is read, and hook to its changes. They are built after it. */
export const NEEDS = { curation: ['explore'], annotations: ['explore'] };

/** The counts a step gives the step bar before it is opened, read without its module. */
const COUNTS = { datasets: countVersions, training: (page) => countRuns(page), models: (page) => countModels(page) };

/** The steps whose modules were already named to the browser. */
const preloaded = new Set();

/**
 * Asks the browser for every module of a step at once (`<link rel="modulepreload">`), from the list the server
 * wrote in the page (`stepModules`), instead of one import level at a time. Each step is asked for once.
 * @param {string} step The step.
 * @param {Document} [doc] The page.
 */
export function preloadStep(step, doc = document) {
  const lists = (window.AL || {}).stepModules || {};
  for (const need of NEEDS[step] || []) preloadStep(need, doc);
  if (preloaded.has(step) || !lists[step]) return;
  preloaded.add(step);
  for (const path of lists[step]) {
    doc.head.appendChild(el('link', { rel: 'modulepreload', href: new URL(`../../${path}`, import.meta.url).href }));
  }
}

/**
 * The stand-in of a step until its module arrives. The page puts it in `ctx.panels`; once the module is loaded the
 * real panel takes its place there and in the page, with the same visibility.
 * @param {string} step The step (a key of STEP_MODULES).
 * @param {*} page The page object every step takes.
 * @param {() => Promise<(page: *) => *>} [load] Loads the step's module (STEP_MODULES by default).
 * @returns {import('../../shell/types').Panel} The stand-in.
 */
export function lazyPanel(step, page, load = STEP_MODULES[step]) {
  /** @type {*} */
  const stub = { node: el('section', { class: 'panel', hidden: true, 'data-step': step }), mounted: false, loading: null };
  stub.ready = () => stub.loading || (stub.loading = arrive(stub, step, page, load));
  /* the stepper marks the stand-in mounted and mounts it: the real panel is mounted as soon as it exists */
  stub.mount = () => stub.ready().then((real) => {
    real.mounted = true;
    if (page.ctx.subtabs[step]) page.ctx.subtabs[step].activate();   // the open tab reads what it shows now
    return real.mount();
  });
  stub.show = () => {};      // shown again while its module arrives: the pending mount draws it
  stub.refresh = () => {};   // a step that was never opened has read nothing to read again
  if (COUNTS[step]) stub.count = () => COUNTS[step](page);
  for (const name of COMMANDS) stub[name] = (...args) => stub.ready().then((real) => (real[name] ? real[name](...args) : undefined), () => undefined);   // a failed load was said
  return stub;
}

/**
 * Loads a step's module, builds its panel and puts it in the place of the stand-in. A module that cannot be loaded
 * (the connection dropped) or a panel that cannot be built says so; the step asks again the next time it is needed.
 * @param {*} stub The stand-in.
 * @param {string} step The step.
 * @param {*} page The page object.
 * @param {() => Promise<(page: *) => *>} load Loads the module.
 * @returns {Promise<*>} The real panel.
 */
async function arrive(stub, step, page, load) {
  preloadStep(step);
  let real;
  try {
    const make = await load();
    for (const need of NEEDS[step] || []) {
      const other = page.ctx.panels[need];
      if (other && other.ready) await other.ready();   // still a stand-in: built first
    }
    real = make(page);
  } catch (err) {
    stub.loading = null;
    stub.mounted = false;
    toastError(err);
    throw err;
  }
  real.node.hidden = stub.node.hidden;
  if (stub.node.hasAttribute('aria-busy')) real.node.setAttribute('aria-busy', 'true');   // the stepper clears it when the mount ends
  stub.node.replaceWith(real.node);
  stub.node = real.node;
  page.ctx.panels[step] = real;
  return real;
}
