// @ts-check
/* Dates and times as the interface writes them ("22 dez 2026", "Dec 22, 2026, 10:30 AM"), written again in another
 * locale. The page only has the text, so the day, month name, year and time are read back from it. */

/** The short names of the months of a locale, lower case and without the dot, by month number (0-11). */
function monthNames(locale) {
  const format = new Intl.DateTimeFormat(locale, { month: 'short', timeZone: 'UTC' });
  return Array.from({ length: 12 }, (_, m) => format.format(new Date(Date.UTC(2020, m, 15))).replace(/\./g, '').toLowerCase());
}

/** The order of the day and the month in a locale's numeric dates: `['day', 'month']` for 22/12, the reverse for 12/22. */
function numericOrder(locale) {
  return new Intl.DateTimeFormat(locale, { day: '2-digit', month: '2-digit' }).formatToParts(new Date(Date.UTC(2020, 11, 22)))
    .filter((p) => p.type === 'day' || p.type === 'month').map((p) => p.type);
}

/**
 * A table's date ("22/12 10:34", with the year when it is not this one) written in another locale. The time must be
 * there: "3/4" alone may be a fraction.
 * @param {string} text The text of a date cell.
 * @param {string} from The locale it is written in.
 * @param {string} to The locale to write it in.
 * @returns {string|null} The new text, or null when the text is not such a date.
 */
function redateNumeric(text, from, to) {
  const m = /^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{4}))? (\d{2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const [first, second] = numericOrder(from)[0] === 'day' ? [m[1], m[2]] : [m[2], m[1]];
  const day = Number(first);
  const month = Number(second);
  if (day < 1 || day > 31 || month < 1 || month > 12) return null;
  const moment = new Date(Date.UTC(m[3] ? Number(m[3]) : 2020, month - 1, day, Number(m[4]), Number(m[5])));
  const date = new Intl.DateTimeFormat(to, { day: '2-digit', month: '2-digit', ...(m[3] ? { year: 'numeric' } : {}), timeZone: 'UTC' }).format(moment);
  const time = new Intl.DateTimeFormat(to, { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }).format(moment);
  return `${date} ${time}`;
}

/**
 * A date (and its time, when it has one) written in one locale, written again in another.
 * @param {string} text The text as `fmtDate` or `fmtDateTime` wrote it.
 * @param {string} from The locale it is written in.
 * @param {string} to The locale to write it in.
 * @returns {string|null} The new text, or null when the text is not a date of that locale.
 */
export function redate(text, from, to) {
  const numeric = redateNumeric(text, from, to);
  if (numeric != null) return numeric;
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
