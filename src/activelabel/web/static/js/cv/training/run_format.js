// @ts-check
/* The Training step, the pure formatters of a run: its duration, device, phase and progress, and the names of its
 * hyperparameters, choices, folds and dataset. */
import { fmtDuration } from '../../shell/duration.js';
import { fmtBytes, fmtMetric, nf3, nf3fixed, nfExact, num, t, tn, tr } from '../../shell/i18n.js';
import { queuedText } from '../../shell/queued.js';
import { isActiveJob, isStoppedJob } from '../../shell/job_status.js';

/**
 * The name of a hyperparameter, translated (the key with spaces when it has no text).
 * @param {string} n The key of the hyperparameter.
 * @returns {string} The name.
 */
export const paramName = (n) => tr(`tr.p.${n}`, String(n).replace(/_/g, ' '));
/**
 * The name of a choice of a hyperparameter (an optimizer, a scheduler, on/off...), translated.
 * @param {string|boolean} c The choice.
 * @returns {string} The name.
 */
export const choiceName = (c) => tr(`tr.opt.${c}`, String(c));
/**
 * A result value: a number with the decimals of a metric, anything else as text.
 * @param {*} v The value.
 * @returns {string} The text.
 */
export const fmtVal = (v) => (typeof v === 'number' ? fmtMetric(v) : String(v));
/**
 * The best result of the table and the strip: the same decimals on every row.
 * @param {*} v The value.
 * @returns {string} The text.
 */
export const fmtScore = (v) => (typeof v === 'number' ? nf3fixed.format(v) : String(v));
/**
 * A hyperparameter value as the details show it: a choice by its name, on/off for a switch (ema, deterministic), a number exactly.
 * @param {string|boolean|number} v The value.
 * @returns {string} The text.
 */
export const paramText = (v) => (typeof v === 'string' ? choiceName(v) : typeof v === 'boolean' ? choiceName(v ? 'on' : 'off') : plain(v));
/** The settings where 0 means "switched off" (the hints say "0 = off"): the details show Off, not 0. */
const OFF_AT_ZERO = new Set(['grad_clip', 'patience', 'warmup_epochs', 'tile_size']);
/**
 * One named hyperparameter as the details show it: Off for a setting that 0 switches off, else {@link paramText}.
 * @param {string} name The setting.
 * @param {string|boolean|number} v The value.
 * @returns {string} The text.
 */
export const paramValueText = (name, v) => (OFF_AT_ZERO.has(name) && Number(v) === 0 ? choiceName('off') : paramText(v));
/**
 * A number shown exactly (no rounding of 0.0001), with the decimal sign of the language.
 * @param {*} v The value.
 * @returns {string} The text.
 */
export const plain = (v) => nfExact.format(Number(v));
/** The setting each loss-only value belongs to: it means nothing with another loss. */
const LOSS_OF = { focal_gamma: 'focal', huber_delta: 'huber' };
/**
 * The hyperparameters of a run that apply: without the value of a loss the run does not use (the focal gamma
 * of a cross-entropy run).
 *
 * @param {Record<string, *>} params The hyperparameters of the run's config.
 * @returns {Array<[string, *]>} The name and value of each one that applies.
 */
export const appliedParams = (params) => Object.entries(params || {}).filter(([k]) => !(k in LOSS_OF) || params.loss === LOSS_OF[k]);
/**
 * How many folds a data split version has (0 for a plain train/val/test version or none).
 * @param {object|null|undefined} v The version.
 * @returns {number} The folds.
 */
export const foldCount = (v) => (!v ? 0 : Number((v.options || {}).kfold) || (Array.isArray(v.folds) ? v.folds.length : 0) || (v.sizes && Array.isArray(v.sizes.folds) ? v.sizes.folds.length : 0));
/**
 * The fold a run trained on, as text.
 * @param {number|string|null|undefined} f The fold (a number from 0, 'all' or none).
 * @returns {string} The text, '' without a fold.
 */
const foldText = (f) => (f == null ? '' : f === 'all' ? t('tr.fold_all') : t('ds.fold', { n: Number(f) + 1 }));
/** Why the mean over the folds of a K-fold run is optimistic (#980): each fold kept the epoch its own validation
 *  liked best. `hasTest` adds that the test value went through no such choice; `last` (the run's `fold_epoch`
 *  option) says instead that each fold kept its last epoch, so the mean is not optimistic.
 *  @param {boolean} [hasTest] Whether the run has a test value.
 *  @param {boolean} [last] Whether each fold kept its last epoch.
 *  @returns {string} The note. */
