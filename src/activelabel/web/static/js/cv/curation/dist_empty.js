// @ts-check
/* The Distribution tab of the Curation step: the distribution of the annotations, or, while there is none to
 * show, a state that says what is missing instead of a blank panel (#1378). */
import { distributionsBlock } from '../datasets/distributions.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { emptyState } from '../../shell/widgets.js';

/**
 * The content of the Distribution tab.
 * @param {object|null} data The answer of the distributions endpoint (null when it failed).
 * @param {() => void} onAnnotate What the button does: opens the Annotations step.
 * @param {(name: string) => string} [colourOf] The colour of a class, the same as on the other screens.
 * @returns {HTMLElement} The distribution block, or the empty state naming what it needs: annotated images.
 */
export function distributionPanel(data, onAnnotate, colourOf) {
  return distributionsBlock(data, colourOf) || emptyState('chart',
    { text: t(data && data.images ? 'dist.empty_no_annotations' : 'dist.empty_no_images'), compact: true },
    el('button', { type: 'button', class: 'btn', 'data-act': 'dist-annotate', onclick: onAnnotate }, t('step.annotations')));
}
