// @ts-check
/* Video frames in the Curation step (#628): per video, its clips (runs of similar consecutive frames) with a timeline
 * strip coloured by uniqueness, per-video statistics, the restore of the frames an earlier version excluded by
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
export const FRAMES_VIEW = 'video - frames';
export const OBJECTS_VIEW = 'video - clips with objects';

/** The saved FiftyOne view of the clips with objects of one class. */
export const classView = (label) => `video - clips - ${label}`;

/** Splits the frames of a timeline into at most `max` buckets of consecutive frames, one per cell of the strip.
 *  A bucket keeps its clip, how many frames are excluded, the mean uniqueness of the scored ones, whether any frame
 *  has an issue, and the first and last frame number. */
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

/** The strip is cut where the clip changes: groups the buckets of each clip together. */
export function byClip(cells) {
  const groups = [];
  for (const cell of cells) {
    const last = groups[groups.length - 1];
    if (last && last.clip === cell.clip) last.cells.push(cell); else groups.push({ clip: cell.clip, cells: [cell] });
  }
  return groups;
}

/** Seconds as m:ss (or h:mm:ss); an unknown time is an empty text. */
export function clock(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** The frames of a clip as "120 – 480" (one number for a single frame). */
export function frameRange(clip) {
  if (clip.first == null) return '';
  return clip.first === clip.last || clip.last == null ? String(clip.first) : `${clip.first} – ${clip.last}`;
}

/** The text of a cell's tooltip. */
export function cellTitle(cell) {
  const parts = [t('vclip.cell_frames', { range: frameRange({ first: cell.first, last: cell.last }), n: num(cell.count) })];
  parts.push(cell.uniqueness == null ? t('vclip.no_score') : t('uniq.value', { value: nf2.format(cell.uniqueness) }));
  if (cell.excluded) parts.push(t('vclip.cell_excluded', { n: num(cell.excluded) }));
  if (cell.issues) parts.push(t('vclip.cell_issues'));
  return parts.join(' · ');
}

/** The text that names a clip with objects in the gallery's filter chip. */
export function objectChip(video, clip) {
  return tn('vclip.chip', clip.count, { label: clip.label, video: video.name, range: frameRange(clip) });
}

/** A number from 0 to 1 typed in the distance field, `null` for an empty field, NaN for anything else. */
export function parseDistance(text) {
  if (!String(text).trim()) return null;
  const value = parseNumber(text);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : NaN;
}

/** The video block. `page` gives {projectId, ctx, jobStarted, onChange, openImages}; `onChange()` is called after frames
 *  were excluded or restored, `openImages(ids, text)` shows those frames in the gallery. Returns {node, load}. */
export function videoClipsBlock(page) {
  const fm = { page };
  fm.cardFn = (video) => card(fm, video);
  fm.loadFn = () => load(fm);

  videoClipsBlockStage1(fm);
  return { node: fm.node, load: fm.loadFn };
}

function videoClipsBlockStage1(fm) {
  fm.projectId = fm.page.projectId;
  fm.ctx = fm.page.ctx;
  fm.jobStarted = fm.page.jobStarted;
  fm.onChange = fm.page.onChange;
  fm.openImages = fm.page.openImages;
  fm.node = el('section', { class: 'vclips', 'aria-labelledby': 'h-vclips', hidden: true });
  fm.timelines = new Map(); // video id -> the timeline answer, once loaded
  fm.opened = new Set(); // videos whose timeline is open (kept when the block is drawn again)
  fm.listed = new Set(); // videos whose list of clips with objects is open (kept the same way)
  fm.distance = null;
  fm.distanceText = '';
  fm.distanceError = false;
  fm.videos = [];
  fm.base = `/projects/${fm.projectId}/curation/video`;
}

function query(fm) {
  return (fm.distance == null ? '' : `?distance=${encodeURIComponent(fm.distance)}`);
}
async function load(fm) {
  let data;
  try {
    data = await api('GET', `${fm.base}${query(fm)}`);
  } catch (err) {
    if (err.status !== 404) toastError(err);
    return;
  }
  fm.videos = (data && data.videos) || [];
  fm.timelines.clear();
  draw(fm);
}
/** Brings back the frames an earlier version excluded by thinning, after a count and a confirmation. */
async function restore(fm, video, clip) {
  const body = { clip, distance: fm.distance };
  try {
    const plan = await api('POST', `${fm.base}/${video.id}/restore`, { json: { ...body, apply: false } });
    if (!plan.count) { toast(t('vclip.nothing_to_restore'), 'info', 4000); return; }
    const ok = await confirmDialog({
      title: t('vclip.restore_title'),
      text: tn('vclip.restore_text', plan.count),
      confirmLabel: t('vclip.restore'),
    });
    if (!ok) return;
    const done = await api('POST', `${fm.base}/${video.id}/restore`, { json: { ...body, apply: true } });
    toast(tn('vclip.restored_n', done.changed), 'success', 5000);
    if (fm.onChange) fm.onChange();
    await load(fm);
  } catch (err) { toastError(err); }
}
async function showTimeline(fm, video, box) {
  if (!fm.timelines.has(video.id)) {
    try {
      fm.timelines.set(video.id, await api('GET', `${fm.base}/${video.id}${query(fm)}`));
    } catch (err) { toastError(err); return; }
  }
  const groups = byClip(buckets(fm.timelines.get(video.id).frames));
  fill(box, el('div', { class: 'vstrip', role: 'img', 'aria-label': t('vclip.strip_label', { name: video.name }) },
    ...groups.map((g) => el('span', { class: 'vstrip-clip', title: t('vclip.clip_n', { n: g.clip + 1 }) },
      ...g.cells.map((c) => el('span', {
        class: `vcell${c.excluded === c.count ? ' is-excluded' : ''}${c.issues ? ' has-issue' : ''}${c.uniqueness == null ? ' no-score' : ''}`,
        style: c.uniqueness == null ? null : `--u:${Math.max(0, Math.min(1, c.uniqueness))}`,
        title: cellTitle(c),
      }))))),
  el('p', { class: 'hint' }, t('vclip.strip_help')));
}
function controls(fm, video) {
  if (!video.excluded) return null;
  return el('div', { class: 'vclip-controls' },
    el('button', { type: 'button', class: 'btn', onclick: once(() => restore(fm, video, null)) }, t('vclip.restore_all')));
}
function clipRow(fm, video, clip) {
  return el('tr', null,
    el('td', null, el('img', { class: 'vclip-thumb', src: `/api/projects/${fm.projectId}/images/${clip.image}/thumb`, alt: '', loading: 'lazy', width: '64', height: '64' })),
    el('th', { scope: 'row' }, t('vclip.clip_n', { n: clip.index + 1 })),
    el('td', null, frameRange(clip), clip.start != null ? ` · ${clock(clip.start)}` : ''),
    el('td', null, num(clip.active), clip.excluded ? el('span', { class: 'muted' }, ` / ${num(clip.count)}`) : null),
    el('td', null, num(clip.near_duplicates)),
    el('td', null, clip.uniqueness == null ? '—' : nf2.format(clip.uniqueness)),
    el('td', null, el('div', { class: 'vclip-actions' },
      clip.excluded ? el('button', { type: 'button', class: 'btn small', onclick: once(() => restore(fm, video, clip.index)) }, t('vclip.restore_clip')) : null)));
}
async function openVideos(fm, view) {
  if (sayFiftyoneMissing()) return;
  const tab = fm.ctx ? reserveTab(t('cur.fo_waiting')) : null;
  try {
    const job = await api('POST', `${fm.base}/fiftyone`, { json: { view } });
    if (job && job.id && fm.ctx) fm.ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
    toast(t('cur.fo_starting'), 'info', 4000);
    if (fm.jobStarted) await fm.jobStarted(job);
  } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
}
function objectRow(fm, video, clip) {
  return el('tr', null,
    el('td', null, el('img', { class: 'vclip-thumb', src: `/api/projects/${fm.projectId}/images/${clip.image}/thumb`, alt: '', loading: 'lazy', width: '64', height: '64' })),
    el('th', { scope: 'row' }, clip.label),
    el('td', null, frameRange(clip), clip.start != null ? ` · ${clock(clip.start)}` : ''),
    el('td', null, num(clip.count)),
    el('td', null, num(clip.objects), clip.preannotations ? el('span', { class: 'muted' }, ` · ${tn('vclip.pre_n', clip.preannotations)}`) : null),
    el('td', null, el('div', { class: 'vclip-actions' },
      el('button', { type: 'button', class: 'btn small', 'data-act': 'vclip-gallery', onclick: () => fm.openImages(clip.ids, objectChip(video, clip)) }, t('vclip.open_gallery')),
      fiftyoneButton(el('button', {
        type: 'button', class: 'btn small', title: t('vclip.fo_class_title', { label: clip.label }), onclick: once(() => openVideos(fm, classView(clip.label))),
      }, t('vclip.fo_class'))))));
}
function objectsPart(fm, video) {
  const objects = video.objects || [];
  return el('details', {
    class: 'vclip-details vclip-objects',
    open: fm.listed.has(video.id),
    ontoggle: (e) => { if (e.target.open) fm.listed.add(video.id); else fm.listed.delete(video.id); },
  },
    el('summary', null, t('vclip.objects_title', { n: num(objects.length) })),
    el('p', { class: 'hint' }, objects.length ? t('vclip.objects_help') : t('vclip.objects_none')),
    objects.length ? el('div', { class: 'table-wrap' },
      el('table', { class: 'vclip-table' },
        el('thead', null, el('tr', null,
          el('th', null, ''), el('th', null, t('vclip.col_class')), el('th', null, t('vclip.col_frames')), el('th', null, t('vclip.col_count')),
          el('th', null, t('vclip.col_objects')), el('th', null, ''))),
        el('tbody', null, ...objects.map((c) => objectRow(fm, video, c))))) : null);
}
function card(fm, video) {
  const box = el('div', { class: 'vclip-timeline' });
  const details = el('details', {
    class: 'vclip-details',
    open: fm.opened.has(video.id),
    ontoggle: (e) => {
      if (e.target.open) { fm.opened.add(video.id); showTimeline(fm, video, box); } else fm.opened.delete(video.id);
    },
  }, el('summary', null, t('vclip.timeline')), box);
  const basis = t(`vclip.basis.${video.basis}`);
  return el('article', { class: 'vclip-card' },
    el('h4', null, video.name),
    el('p', { class: 'muted vclip-stats' },
      t('vclip.stats', {
        frames: num(video.frames), active: num(video.active), excluded: num(video.excluded), clips: num(video.clips.length),
        dups: num(video.near_duplicates), uniq: video.uniqueness == null ? '—' : nf2.format(video.uniqueness),
      }),
      video.fps ? ` · ${t('vclip.fps', { fps: nf1.format(video.fps) })}` : '', ` · ${basis}`),
    video.basis === 'none' ? el('p', { class: 'sim-note' }, t('vclip.no_signal')) : null,
    controls(fm, video),
    details,
    el('div', { class: 'table-wrap' },
      el('table', { class: 'vclip-table' },
        el('thead', null, el('tr', null,
          el('th', null, ''), el('th', null, t('vclip.col_clip')), el('th', null, t('vclip.col_frames')), el('th', null, t('vclip.col_active')),
          el('th', null, t('vclip.col_dups')), el('th', null, t('vclip.col_uniq')), el('th', null, ''))),
        el('tbody', null, ...video.clips.map((c) => clipRow(fm, video, c))))),
    objectsPart(fm, video));
}
function applyDistance(fm, text) {
  fm.distanceText = text;
  const value = parseDistance(text);
  fm.distanceError = Number.isNaN(value);
  if (fm.distanceError) { draw(fm); return; }
  fm.distance = value;
  load(fm);
}
function draw(fm) {
  fm.node.hidden = fm.videos.length === 0;
  if (fm.node.hidden) { fill(fm.node); return; }
  const input = el('input', {
    id: 'vclip-distance', type: 'text', inputmode: 'decimal', autocomplete: 'off', value: fm.distanceText,
    placeholder: t('vclip.distance_default'), 'aria-invalid': fm.distanceError ? 'true' : null, 'aria-describedby': 'vclip-distance-help',
  });
  fill(fm.node,
    el('h3', { id: 'h-vclips' }, t('vclip.title')),
    el('p', { class: 'muted' }, t('vclip.intro')),
    el('div', { class: 'vclip-controls' },
      fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: once(() => openVideos(fm, FRAMES_VIEW)) }, t('vclip.fo_frames'))),
      fiftyoneButton(el('button', {
        type: 'button', class: 'btn', disabled: !fm.videos.some((v) => (v.objects || []).length), onclick: once(() => openVideos(fm, OBJECTS_VIEW)),
      }, t('vclip.fo_clips')))),
    el('form', { class: 'vclip-distance', novalidate: true, onsubmit: (e) => { e.preventDefault(); applyDistance(fm, input.value); } },
      el('label', { for: 'vclip-distance' }, t('vclip.distance_label')), input,
      el('button', { type: 'submit', class: 'btn' }, t('vclip.distance_apply'))),
    el('p', { class: fm.distanceError ? 'tr-form-error' : 'hint', id: 'vclip-distance-help', role: fm.distanceError ? 'alert' : null },
      fm.distanceError ? t('vclip.distance_invalid') : t('vclip.distance_help')),
    ...fm.videos.map(fm.cardFn));
}
