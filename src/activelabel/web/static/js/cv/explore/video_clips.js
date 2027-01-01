// @ts-check
/* Video frames in the Curation step (#628): per video, its clips (runs of similar consecutive frames) with a timeline
 * strip colored by uniqueness, per-video statistics, the restore of the frames an earlier version excluded by
 * thinning; the clips with objects of each class, to review in the gallery or in FiftyOne's video views. The block shows nothing for a project without video frames. */
import { api } from '../../shell/api.js';
import { confirmDialog, once } from '../../shell/dialogs.js';
import { el, fill } from '../../shell/dom.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../../shell/features.js';
import { nf1, nf2, num, parseNumber, t, tn } from '../../shell/i18n.js';
import { dropTab, reserveTab } from '../../shell/newtab.js';
import { toast, toastError } from '../../shell/toast.js';

export const MAX_CELLS = 400;   // cells of a timeline strip: longer videos are shown in buckets of frames
/* saved views of the FiftyOne video dataset (curation/video_fiftyone.py) */
const FRAMES_VIEW = 'video - frames';
export const OBJECTS_VIEW = 'video - clips with objects';

/**
 * The saved FiftyOne view of the clips with objects of one class.
 * @param {string} label The class name.
 * @returns {string} The name of the view.
 */
export const classView = (label) => `video - clips - ${label}`;

/**
 * Splits the frames of a timeline into at most `max` buckets of consecutive frames, one per cell of the strip.
 * A bucket keeps its clip, how many frames are excluded, the mean uniqueness of the scored ones, whether any frame
 * has an issue, and the first and last frame number.
 * @param {Record<string, any>[]} frames The frames of the video, in order.
 * @param {number} [max] The most buckets (cells) to make.
 * @returns {{clip: number, count: number, excluded: number, uniqueness: number|null, issues: boolean, first: number, last: number, image: string}[]} The buckets.
 */
export function buckets(frames, max = MAX_CELLS) {
  const size = Math.max(1, Math.ceil(frames.length / max));
  const out = [];
  for (let i = 0; i < frames.length; i += size) {
    const part = frames.slice(i, i + size);
    const scored = part.filter((f) => f.uniqueness != null);
    out.push({
      clip: part[0].clip,
      count: part.length,
      excluded: part.filter((f) => f.status === 'excluded').length,
      uniqueness: scored.length ? scored.reduce((sum, f) => sum + f.uniqueness, 0) / scored.length : null,
      issues: part.some((f) => (f.issues || []).length > 0),
      first: part[0].frame,
      last: part[part.length - 1].frame,
      image: part[0].id,
    });
  }
  return out;
}

/**
 * The strip is cut where the clip changes: groups the buckets of each clip together.
 * @param {{clip: number, [key: string]: any}[]} cells The buckets, in order.
 * @returns {{clip: number, cells: Record<string, any>[]}[]} One group per run of buckets of the same clip.
 */
export function byClip(cells) {
  const groups = [];
  for (const cell of cells) {
    const last = groups[groups.length - 1];
    if (last && last.clip === cell.clip) last.cells.push(cell); else groups.push({ clip: cell.clip, cells: [cell] });
  }
  return groups;
}

/**
 * Seconds as m:ss (or h:mm:ss); an unknown time is an empty text.
 * @param {number|null|undefined} seconds The time.
 * @returns {string} The text.
 */
