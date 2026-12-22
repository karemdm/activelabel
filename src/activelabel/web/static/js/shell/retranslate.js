// @ts-check
/* Changes the language of a page that is already on the screen, without rebuilding it: every text and tooltip that is
 * one of the interface texts of the old language is swapped for the same key in the new one. The page keeps what
 * only the page knows (filters, selection, scroll, open dialogs, running jobs). A text that mixes a name or a number
 * with words is matched through the placeholders of its key ("{n} imagens"); the numbers keep the digits and take the
 * separators of the new language. */

import { redate } from './retranslate_dates.js';

/** The attributes that carry a text the person reads. */
export const TEXT_ATTRIBUTES = ['title', 'aria-label', 'placeholder', 'alt', 'aria-description', 'aria-roledescription'];
/** The elements whose text is never an interface text (code, scripts, what the person types). */
const SKIP = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'CODE', 'PRE', 'SVG', 'NOSCRIPT']);
/** The separators the pages put between two interface texts in one line ("Images · 3 selected"). */
const SEPARATORS = /( · | — | – | \| |: )/;
/** Where one sentence ends and the next starts ("Class a is missing. Only 3 images."): two texts the pages joined. */
const SENTENCES = /(?<=[.!?…])\s+(?=\S)/u;
const PLACEHOLDER = /\{(\w+)\}/g;
/** What a number looks like on the page (digits and the separators of the locales). */
const NUMBER = /^\d[\d.,\u00a0\u202f ]*$/;
/** A mark the pages put around a text (a menu's arrow, an ellipsis...), kept as it is. */
const MARKS = /^([\s▾▸▴▼▲→←›»+×✓]*)(.*?)([\s▾▸▴▼▲→←›»]*)$/su;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A number written in one locale, written again in another with the same digits.
 * @param {string} text The text of the number ("1.234,5").
 * @param {string} from The locale it is written in.
 * @param {string} to The locale to write it in.
 * @returns {string} The new text, or the text as it was when it is not a plain number.
 */
