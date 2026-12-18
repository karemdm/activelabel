// @ts-check
/* How a length of time is written: as a clock, as a short elapsed time and as an estimate in words. */
import { num, t } from './i18n.js';

/**
 * A running time as a clock: "4:05", or "1:02:09" from an hour on.
 * @param {number} seconds The seconds.
 * @returns {string} The clock.
 */
export function clockText(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60));
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

/**
 * An elapsed time in short units: "42s", "2m 05s", "1h 02m".
 * @param {number} ms The milliseconds.
 * @returns {string} The time.
 */
export function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/**
 * An estimate in words: "1 h 30 min" (rounded to five minutes from ten minutes on, to the minute below).
 * @param {number} seconds The seconds.
 * @returns {string} The estimate.
 */
export function durationText(seconds) {
  const s = Math.max(0, seconds);
  if (s < 60) return t('tr.est_under_minute');
  const minutes = s < 600 ? Math.round(s / 60) : Math.round(s / 300) * 5;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? (m ? t('tr.est_h_min', { h: num(h), m: num(m) }) : t('tr.est_h', { h: num(h) })) : t('tr.est_min', { m: num(m) });
}
