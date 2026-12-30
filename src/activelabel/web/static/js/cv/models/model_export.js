// @ts-check
/* Step 6, Models: the exports of a saved model (#326): the formats it offers, the progress of each, its download and,
 * for ONNX, how it compares with PyTorch (#979). Every way to get a file out of a model is one entry of the "Export"
 * menu (#2085): the PyTorch weights, the package, and each format (download once exported, else export it); the
 * progress, the failure and the ONNX check of a format stay in the line next to the menu. */
import { fmtBytes, nf, t } from '../../shell/i18n.js';
import { el, icon } from '../../shell/dom.js';
import { menuButton } from '../../shell/dialogs.js';
import { api, jobFailure } from '../../shell/api.js';
import { toastError } from '../../shell/toast.js';
import { isActiveJob, isActiveStatus } from '../../shell/job_status.js';

/** @typedef {import('./models.js').ModelsState} ModelsState */

export const FORMAT_NAMES = { onnx: 'ONNX', torchscript: 'TorchScript' };

/** What each format is for, under its entry of the menu until it is exported (#2364). */
const FORMAT_HELP = { onnx: 'md.onnx_help', torchscript: 'md.torchscript_help' };

/**
 * A SHA-256 short enough for the menu: its first 12 characters, the whole hash in the tooltip (#2364).
 * @param {string} hash The hash.
 * @returns {string} The short form.
 */
export function shortHash(hash) {
  return hash.length > 12 ? `${hash.slice(0, 12)}…` : hash;
}

/**
 * The address that downloads one export of a model.
 * @param {ModelsState} state The panel's state.
 * @param {{number: number}} m The model.
 * @param {string} kind What to download (`weights`, `package` or a format).
 * @returns {string} The address, with /api.
 */
export function download(state, m, kind) {
  return `/api/projects/${state.projectId}/models/${m.number}/download/${kind}`;
}

/**
 * Queues the export of a model in one format.
 * @param {ModelsState} state The panel's state.
 * @param {{number: number}} m The model.
 * @param {string} fmt The format.
 * @returns {Promise<void>} Settles when the panel read the models again.
 */
async function exportModel(state, m, fmt) {
  try {
    await api('POST', `/projects/${state.projectId}/models/${m.number}/export`, { json: { format: fmt } });
    state.announcer.textContent = t('md.export_queued', { format: FORMAT_NAMES[fmt] || fmt });
  } catch (err) { toastError(err); }
  state.quiet = true;   // the same as `load(state, true)`: every model is read again
  state.full = true;
  await state.poller.start();
}

/**
 * Cancels the export of a model in one format (#1759): a queued one leaves the queue, a running one stops
 * at its next check, which takes a while: the block says it is being canceled until then.
 * @param {ModelsState} state The panel's state.
 * @param {{number: number}} m The model.
 * @param {string} fmt The format.
 * @param {HTMLElement} [block] The export's block, marked at once while the request goes.
 * @returns {Promise<void>} Settles when the panel read the models again.
 */
async function cancelExport(state, m, fmt, block) {
  if (block) block.replaceWith(cancellingBlock(m, fmt));
  try {
    const card = await api('POST', `/projects/${state.projectId}/models/${m.number}/export/${fmt}/cancel`);
    const left = card?.exports?.[fmt]?.status;
    const key = isActiveStatus(left) ? 'md.export_cancelling' : 'md.export_cancelled';
    state.announcer.textContent = t(key, { format: FORMAT_NAMES[fmt] || fmt });
  } catch (err) { toastError(err); }
  state.quiet = true;
  state.full = true;
  await state.poller.start();
}

/**
 * Whether an export of the model is queued or running (the model cannot be deleted meanwhile).
 * @param {object} m The model.
 * @returns {boolean} Whether one is.
 */
export function exporting(m) {
  return Object.values(m.exports || {}).some((e) => isActiveJob(e));
}

