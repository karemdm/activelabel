// @ts-check
/* The Keypoints and Attributes sections of the project settings (#1392): the editors that were in the window of the
 * project, each with its own Save (active only with a change) and its error under the button. The keypoint section is
 * only for a keypoints project and the attribute one for every type but regression. */
import { attributeEditor } from '../annotations/attributes.js';
import { keypointEditor } from '../common/keypoints.js';
import { api } from '../../shell/api.js';
import { el, fill } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast } from '../../shell/toast.js';

/**
 * A section with an editor; the page's one Save sends it.
 * @param {any} page The page object (`ctx`, `refreshProject`).
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @param {string} title The heading.
 * @param {() => {node: HTMLElement, get: () => object}} make Builds the editor from the project as it is now; `get()` gives the fields the API takes.
 * @returns {{node: HTMLElement, reset: () => void, dirty: () => boolean, save: () => Promise<boolean>}} The section; `reset` builds the editor again from the saved project, `dirty` says whether something is typed and not saved (a `ps-dirty` event tells when it changes) and `save` sends it (true when it went through).
 */
export function editorSection(page, id, title, make) {
  const holder = el('div', { class: 'ps-editor' });
  const failure = el('p', { class: 'field-error', role: 'alert', hidden: true });
  let editor = make();
  let saved = '';
  let changed = false;
  const sync = () => { changed = JSON.stringify(editor.get()) !== saved; holder.dispatchEvent(new Event('ps-dirty', { bubbles: true })); };
  const reset = () => {
    editor = make();
    saved = JSON.stringify(editor.get());
    const legend = editor.node.querySelector('legend');
    if (legend) {   // the heading of the section names the group: a legend with the same words would be read twice
      legend.remove();
      editor.node.setAttribute('aria-labelledby', `${id}-title`);
    }
    fill(holder, editor.node);
    failure.hidden = true;
    sync();
  };
  /* the editors redraw their rows on every edit: read what they hold once the event is over */
  for (const type of ['input', 'change', 'click']) holder.addEventListener(type, () => setTimeout(sync, 0));
  /* the error of a save is about what was typed: it goes away when the person edits again */
  for (const type of ['input', 'change']) holder.addEventListener(type, () => { failure.hidden = true; });
  const save = async () => {
    failure.hidden = true;
    try {
      const updated = await api('PATCH', `/projects/${page.projectId}`, { json: editor.get() });
      page.ctx.project = { ...page.ctx.project, ...updated };
      saved = JSON.stringify(editor.get());
      sync();
      toast(t('project.saved'), 'success', 3000);
      await page.refreshProject();
      return true;
    } catch (err) {
      failure.textContent = (err && err.message) || '';
      failure.hidden = false;   // under the editor, with what was typed still in it; no toast that would stay after the fix
      return false;
    }
  };
  reset();
  const node = el('section', { class: 'settings-section ps-section', id, 'aria-labelledby': `${id}-title` },
    el('h2', { id: `${id}-title` }, title), holder, failure);
  return { node, reset, dirty: () => changed, save };
}

/**
 * The Keypoints section: the names of the points, the pairs that mirror each other and the skeleton.
 * @param {any} page The page object.
 * @param {string} id The id of the section.
 * @returns {ReturnType<typeof editorSection>} The section.
 */
export function keypointsSection(page, id) {
  return editorSection(page, id, t('kp.title'), () => {
    const p = page.ctx.project;
    return keypointEditor({ names: p.keypoint_names || [], flip_pairs: p.keypoint_flip_pairs ?? null, skeleton: p.keypoint_skeleton || [] });
  });
}

/**
 * The Attributes section: the label attributes of the project, each for some classes or all.
 * @param {any} page The page object.
 * @param {string} id The id of the section.
 * @returns {ReturnType<typeof editorSection>} The section.
 */
export function attributesSection(page, id) {
  return editorSection(page, id, t('attr.title'), () => attributeEditor(page.ctx.project.attributes || [], () => page.ctx.project.classes || []));
}