export const foldsNote = (hasTest = false, last = false) => (last ? t('tr.folds_last') : [t('tr.folds_optimistic'), hasTest ? t('tr.folds_test_plain') : null].filter(Boolean).join(' '));
/**
 * The data split version of a run, with its fold: "v3 · fold 2".
 * @param {{dataset?: number|null, fold?: number|string|null}} r The run.
 * @returns {string} The text, '' without a version.
 */
export const datasetText = (r) => (r.dataset == null ? '' : [t('tr.dataset_short', { n: r.dataset }), foldText(r.fold)].filter(Boolean).join(' · '));

/**
 * Whether a run trains several children: a grid, a random search, replicas or every fold. It is never resumed.
 * @param {{mode?: string, fold?: number|string|null}} r The run.
 * @returns {boolean} True for a composite run.
 */
export const isComposite = (r) => ['grid', 'random', 'replicas'].includes(r.mode) || r.fold === 'all';

/**
 * Whether a run can be saved as a model: a finished run, or a composite one canceled or failed after some of its
 * trainings finished (the best of them was kept, #1934). The server applies the same rule.
 * @param {{status?: string, best_child?: string|null}} r The run.
 * @returns {boolean} True when "Save as model" applies.
 */
export const savable = (r) => r.status === 'done' || (isStoppedJob(r) && !!r.best_child);

/**
 * How long a run has trained (so far, while it runs): from its start to its end or to now, plus what it trained
 * before it was resumed (#3643).
 * @param {{started?: string, finished?: string, phase?: string, status?: string, trained_before_ms?: number}} r The run.
 * @returns {number|null} The milliseconds; null before the start, while the environment is prepared (not training yet, #1097) and while a resumed run waits.
 */
export function durationMs(r) {
  if (!r.started || r.phase === 'environment' || r.status === 'queued') return null;
  return (r.trained_before_ms || 0) + (r.finished ? Date.parse(r.finished) : Date.now()) - Date.parse(r.started);
}

/**
 * The time a run has trained, as text.
 * @param {{started?: string, finished?: string, phase?: string, status?: string, trained_before_ms?: number}} r The run.
 * @returns {string} The duration, or '' when there is none yet.
 */
export function durationOf(r) {
  const ms = durationMs(r);
  return ms == null ? '' : fmtDuration(ms);
}
/**
 * The name of a package in its normal form, to compare names that differ by case or by `-`, `_` and `.`.
 * @param {string} name The name.
 * @returns {string} The key.
 */
const packageKey = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');

/** The packages a run recorded that are installed now at another version (#888).
 *  @param {object|undefined} recorded `run.packages`: name → version when the run started.
 *  @param {object|null} current The installed packages now (name → version), or null while unknown or without an environment.
 *  @returns {Array<[string, string, string]>} `[name, recorded version, current version]` for each one that differs. */
export function changedPackages(recorded, current) {
  if (!recorded || !current) return [];
  const now = new Map(Object.entries(current).map(([name, version]) => [packageKey(name), version]));
  return Object.entries(recorded)
    .filter(([name, version]) => now.has(packageKey(name)) && now.get(packageKey(name)) !== version)
    .map(([name, version]) => [name, version, now.get(packageKey(name))]);
}

/**
 * The device a run trained on.
 * @param {{device?: {cuda?: boolean, mps?: boolean, torch?: boolean, device_name?: string}}} r The run.
 * @returns {string} The GPU name, "Apple GPU" or "CPU"; '' when it is not known yet.
 */
export function deviceOf(r) {
  const d = r.device || {};
  /* hardware names (GPU, Apple GPU, CPU) are the same in every language: they stay as they are */
  if (d.cuda) return d.device_name || 'GPU';
  if (d.mps) return 'Apple GPU';
  return d.torch ? 'CPU' : '';
}
/**
 * The position of the training a grid or all-folds run is on.
 * @param {{current?: string, children?: Array<{id: string}>}} r The run.
 * @returns {number} The index in `children`, -1 when there is none.
 */
const childIndex = (r) => (r.current ? (r.children || []).findIndex((c) => c.id === r.current) : -1);
/**
 * What a run that stopped and went on says of it (#4161, from the CL's run-detail.js restartedNote): the epochs it
 * kept from its last complete one, or that it started again when it stopped before its first. Once it ended (paused
 * again, canceled, failed or done) it says what happened, so a run that went on from its checkpoint never reads as
 * started again.
 * @param {{status?: string, resumes?: Array<{from_epoch?: number|null}>, epochs?: number, config?: {params?: {epochs?: number}}}} r The run.
 * @returns {string} The sentence; '' for a run that never went on.
 */
