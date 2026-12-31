// @ts-check
/* Why an image is excluded, in words (#1742): the server keeps a short code with each excluded image ("manual", "suggested",
 * an issue key such as "blurry", "map:<cluster>", "tagged in FiftyOne", "deleted in <tool>", "video_thin"); the card of
 * the Excluded tab and the lightbox say it instead of the code. */
import { t, tr } from '../../shell/i18n.js';

const TOOL_PREFIX = 'deleted in ';
const MAP_PREFIX = 'map:';
/** The codes with a sentence of their own. */
const CODES = { manual: 'reason.manual', suggested: 'reason.suggested', map: 'reason.map_any', 'tagged in FiftyOne': 'reason.fiftyone', video_thin: 'reason.video_thin', unusable: 'reason.unusable', off_topic: 'reason.off_topic' };   // the last two: reasons of Exclude N in Curation (#3977)

/**
 * The sentence for the reason an image was excluded.
 * @param {string|null|undefined} reason The code the server keeps (empty for an image that is not excluded).
 * @returns {string} The sentence in the language of the page; empty when there is no reason; a code it does not know is
 *   shown as it is.
 */
export function exclusionReason(reason) {
  if (!reason) return '';
  if (reason.startsWith(MAP_PREFIX)) return t('reason.map', { name: reason.slice(MAP_PREFIX.length).trim() });
  if (reason.startsWith(TOOL_PREFIX)) return t('reason.tool', { tool: reason.slice(TOOL_PREFIX.length) });
  if (CODES[reason]) return t(CODES[reason]);
  const issue = tr(`issue.${reason}`, '');
  return issue ? t('reason.issue', { issue }) : reason;
}
