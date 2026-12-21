// @ts-check
/* The Training step, the pure formatters of a run: its duration, device, phase and progress, and the names of its
 * hyperparameters, choices, folds and dataset. */
import { fmtDuration } from '../../shell/duration.js';
import { fmtMetric, nf3, nf3fixed, nfExact, num, t, tr } from '../../shell/i18n.js';

export const paramName = (n) => tr(`tr.p.${n}`, String(n).replace(/_/g, ' '));
export const choiceName = (c) => tr(`tr.opt.${c}`, String(c));
export const fmtVal = (v) => (typeof v === 'number' ? fmtMetric(v) : String(v));
/* the best result of the table and the strip: the same decimals on every row */
export const fmtScore = (v) => (typeof v === 'number' ? nf3fixed.format(v) : String(v));
/* a hyperparameter value as the details show it: a choice by its name, on/off for a switch (ema, deterministic), a number exactly */
export const paramText = (v) => (typeof v === 'string' ? choiceName(v) : typeof v === 'boolean' ? choiceName(v ? 'on' : 'off') : plain(v));
export const plain = (v) => nfExact.format(Number(v));   // hyperparameters are shown exactly (no rounding of 0.0001), with the decimal sign of the language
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
export const foldCount = (v) => (!v ? 0 : Number((v.options || {}).kfold) || (Array.isArray(v.folds) ? v.folds.length : 0) || (v.sizes && Array.isArray(v.sizes.folds) ? v.sizes.folds.length : 0));
const foldText = (f) => (f == null ? '' : f === 'all' ? t('tr.fold_all') : t('ds.fold', { n: Number(f) + 1 }));
/** Why the mean over the folds of a K-fold run is optimistic (#980): each fold kept the epoch its own validation
 *  liked best. `hasTest` adds that the test value went through no such choice; `last` (the run's `fold_epoch`
 *  option) says instead that each fold kept its last epoch, so the mean is not optimistic. */
export const foldsNote = (hasTest = false, last = false) => (last ? t('tr.folds_last') : [t('tr.folds_optimistic'), hasTest ? t('tr.folds_test_plain') : null].filter(Boolean).join(' '));
export const datasetText = (r) => (r.dataset == null ? '' : [t('tr.dataset_short', { n: r.dataset }), foldText(r.fold)].filter(Boolean).join(' · '));

export function durationOf(r) {
  if (!r.started || r.phase === 'environment') return '';   // the environment is being prepared: not training yet (#1097)
  const end = r.finished ? Date.parse(r.finished) : Date.now();
  return fmtDuration(end - Date.parse(r.started));
}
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

export function deviceOf(r) {
  const d = r.device || {};
  /* hardware names (GPU, Apple GPU, CPU) are the same in every language: they stay as they are */
  if (d.cuda) return d.device_name || 'GPU';
  if (d.mps) return 'Apple GPU';
  return d.torch ? 'CPU' : '';
}
const childIndex = (r) => (r.current ? (r.children || []).findIndex((c) => c.id === r.current) : -1);
export function phaseText(r) {
  if (r.status === 'queued') return r.queue_position ? t('tr.st_queued_n', { n: r.queue_position }) : t('tr.st_queued');
  const i = childIndex(r);
  if (r.status === 'running' && i >= 0 && r.trainings) {
    const own = r.epoch && r.epochs ? t('tr.ph_epoch', { e: r.epoch, n: r.epochs }) : t('tr.ph_training');
    return `${t('tr.ph_child', { i: i + 1, n: r.trainings })} · ${own}`;
  }
  if (r.status === 'running') {
    if (r.phase === 'environment') return t('tr.ph_environment');
    if (r.phase === 'preparing') return t('tr.ph_preparing');
    if (r.phase === 'evaluating') return t('tr.ph_evaluating');
    return r.epoch && r.epochs ? t('tr.ph_epoch', { e: r.epoch, n: r.epochs }) : t('tr.ph_training');
  }
  const names = { done: t('tr.st_done'), failed: t('tr.st_failed'), cancelled: t('tr.st_cancelled'), skipped: t('tr.st_skipped') };
  return names[r.status] || String(r.status);
}
export function percentOf(r) {
  if (r.status !== 'running' || r.phase !== 'training' || !r.epochs) return null;
  const inEpoch = r.step && r.steps ? r.step / r.steps : 0;
  const done = r.step ? Math.max(0, (r.epoch || 1) - 1) + inEpoch : r.epoch || 0;
  const i = childIndex(r);
  const share = i >= 0 && r.trainings ? (i + done / r.epochs) / r.trainings : done / r.epochs;
  return Math.max(0, Math.min(100, Math.round(share * 100)));
}

/** The effective batch of a training's `setup` (#319): "32 (8 × 4 batches accumulated per step)" when the gradients
 *  of several batches add up before each optimizer step, '' when each batch is a step of its own. */
export function effectiveBatch(setup) {
  const { batch_size: batch, effective_batch: n } = setup || {};
  if (batch == null || n == null || Number(n) === Number(batch)) return '';
  return t('tr.setup_effective_value', { n: num(n), batch: num(batch), k: num(Math.round(n / batch)) });
}

/** What a repeated training needs to know (#327), from the worker's `setup.reproducibility` and the run's
 *  configuration: [label, value] pairs for the seed, the deterministic mode, the dataset version (and its
 *  fingerprint) and the software. A run made before the record has only the dataset line. */
export function reproducibilityRows(record, config) {
  const rec = record || {};
  const c = config || {};
  const software = [rec.python && `Python ${rec.python}`, rec.torch && `PyTorch ${rec.torch}`, rec.cuda && `CUDA ${rec.cuda}`, rec.cudnn && `cuDNN ${rec.cudnn}`, rec.numpy && `NumPy ${rec.numpy}`].filter(Boolean).join(' · ');
  const dataset = c.dataset == null ? '' : [t('tr.dataset_short', { n: c.dataset }), c.dataset_fingerprint ? String(c.dataset_fingerprint).slice(0, 12) : ''].filter(Boolean).join(' · ');
  return [
    [t('tr.p.seed'), rec.seed == null ? '' : String(rec.seed)],
    [t('tr.p.deterministic'), rec.deterministic == null ? '' : t(rec.deterministic ? 'tr.opt.on' : 'tr.opt.off')],
    [t('tr.dataset'), dataset],
    [t('tr.repro_software'), software],
    [t('tr.repro_platform'), rec.platform || ''],
  ].filter(([, value]) => value);
}

/** What the tiles of a training were (#331), from `run.tiling`: "640 px, overlap 0.2 · 1,234 training tiles from
 *  50 images"; '' for a training on whole images. */
export function tilingText(tiling) {
  if (!tiling || !tiling.size) return '';
  return t('tr.setup_tiles_value', { size: num(tiling.size), overlap: nf3.format(tiling.overlap || 0), tiles: num((tiling.tiles || {}).train || 0), photos: num((tiling.photos || {}).train || 0) });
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
