// @ts-check
/* Dates and times as the interface writes them ("22 dez 2026", "Dec 22, 2026, 10:30 AM"), written again in another
 * locale. The page only has the text, so the day, month name, year and time are read back from it. */

/**
 * The short names of the months of a locale, lower case and without the dot, by month number (0-11).
 * @param {string} locale The locale.
 * @returns {string[]} The twelve names.
 */
function monthNames(locale) {
  const format = new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' });
  return Array.from({ length: 12 }, (_, m) => format.format(new Date(Date.UTC(2020, m, 15))).replace(/\./g, '').toLowerCase());
}

/**
 * A time on its own (", 6:26 PM" or "18:26", with the comma a table puts before it) written in another locale.
 * @param {string} text The text of a time cell.
 * @param {string} to The locale to write it in.
 * @returns {string|null} The new text, or null when the text is not a time.
 */
function retime(text, to) {
  const m = /^(,\s*)?(\d{1,2}):(\d{2})(?:\s?([AP]M))?$/i.exec(text.trim());
  if (!m) return null;
  let hours = Number(m[2]);
  if (m[4]) hours = (hours % 12) + (m[4].toUpperCase() === 'PM' ? 12 : 0);
  if (hours > 23 || Number(m[3]) > 59) return null;
  return `${m[1] || ''}${new Intl.DateTimeFormat(to, { timeStyle: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(2020, 0, 1, hours, Number(m[3]))))}`;
}

/**
 * A date (and its time, when it has one) written in one locale, written again in another.
 * @param {string} text The text as `fmtDate` or `fmtDateTime` wrote it.
 * @param {string} from The locale it is written in.
 * @param {string} to The locale to write it in.
 * @returns {string|null} The new text, or null when the text is not a date of that locale.
 */
export function redate(text, from, to) {
  const alone = retime(text, to);
  if (alone != null) return alone;
  const clock = /(\d{1,2}):(\d{2})(?:\s?([AP]M))?/i.exec(text);
  const dayPart = clock ? text.replace(clock[0], '') : text;
  const year = /\b(\d{4})\b/.exec(dayPart);
  const day = /\b(\d{1,2})\b/.exec(dayPart.replace(String(year && year[1]), ''));
  const names = monthNames(from);
  const month = (dayPart.match(/\p{L}+/gu) || []).map((w) => names.indexOf(w.toLowerCase())).find((m) => m >= 0);
  if (!year || !day || month === undefined || /[^\p{L}\p{N}\s.,]/u.test(dayPart.replace(/[\u00a0\u202f]/g, ' '))) return null;
  /* the same words and numbers in any order: the day comes before or after the month by region */
  const plain = (value) => (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w !== 'de').sort().join(' ');
  const rebuilt = new Intl.DateTimeFormat(from, { dateStyle: 'medium', timeZone: 'UTC' })
    .format(new Date(Date.UTC(Number(year[1]), month, Number(day[1]))));
  if (plain(rebuilt) !== plain(dayPart)) return null;
  let hours = clock ? Number(clock[1]) : 0;
  if (clock && clock[3]) hours = (hours % 12) + (clock[3].toUpperCase() === 'PM' ? 12 : 0);
  const moment = new Date(Date.UTC(Number(year[1]), month, Number(day[1]), hours, clock ? Number(clock[2]) : 0));
  const options = /** @type {Intl.DateTimeFormatOptions} */ ({ dateStyle: 'medium', timeZone: 'UTC', ...(clock ? { timeStyle: 'short' } : {}) });
  return new Intl.DateTimeFormat(to, options).format(moment);
}
