// @ts-check
/* Texts and number/date formats in the interface language. setMessages() is called once by main.js before any
 * page starts; the exported LOCALE, I18N, nf and nf1 are live bindings, so importers always read the current
 * values. No module may call t() or read LOCALE when it is first imported (the texts are not set yet). */

/** The interface language (`pt-BR`, `en`...); a live binding, set by `setMessages`. */
export let LOCALE = 'en';
/** The texts of the interface by key; a live binding, set by `setMessages`. */
export let I18N = {};
/** A number in the language, with at most the default decimals. */
export let nf = new Intl.NumberFormat(LOCALE);
/** A number with at most one decimal. */
export let nf1 = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 });
/** A number with exactly one decimal (the sizes of files: 49,0 kB and 132,4 kB in one panel). */
let nf1fixed = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
/** A number with exactly two decimals. */
export let nf2 = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** A number with at most three decimals. */
export let nf3 = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 3 });
/** Three decimals always (0,410 and 0,612 in one column), for the results of the training runs. */
export let nf3fixed = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 3, maximumFractionDigits: 3 });
/** A score or confidence: two decimals, three when the third is not zero (0,50 and 0,502 stay different). */
let nfScore = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 3 });
/** A number with at most four decimals. */
export let nf4 = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 4 });
/** A metric value (mAP, accuracy, F1, loss...): always three decimals, so 0,400 and 0,274 line up wherever it is shown.
 *  @param {number} value The value.
 *  @returns {string} The text, in the decimal sign of the language. */
export const fmtMetric = (value) => nf3fixed.format(value);
/** A number exactly as it is (no rounding, no thousands separator): a learning rate of 0.0001 stays 0.0001 (0,0001 in pt). */
export let nfExact = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 20, useGrouping: false });

/**
 * Sets the texts (as the server writes them in `window.I18N`) and the locale of the formats.
 * @param {Record<string, string>} [messages] The texts by key.
 * @param {string} [locale] The language code, "en" by default.
 */
export function setMessages(messages, locale) {
  I18N = messages || {};
  LOCALE = locale || 'en';
  nf = new Intl.NumberFormat(LOCALE);
  nf1 = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1 });
  nf1fixed = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  nf2 = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  nf3 = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 3 });
  nf3fixed = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  nfScore = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 3 });
  nf4 = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 4 });
  nfExact = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 20, useGrouping: false });
}

/** The troubleshooting guide, the `{help}` of the error texts that end with "Help: {help}" (the server has the same address). */
export const HELP_URL = 'https://github.com/karemdm/activelabel/blob/main/docs/TROUBLESHOOTING.md';

/**
 * Fills the `{name}` placeholders of a text.
 * @param {string} text The text with placeholders.
 * @param {Record<string, *>} [vars] The values by name; a placeholder without a value stays as it is, except
 *   `{help}`, which is the address of the troubleshooting guide.
 * @returns {string} The text.
 */
export const fmt = (text, vars) =>
  String(text).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? vars[k] : k === 'help' ? HELP_URL : m));
/**
 * The text of a key in the interface language (the key itself when it has no text).
 * @param {string} key The key.
 * @param {Record<string, *>} [vars] The values of its placeholders.
 * @returns {string} The text.
 */
export const t = (key, vars) => fmt(key in I18N ? I18N[key] : key, vars);
/**
 * Translation with a fallback text when the key is unknown (server-provided names).
 * @param {string} key The key.
 * @param {string} fallback The text to use when the key is unknown.
 * @param {Record<string, *>} [vars] The values of its placeholders.
 * @returns {string} The text.
 */
export const tr = (key, fallback, vars) => (key in I18N ? fmt(I18N[key], vars) : fallback);
/** Plural: key_one for exactly 1 and key_other for anything else, 0 included ("0 imagens", also in Portuguese,
 *  whose own plural rule would call 0 singular); {n} is the formatted number.
 * @param {string} key The key without the _one/_other suffix.
 * @param {number} n The count.
 * @param {Record<string, *>} [vars] Other values of its placeholders.
 * @returns {string} The text.
 */
export const tn = (key, n, vars) => {
  const suffix = n === 1 ? '_one' : '_other';
  return fmt(I18N[key + suffix] || key + suffix, { n: nf.format(n), ...vars });
};
/**
 * A number in the language (0 for anything that is not a number).
 * @param {*} n The value.
 * @returns {string} The text.
 */
export const num = (n) => nf.format(Number(n) || 0);
/**
 * A score or a confidence threshold in the language, always with two decimals (0,80), three when they matter (0,502).
 * @param {*} n The score, from 0 to 1.
 * @returns {string} The text.
 */