export function resumedNote(r) {
  const resumes = r.resumes || [];
  if (!resumes.length) return '';
  const goesOn = isActiveJob(r);
  const done = Number(resumes[resumes.length - 1].from_epoch) || 0;
  if (!done) return t(goesOn ? 'tr.restarted_note' : 'tr.restarted_ended');
  const total = Number(r.epochs || ((r.config || {}).params || {}).epochs) || done;
  return tn(goesOn ? 'tr.resumed_epochs' : 'tr.resumed_epochs_ended', total, { done: num(done), total: num(total) });
}

/**
 * The epoch a training run is on (#4617): the one of its steps while it reports them, else the one after the last it
 * finished (`epoch` is the last epoch done between the end of an epoch and the first step of the next).
 * @param {{epoch?: number, epochs?: number, step?: number|null}} r The run.
 * @returns {number} The epoch, from 1 to `epochs`.
 */
export function currentEpoch(r) {
  const at = r.step ? Number(r.epoch) || 1 : (Number(r.epoch) || 0) + 1;
  return Math.max(1, Math.min(at, Number(r.epochs) || at));
}

/**
 * What a run is doing, in words: its queue position, its phase, its epoch or its final status.
 * @param {object} r The run.
 * @returns {string} The text.
 */
export function phaseText(r) {
  if (r.status === 'queued') return queuedText(r);
  const i = childIndex(r);
  if (r.status === 'running' && i >= 0 && r.trainings) {
    const own = r.epochs ? t('tr.ph_epoch', { e: currentEpoch(r), n: r.epochs }) : t('tr.ph_training');
    return `${t('tr.ph_child', { i: i + 1, n: r.trainings })} · ${own}`;
  }
  if (r.status === 'running') {
    if (r.paused) return t('tr.ph_pausing');   // a Pause under way: its process is stopping (#4161, as the CL's Pausing…)
    if (r.phase === 'environment') return t('tr.ph_environment');
    if (r.phase === 'preparing') return t('tr.ph_preparing');
    if (r.phase === 'evaluating') return t('tr.ph_evaluating');
    return r.epochs ? t('tr.ph_epoch', { e: currentEpoch(r), n: r.epochs }) : t('tr.ph_training');
  }
  const lost = failedChildren(r);
  if (r.status === 'done' && lost) {
    const kids = r.children || [];
    const folds = kids.every((c) => c.fold != null && !Object.keys(c.values || {}).length);
    return t(folds ? 'tr.st_done_failed_folds' : 'tr.st_done_failed', { ok: kids.length - lost, n: kids.length });
  }
  if (r.status === 'cancelled' && r.paused) return t('tr.st_paused');   // kept its checkpoint, Resume goes on (#3435)
  if (r.status === 'failed' && r.error_code === 'server_restarted') return t('tr.st_interrupted');   // the app was closed: not a failure (#3574)
  const names = { done: t('tr.st_done'), failed: t('tr.st_failed'), cancelled: t('tr.st_cancelled'), skipped: t('tr.st_skipped') };
  return names[r.status] || String(r.status);
}
/**
 * How many trainings of a grid or all-folds run failed (#1947).
 * @param {object} r The run.
 * @returns {number} The children whose status is failed; 0 for a single run.
 */
export const failedChildren = (r) => (r.children || []).filter((c) => c.status === 'failed').length;
/**
 * How many folds a K-fold mean counts, when some of them did not finish (#1947).
 * @param {number|null|undefined} done The folds the mean counts.
 * @param {number|null|undefined} folds The folds of the run.
 * @returns {string} For example "1 of 5 folds"; empty when every fold counts or the numbers are unknown.
 */
export const foldsDoneText = (done, folds) => (done != null && folds != null && done < folds ? t('tr.folds_done', { n: done, k: folds }) : '');
/**
 * How far a training run is, across its epochs (and across the trainings of a grid).
 * @param {object} r The run.
 * @returns {number|null} A percentage from 0 to 100; null when the run is not training.
 */
