// @ts-check
/* The "Skip to content" link moves the focus to the main part of the page without touching the address: its
 * own href (#main) would replace the step and tab of "#curation/labelcheck", and Back would not return to them (#2062). */

/**
 * Makes the skip links of the page focus their target and leave the address as it is.
 * @param {Document} [doc] The page (the current one by default).
 * @returns {void}
 */
export function initSkipLink(doc = document) {
  for (const link of doc.querySelectorAll('a.skip-link')) {
    link.addEventListener('click', (event) => {
      const id = (link.getAttribute('href') || '').slice(1);
      const target = id ? doc.getElementById(id) : null;
      if (!target) return;
      event.preventDefault();
      target.focus();
    });
  }
}
