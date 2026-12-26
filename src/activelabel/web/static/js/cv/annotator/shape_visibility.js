// @ts-check
/* The shapes hidden one by one from the Shapes tab, as in Continuous Learning (components/shapes/shape-list.js): the
 * eye of a row hides or shows its shape, and the eye pressed with Shift shows only the class of that row (pressed
 * again: every class). A hidden shape is neither drawn nor selectable: a style sheet written through the CSSOM (the page
 * allows no inline <style>) takes its nodes of the labels layer of the canvas away, and the editors find a shape from the node under the pointer, so a node not shown cannot be picked.
 * H (view_keys.js) still hides every shape at once. The choice is forgotten on another image and whenever a shape is
 * added or removed, since the places of the labels then change. */
import { el } from '../../shell/dom.js';

/**
 * A style sheet the page applies and the code can rewrite: an adopted sheet (allowed by the policy of the page, which
 * refuses inline styles), or a <style> in `host` where adopted sheets are not known (the tests).
 * @param {HTMLElement} host Where the fallback <style> goes.
 * @returns {(text: string) => void} Writes the sheet.
 */
function rewritableSheet(host) {
  const doc = host.ownerDocument;
  if (typeof CSSStyleSheet === 'function' && Array.isArray(doc.adoptedStyleSheets)) {
    const sheet = new CSSStyleSheet();
    doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
    return (text) => sheet.replaceSync(text);
  }
  const style = el('style', { 'data-shapes-hidden': '' });
  host.append(style);
  return (text) => { style.textContent = text; };
}

/**
 * The style that takes the hidden shapes away from the canvas.
 * @param {Set<number>} places The places of the hidden labels.
 * @returns {string} The rule, or an empty string when nothing is hidden.
 */
export function hiddenRule(places) {
  if (!places.size) return '';
  const selectors = [...places].sort((x, y) => x - y).map((place) => `.canvas [data-layer="labels"] [data-place="${place}"]`);
  return `${selectors.join(',\n')} { display: none; }`;
}

/**
 * The places hidden now: those hidden one by one, and with a class shown alone every row of another class.
 * @param {Array<{place: number, name: string}>} rows The rows of the Shapes tab.
 * @param {Set<number>} hidden The places hidden one by one.
 * @param {string|null} alone The class shown alone, or null.
 * @returns {Set<number>} The places hidden.
 */
export function hiddenPlaces(rows, hidden, alone) {
  const out = new Set([...hidden].filter((place) => rows.some((row) => row.place === place)));
  if (alone !== null) for (const row of rows) if (row.name !== alone) out.add(row.place);
  return out;
}

/**
 * Writes the rule of the state in its style.
 * @param {any} s The state.
 */
function paint(s) {
  s.write(hiddenRule(hiddenPlaces(s.rows, s.hidden, s.alone)));
}

/**
 * Makes the hidden shapes of an annotator.
 * @param {HTMLElement} host An element of the page that stays while the annotator is open (it holds the fallback style).
 * @returns {{sync: (key: string, rows: Array<{place: number, name: string}>) => void, places: () => Set<number>,
 *   isHidden: (place: number) => boolean, eye: (place: number, alone: boolean) => void, show: (place: number) => void,
 *   alone: () => string|null}} `sync` takes the rows of the image (another key forgets the choice), `places` and
 *   `isHidden` tell what is hidden, `eye` is the eye of a row pressed (with Shift: `alone`), `show` shows a shape again
 *   and `alone` is the class shown alone.
 */
export function createShapeVisibility(host) {
  const s = { write: rewritableSheet(host), rows: /** @type {Array<{place: number, name: string}>} */ ([]),
    hidden: /** @type {Set<number>} */ (new Set()), alone: /** @type {string|null} */ (null), key: '' };
  const places = () => hiddenPlaces(s.rows, s.hidden, s.alone);
  return {
    sync(key, rows) {
      if (key !== s.key) Object.assign(s, { key, hidden: new Set(), alone: null });
      s.rows = rows;
      paint(s);
    },
    places,
    isHidden: (place) => places().has(place),
    eye(place, alone) {
      const row = s.rows.find((r) => r.place === place);
      if (!row) return;
      if (alone) Object.assign(s, { alone: s.alone === row.name ? null : row.name, hidden: new Set() });
      else if (s.hidden.has(place)) s.hidden.delete(place);
      else if (places().has(place)) s.alone = null;   // hidden by a class shown alone: every class comes back
      else s.hidden.add(place);
      paint(s);
    },
    show(place) {
      s.hidden.delete(place);
      if (s.alone !== null && s.rows.find((r) => r.place === place)?.name !== s.alone) s.alone = null;
      paint(s);
    },
    alone: () => s.alone,
  };
}