export function percentOf(r) {
  if (r.status !== 'running' || r.phase !== 'training' || !r.epochs) return null;
  const inEpoch = r.step && r.steps ? r.step / r.steps : 0;
  const done = r.step ? Math.max(0, (r.epoch || 1) - 1) + inEpoch : r.epoch || 0;
  const i = childIndex(r);
  const share = i >= 0 && r.trainings ? (i + done / r.epochs) / r.trainings : done / r.epochs;
  return Math.max(0, Math.min(100, Math.round(share * 100)));
}

/** The effective batch of a training's `setup` (#319): "32 (8 × 4 batches accumulated per step)" when the gradients
 *  of several batches add up before each optimizer step, '' when each batch is a step of its own.
 *  @param {{batch_size?: number, effective_batch?: number}|null|undefined} setup The `setup` event of the training.
 *  @returns {string} The text. */
export function effectiveBatch(setup) {
  const { batch_size: batch, effective_batch: n } = setup || {};
  if (batch == null || n == null || Number(n) === Number(batch)) return '';
  return t('tr.setup_effective_value', { n: num(n), batch: num(batch), k: num(Math.round(n / batch)) });
}

/** What a repeated training needs to know (#327), from the worker's `setup.reproducibility`: [label, value] pairs
 *  for the seed, the deterministic mode and the software (with the ActiveLabel that ran it, #2830). The dataset
 *  version (and its fingerprint) is in the configuration (#2087).
 *  @param {object|null|undefined} record The `setup.reproducibility` of the run.
 *  @param {string} [app] The `activelabel_version` of the run.
 *  @returns {Array<string[]>} The `[label, value]` rows that have a value. */
export function reproducibilityRows(record, app = '') {
  const rec = record || {};
  const software = [rec.python && app && `ActiveLabel ${app}`, rec.python && `Python ${rec.python}`, rec.torch && `PyTorch ${rec.torch}`, rec.cuda && `CUDA ${rec.cuda}`, rec.cudnn && `cuDNN ${rec.cudnn}`, rec.numpy && `NumPy ${rec.numpy}`].filter(Boolean).join(' · ');
  return [
    [t('tr.p.seed'), rec.seed == null ? '' : String(rec.seed)],
    [t('tr.p.deterministic'), rec.deterministic == null ? '' : t(rec.deterministic ? 'tr.opt.on' : 'tr.opt.off')],
    [t('tr.repro_software'), software],
    [t('tr.repro_platform'), rec.platform || ''],
  ].filter(([, value]) => value);
}

/** What the tiles of a training were (#331), from `run.tiling`: "640 px, overlap 0.2 · 1,234 training tiles from
 *  50 images"; '' for a training on whole images.
 *  @param {{size?: number, overlap?: number, tiles?: object, photos?: object}|null|undefined} tiling The `tiling` of the run.
 *  @returns {string} The text. */
export function tilingText(tiling) {
  if (!tiling || !tiling.size) return '';
  return t('tr.setup_tiles_value', { size: num(tiling.size), overlap: nf3.format(tiling.overlap || 0), tiles: tn('tr.setup_tiles_n', (tiling.tiles || {}).train || 0), photos: tn('tr.setup_tiles_photos', (tiling.photos || {}).train || 0) });
}

/**
 * The mean of a metric over the seeds of replicas (#965), with the half width of its 95 % interval.
 * @param {object|null|undefined} rep The `replicas` of a run's results.
 * @param {string} metric The metric (a key of `rep.val`).
 * @returns {string} The text, or '' when the results have no interval for that metric.
 */
export function replicaText(rep, metric) {
  const s = rep && rep.val ? rep.val[metric] : null;
  if (!s || s.mean == null || s.low == null) return '';
  return t('md.replicas_value', { v: fmtMetric(s.mean), half: fmtMetric((s.high - s.low) / 2), seeds: num(s.n) });
}

/**
 * What a run downloaded, as one line (the pretrained weights, their size, and whether they were kept).
 * @param {{files?: {name: string, bytes: number, kept?: boolean}[], deleted?: boolean}|null|undefined} downloads The `downloads` the run recorded.
 * @returns {string} The text, empty when the run recorded nothing.
 */
export function downloadsText(downloads) {
  if (!downloads) return '';
  const files = downloads.files || [];
  if (!files.length) return t('tr.downloads_none');
  const list = files.map((f) => `${f.name.split('/').pop()} (${fmtBytes(f.bytes || 0)})`).join(', ');
  const kept = files.some((f) => f.kept);
  return `${list} · ${t(kept ? 'tr.downloads_kept' : 'tr.downloads_removed')}`;
}
