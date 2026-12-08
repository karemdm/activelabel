// @ts-check
/* The Training step, the pure formatters of a run: its duration, device, phase and progress, and the names of its
 * hyperparameters, choices, folds and dataset. */
import { fmtMetric, nf3fixed, nfExact, t, tr } from '../../shell/i18n.js';

export const paramName = (n) => tr(`tr.p.${n}`, String(n).replace(/_/g, ' '));
export const choiceName = (c) => tr(`tr.opt.${c}`, String(c));
export const fmtVal = (v) => (typeof v === 'number' ? fmtMetric(v) : String(v));
/* the best result of the table and the strip: the same decimals on every row */
export const fmtScore = (v) => (typeof v === 'number' ? nf3fixed.format(v) : String(v));
/* a hyperparameter value as the details show it: a choice by its name, on/off for a switch (ema, deterministic), a number exactly */
export const paramText = (v) => (typeof v === 'string' ? choiceName(v) : typeof v === 'boolean' ? choiceName(v ? 'on' : 'off') : plain(v));
export const plain = (v) => nfExact.format(Number(v));   // hyperparameters are shown exactly (no rounding of 0.0001), with the decimal sign of the language
export const foldCount = (v) => Number((v.options || {}).kfold) || (Array.isArray(v.folds) ? v.folds.length : 0) || (v.sizes && Array.isArray(v.sizes.folds) ? v.sizes.folds.length : 0);
const foldText = (f) => (f == null ? '' : f === 'all' ? t('tr.fold_all') : t('ds.fold', { n: Number(f) + 1 }));
export const datasetText = (r) => (r.dataset == null ? '' : [t('tr.dataset_short', { n: r.dataset }), foldText(r.fold)].filter(Boolean).join(' · '));

export function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
export function durationOf(r) {
  if (!r.started || r.phase === 'environment') return '';   // the environment is being prepared: not training yet (#1097)
  const end = r.finished ? Date.parse(r.finished) : Date.now();
  return fmtDuration(end - Date.parse(r.started));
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
