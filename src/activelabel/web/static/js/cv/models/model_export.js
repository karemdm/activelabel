// @ts-check
/* Step 6, Models: the exports of a saved model (#326): the formats it offers, the progress of each, its download and,
 * for ONNX, how it compares with PyTorch (#979). */
import { fmtBytes, nf3, t } from '../../shell/i18n.js';
import { el, icon } from '../../shell/dom.js';
import { api } from '../../shell/api.js';
import { toastError } from '../../shell/toast.js';

/** @typedef {import('./models.js').ModelsState} ModelsState */

const FORMAT_NAMES = { onnx: 'ONNX', torchscript: 'TorchScript' };

/**
 * The address that downloads one export of a model.
 * @param {ModelsState} state The panel's state.
 */
export function download(state, m, kind) {
  return `/api/projects/${state.projectId}/models/${m.number}/download/${kind}`;
}

/**
 * Queues the export of a model in one format.
 * @param {ModelsState} state The panel's state.
 */
async function exportModel(state, m, fmt) {
  try {
    await api('POST', `/projects/${state.projectId}/models/${m.number}/export`, { json: { format: fmt } });
    state.announcer.textContent = t('md.export_queued', { format: FORMAT_NAMES[fmt] || fmt });
  } catch (err) { toastError(err); }
  state.quiet = true;   // the same as `load(state, true)`
  await state.poller.start();
}

/**
 * The formats a model can be exported in, and the ones already exported.
 * @param {ModelsState} state The panel's state.
 */
export function exportFormats(state, m) {
  return [...new Set([...(m.export_formats || []), ...Object.keys(m.exports || {}).filter((f) => FORMAT_NAMES[f] && m.exports[f].status === 'done')])];
}

/* how an ONNX file compares with PyTorch on a validation image, and its time per image (#979); older
   exports have no check and show nothing */
export function onnxNote(e) {
  const check = e.onnx_check;
  if (!check) return null;
  const ms = e.onnx_ms != null ? t('md.onnx_ms', { ms: nf3.format(e.onnx_ms) }) : '';
  if (check.passed) return el('span', { class: 'muted md-onnx-check', 'data-check': 'passed' }, icon('check', 14), ` ${[t('md.onnx_checked'), ms].filter(Boolean).join(' · ')}`);
  if (check.passed == null) return el('span', { class: 'muted md-onnx-check', 'data-check': 'unchecked' }, icon('info', 14), ` ${t('md.onnx_unchecked', { error: check.error || '' })}`);
  const text = check.max_diff == null
    ? t('md.onnx_differs_shape', { output: check.output })
    : t('md.onnx_differs', { output: check.output, diff: Number(check.max_diff).toPrecision(2), tolerance: Number(check.tolerance).toPrecision(2) });
  return el('span', { class: 'tr-fail md-onnx-check', 'data-check': 'failed', role: 'note' }, icon('warning', 14), el('span', null, text));
}

/**
 * The export of one format: the progress, the download with its check, or the button that starts it.
 * @param {ModelsState} state The panel's state.
 */
export function exportBlock(state, m, fmt) {
  const e = (m.exports || {})[fmt] || {};
  const format = FORMAT_NAMES[fmt] || fmt;
  if (e.status === 'queued' || e.status === 'running') {
    const text = e.status === 'queued' ? t('md.export_queued', { format }) : e.message && e.message.startsWith('train_env_install:') ? t('md.installing', { pkg: e.message.split(':')[1] }) : t('md.exporting', { format });
    return el('span', { class: 'md-export busy', 'data-format': fmt }, el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), text);
  }
  if (e.status === 'done') {
    const link = el('a', { class: 'btn small', href: download(state, m, fmt), download: '', 'data-act': fmt, title: e.sha256 ? t('md.sha256', { hash: e.sha256 }) : null }, icon('download', 14), format, el('span', { class: 'muted' }, ` · ${fmtBytes(e.size || 0)}`));
    const note = onnxNote(e);
    return note ? el('span', { class: 'md-export', 'data-format': fmt }, link, note) : link;
  }
  return el('span', { class: 'md-export', 'data-format': fmt },
    el('button', { type: 'button', class: 'btn small', 'data-act': `export-${fmt}`, onclick: () => exportModel(state, m, fmt) }, t(e.status === 'failed' ? 'md.retry_export' : 'md.export_as', { format })),
    e.status === 'failed' ? el('span', { class: 'tr-fail' }, icon('error', 14), el('span', null, e.error === 'interrupted' ? t('md.interrupted') : e.error || '')) : null);
}

/**
 * The exports of a model, one per format.
 * @param {ModelsState} state The panel's state.
 */
export function exportBlocks(state, m) {
  const formats = exportFormats(state, m);
  return formats.length ? formats.map((fmt) => exportBlock(state, m, fmt)) : [el('span', { class: 'muted md-export' }, t('md.export_later'))];
}
