// @ts-check
/* The one way the tabs of Explore say that they need the similarity map (#3537): Search, Similar and Uniqueness show the
 * same note (an info icon, what the tab needs the map for) and the same button, "Compute map". The Map tab itself has
 * the large empty state, because the map is made there. */
import { el, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/**
 * The note of a tab that has no map to work with.
 * @param {string} text Why the tab needs the map.
 * @param {((button: HTMLButtonElement) => void)|null|undefined} onCompute Computes the map (given the button that was
 *   pressed); with none, the note has no button.
 * @param {Record<string, string>} [attrs] More attributes of the note (an id, a data-act).
 * @returns {HTMLElement} The note.
 */
export function mapNeededNote(text, onCompute, attrs = {}) {
  return el('div', { class: 'sim-note', ...attrs }, icon('info'), el('span', { class: 'sim-note-text' }, text),
    onCompute ? el('button', { type: 'button', class: 'btn small', 'data-act': 'compute-map', onclick: (e) => onCompute(/** @type {HTMLButtonElement} */ (e.currentTarget)) }, t('sim.compute')) : null);
}
