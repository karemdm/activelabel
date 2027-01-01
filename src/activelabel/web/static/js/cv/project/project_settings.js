// @ts-check
/* The settings of a project (#1391, #1392): one page with anchors, not tabs. A subnavigation on the left (a strip on a
 * small screen) marks the section in view: General, Classes (Targets for a regression project), the editors that apply to the type (Keypoints, Attributes, Geometry issues #4079),
 * CVAT, Integrity, Storage and Export; the Danger zone closes the page, out of the subnavigation (#4066). The sections that hold fields (Keypoints, Attributes, Geometry issues) have one
 * Save for the whole page, in a bar at the bottom: it shows when any of them has a change and sends the ones that do. */
import { CHECK_TASKS, checksSection } from './settings_checks.js';
import { classesSection } from './settings_classes.js';
import { cvatSection } from './settings_cvat.js';
import { deleteSection } from './settings_delete.js';
import { integritySection } from './integrity.js';
import { generalSection } from './settings_general.js';
import { packageSection } from './package_export.js';
import { attributesSection, keypointsSection } from './settings_editors.js';
import { storageSection } from './storage.js';
import { el, fill } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { holdSection, subnav } from '../../shell/subnav.js';
import { can } from '../../shell/capabilities.js';

/**
 * The id of a section: the address `#settings/<section>` opens the page on it.
 * @param {string} name The name of the section.
 * @returns {string} Its id.
 */
export const sectionId = (name) => `settings/${name}`;

/**
 * The sections the page shows for a project, in order.
 * @param {Record<string, any>} project The project, with its capabilities.
 * @returns {string[]} Their names; a regression project (its classes are targets) has Targets in place of Classes and no Attributes section, only a keypoints project has Keypoints, only a detection or segmentation project has Geometry issues, and Delete is always the last.
 */
export function sectionsOf(project) {
  const targets = can(project, 'numeric_targets');
  return ['general', targets ? 'targets' : 'classes', ...(can(project, 'keypoint_schema') ? ['keypoints'] : []), ...(targets ? [] : ['attributes']),
    ...(CHECK_TASKS.includes(project.task) ? ['checks'] : []), 'cvat', 'integrity', 'storage', 'package', 'delete'];
}

/** How each section is made: `(page, id) => part`. A part has `node` and, when it needs them, `load` (reads what it shows), `draw` or
 *  `refresh` (redraws when the page is shown again), `reset` and `dirty` (what was typed and not saved stays). */
const MAKERS = {
  general: generalSection,
  classes: classesSection,
  targets: (page, id) => classesSection(page, id, true),
  keypoints: keypointsSection,
  attributes: attributesSection,
  checks: checksSection,
  cvat: cvatSection,
  integrity: integritySection,
  storage: (page, id) => storageSection(page.projectId, id, () => { page.ctx.panels.training.count(); page.ctx.panels.training.refresh(); }),
  package: (page, id) => ({ node: packageSection(page, id) }),
  delete: (page, id) => ({ node: deleteSection(page, id) }),
};

/**
 * The settings panel. `page` gives ctx and refreshProject; it mounts and redraws like a step.
 * @param {any} page The page object.
 * @returns {{node: HTMLElement, mounted: boolean, pending: () => boolean, mount: () => Promise<void>, follow: () => void, show: () => void, refresh: () => void}} The panel; `pending` says whether something is typed and not saved (leaving the page asks first); `follow` goes to the section the address names.
 */
export function settingsPanel(page) {
  const node = el('div', { class: 'ps-page settings-layout', hidden: true });
  /** @type {Record<string, any>} */
  let parts = {};
  /** @type {{ nav: HTMLElement, update: () => void, pick: (id: string) => void, destroy: () => void } | null} */
  let spy = null;
  const saveAll = /** @type {HTMLButtonElement} */ (el('button', { type: 'button', class: 'btn primary', disabled: true }, t('ps.save')));
  const unsaved = el('span', { class: 'muted', hidden: true }, t('ps.unsaved'));
  const bar = el('div', { class: 'ps-savebar' }, saveAll, unsaved);
  const pending = () => Object.values(parts).some((part) => part.save && part.dirty());
  const syncBar = () => {
    saveAll.disabled = !pending();
    unsaved.hidden = !pending();
    bar.hidden = !pending();   // the bar shows only while there is something to save: it did not cover the buttons of the sections that have nothing to save (#3270)
  };
  node.addEventListener('ps-dirty', syncBar);
  saveAll.addEventListener('click', async () => {
    saveAll.disabled = true;
    for (const part of Object.values(parts)) {
      if (part.save && part.dirty() && !(await part.save())) break;   // the failing section shows its error; the next ones wait
    }
    syncBar();
  });
  /**
   * The section the address names (`#settings/storage`), or null when it names none of the page. A section that does not exist
   *  (`#settings/nope`, a malformed address) is General, and the address says so (#3276).
   * @returns {HTMLElement|null} The section, or null when the address names none of the page.
   */
  const addressSection = () => {
    let id = '';
    try { id = decodeURIComponent(location.hash.slice(1)); } catch { /* a malformed address names no section */ }
    const target = document.getElementById(id);
    if (target && target.classList.contains('ps-section')) return target;
    if (!location.hash.startsWith('#settings/')) return null;
    history.replaceState(null, '', `#${sectionId('general')}`);
    return document.getElementById(sectionId('general'));
  };
  let shown = '';   // the sections drawn: a change of type (regression has no classes) draws the page again
  const build = () => {
    const names = sectionsOf(page.ctx.project);
    shown = names.join();
    parts = Object.fromEntries(names.map((n) => [n, MAKERS[n](page, sectionId(n))]));
    if (spy) spy.destroy();
    spy = subnav(names.filter((n) => n !== 'delete').map((n) => ({ id: sectionId(n), label: t(`ps.nav_${n}`) })), { label: t('ps.nav_label') });   // the Danger zone is last on the page, not an item of the subnavigation (#4066)
    fill(node, spy.nav, el('div', { class: 'settings-body' }, ...names.map((n) => parts[n].node), bar));
    syncBar();
    spy.update();
  };
  const panel = {
    node, mounted: false,
    pending,
    async mount() {
      build();
      const loading = Object.values(parts).filter((part) => part.load).map((part) => part.load());
      if (location.hash === `#${sectionId('integrity')}`) parts.integrity.run();   // the old address of the check (#images/integrity) lands here and checks
      await Promise.all(loading);
      const opened = addressSection();
      if (opened) opened.scrollIntoView({ block: 'start' });
      if (opened && spy) { holdSection(document.body, opened, spy); spy.pick(opened.id); }   // the section of the address keeps the mark while the page below fills in
      else if (spy) spy.update();   // the panel is shown only now: its sections had no place before
    },
    /** The address moved to another section while the settings are shown (a link, Back, Forward): go to it and mark it. */
    follow() {
      const opened = addressSection();
      if (!opened || !spy) return;
      opened.scrollIntoView({ block: 'start' });
      spy.pick(opened.id);   // as a click on its link: a short section keeps the mark while the next title is already above the line (#2105)
    },
    show() {
      if (!Object.keys(parts).length) return;
      if (spy) spy.update();
      if (sectionsOf(page.ctx.project).join() !== shown) { panel.mount(); return; }
      for (const part of Object.values(parts)) {
        if (part.reset && !part.dirty()) part.reset();   // what was typed and not saved stays
        const redraw = part.refresh || part.draw;
        if (redraw) redraw();
      }
      syncBar();
    },
    refresh() { panel.show(); },
  };
  return panel;
}
