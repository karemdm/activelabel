/* Video frames in the Curation step (#628): per video, its clips (runs of similar consecutive frames) with a timeline
 * strip coloured by uniqueness, per-video statistics, and a one-step "keep one frame in every N" that excludes the
 * rest of a clip (or of every clip) and can be undone; the clips with objects of each class, to review in the gallery or
 * in FiftyOne's video views. The block shows nothing for a project without video frames. */
import { api } from '../shell/api.js';
import { confirmDialog, once } from '../shell/dialogs.js';
import { el, fill } from '../shell/dom.js';
import { fiftyoneButton, fiftyoneError, sayFiftyoneMissing } from '../shell/features.js';
import { nf1, nf2, num, parseNumber, t, tn } from '../shell/i18n.js';
import { dropTab, reserveTab } from '../shell/newtab.js';
import { toast, toastError } from '../shell/toast.js';

export const MAX_CELLS = 400;   // cells of a timeline strip: longer videos are shown in buckets of frames
export const PICKS = ['step', 'unique'];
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
  return t('vclip.chip', { label: clip.label, video: video.name, range: frameRange(clip), count: num(clip.count) });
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
  const { projectId, ctx, jobStarted, onChange, openImages } = page;
  const node = el('section', { class: 'vclips', 'aria-labelledby': 'h-vclips', hidden: true });
  const settings = new Map();   // video id -> {every, pick}
  const timelines = new Map();  // video id -> the timeline answer, once loaded
  const opened = new Set();     // videos whose timeline is open (kept when the block is drawn again)
  const listed = new Set();     // videos whose list of clips with objects is open (kept the same way)
  let distance = null;
  let distanceText = '';
  let distanceError = false;
  let videos = [];

  const base = `/projects/${projectId}/curation/video`;
  const query = () => (distance == null ? '' : `?distance=${encodeURIComponent(distance)}`);
  const setting = (id) => {
    if (!settings.has(id)) settings.set(id, { every: 2, pick: 'step' });
    return settings.get(id);
  };

  async function load() {
    let data;
    try {
      data = await api('GET', `${base}${query()}`);
    } catch (err) {
      if (err.status !== 404) toastError(err);
      return;
    }
    videos = (data && data.videos) || [];
    timelines.clear();
    draw();
  }

  async function thin(video, clip, restore) {
    const s = setting(video.id);
    const body = { every: s.every, pick: s.pick, clip, restore, distance };
    try {
      const plan = await api('POST', `${base}/${video.id}/thin`, { json: { ...body, apply: false } });
      const n = restore ? plan.keep : plan.drop;
      if (!n) { toast(t(restore ? 'vclip.nothing_to_restore' : 'vclip.nothing_to_drop'), 'info', 4000); return; }
      const ok = await confirmDialog({
        title: t(restore ? 'vclip.restore_title' : 'vclip.thin_title'),
        text: restore
          ? tn('vclip.restore_text', n)
          : t('vclip.thin_text', { drop: num(plan.drop), keep: num(plan.keep), every: num(s.every) }),
        confirmLabel: t(restore ? 'vclip.restore' : 'vclip.thin_confirm'),
        danger: !restore,
      });
      if (!ok) return;
      const done = await api('POST', `${base}/${video.id}/thin`, { json: { ...body, apply: true } });
      toast(tn(restore ? 'vclip.restored_n' : 'vclip.thinned_n', done.changed), 'success', 5000);
      if (onChange) onChange();
      await load();
    } catch (err) { toastError(err); }
  }

  async function showTimeline(video, box) {
    if (!timelines.has(video.id)) {
      try {
        timelines.set(video.id, await api('GET', `${base}/${video.id}${query()}`));
      } catch (err) { toastError(err); return; }
    }
    const groups = byClip(buckets(timelines.get(video.id).frames));
    fill(box, el('div', { class: 'vstrip', role: 'img', 'aria-label': t('vclip.strip_label', { name: video.name }) },
      ...groups.map((g) => el('span', { class: 'vstrip-clip', title: t('vclip.clip_n', { n: g.clip + 1 }) },
        ...g.cells.map((c) => el('span', {
          class: `vcell${c.excluded === c.count ? ' is-excluded' : ''}${c.issues ? ' has-issue' : ''}${c.uniqueness == null ? ' no-score' : ''}`,
          style: c.uniqueness == null ? null : `--u:${Math.max(0, Math.min(1, c.uniqueness))}`,
          title: cellTitle(c),
        }))))),
    el('p', { class: 'hint' }, t('vclip.strip_help')));
  }

  function controls(video) {
    const s = setting(video.id);
    const every = el('input', {
      id: `vclip-every-${video.id}`, type: 'number', min: '1', max: '10000', step: '1', value: String(s.every), class: 'vclip-every',
      oninput: (e) => { s.every = Math.max(1, Math.floor(Number(e.target.value)) || 1); },
    });
    const pick = el('select', { class: 'tr-select', 'aria-label': t('vclip.pick_label'), onchange: (e) => { s.pick = e.target.value; } },
      ...PICKS.map((p) => el('option', { value: p, selected: p === s.pick }, t(`vclip.pick.${p}`))));
    return el('div', { class: 'vclip-controls' },
      el('label', { for: every.id }, t('vclip.every_label')), every, pick,
      el('button', { type: 'button', class: 'btn', onclick: once(() => thin(video, null, false)) }, t('vclip.thin_all')),
      el('button', { type: 'button', class: 'btn', onclick: once(() => thin(video, null, true)) }, t('vclip.restore_all')));
  }

  function clipRow(video, clip) {
    return el('tr', null,
      el('td', null, el('img', { class: 'vclip-thumb', src: `/api/projects/${projectId}/images/${clip.image}/thumb`, alt: '', loading: 'lazy', width: '64', height: '64' })),
      el('th', { scope: 'row' }, t('vclip.clip_n', { n: clip.index + 1 })),
      el('td', null, frameRange(clip), clip.start != null ? ` · ${clock(clip.start)}` : ''),
      el('td', null, num(clip.active), clip.excluded ? el('span', { class: 'muted' }, ` / ${num(clip.count)}`) : null),
      el('td', null, num(clip.near_duplicates)),
      el('td', null, clip.uniqueness == null ? '—' : nf2.format(clip.uniqueness)),
      el('td', null, el('div', { class: 'vclip-actions' },
        el('button', { type: 'button', class: 'btn small', disabled: clip.active < 2, onclick: once(() => thin(video, clip.index, false)) }, t('vclip.thin_clip')),
        clip.excluded ? el('button', { type: 'button', class: 'btn small', onclick: once(() => thin(video, clip.index, true)) }, t('vclip.restore_clip')) : null)));
  }

  async function openVideos(view) {
    if (sayFiftyoneMissing()) return;
    const tab = ctx ? reserveTab(t('cur.fo_waiting')) : null;
    try {
      const job = await api('POST', `${base}/fiftyone`, { json: { view } });
      if (job && job.id && ctx) ctx.openWhenDone.set(job.id, tab); else dropTab(tab);
      toast(t('cur.fo_starting'), 'info', 4000);
      if (jobStarted) await jobStarted(job);
    } catch (err) { dropTab(tab); if (!fiftyoneError(err)) toastError(err); }
  }

  function objectRow(video, clip) {
    return el('tr', null,
      el('td', null, el('img', { class: 'vclip-thumb', src: `/api/projects/${projectId}/images/${clip.image}/thumb`, alt: '', loading: 'lazy', width: '64', height: '64' })),
      el('th', { scope: 'row' }, clip.label),
      el('td', null, frameRange(clip), clip.start != null ? ` · ${clock(clip.start)}` : ''),
      el('td', null, num(clip.count)),
      el('td', null, num(clip.objects), clip.preannotations ? el('span', { class: 'muted' }, ` · ${t('vclip.pre_n', { n: num(clip.preannotations) })}`) : null),
      el('td', null, el('div', { class: 'vclip-actions' },
        el('button', { type: 'button', class: 'btn small', 'data-act': 'vclip-gallery', onclick: () => openImages(clip.ids, objectChip(video, clip)) }, t('vclip.open_gallery')),
        fiftyoneButton(el('button', {
          type: 'button', class: 'btn small', title: t('vclip.fo_class_title', { label: clip.label }), onclick: once(() => openVideos(classView(clip.label))),
        }, t('vclip.fo_class'))))));
  }

  function objectsPart(video) {
    const objects = video.objects || [];
    return el('details', {
      class: 'vclip-details vclip-objects',
      open: listed.has(video.id),
      ontoggle: (e) => { if (e.target.open) listed.add(video.id); else listed.delete(video.id); },
    },
      el('summary', null, t('vclip.objects_title', { n: num(objects.length) })),
      el('p', { class: 'hint' }, objects.length ? t('vclip.objects_help') : t('vclip.objects_none')),
      objects.length ? el('div', { class: 'table-wrap' },
        el('table', { class: 'vclip-table' },
          el('thead', null, el('tr', null,
            el('th', null, ''), el('th', null, t('vclip.col_class')), el('th', null, t('vclip.col_frames')), el('th', null, t('vclip.col_count')),
            el('th', null, t('vclip.col_objects')), el('th', null, ''))),
          el('tbody', null, ...objects.map((c) => objectRow(video, c))))) : null);
  }

  function card(video) {
    const box = el('div', { class: 'vclip-timeline' });
    const details = el('details', {
      class: 'vclip-details',
      open: opened.has(video.id),
      ontoggle: (e) => {
        if (e.target.open) { opened.add(video.id); showTimeline(video, box); } else opened.delete(video.id);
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
      controls(video),
      details,
      el('div', { class: 'table-wrap' },
        el('table', { class: 'vclip-table' },
          el('thead', null, el('tr', null,
            el('th', null, ''), el('th', null, t('vclip.col_clip')), el('th', null, t('vclip.col_frames')), el('th', null, t('vclip.col_active')),
            el('th', null, t('vclip.col_dups')), el('th', null, t('vclip.col_uniq')), el('th', null, ''))),
          el('tbody', null, ...video.clips.map((c) => clipRow(video, c))))),
      objectsPart(video));
  }

  function applyDistance(text) {
    distanceText = text;
    const value = parseDistance(text);
    distanceError = Number.isNaN(value);
    if (distanceError) { draw(); return; }
    distance = value;
    load();
  }

  function draw() {
    node.hidden = videos.length === 0;
    if (node.hidden) { fill(node); return; }
    const input = el('input', {
      id: 'vclip-distance', type: 'text', inputmode: 'decimal', autocomplete: 'off', value: distanceText,
      placeholder: t('vclip.distance_default'), 'aria-invalid': distanceError ? 'true' : null, 'aria-describedby': 'vclip-distance-help',
    });
    fill(node,
      el('h3', { id: 'h-vclips' }, t('vclip.title')),
      el('p', { class: 'muted' }, t('vclip.intro')),
      el('div', { class: 'vclip-controls' },
        fiftyoneButton(el('button', { type: 'button', class: 'btn', onclick: once(() => openVideos(FRAMES_VIEW)) }, t('vclip.fo_frames'))),
        fiftyoneButton(el('button', {
          type: 'button', class: 'btn', disabled: !videos.some((v) => (v.objects || []).length), onclick: once(() => openVideos(OBJECTS_VIEW)),
        }, t('vclip.fo_clips')))),
      el('form', { class: 'vclip-distance', novalidate: true, onsubmit: (e) => { e.preventDefault(); applyDistance(input.value); } },
        el('label', { for: 'vclip-distance' }, t('vclip.distance_label')), input,
        el('button', { type: 'submit', class: 'btn' }, t('vclip.distance_apply'))),
      el('p', { class: distanceError ? 'tr-form-error' : 'hint', id: 'vclip-distance-help', role: distanceError ? 'alert' : null },
        distanceError ? t('vclip.distance_invalid') : t('vclip.distance_help')),
      ...videos.map(card));
  }

  return { node, load };
}
