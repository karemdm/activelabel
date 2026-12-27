// @ts-check
/* The one picker of a class of a project (#1722), for every screen that chooses a class: the item picker
 * (shell/item_picker.js) over the classes the page already has. A button shows the class chosen; its popover has a
 * search box (accents and case ignored, names that start with the text first), the classes used last, the others with
 * the most used first and the count beside each name, the full name as a tooltip, and the keys of the item picker
 * (arrows, Page Up and Down, Enter, Esc). The counts are read from the project when the list opens: images per class in
 * a classification project, objects per class in the others. The class list is read when the list opens too. */
import { api } from './api.js';
import { itemPicker } from './item_picker.js';
import { num, t } from './i18n.js';
import { fold } from './search.js';

/** How many classes one page of the list shows. */
export const CLASS_PAGE = 50;

/**
 * The classes that match what was typed, the most used first.
 * @param {string[]} classes The names, in project order.
 * @param {Record<string, number>} counts The count of each class (a class without one counts 0).
 * @param {string} query What was typed.
 * @returns {{name: string, count: number|null}[]} The names that have the text in them, the ones that start with it
 *   first; each group by count (largest first), the project order breaks ties. `count` is null while no count is known.
 */
export function rankClasses(classes, counts, query) {
  const q = fold(query);
  const known = Object.keys(counts).length > 0;
  const order = new Map(classes.map((name, i) => [name, i]));
  const items = classes.filter((name) => !q || fold(name).includes(q)).map((name) => ({ name, count: known ? counts[name] || 0 : null }));
  const byUse = (a, b) => ((b.count ?? 0) - (a.count ?? 0)) || ((order.get(a.name) ?? 0) - (order.get(b.name) ?? 0));
  const starts = (x) => (q && fold(x.name).startsWith(q) ? 0 : 1);
  return items.sort((a, b) => starts(a) - starts(b) || byUse(a, b));
}

/**
 * The count of each class of a project, read from the server.
 * @param {number|string} projectId The project.
 * @param {boolean} images Whether to count images (a classification project) or objects.
 * @returns {Promise<Record<string, number>>} The counts (empty when no annotations are loaded or they cannot be read).
 */
export async function readClassCounts(projectId, images) {
  const found = await readClassTotals(projectId);
  return images ? found.images : found.objects;
}

/**
 * Both counts of each class of a project, read from the server in one call.
 * @param {number|string} projectId The project.
 * @returns {Promise<{images: Record<string, number>, objects: Record<string, number>}>} The images and the objects of
 *   each class (both empty when no annotations are loaded or they cannot be read).
 */
export async function readClassTotals(projectId) {
  try {
    const d = await api('GET', `/projects/${projectId}/annotations`);
    return { images: d.images_per_class || {}, objects: d.labels_per_class || {} };
  } catch { return { images: {}, objects: {} }; }
}

/**
 * The class picker.
 * @param {object} o
 * @param {string} o.id Names the parts of the picker.
 * @param {number|string|null} [o.projectId] The project: the classes used last are kept for it, and its counts are read
 *   (without it, no class is remembered and `counts` must say them).
 * @param {string} [o.label] What is picked (default: "Class").
 * @param {() => string[]} o.classes The classes now, in project order.
 * @param {boolean} [o.images] Count images (classification) instead of objects.
 * @param {() => Promise<Record<string, number>>} [o.counts] Reads the counts instead of the project (a screen that
 *   knows them better, for instance the ones of a model).
 * @param {() => Promise<Record<string, number>>} [o.also] Reads a second count of each class (read right after
 *   `counts`), shown beside the first one through `metaText` (images first, objects as secondary information).
 * @param {(count: number, also: number) => string} [o.metaText] The text beside a class when `also` is given.
 * @param {string|null} [o.allText] The choice of no class in particular ("All classes"), first in the list.
 * @param {string} [o.emptyText] What the button says while no class is picked.
 * @param {(name: string|null) => void} o.onPick Called with the class picked (null: the choice of every class).
 * @returns {{node: HTMLElement, setValue: (name: string|null) => void, value: () => string|null, open: () => void, close: () => void}}
 *   The picker, a way to show another class, the class now (null: none or every class), and to open and close it.
 */
export function classPicker(o) {
  let counts = /** @type {Record<string, number>} */ ({});
  let alsoCounts = /** @type {Record<string, number>} */ ({});
  let value = /** @type {string|null} */ (null);
  let reading = /** @type {Promise<void>} */ (Promise.resolve());
  const read = o.counts || (() => readClassCounts(/** @type {number|string} */ (o.projectId), Boolean(o.images)));
  const asItem = (name) => ({ name, count: counts[name] ?? null });
  const picker = itemPicker({
    id: o.id, label: o.label || t('classes.picker_label'), allText: o.allText, emptyText: o.emptyText, hover: true,
    placeholder: t('classes.picker_search'),
    load: async (query, offset) => {
      if (!offset && !query) { reading = Promise.all([read(), o.also ? o.also() : {}]).then(([c, a]) => { counts = c; alsoCounts = a; }); }   // the list was just opened: the counts may have changed
      await reading;
      const found = rankClasses(o.classes(), counts, query);
      return { items: found.slice(offset, offset + CLASS_PAGE), total: found.length };
    },
    text: (item) => item.name,
    key: (item) => item.name,
    meta: (item) => (item.count == null ? '' : o.also && o.metaText ? o.metaText(item.count, alsoCounts[item.name] || 0) : num(item.count)),
    recentKey: o.projectId == null ? undefined : `classes.${o.projectId}`,
    fresh: async (names) => { await reading; const now = new Set(o.classes()); return names.filter((n) => now.has(n)).map(asItem); },
    onPick: (item) => { value = item ? item.name : null; o.onPick(value); },
  });
  return {
    node: picker.node,
    setValue: (name) => { value = name; picker.setValue(name == null ? null : asItem(name)); },
    value: () => value,
    open: picker.open,
    close: picker.close,
  };
}