export const scoreNum = (n) => nfScore.format(Number(n) || 0);
/**
 * A range of image numbers: "7" when it is one image, "5–7" otherwise.
 * @param {number} first The first number.
 * @param {number} last The last number.
 * @returns {string} The text.
 */
export const rangeText = (first, last) => (first === last ? num(first) : `${num(first)}–${num(last)}`);
/**
 * A date as people read it (medium style).
 * @param {string} iso The date as the server writes it.
 * @returns {string} The text, or '' when the date cannot be read.
 */
export const fmtDate = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(LOCALE, { dateStyle: 'medium' });
};
/**
 * A date and time as people read them (medium date, short time).
 * @param {string} iso The moment as the server writes it.
 * @returns {string} The text, or '' when it cannot be read.
 */
export const fmtDateTime = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'short' });
};
/**
 * The time of a moment as people read it (short style: "6:26 PM" in English, "18:26" in Portuguese).
 * @param {string} iso The moment as the server writes it.
 * @returns {string} The text, or '' when it cannot be read.
 */
export const fmtTime = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString(LOCALE, { timeStyle: 'short' });
};
/**
 * A moment written in full, with the seconds, for a tooltip ("Tuesday, December 22, 2026 at 6:26:09 PM").
 * @param {string} iso The moment as the server writes it.
 * @returns {string} The text, or '' when it cannot be read.
 */
export const fmtMomentFull = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(LOCALE, { dateStyle: 'full', timeStyle: 'medium' });
};
/**
 * How a training run is named on every screen: `#3` (the same as the run's title).
 * @param {number} n The number of the run.
 * @returns {string} The name.
 */
export const runName = (n) => `#${n}`;
/**
 * The decimal sign of the interface language ("," in Portuguese, "." in English).
 * @returns {string} The sign.
 */
export const decimalSign = () => nfExact.format(1.5).charAt(1);
/** A number the person typed in a field: the decimal comma counts as the decimal point where the language uses it,
 *  and thousands written with the language's grouping sign are read as such (#653: "1.000" is a thousand in
 *  Portuguese, "1,000" in English). A group starts with 1-9, so "0.001" stays a decimal in either language.
 *  Returns NaN for anything that is not a plain number.
 * @param {string} text What was typed.
 * @returns {number} The number, or NaN.
 */
export const parseNumber = (text) => {
  let token = String(text).trim();
  if (!token) return NaN;
  const comma = decimalSign() === ',';
  const grouped = comma ? /^[+-]?[1-9]\d{0,2}(\.\d{3})+(,\d+)?$/ : /^[+-]?[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/;
  if (grouped.test(token)) token = token.replace(comma ? /\./g : /,/g, '');
  return Number(comma && /^[+-]?\d*,\d+(e[+-]?\d+)?$/i.test(token) ? token.replace(',', '.') : token);
};
/** The tokens of a list of numbers ("0,01; 0,001" in Portuguese, "0.01, 0.001" in English). Where the comma is the decimal sign
 *  the items are separated by ";" or by a comma followed by a space, so "0,01, 0,001" is two values; elsewhere by "," or ";".
 *  A list of whole numbers (`integers`) has no decimal sign, so every comma separates: "10,20" is two values in any language.
 * @param {any} text The list as typed (a string).
 * @param {boolean} [integers] The list holds whole numbers only.
 * @returns {string[]} The tokens.
 */
export const splitNumbers = (text, integers = false) =>
  String(text).split(decimalSign() === ',' && !integers ? /;|,\s+/ : /[,;]/).map((s) => s.trim()).filter(Boolean);
/**
 * The separator the interface language writes between the items of a list of numbers.
 * @returns {string} The separator.
 */
export const listSeparator = () => (decimalSign() === ',' ? '; ' : ', ');
/**
 * A size in bytes as B, kB, MB or GB, in powers of 1000 as the units say (one decimal always from kB on, so the
 * sizes of a list line up). The one way every screen writes a size (#3272).
 * @param {number} n The bytes.
 * @returns {string} The text.
 */
export const fmtBytes = (n) => {
  if (n < 1e3) return `${num(n)} B`;
  if (n < 1e6) return `${nf1fixed.format(n / 1e3)} kB`;
  if (n < 1e9) return `${nf1fixed.format(n / 1e6)} MB`;
  return `${nf1fixed.format(n / 1e9)} GB`;
};
/**
 * Lower case in the interface language (for a name inside a sentence).
 * @param {string} text The text.
 * @returns {string} The text in lower case.
 */
export const lower = (text) => String(text).toLocaleLowerCase(LOCALE);
