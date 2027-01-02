// @ts-check
/* The track of a box on a frame of a video (#4362, ported from components/object-tracks.js and the helpers of
 * components/boxes/box-track-panel.js of Continuous Learning): the number that names one object across the frames of
 * its video (`track`, the id of a CVAT track or one given here), and the mark of a box that interpolation filled
 * between two keyframes of its track and that no person has moved, resized, reclassified or confirmed yet
 * (`interpolated`: an annotation of the track that teaches and goes into versions and exports, as in CVAT; a box of
 * a person of the same track on that frame wins, labels/provenance.py). How a box gets or loses its track, loses its
 * mark, and says both in words; which tracks a box can take and which frames of a track are keyframes. */
import { t, tn } from '../../shell/i18n.js';

/**
 * A label of a box, as the editor has it (any other field is kept as it is).
 * @typedef {{label: string, bbox?: number[]|null, track?: number|null, interpolated?: boolean|null}} TrackLabel
 * @typedef {{track: number, label: string, keyframes: number[], filled: number}} TrackSummary
 */

/**
 * Whether a box was filled between keyframes and waits for a person.
 * @param {TrackLabel|null|undefined} label The label.
 * @returns {boolean} True for a filled box.
 */
export const isFilled = (label) => label?.interpolated === true;

/** The first number a track made here takes: above every CVAT id (`CVAT_ID_MAX` + 1 of annotations/tracks.py, #4424;
 * tests/activelabel/annotations/test_tracks.py keeps the two equal, #4461). */
export const LOCAL_TRACK_BASE = 2 ** 31;

/**
 * Whether a track was made here and the push has not given it the id of CVAT yet.
 * @param {number} track The track.
 * @returns {boolean} True for a track that is not pushed yet.
 */
export const isLocalTrack = (track) => track >= LOCAL_TRACK_BASE;

/**
 * The number of a track for a sentence: the CVAT id, or the order of a track not pushed yet ("new 1", #4435).
 * @param {number} track The track.
 * @returns {string} The number.
 */
export const trackNo = (track) => (isLocalTrack(track) ? t('tracks.local', { n: track - LOCAL_TRACK_BASE + 1 }) : String(track));

/**
 * The short name of a track ("ID 3", or "new 1" while it is not pushed), never the local number.
 * @param {number} track The track.
 * @returns {string} The name.
 */
export const trackRef = (track) => (isLocalTrack(track) ? trackNo(track) : t('tracks.mark', { track }));

/**
 * The short mark of the track of a box, for its name on the image and its row ("ID 3").
 * @param {{track?: number|null}} label The label, or a row of the Shapes tab.
 * @returns {string} The mark, or "" without a track.
 */
export const trackMark = (label) => (label.track ? trackRef(label.track) : '');

/**
 * The track of a box in words, for a screen reader and a tooltip ("track 3, filled between keyframes").
 * @param {TrackLabel} label The label.
 * @returns {string} The words, or "" without a track.
 */
export function trackText(label) {
  if (!label.track) return '';
  const name = t('tracks.named', { track: trackNo(label.track) });
  return isFilled(label) ? `${name}, ${t('tracks.filled')}` : name;
}

/**
 * A copy of a label with another track, or without one (a box without a track does not keep the key).
 * @template {TrackLabel} L
 * @param {L} label The label.
 * @param {number|null} track The track (from 1), or null for none.
 * @returns {L} The copy.
 */
export function withTrack(label, track) {
  const { track: _gone, ...rest } = label;
  return /** @type {L} */ (track ? { ...rest, track } : rest);
}

/**
 * A copy of a label without the mark of a filled box: a person confirmed it as it is, so it is a keyframe now.
 * @template {TrackLabel} L
 * @param {L} label The label.
 * @returns {L} The copy.
 */
export function confirmed(label) {
  const { interpolated: _gone, ...rest } = label;
  return /** @type {L} */ (rest);
}

/**
 * The labels of an image with one box confirmed.
 * @template {TrackLabel} L
 * @param {L[]} labels The labels.
 * @param {number} place The place of the box.
 * @returns {L[]} The new list.
 */