export function clock(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/**
 * The frames of a clip as "120 â€“ 480" (one number for a single frame).
 * @param {{first?: number|null, last?: number|null}} clip The clip (or bucket): its first and last frame number.
 * @returns {string} The text, empty when the first frame is unknown.
 */
export function frameRange(clip) {
  if (clip.first == null) return '';
  return clip.first === clip.last || clip.last == null ? String(clip.first) : `${clip.first} – ${clip.last}`;
}

/**
 * The text of a cell's tooltip.
 * @param {Record<string, any>} cell The bucket of the strip (`first`, `last`, `count`, `uniqueness`, `excluded`, `issues`).
 * @returns {string} The tooltip.
 */
export function cellTitle(cell) {
  const parts = [t('vclip.cell_frames', { range: frameRange({ first: cell.first, last: cell.last }), n: num(cell.count) })];
  parts.push(cell.uniqueness == null ? t('vclip.no_score') : t('uniq.value', { value: nf2.format(cell.uniqueness) }));
  if (cell.excluded) parts.push(tn('vclip.cell_excluded', cell.excluded));
  if (cell.issues) parts.push(t('vclip.cell_issues'));
  return parts.join(' · ');
}

/**
 * The text that names a clip with objects in the gallery's filter chip.
 * @param {Record<string, any>} video The video (`name`).
 * @param {Record<string, any>} clip The clip with objects (`label`, `count`, `first`, `last`).
 * @returns {string} The text.
 */
export function objectChip(video, clip) {
  return tn('vclip.chip', clip.count, { label: clip.label, video: video.name, range: frameRange(clip) });
}

/**
 * A number from 0 to 1 typed in the distance field, `null` for an empty field, NaN for anything else.
 * @param {string} text What is typed in the field.
 * @returns {number|null} The distance, null for an empty text, NaN for an invalid one.
 */
export function parseDistance(text) {
  if (!String(text).trim()) return null;
  const value = parseNumber(text);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : NaN;
}

/**
 * What the Curation step gives the block.
 * @typedef {object} VideoClipsPage
 * @property {number} projectId The project.
 * @property {Record<string, any>} [ctx] The context the steps share.
 * @property {(job: {id?: string}) => Promise<void>|void} [jobStarted] Tells the step a job started.
 * @property {() => void} [onChange] Called after frames were excluded or restored.
 * @property {(ids: string[], text: string) => void} openImages Shows frames in the gallery.
 */

/**
 * What the block keeps: the page's fields, its node and what is open.
 * @typedef {object} VideoClipsBlock
 * @property {VideoClipsPage} page What the step gives the block.
 * @property {number} projectId The project.
 * @property {Record<string, any>|undefined} ctx The context the steps share (`openWhenDone`).
 * @property {((job: {id?: string}) => Promise<void>|void)|undefined} jobStarted Tells the step a job started.
 * @property {(() => void)|undefined} onChange Called after frames were excluded or restored.
 * @property {(ids: string[], text: string) => void} openImages Shows frames in the gallery.
 * @property {HTMLElement} node The block's section.
 * @property {Map<string, Record<string, any>>} timelines Video id to its timeline answer, once loaded.
 * @property {Set<string>} opened Videos whose timeline is open.
 * @property {Set<string>} listed Videos whose list of clips with objects is open.
 * @property {number|null} distance The distance that decides what a clip is, or null for the default.
 * @property {string} distanceText What is typed in the distance field.
 * @property {boolean} distanceError Whether that text is not a valid distance.
 * @property {Record<string, any>[]} videos The videos the endpoint lists.
 * @property {string} base The endpoint of the block.
 * @property {(video: Record<string, any>) => HTMLElement} cardFn Draws the card of a video.
 * @property {() => Promise<void>} loadFn Reads the videos and draws the block.
 */

/**
 * The video block. `page` gives {projectId, ctx, jobStarted, onChange, openImages}; `onChange()` is called after frames
 * were excluded or restored, `openImages(ids, text)` shows those frames in the gallery. Returns {node, load}.
 * @param {VideoClipsPage} page What the Curation step gives the block.
 * @returns {{node: HTMLElement, load: () => Promise<void>}} The block's section and the function that reads the videos.
 */
export function videoClipsBlock(page) {
  const block = /** @type {VideoClipsBlock} */ ({
    page, projectId: page.projectId, ctx: page.ctx, jobStarted: page.jobStarted, onChange: page.onChange, openImages: page.openImages,
    node: el('section', { class: 'vclips', 'aria-labelledby': 'h-vclips', hidden: true }),
    timelines: new Map(), // video id -> the timeline answer, once loaded
    opened: new Set(), // videos whose timeline is open (kept when the block is drawn again)
    listed: new Set(), // videos whose list of clips with objects is open (kept the same way)
    distance: null,
    distanceText: '',
    distanceError: false,
    videos: [],
    base: `/projects/${page.projectId}/curation/video`,
    cardFn: (video) => card(block, video),
    loadFn: () => load(block),
  });
  return { node: block.node, load: block.loadFn };
}

/**
 * @param {VideoClipsBlock} block The block.
 * @returns {string} The query string of the distance (empty for the default).
 */
function query(block) {
  return (block.distance == null ? '' : `?distance=${encodeURIComponent(block.distance)}`);
}
/**
 * @param {VideoClipsBlock} block The block.
 * @returns {Promise<void>} Settles when the videos were read and the block drawn.
 */
async function load(block) {
  let data;
  try {
    data = await api('GET', `${block.base}${query(block)}`);
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return;
  }
  block.videos = (data && data.videos) || [];
  block.timelines.clear();
  draw(block);
}
/**
 * Brings back the frames an earlier version excluded by thinning, after a count and a confirmation.
 * @param {VideoClipsBlock} block The block.
 * @param {Record<string, any>} video The video (`id`).
 * @param {number|null} clip The index of the clip to restore, or null for every clip of the video.
 * @returns {Promise<void>} Settles when the restore ended or was refused.
 */
async function restore(block, video, clip) {
  const body = { clip, distance: block.distance };
  try {
    const plan = await api('POST', `${block.base}/${video.id}/restore`, { json: { ...body, apply: false } });
    if (!plan.count) { toast(t('vclip.nothing_to_restore'), 'info', 4000); return; }
    const ok = await confirmDialog({
      title: t('vclip.restore_title'),
      text: tn('vclip.restore_text', plan.count),
      confirmLabel: t('vclip.restore'),
    });
    if (!ok) return;
    const done = await api('POST', `${block.base}/${video.id}/restore`, { json: { ...body, apply: true } });
    toast(tn('vclip.restored_n', done.changed), 'success', 5000);
    if (block.onChange) block.onChange();
    await load(block);
  } catch (err) { toastError(err); }
}
/**
 * Draws the timeline strip of a video (reading it first if needed).
 * @param {VideoClipsBlock} block The block.
 * @param {Record<string, any>} video The video (`id`, `name`).
 * @param {HTMLElement} box Where the strip is drawn.
 * @returns {Promise<void>} Settles when the strip is drawn.
 */
async function showTimeline(block, video, box) {
  if (!block.timelines.has(video.id)) {
    try {
      block.timelines.set(video.id, await api('GET', `${block.base}/${video.id}${query(block)}`));
    } catch (err) { toastError(err); return; }
  }
  const groups = byClip(buckets(block.timelines.get(video.id).frames));
  fill(box, el('div', { class: 'vstrip', role: 'img', 'aria-label': t('vclip.strip_label', { name: video.name }) },
    ...groups.map((g) => el('span', { class: 'vstrip-clip', title: t('vclip.clip_n', { n: g.clip + 1 }) },
      ...g.cells.map((c) => el('span', {
        class: `vcell${c.excluded === c.count ? ' is-excluded' : ''}${c.issues ? ' has-issue' : ''}${c.uniqueness == null ? ' no-score' : ''}`,
        style: c.uniqueness == null ? null : `--u:${Math.max(0, Math.min(1, c.uniqueness))}`,
        title: cellTitle(c),
      }))))),
  el('p', { class: 'hint' }, t('vclip.strip_help')));
}
/**
 * @param {VideoClipsBlock} block The block.
 * @param {Record<string, any>} video The video (`excluded`).
 * @returns {HTMLElement|null} The controls, or null when the video has no excluded frame.
 */
function controls(block, video) {
  if (!video.excluded) return null;
  return el('div', { class: 'vclip-controls' },
    el('button', { type: 'button', class: 'btn', onclick: once(() => restore(block, video, null)) }, t('vclip.restore_all')));
}
/**
 * @param {VideoClipsBlock} block The block.
 * @param {Record<string, any>} video The video.
 * @param {Record<string, any>} clip The clip of the video.
 * @returns {HTMLElement} The row of the clips table.
 */
function clipRow(block, video, clip) {
  return el('tr', null,
    el('td', null, el('img', { class: 'vclip-thumb', src: `/api/projects/${block.projectId}/images/${clip.image}/thumb`, alt: '', loading: 'lazy', width: '64', height: '64' })),
    el('th', { scope: 'row' }, t('vclip.clip_n', { n: clip.index + 1 })),
    el('td', null, frameRange(clip), clip.start != null ? ` · ${clock(clip.start)}` : ''),
    el('td', null, num(clip.active), clip.excluded ? el('span', { class: 'muted' }, ` / ${num(clip.count)}`) : null),
    el('td', null, num(clip.near_duplicates)),
    el('td', null, clip.uniqueness == null ? '—' : nf2.format(clip.uniqueness)),
    el('td', null, el('div', { class: 'vclip-actions' },
      clip.excluded ? el('button', { type: 'button', class: 'btn small', onclick: once(() => restore(block, video, clip.index)) }, t('vclip.restore_clip')) : null)));
}
/**
 * @param {VideoClipsBlock} block The block.
 * @param {string} view The saved FiftyOne view to open.
 * @returns {Promise<void>} Settles when the job was asked for.
 */
async function openVideos(block, view) {
  if (sayFiftyoneMissing()) return;
  const tab = block.ctx ? reserveTab(t('cur.fo_waiting')) : null;
  try {
    const job = await api('POST', `${block.base}/fiftyone`, { json: { view } });
    if (job && job.id && block.ctx) block.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('cur.fo_starting'), 'info', 4000);
    if (block.jobStarted) await block.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
/**
 * @param {VideoClipsBlock} block The block.
 * @param {Record<string, any>} video The video.
 * @param {Record<string, any>} clip The clip with objects of one class.
 * @returns {HTMLElement} The row of the objects table.
 */
function objectRow(block, video, clip) {
  return el('tr', null,
    el('td', null, el('img', { class: 'vclip-thumb', src: `/api/projects/${block.projectId}/images/${clip.image}/thumb`, alt: '', loading: 'lazy', width: '64', height: '64' })),
    el('th', { scope: 'row' }, clip.label),
    el('td', null, frameRange(clip), clip.start != null ? ` · ${clock(clip.start)}` : ''),
    el('td', null, num(clip.count)),
    el('td', null, num(clip.objects), clip.preannotations ? el('span', { class: 'muted' }, ` · ${tn('vclip.pre_n', clip.preannotations)}`) : null),
    el('td', null, el('div', { class: 'vclip-actions' },
      el('button', { type: 'button', class: 'btn small', 'data-act': 'vclip-gallery', onclick: () => block.openImages(clip.ids, objectChip(video, clip)) }, t('vclip.open_gallery')),
      fiftyoneButton(el('button', {
        type: 'button', class: 'btn small', title: t('vclip.fo_class_title', { label: clip.label }), onclick: once(() => openVideos(block, classView(clip.label))),
      }, t('vclip.fo_class'))))));
}
/**
 * @param {VideoClipsBlock} block The block.
 * @param {Record<string, any>} video The video (`id`, `objects`).
 * @returns {HTMLElement} The details with the clips with objects.
 */
function objectsPart(block, video) {
  const objects = video.objects || [];
  return el('details', {
    class: 'vclip-details vclip-objects',
    open: block.listed.has(video.id),
    ontoggle: (e) => { if (e.target.open) block.listed.add(video.id); else block.listed.delete(video.id); },
  },
    el('summary', null, t('vclip.objects_title', { n: num(objects.length) })),
    el('p', { class: 'hint' }, objects.length ? t('vclip.objects_help') : t('vclip.objects_none')),
    objects.length ? el('div', { class: 'table-wrap' },
      el('table', { class: 'vclip-table' },
        el('thead', null, el('tr', null,
          el('th', null, ''), el('th', null, t('vclip.col_class')), el('th', null, t('vclip.col_frames')), el('th', null, t('vclip.col_count')),
          el('th', null, t('vclip.col_objects')), el('th', null, ''))),
        el('tbody', null, ...objects.map((c) => objectRow(block, video, c))))) : null);
}
/**
 * @param {VideoClipsBlock} block The block.
 * @param {Record<string, any>} video The video.
 * @returns {HTMLElement} The card of the video.
 */
function card(block, video) {
  const box = el('div', { class: 'vclip-timeline' });
  const details = el('details', {
    class: 'vclip-details',
    open: block.opened.has(video.id),
    ontoggle: (e) => {
      if (e.target.open) { block.opened.add(video.id); showTimeline(block, video, box); } else block.opened.delete(video.id);
    },
  }, el('summary', null, t('vclip.timeline')), box);
  const basis = t(`vclip.basis.${video.basis}`);
  return el('article', { class: 'vclip-card' },
    el('h3', null, video.name),
    el('p', { class: 'muted vclip-stats' },
      t('vclip.stats', {
        frames: tn('vclip.stat_frames', video.frames), active: tn('vclip.stat_active', video.active),
        excluded: tn('vclip.stat_excluded', video.excluded), clips: tn('vclip.stat_clips', video.clips.length),
        dups: tn('vclip.stat_dups', video.near_duplicates), uniq: video.uniqueness == null ? '—' : nf2.format(video.uniqueness),
      }),
      video.fps ? ` · ${t('vclip.fps', { fps: nf1.format(video.fps) })}` : '', ` · ${basis}`),
    video.basis === 'none' ? el('p', { class: 'sim-note' }, t('vclip.no_signal')) : null,
    controls(block, video),
    details,
    el('div', { class: 'table-wrap' },
      el('table', { class: 'vclip-table' },
        el('thead', null, el('tr', null,
          el('th', null, ''), el('th', null, t('vclip.col_clip')), el('th', null, t('vclip.col_frames')), el('th', null, t('vclip.col_active')),
          el('th', null, t('vclip.col_dups')), el('th', null, t('vclip.col_uniq')), el('th', null, ''))),
        el('tbody', null, ...video.clips.map((c) => clipRow(block, video, c))))),
    objectsPart(block, video));
}
/**
 * @param {VideoClipsBlock} block The block.
 * @param {string} text What goes in the distance field ('' for the default).
 */
function applyDistance(block, text) {
  block.distanceText = text;
  const value = parseDistance(text);
  block.distanceError = Number.isNaN(value);
  if (block.distanceError) { draw(block); return; }
  block.distance = value;
  load(block);
}
/** @param {VideoClipsBlock} block The block. */
function draw(block) {
  block.node.hidden = block.videos.length === 0;
  if (block.node.hidden) { fill(block.node); return; }
  const input = el('input', {
    id: 'vclip-distance', type: 'text', inputmode: 'decimal', autocomplete: 'off', value: block.distanceText,
    placeholder: t('vclip.distance_default'), 'aria-invalid': block.distanceError ? 'true' : null, 'aria-describedby': 'vclip-distance-help',
  });
  fill(block.node,
    el('h2', { id: 'h-vclips' }, t('vclip.title')),
    el('p', { class: 'muted' }, t('vclip.intro')),
    el('div', { class: 'vclip-controls' },
      fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: once(() => openVideos(block, FRAMES_VIEW)) }, t('vclip.fo_frames'))),
      fiftyoneButton(el('button', {
        type: 'button', class: 'btn', disabled: !block.videos.some((v) => (v.objects || []).length), onclick: once(() => openVideos(block, OBJECTS_VIEW)),
      }, t('vclip.fo_clips')))),
    el('form', { class: 'vclip-distance', novalidate: true, onsubmit: (e) => { e.preventDefault(); applyDistance(block, input.value); } },
      el('label', { for: 'vclip-distance' }, t('vclip.distance_label')), input,
      el('button', { type: 'submit', class: 'btn' }, t('vclip.distance_apply'))),
    el('p', { class: block.distanceError ? 'tr-form-error' : 'hint', id: 'vclip-distance-help', role: block.distanceError ? 'alert' : null },
      block.distanceError ? t('vclip.distance_invalid') : t('vclip.distance_help')),
    ...block.videos.map(block.cardFn));
}
