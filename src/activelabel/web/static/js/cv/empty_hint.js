// @ts-check
/* The line above the grid of the Curation step while nothing is selected (#1334): it says what to do (pick a cluster
 * on the map or draw a group) and links each check that found something to the images it found. */
import { issueTiles } from './curation_tiles.js';
import { el, redraw } from '../shell/dom.js';
import { num, t } from '../shell/i18n.js';

/**
 * The checks that found something and can filter the grid.
 * @param {object|null} summary The curation summary (see {@link issueTiles}).
 * @returns {{key: string, issue: string, exact: boolean, count: number}[]} One per check with a count above zero.
 */
export function findingLinks(summary) {
  return issueTiles(summary)
    .filter((x) => x.issue && x.count > 0)
    .map((x) => ({ key: x.key, issue: /** @type {string} */ (x.issue), exact: x.key === 'exact_duplicates', count: x.count }));
}

/**
 * The line.
 * @param {{onPick: (issue: string, exact: boolean) => void}} o What a link does: shows the images of the check.
 * @returns {{node: HTMLElement, draw: (summary: object|null, selected: number) => void}} The line, hidden while
 *   something is selected; `draw` shows it again with the checks of the summary.
 */
export function emptyHint(o) {
  const node = el('p', { class: 'muted sel-hint', hidden: true });
  return {
    node,
    draw: (summary, selected) => {
      node.hidden = selected > 0;
      if (node.hidden) return;
      const links = findingLinks(summary);
      redraw(node, t('sel.hint'),
        ...(links.length ? [' ', t('sel.hint_checks'), ...links.flatMap((x) => [' ',
          el('button', { type: 'button', class: 'sel-hint-link', 'data-check': x.key, onclick: () => o.onPick(x.issue, x.exact) }, `${t(`cur.tile.${x.key}`)} (${num(x.count)})`)])] : []));
    },
  };
}