export const confirmedAt = (labels, place) => labels.map((label, i) => (i === place ? confirmed(label) : label));

/**
 * The labels of an image with one box given a track, or none.
 * @template {TrackLabel} L
 * @param {L[]} labels The labels.
 * @param {number} place The place of the box.
 * @param {number|null} track The track, or null.
 * @returns {L[]} The new list.
 */
export const trackedAt = (labels, place, track) => labels.map((label, i) => (i === place ? withTrack(label, track) : label));

/**
 * The tracks a box of a frame can take: those of the video and those of the boxes on screen (not saved yet) of the
 * class of the box, without a track another box of this frame holds (a track has one box per frame, #4493). The track
 * the box holds stays in the list.
 * @param {TrackSummary[]} known The tracks of the video, as the server has them.
 * @param {TrackLabel[]} labels The labels on screen.
 * @param {number} place The place of the box.
 * @returns {{track: number, label: string}[]} One per track, in the order of the numbers.
 */
export function trackChoices(known, labels, place) {
  const box = labels[place];
  const byTrack = new Map(known.map((item) => [item.track, item.label]));
  for (const label of labels) if (label.track && !byTrack.has(label.track)) byTrack.set(label.track, label.label);
  const taken = new Set(labels.filter((label, i) => i !== place && label.track).map((label) => label.track));
  return [...byTrack]
    .filter(([track, label]) => track === box?.track || (label === box?.label && !taken.has(track)))
    .sort((a, b) => a[0] - b[0])
    .map(([track, label]) => ({ track, label }));
}

/**
 * The number of a new track: after every track of the project and of the boxes on screen.
 * @param {number} next The next track the server gave.
 * @param {TrackLabel[]} labels The labels on screen.
 * @returns {number} The track.
 */
export const newTrack = (next, labels) => Math.max(next, ...labels.map((label) => (label.track ?? 0) + 1));

/**
 * The frames where a track has a keyframe, with the frame on screen as its boxes are now (a box moved or confirmed
 * here is a keyframe before it is saved; a box filled or gone is not).
 * @param {TrackSummary[]} known The tracks of the video, as the server has them.
 * @param {number|null} track The track, or null.
 * @param {number} frame The frame number on screen.
 * @param {TrackLabel[]} labels The labels on screen.
 * @returns {number[]} The frame numbers, in order.
 */
export function keyframesOn(known, track, frame, labels) {
  if (!track) return [];
  const saved = (known.find((item) => item.track === track)?.keyframes ?? []).filter((n) => n !== frame);
  const here = labels.some((label) => label.track === track && Array.isArray(label.bbox) && !isFilled(label));
  return (here ? [...saved, frame] : saved).sort((a, b) => a - b);
}

/**
 * What a fill did, in one sentence.
 * @param {{filled: number, frames: number, skipped: number}} done The answer of the server.
 * @returns {string} The sentence of the toast.
 */
export function fillReport(done) {
  if (!done.filled) return t('tracks.nothing');
  const parts = [tn('tracks.done', done.filled)];
  if (done.skipped > 0) parts.push(tn('tracks.skipped', done.skipped));
  return parts.join(' ');
}

/**
 * What a follow did, in one sentence or two.
 * @param {{filled: number, skipped: number, lost: boolean}} done The answer of the server.
 * @returns {string} The sentence of the toast.
 */
export function followReport(done) {
  if (!done.filled && !done.skipped) return t(done.lost ? 'tracks.follow_lost_here' : 'tracks.follow_nothing');
  const parts = [tn('tracks.followed', done.filled)];
  if (done.lost) parts.push(t('tracks.follow_lost'));
  if (done.skipped > 0) parts.push(tn('tracks.skipped', done.skipped));
  return parts.join(' ');
}

/**
 * The name of a track in a list ("ID 3 · cat", "new 1 · cat").
 * @param {{track: number, label: string}} item The track.
 * @returns {string} The name.
 */
export const trackOption = (item) => t('tracks.option', { track: trackRef(item.track), name: item.label });
