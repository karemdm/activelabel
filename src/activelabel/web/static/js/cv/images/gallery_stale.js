// @ts-check
/* The values of a gallery filter that no longer exist (#4532): the part of a dataset version that was deleted and the
 * classes removed from the project leave the filter of an address or of a saved filter, with a short notice, instead
 * of an empty gallery or an error (as the Continuous Learning leaves out the classes of a view that no longer exist,
 * components/data/data-views.js `pageFilter`). A renamed tag follows the filter. */
import { toast } from '../../shell/toast.js';
import { t } from '../../shell/i18n.js';
import { splitParts } from './gallery_filters.js';

/** How long the notice stays, in milliseconds. */
const NOTICE_MS = 8000;

/**
 * Whether a part of a dataset version still exists among the versions of the project.
 * @param {{n: number, part?: string|null, fold?: number|null}|null} split The part (`splitOf` of gallery_address.js).
 * @param {{version: number, sizes?: *}[]} versions The versions of the project.
 * @returns {boolean} True when the version is there and has that part (or no part is asked).
 */
export function splitExists(split, versions) {
  if (!split) return true;
  const version = versions.find((v) => v.version === split.n);
  if (!version) return false;
  if (split.fold == null && (!split.part || split.part === 'none')) return true;   // every version has images outside it (#4600)
  return splitParts(version).some((p) => (split.fold != null ? p.pick.fold === split.fold : p.pick.part === split.part));
}

/**
 * The classes of a filter that the project still has.
 * @param {string[]} classes The classes of the filter.
 * @param {string[]} known The classes of the project.
 * @returns {{kept: string[], dropped: string[]}} The classes kept and those that no longer exist.
 */
export function knownClasses(classes, known) {
  const names = new Set(known);
  return { kept: classes.filter((c) => names.has(c)), dropped: classes.filter((c) => !names.has(c)) };
}

/**
 * Says which values left the filter because they no longer exist.
 * @param {string[]} dropped What left: class names, or the name of a part of a version.
 */
export function sayDropped(dropped) {
  if (dropped.length) toast(t('gal.filter_gone', { names: dropped.join(', ') }), 'info', NOTICE_MS);
}

/**
 * The tags of a filter after a tag was renamed: the old name gives way to the new one (joined when both were there).
 * @param {string[]} tags The tags of the filter.
 * @param {string} from The old name.
 * @param {string} to The new name.
 * @returns {string[]|null} The new tags, or null when the filter did not use the old name.
 */
export function renamedTags(tags, from, to) {
  if (!tags.includes(from)) return null;
  return [...new Set(tags.map((tag) => (tag === from ? to : tag)))];
}