/**
 * What an export queued or running says: its place in the queue, the package being installed, or exporting.
 * @param {object} e The export's state.
 * @param {string} format The format's name.
 * @returns {string} The text.
 */
function busyText(e, format) {
  if (e.status === 'queued') return e.position ? t('md.export_queued_at', { format, n: e.position }) : t('md.export_queued', { format });
  if (e.message && e.message.startsWith('train_env_install:')) return t('md.installing', { pkg: e.message.split(':')[1] });
  return t('md.exporting', { format });
}

/**
 * Why an export failed, in the interface language (#1759).
 * @param {object} e The export's state.
 * @param {string} format The format's name.
 * @returns {string} The text.
 */
function failureText(e, format) {
  if (e.error === 'interrupted') return t('md.interrupted');
  const known = e.error_code ? jobFailure(e) : '';
  return known && known !== e.error ? known : t('md.export_failed', { format, error: e.error || '' });
}

/**
 * The formats a model can be exported in, and the ones already exported.
 * @param {ModelsState} state The panel's state.
 * @param {Record<string, any>} m The model (`export_formats`, `exports`).
 * @returns {string[]} The formats.
 */
export function exportFormats(state, m) {
  return [...new Set([...(m.export_formats || []), ...Object.keys(m.exports || {}).filter((f) => FORMAT_NAMES[f] && m.exports[f].status === 'done')])];
}

/**
 * How an exported file compares with PyTorch on a validation image, and its time per image (#979, #3179); older
 * exports have no check and show nothing. A detector that found nothing on both sides compared nothing: not checked.
 * @param {any} e The export.
 * @param {string} [fmt] The format (`onnx` or `torchscript`): its check is `<fmt>_check`, its time `<fmt>_ms`.
 * @returns {HTMLElement|null} The note, or null without a check.
 */
export function exportCheck(e, fmt = 'onnx') {
  const check = e[`${fmt}_check`];
  if (!check) return null;
  const format = FORMAT_NAMES[fmt] || fmt;
  const time = e[`${fmt}_ms`];
  const ms = time != null ? t('md.onnx_ms', { ms: nf.format(Math.round(time)) }) : '';   // whole milliseconds: more is noise (#2364)
  if (check.passed) return el('span', { class: 'muted md-onnx-check', 'data-check': 'passed' }, icon('check', 14), ` ${[t('md.onnx_checked', { format }), ms].filter(Boolean).join(' · ')}`);
  if (check.passed == null) return el('span', { class: 'muted md-onnx-check', 'data-check': 'unchecked' }, icon('info', 14),
    ` ${check.empty ? t('md.onnx_empty', { format }) : t('md.onnx_unchecked', { error: check.error || '' })}`);   // nothing detected on either side: nothing compared (#3842)
  const text = check.max_diff == null
    ? t('md.onnx_differs_shape', { format, output: check.output })
    : t('md.onnx_differs', { format, output: check.output, diff: Number(check.max_diff).toPrecision(2), tolerance: Number(check.tolerance).toPrecision(2) });
  return el('span', { class: 'tr-fail md-onnx-check', 'data-check': 'failed', role: 'note' }, icon('warning', 14), el('span', null, text));
}

/**
 * The export of a format that is being canceled: it says so, with no button, until its process stops.
 * @param {object} m The model.
 * @param {string} fmt The format.
 * @returns {HTMLElement} The block.
 */
function cancellingBlock(m, fmt) {
  return el('span', { class: 'md-export busy', 'data-format': fmt, 'data-cancelling': 'true', role: 'status' },
    el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), t('md.export_cancelling', { format: FORMAT_NAMES[fmt] || fmt }));
}

/**
 * What an export says next to the Export menu: the progress with Cancel while it is queued or running, the reason it
 * failed, or the check of a finished file. Nothing for a format that was not exported.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @param {string} fmt The format.
 * @returns {HTMLElement|null} The line, or null when there is nothing to say.
 */
