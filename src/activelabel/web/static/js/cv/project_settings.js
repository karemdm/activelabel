// @ts-check
/* The settings of a project (#1391): one page with anchors, not tabs. A subnavigation on the left (a strip on a small
 * screen) marks the section in view; General (name and description, the type only read) and Classes come first, and
 * the sections after them (CVAT, integrity, delete: #1392) join `sections`. Until those exist, "More options" opens
 * the window that still holds the points, attributes, storage, packages and delete. Each section saves by itself. */
import { classesSection } from './settings_classes.js';
import { segModeOf } from './seg_mode.js';
import { taskBadge } from './names.js';
import { api } from '../shell/api.js';
import { el, fill } from '../shell/dom.js';
import { t } from '../shell/i18n.js';
import { subnav } from '../shell/subnav.js';
import { toast, toastError } from '../shell/toast.js';
import { fieldError } from '../shell/widgets.js';

/** The id of a section: the address `#settings/<section>` opens the page on it. */
export const sectionId = (name) => `settings/${name}`;

/**
 * The sections the page shows for a project, in order.
 * @param {{task: string}} project The project.
 * @returns {string[]} Their names; a regression project (its classes are targets) has no Classes section.
 */
export function sectionsOf(project) {
  return ['general', ...(project.task === 'regression' ? [] : ['classes']), 'more'];
}

/**
 * Whether the General form differs from the saved project.
 * @param {{name: string, description?: string}} project The project.
 * @param {{name: string, description: string}} form What the fields hold.
 * @returns {boolean} True when the name or the description changed.
 */
export function generalChanged(project, form) {
  return form.name.trim() !== project.name || form.description.trim() !== (project.description || '');
}

/** The General section: name | type (read only), description across, and its own Save. */
function generalSection(page) {
  const { ctx } = page;
  const p0 = ctx.project;
  const name = /** @type {HTMLInputElement} */ (el('input', { id: 'ps-name', type: 'text', maxlength: '100', required: true, value: p0.name }));
  const nameError = fieldError(name, 'ps-name-error');
  const desc = /** @type {HTMLTextAreaElement} */ (el('textarea', { id: 'ps-desc', rows: '3', maxlength: '2000' }, p0.description || ''));
  const save = /** @type {HTMLButtonElement} */ (el('button', { type: 'submit', class: 'btn primary', disabled: true }, t('ps.save')));
  const failure = el('p', { class: 'field-error', role: 'alert', hidden: true });
  const form = el('form', { class: 'ps-general', novalidate: true },
    el('div', { class: 'field' }, el('label', { for: 'ps-name' }, t('field.name')), name),
    el('div', { class: 'field' }, el('span', { class: 'label', id: 'ps-type-label' }, t('field.task')),
      el('div', { class: 'ps-type', 'aria-labelledby': 'ps-type-label' }, taskBadge(p0.task, segModeOf(p0)))),
    el('div', { class: 'field ps-wide' }, el('label', { for: 'ps-desc' }, t('field.description')), desc),
    el('div', { class: 'ps-wide ps-actions' }, save, failure));
  const sync = () => { save.disabled = !generalChanged(ctx.project, { name: name.value, description: desc.value }); };
  const reset = () => { name.value = ctx.project.name; desc.value = ctx.project.description || ''; sync(); };
  name.addEventListener('input', sync);
  desc.addEventListener('input', sync);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!name.value.trim()) { nameError.show(t('new.name_required')); return; }
    save.disabled = true;
    failure.hidden = true;
    try {
      const updated = await api('PATCH', `/projects/${ctx.project.id}`, { json: { name: name.value.trim(), description: desc.value.trim() } });
      ctx.project = { ...ctx.project, ...updated };
      toast(t('project.saved'), 'success', 3000);
      await page.refreshProject();
    } catch (err) {
      if (err && err.code === 'project_name_taken') nameError.show(err.message);
      failure.textContent = (err && err.message) || '';
      failure.hidden = false;   // under the button, with what was typed still in the fields
      sync();
      toastError(err);
    }
  });
  const node = el('section', { class: 'settings-section ps-section', id: sectionId('general'), 'aria-labelledby': 'ps-general-title' },
    el('h2', { id: 'ps-general-title' }, t('ps.general')), form);
  return { node, reset, dirty: () => !save.disabled };
}

/** What is still in the window of the project: its own section, until the sections of #1392 take it over. */
function moreSection(page) {
  return el('section', { class: 'settings-section ps-section', id: sectionId('more'), 'aria-labelledby': 'ps-more-title' },
    el('h2', { id: 'ps-more-title' }, t('ps.more')),
    el('p', { class: 'muted' }, t('ps.more_text')),
    el('div', { class: 'ps-actions' }, el('button', { type: 'button', class: 'btn', 'data-act': 'more-options', onclick: () => page.ctx.openSettings() }, t('ps.more_open'))));
}

/**
 * The settings panel. `page` gives ctx and refreshProject; it mounts and redraws like a step.
 * @param {{ctx: any, refreshProject: () => Promise<boolean>}} page The page object.
 * @returns {{node: HTMLElement, mounted: boolean, mount: () => Promise<void>, show: () => void, refresh: () => void}} The panel.
 */
export function settingsPanel(page) {
  const node = el('div', { class: 'ps-page settings-layout', hidden: true });
  /** @type {{general: ReturnType<typeof generalSection>, classes: ReturnType<typeof classesSection> | null} | null} */
  let parts = null;
  let shown = '';   // the sections drawn: a change of type (regression has no classes) draws the page again
  const build = () => {
    const project = page.ctx.project;
    const names = sectionsOf(project);
    shown = names.join();
    const general = generalSection(page);
    const classes = names.includes('classes') ? classesSection(page, sectionId('classes')) : null;
    const nodes = { general: general.node, classes: classes && classes.node, more: moreSection(page) };
    const spy = subnav(names.map((n) => ({ id: sectionId(n), label: t(`ps.nav_${n}`) })), { label: t('ps.nav_label') });
    fill(node, spy.nav, el('div', { class: 'settings-body' }, ...names.map((n) => nodes[n])));
    parts = { general, classes };
  };
  const panel = {
    node, mounted: false,
    async mount() {
      build();
      if (parts && parts.classes) await parts.classes.load();
      const target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
      if (target && target.classList.contains('ps-section')) target.scrollIntoView({ block: 'start' });
    },
    show() {
      if (!parts) return;
      if (sectionsOf(page.ctx.project).join() !== shown) { panel.mount(); return; }
      if (!parts.general.dirty()) parts.general.reset();   // what was typed and not saved stays
      if (parts.classes) parts.classes.draw();
    },
    refresh() { panel.show(); },
  };
  return panel;
}