export function renumber(text, from, to) {
  if (!/^\d[\d.,\u00a0\u202f ]*$/.test(text)) return text;
  const decimal = new Intl.NumberFormat(from).format(1.5).charAt(1);
  const dot = text.lastIndexOf(decimal);
  const digits = dot < 0 ? 0 : text.length - dot - 1;
  const whole = (dot < 0 ? text : text.slice(0, dot)).replace(/[.,\u00a0\u202f ]/g, '');
  const value = Number(dot < 0 ? whole : `${whole}.${text.slice(dot + 1)}`);
  if (!Number.isFinite(value)) return text;
  return new Intl.NumberFormat(to, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
}

/**
 * Each piece of a text on its own: the pieces that are interface texts change, the others stay.
 * @param {string[]} pieces The pieces (with the separators between them when `kept`).
 * @param {string} glue What joins the pieces again (nothing when the separators are among them).
 * @param {(text: string) => string|null} single Gives the new text of one piece, or null.
 * @param {boolean} [kept] Whether every second item is a separator, left as it is.
 * @returns {string|null} The new text, or null when no piece changed.
 */
function eachPiece(pieces, glue, single, kept = false) {
  let changed = false;
  const out = pieces.map((piece, i) => {
    if (kept && i % 2) return piece;
    const swapped = single(piece);
    if (swapped != null) changed = true;
    return swapped ?? piece;
  });
  return changed ? out.join(glue) : null;
}

/**
 * The function that gives the text of one language in another.
 * @param {Record<string, string>} from The texts of the language on the page.
 * @param {Record<string, string>} to The texts of the language to show.
 * @param {string} fromLocale The locale of the numbers on the page.
 * @param {string} toLocale The locale of the numbers to show.
 * @returns {(text: string) => string|null} Gives the new text, or null when the text is not an interface text.
 */
export function makeTranslator(from, to, fromLocale, toLocale) {
  /** @type {Map<string, string>} */
  const plain = new Map();
  /** @type {Array<{prefix: string, suffix: string, names: string[], rx: RegExp, key: string, literal: number}>} */
  const templated = [];
  for (const [key, text] of Object.entries(from)) {
    const target = to[key];
    if (target == null || target === text || !text.trim()) continue;
    if (!PLACEHOLDER.test(text)) { PLACEHOLDER.lastIndex = 0; if (!plain.has(text)) plain.set(text, target); continue; }
    PLACEHOLDER.lastIndex = 0;
    const names = [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);
    const parts = text.split(PLACEHOLDER).filter((_, i) => i % 2 === 0);
    const rx = new RegExp(`^${parts.map(escapeRegex).join('(.+?)')}$`, 's');
    templated.push({ prefix: parts[0], suffix: parts[parts.length - 1], names, rx, key, literal: parts.join('').length });
  }
  templated.sort((a, b) => b.literal - a.literal);  // the most specific text first
  /** @type {Map<string, string|null>} */
  const cache = new Map();

  /** Fills the key of the new language with what the old text had in its placeholders. */
  const fillTemplate = (entry, match) => {
    const values = Object.fromEntries(entry.names.map((name, i) => [name, renumber(match[i + 1], fromLocale, toLocale)]));
    return to[entry.key].replace(PLACEHOLDER, (whole, name) => (name in values ? values[name] : whole));
  };
  /* a placeholder never holds two interface texts ("Images · 3 selected" is not "{n} selected"), and the singular
     form is only for the number 1 */
  const fits = (entry, match) => !match.slice(1).some((v) => SEPARATORS.test(v) || SENTENCES.test(v))
    && (!entry.key.endsWith('_one') || entry.names.every((name, i) => name !== 'n' || match[i + 1] === '1'))
    && (entry.prefix || entry.suffix || match.slice(1).every((v) => NUMBER.test(v)));   // "{n} de {total}" is not every name with a "de" (a project's name)
  const whole = (text) => {
    if (plain.has(text)) return plain.get(text) ?? null;
    for (const entry of templated) {
      if (text.length < entry.prefix.length + entry.suffix.length || !text.startsWith(entry.prefix) || !text.endsWith(entry.suffix)) continue;
      const match = entry.rx.exec(text);
      if (match && fits(entry, match)) return fillTemplate(entry, match);
    }
    return null;
  };
  /** A text, or the same text between marks, or a date. */
  const single = (text) => {
    const found = whole(text) ?? redate(text, fromLocale, toLocale);
    if (found != null) return found;
    const m = MARKS.exec(text);
    const core = m && m[2] !== text ? whole(m[2]) : null;
    return core == null || !m ? null : `${m[1]}${core}${m[3]}`;
  };
  return (text) => {
    if (cache.has(text)) return cache.get(text) ?? null;
    let result = single(text);
    if (result == null && SEPARATORS.test(text)) result = eachPiece(text.split(SEPARATORS), '', single, true);   // "Images · 3 selected"
    if (result == null && SENTENCES.test(text)) result = eachPiece(text.split(SENTENCES), ' ', single);   // two sentences joined
    cache.set(text, result);
    return result;
  };
}

/** Swaps the tooltip-like attributes of one element. */
function retranslateAttributes(element, translate) {
  let changed = 0;
  const type = element.getAttribute('type');
  const names = element.tagName === 'INPUT' && (type === 'button' || type === 'submit' || type === 'reset')
    ? [...TEXT_ATTRIBUTES, 'value'] : TEXT_ATTRIBUTES;
  for (const name of names) {
    const value = element.getAttribute(name);
    const next = value ? translate(value) : null;
    if (next != null) { element.setAttribute(name, next); changed += 1; }
  }
  return changed;
}

/**
 * Swaps the texts under a node for the new language.
 * @param {Node} root The part of the page to change (the whole body, normally).
 * @param {(text: string) => string|null} translate From `makeTranslator`.
 * @returns {number} How many texts and tooltips changed.
 */
export function retranslate(root, translate) {
  let changed = 0;
  if (root.nodeType === 3) {
    const raw = root.nodeValue || '';
    const text = raw.trim();
    const next = text ? translate(text) : null;
    if (next == null) return 0;
    root.nodeValue = raw.replace(text, () => next);
    return 1;
  }
  if (root.nodeType === 1) {
    const element = /** @type {Element} */ (root);
    changed += retranslateAttributes(element, translate);   // a field's example text is an interface text, what is typed in it is not
    if (SKIP.has(element.tagName.toUpperCase())) return changed;
  }
  for (const child of Array.from(root.childNodes)) changed += retranslate(child, translate);
  return changed;
}