function exportBlock(state, m, fmt) {
  const e = (m.exports || {})[fmt] || {};
  const format = FORMAT_NAMES[fmt] || fmt;
  if (isActiveJob(e) && e.cancelling) return cancellingBlock(m, fmt);
  if (isActiveJob(e)) {
    const block = el('span', { class: 'md-export busy', 'data-format': fmt }, el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), busyText(e, format));
    block.append(el('button', { type: 'button', class: 'btn small', 'data-act': `export-cancel-${fmt}`, 'aria-label': t('md.export_cancel_aria', { format, n: m.number }), onclick: () => cancelExport(state, m, fmt, block) }, t('common.cancel')));
    return block;
  }
  if (e.status === 'done') return exportCheck(e, fmt);
  if (e.status === 'failed') return el('span', { class: 'md-export', 'data-format': fmt }, el('span', { class: 'tr-fail' }, icon('error', 14), el('span', null, failureText(e, format))));
  return null;
}

/**
 * The status lines of the exports of a model, one per format that has something to say.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @returns {HTMLElement[]} The lines, or one muted line when the model has no format yet.
 */
export function exportBlocks(state, m) {
  const formats = exportFormats(state, m);
  if (!formats.length) return [el('span', { class: 'muted md-export' }, t('md.export_none'))];
  return /** @type {HTMLElement[]} */ (formats.map((fmt) => exportBlock(state, m, fmt)).filter(Boolean));
}

/**
 * Downloads a file of the server, as a link with `download` does.
 * @param {string} href Its address.
 */
function fetchFile(href) {
  const a = el('a', { href, download: '', hidden: '' });
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * The entries of the Export menu of a model: the PyTorch weights, then each format (its download once exported, else the
 * export; one queued or running is disabled, its progress is in the line beside), then the package.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * Every entry is named "format · size" once there is a file, and "format · export" before (#2364).
 * @returns {{act: string, label: string, reason?: string, title?: string, disabled?: boolean, onclick?: () => void}[]} The entries.
 */
export function exportItems(state, m) {
  const formats = exportFormats(state, m).map((fmt) => {
    const e = (m.exports || {})[fmt] || {};
    const format = FORMAT_NAMES[fmt] || fmt;
    if (isActiveJob(e)) return { act: `export-${fmt}`, label: t('md.exporting', { format }), disabled: true };
    if (e.status === 'done') {
      const hash = e.sha256 ? { reason: t('md.sha256', { hash: shortHash(e.sha256) }), title: t('md.sha256', { hash: e.sha256 }) } : {};
      return { act: fmt, label: `${format} · ${fmtBytes(e.size || 0)}`, ...hash, onclick: () => fetchFile(download(state, m, fmt)) };
    }
    const help = FORMAT_HELP[fmt] ? t(FORMAT_HELP[fmt]) : undefined;
    return { act: `export-${fmt}`, label: t(e.status === 'failed' ? 'md.retry_export' : 'md.export_as', { format }), reason: help, onclick: () => exportModel(state, m, fmt) };
  });
  return [
    { act: 'pt', label: m.size ? `${t('md.download_pt')} · ${fmtBytes(m.size)}` : t('md.download_pt'), reason: t('md.download_pt_help'), onclick: () => fetchFile(download(state, m, 'pytorch')) },
    ...formats,
    { act: 'package', label: t('md.download_package'), reason: t('md.download_package_help'), onclick: () => fetchFile(`/api/projects/${state.projectId}/models/${m.number}/package`) },
  ];
}

/**
 * The one Export menu of a model.
 * @param {ModelsState} state The panel's state.
 * @param {any} m The model.
 * @returns {HTMLElement} The menu button.
 */
export function exportMenu(state, m) {
  return menuButton('download', t('md.export_menu_aria', { n: m.number }), () => exportItems(state, m), 'md-export-menu', { text: `${t('md.export_menu')} ▾`, icon: true });
}
