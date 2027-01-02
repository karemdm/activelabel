// @ts-check
/* Times of a video as people write them: a frame number, or a clock ("1:30", "01:02:03"). */

/**
 * A number with at least two digits.
 * @param {number} n The number.
 * @returns {string} The text.
 */
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * A number of seconds as a clock, as formatClock of Continuous Learning writes it: "2:05", or "1:02:05" from one hour
 * on; the seconds started count as the clock of a video player does (59.6 s is "0:59").
 * @param {number|string} sec The seconds (anything that is not a number counts as 0).
 * @returns {string} The clock text.
 */
export const fmtClock = (sec) => {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  return h ? `${h}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}` : `${Math.floor(s / 60)}:${pad2(s % 60)}`;
};

/**
 * The frame a text names: "120" is frame 120; "1:30" or "01:02:03" is the frame at that time.
 * @param {string} text What was typed.
 * @param {number} fps The frames per second of the video.
 * @returns {number|null} The frame, or null when the text is neither.
 */
export function parseFrame(text, fps) {
  const s = String(text).trim();
  if (/^\d+$/.test(s)) return Number(s);
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (!m) return null;
  const sec = Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Math.round(sec * fps);
}
