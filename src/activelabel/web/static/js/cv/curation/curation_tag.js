// @ts-check
/* The tag filter of the Curation grid (#2520): a select with the tags the images carry (Apply tag…) and how many images
 * each has among the active ones of the task. It is the "tags" filter of the image list, which the gallery's side filters
 * use too; it stays hidden while no image has a tag. */
import { api } from '../../shell/api.js';
import { el, fill } from '../../shell/dom.js';
import { num, t } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { withTask } from './curation_scope.js';

/**
 * The tags of the images and their counts, from the facets of the image list (the active images of the task).
 * @param {number} projectId The project.
 * @param {number|null} task The task, or null for the whole project.
 * @returns {Promise<Record<string, number>>} Images per tag (empty when no image has one).
 */
async function readTags(projectId, task) {
  const answer = await api('GET', withTask(`/projects/${projectId}/images?status=active&limit=1&facets=true`, task));
  return (answer && answer.facets && answer.facets.tags) || {};
}

/**
 * The tag filter: its node, the tag chosen and how to read the tags again.
 * @param {object} o
 * @param {number} o.projectId The project.
 * @param {() => number|null} o.task The task the step is limited to.
 * @param {(tag: string) => void} o.onChange Called with the tag chosen ('' for every image).
 * @returns {{node: HTMLElement, value: () => string, set: (tag: string) => void, load: () => Promise<void>, hide: (hidden: boolean) => void}}
 *   `set` shows a tag chosen from the address, `load` reads the tags, `hide` leaves the filter out (the Excluded tab).
 */
export function tagFilter({ projectId, task, onChange }) {
  const select = /** @type {HTMLSelectElement} */ (el('select', { id: 'cur-tag' }));
  const node = el('label', { class: 'cur-tag', hidden: true }, el('span', null, t('cur.tag_label')), select);
  let tags = /** @type {Record<string, number>} */ ({});
  let chosen = '';
  let left = false;
  const draw = () => {
    /* a tag of the address that no image has now still shows, with no image */
    const names = [...new Set([...Object.keys(tags), ...(chosen ? [chosen] : [])])].sort((a, b) => a.localeCompare(b));
    fill(select, el('option', { value: '' }, t('cur.tag_any')),
      ...names.map((name) => el('option', { value: name, translate: 'no' }, `${name} (${num(tags[name] || 0)})`)));
    select.value = chosen;
    node.hidden = left || !names.length;
  };
  select.addEventListener('change', () => { chosen = select.value; onChange(chosen); });
  onLanguage(node, draw);
  return {
    node,
    value: () => chosen,
    set: (tag) => { chosen = tag; draw(); },
    hide: (hidden) => { left = hidden; draw(); },
    async load() {
      try { tags = await readTags(projectId, task()); } catch { tags = {}; }
      draw();
    },
  };
}
