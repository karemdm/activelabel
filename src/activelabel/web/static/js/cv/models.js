// @ts-check
/* Step 6, Models: the saved models (from training runs, public ones and own ones sent as a file, #728), comparing the
 * chosen ones, downloading, choosing the current one and pre-annotating with one. */
import { openBatchPredict } from './batch_predict.js';
import { mappingEditor } from './class_mapping.js';
import { compareBar, compareCheck, compareTable, isBestFold, mapSource } from './compare.js';
import { configFields } from './compare_config.js';
import { evaluateControl, evaluationResult, evaluationStore, openApp, ttaControl } from './model_evaluation.js';
import { offersMaps, openGradcam } from './model_gradcam.js';
import { modelName } from './model_picker.js';
import { metricName, startName } from './names.js';
import { importPackageDialog, isImported, originText } from './model_package.js';
import { blockerText, cancelCheck, checkLine, checking, isOwn, ownSettingsDialog, ownUploadDialog, startCheck } from './own_model.js';
import { staleCount } from './split_math.js';
import { foldsNote, replicaText } from './training/run_format.js';
import { api } from '../shell/api.js';
import { confirmDialog, fieldsChanged, openModal } from '../shell/dialogs.js';
import { add, el, fill, icon, redraw } from '../shell/dom.js';
import { fmtBytes, fmtDateTime, fmtMetric, nf3, num, t, tn, tr } from '../shell/i18n.js';
import { poll } from '../shell/poll.js';
import { toast, toastError } from '../shell/toast.js';
import { emptyState } from '../shell/widgets.js';

const FORMAT_NAMES = { onnx: 'ONNX', torchscript: 'TorchScript' };

/** The facts of a public model: its accuracy (mask or box mAP on COCO, top-1 on ImageNet, mIoU, when known) and download. */
export function publicStats(m) {
  if (m.mask_map != null) return t('md.public_stats_mask', { mask: nf3.format(m.mask_map), map: nf3.format(m.box_map), mb: num(m.size_mb) });
  if (m.box_map != null) return t('md.public_stats', { map: nf3.format(m.box_map), mb: num(m.size_mb) });
  if (m.top1 != null) return t('md.public_stats_top1', { acc: num(Math.round(m.top1 * 10) / 10), mb: num(m.size_mb) });
  if (m.miou != null) return t('md.public_stats_miou', { miou: num(m.miou), mb: num(m.size_mb) });
  return t('md.public_size', { mb: num(m.size_mb) });
}

/** The text key of the licence of a public model that needs none accepted (an ImageNet network says its family). */
export function publicLicenceKey(m) {
  if (m.task_kind === 'semantic') return 'md.public_license_voc';  // torchvision weights on COCO with the VOC categories
  if (m.family) return `md.public_license_${m.family}`;
  return m.open_vocabulary ? 'md.public_license_open' : 'md.public_license';
}

export function modelsPanel(page) {
  const fm = { page };

  stage1(fm);
  return fm.panel;
}

function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.projectId = fm.page.projectId;
  fm.renderStepper = fm.page.renderStepper;
  fm.showTab = fm.page.showTab;
  fm.node = el('section', { class: 'panel', id: 'panel-models', 'aria-labelledby': 'h-models' });
  fm.panel = { node: fm.node, mounted: false };
  fm.box = el('div', { class: 'md-body' });
  fm.announcer = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.labels = {};
  fm.staleOf = null; // dataset version -> images changed after it was made (#958), read when two models are compared
  fm.catalog = [];
  fm.models = [];
  fm.quiet = false; // the reads after the first one do not toast their errors
  fm.sig = '';
  /* the evaluation of each model (#611): its job, and what it found */
  fm.evals = evaluationStore(fm.projectId, () => {
    fm.sig = '';
    draw(fm);
    if (fm.evals.busy()) { fm.quiet = true; fm.poller.start(1000); }
  });
  fm.evalWays = {
    worst: (ids, n) => { fm.ctx.panels.images.showIds(ids, n); fm.showTab('images', true); },
    openApp: (result) => openApp(fm.page, result),
  };
  /* whether the catalogue has public models for this project type (asked once; null = not known yet) */
  fm.publicAvailable = null;
  /* the export formats of the model (#326): what the server offers for its kind, and a finished export
     that a later version no longer offers stays downloadable */
  /* the models chosen for the comparison (#214): only trained ones have metrics to compare */
  fm.chosen = new Set();
  fm.poller = poll(() => read(fm), { every: 2000, tries: Infinity });
  fm.publicBtn = el('button', { type: 'button', class: 'btn', onclick: (e) => addPublic(fm, e.currentTarget) }, t('md.public_add_button'));
  fm.mdActions = el('div', { class: 'md-head-actions' },
    fm.publicBtn,
    el('button', { type: 'button', class: 'btn', 'data-act': 'own-add', onclick: (e) => addOwn(fm, e.currentTarget) }, icon('upload', 14), t('md.own_add_button')),
    el('button', { type: 'button', class: 'btn', 'data-act': 'import-package', onclick: (e) => importPackage(fm, e.currentTarget) }, icon('upload', 14), t('md.import_package')),
    el('a', { class: 'btn', href: '#training' }, t('md.go_training')));
  add(fm.node,
    el('div', { class: 'ds-head' },
      el('div', null, el('h2', { id: 'h-models' }, t('step.models')), el('p', { class: 'muted' }, t('md.intro'))),
      fm.mdActions),
    fm.announcer,
    fm.box);
  fm.panel.mount = () => load(fm);
  fm.panel.show = () => load(fm, true);
  /** The project changed (its task type may have): model names come from the new catalogue. */
  fm.panel.refresh = () => {
    for (const id of Object.keys(fm.labels)) delete fm.labels[id];
    fm.staleOf = null;
    fm.publicAvailable = null;
    if (fm.panel.mounted) load(fm, true);
  };
  fm.panel.count = async () => {
    try {
      const d = await api('GET', `/projects/${fm.projectId}/models`);
      fm.ctx.models = d.models || [];
      fm.ctx.modelCount = fm.ctx.models.length;
      fm.ctx.currentModel = d.current;
      fm.renderStepper();
    } catch (err) { /* the status stays "no models" */ }
  };
}

/* the catalogue's name first, in the one style of every screen (#668); a public or own model keeps its own */
function archName(fm, m) {
  return (isOwn(m) ? m.label : fm.labels[m.model]) || m.label || m.model;
}
function isPublic(m) {
  return m.source === 'public';
}
function busy(m) {
  return Object.values(m.exports || {}).some((e) => e && (e.status === 'queued' || e.status === 'running'));
}
function download(fm, m, kind) {
  return `/api/projects/${fm.projectId}/models/${m.number}/download/${kind}`;
}
async function ensurePublic(fm) {
  if (fm.publicAvailable !== null) return;
  try {
    fm.publicAvailable = ((await api('GET', `/projects/${fm.projectId}/models/public-catalog`)).models || []).length > 0;
  } catch (err) { fm.publicAvailable = true; }  // the button stays and says why when it is used
}
async function ensureLabels(fm) {
  if (Object.keys(fm.labels).length) return;
  try {
    const cat = await api('GET', `/training/catalog?type=${encodeURIComponent(fm.ctx.project.task)}`);
    fm.catalog = cat.models || [];
    fm.catalog.forEach((x) => { fm.labels[x.id] = modelName(x); });
  } catch (err) { /* the catalogue ids are shown instead */ }
}
async function change(fm, m, body, message) {
  try {
    await api('PATCH', `/projects/${fm.projectId}/models/${m.number}`, { json: body });
    if (message) { toast(message, 'success', 3000); fm.announcer.textContent = message; }
  } catch (err) { toastError(err); }
  await load(fm, true);
}
function editNote(fm, m) {
  const input = el('textarea', { id: 'md-edit-note', rows: '3', maxlength: '500' }, m.note || '');
  const save = el('button', { type: 'submit', class: 'btn primary' }, t('common.save'));
  const dlg = el('dialog', { class: 'dialog', 'aria-labelledby': 'md-note-t' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-note-t' }, t('md.note_title', { n: m.number })),
      el('div', { class: 'field' }, el('label', { for: 'md-edit-note' }, t('md.note')), input),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')), save)));
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    dlg.close();
    await change(fm, m, { note: input.value }, t('md.note_saved'));
  });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg);
  input.focus();
}
async function exportModel(fm, m, fmt) {
  try {
    await api('POST', `/projects/${fm.projectId}/models/${m.number}/export`, { json: { format: fmt } });
    fm.announcer.textContent = t('md.export_queued', { format: FORMAT_NAMES[fmt] || fmt });
  } catch (err) { toastError(err); }
  await load(fm, true);
}
async function removeModel(fm, m) {
  const text = [isPublic(m) ? t('md.delete_text_public') : isOwn(m) ? t('md.delete_text_own') : t('md.delete_text'), m.current ? t('md.delete_text_current') : null].filter(Boolean).join(' ');
  const ok = await confirmDialog({ title: t('md.delete_title', { n: m.number }), text, confirmLabel: t('md.delete') });
  if (!ok) return;
  try {
    await api('DELETE', `/projects/${fm.projectId}/models/${m.number}`, { json: { confirm: true } });
    if (m.run != null) fm.ctx.weightless.add(m.run);
    toast(t('md.deleted', { n: m.number }), 'success', 3000);
  } catch (err) { toastError(err); }
  await load(fm, true);
  fm.ctx.panels.training.count();
  fm.ctx.panels.training.refresh();
}
function exportFormats(fm, m) {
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
function exportBlock(fm, m, fmt) {
  const e = (m.exports || {})[fmt] || {};
  const format = FORMAT_NAMES[fmt] || fmt;
  if (e.status === 'queued' || e.status === 'running') {
    const text = e.status === 'queued' ? t('md.export_queued', { format }) : e.message && e.message.startsWith('train_env_install:') ? t('md.installing', { pkg: e.message.split(':')[1] }) : t('md.exporting', { format });
    return el('span', { class: 'md-export busy', 'data-format': fmt }, el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), text);
  }
  if (e.status === 'done') {
    const link = el('a', { class: 'btn small', href: download(fm, m, fmt), download: '', 'data-act': fmt, title: e.sha256 ? t('md.sha256', { hash: e.sha256 }) : null }, icon('download', 14), format, el('span', { class: 'muted' }, ` · ${fmtBytes(e.size || 0)}`));
    const note = onnxNote(e);
    return note ? el('span', { class: 'md-export', 'data-format': fmt }, link, note) : link;
  }
  return el('span', { class: 'md-export', 'data-format': fmt },
    el('button', { type: 'button', class: 'btn small', 'data-act': `export-${fmt}`, onclick: () => exportModel(fm, m, fmt) }, t(e.status === 'failed' ? 'md.retry_export' : 'md.export_as', { format })),
    e.status === 'failed' ? el('span', { class: 'tr-fail' }, icon('error', 14), el('span', null, e.error === 'interrupted' ? t('md.interrupted') : e.error || '')) : null);
}
function exportBlocks(fm, m) {
  const formats = exportFormats(fm, m);
  return formats.length ? formats.map((fmt) => exportBlock(fm, m, fmt)) : [el('span', { class: 'muted md-export' }, t('md.export_later'))];
}
/* the classes renamed since the model was trained: [name it was trained with, name now] (#521) */
function renamedClasses(m) {
  return (m.trained_classes || []).map((c, i) => [c, (m.classes || [])[i]]).filter(([from, to]) => to && from !== to);
}
/* the kind of a model as a chip in its card's head (#867): trained here, public or own */
function kindChip(m) {
  const kind = isOwn(m) ? 'own' : isPublic(m) ? 'public' : 'trained';
  return el('span', { class: `md-kind kind-${kind}`, 'data-kind': kind }, t(`md.${kind}_badge`));
}
function card(fm, m) {
  const res = m.results || {};
  const val = (res.val || {})[m.metric];
  const test = (res.test || {})[m.metric];
  const id = `model-${m.number}`;
  const evaluated = evaluationResult(m, fm.evals.get(m.number), fm.evalWays);
  return el('li', { class: `tr-run card md-model${m.current ? ' current' : ''}${evaluated ? ' has-eval' : ''}`, id, 'aria-labelledby': `${id}-t` },
    /* the same head on every card (#1166): name, kind and architecture on the left; the compare box (trained
       models only) and Current or Make current on the right, so the cards line up side by side */
    el('div', { class: 'tr-run-head' },
      el('h3', { id: `${id}-t` }, `m${m.number}`),
      kindChip(m),
      el('span', { class: 'tr-model' }, archName(fm, m)),
      el('div', { class: 'md-head-end' },
        isPublic(m) || isOwn(m) ? null : compareCheck({ id: `${id}-cmp`, label: `m${m.number}`, checked: fm.chosen.has(m.number), onChange: (on) => choose(fm, [m.number], on) }),
        m.current
        ? el('span', { class: 'tr-badge done md-current' }, icon('star', 14), t('md.current'))
        : el('button', { type: 'button', class: 'btn small', 'data-act': 'current', disabled: m.can_predict === false, title: m.can_predict === false ? t('md.cannot_predict') : null, onclick: () => change(fm, m, { current: true }, t('md.made_current', { n: m.number })) }, t('md.make_current')))),
    isOwn(m) ? ownMeta(m) : isPublic(m)
      ? el('p', { class: 'muted tr-meta' }, t(m.open_vocabulary ? 'md.public_meta_open' : 'md.public_meta', { date: fmtDateTime(m.created) }))
      : el('p', { class: 'muted tr-meta' }, (isImported(m) ? [originText(m), startName(m.start), fmtDateTime(m.created)] : [t('tr.dataset_short', { n: m.dataset }), startName(m.start), t('md.from_run', { n: m.run }), fmtDateTime(m.created)]).join(' · ')),
    isOwn(m) ? checkLine(m) : null,
    isOwn(m) && blockerText(m) ? el('p', { class: 'muted md-own-blocker' }, icon('info', 14), ` ${blockerText(m)}`) : null,
    m.can_predict === false ? el('p', { class: 'muted md-own-blocker' }, icon('info', 14), ` ${t('md.cannot_predict')}`) : null,
    (isPublic(m) || isOwn(m)) && Object.keys(m.mapping || {}).length
      ? el('details', { class: 'md-mapping' }, el('summary', null, tn('md.classes_n', new Set(Object.values(m.mapping || {})).size)),
        el('p', null, el('span', { class: 'muted' }, `${t('md.mapping')}: `),
          Object.entries(m.mapping || {}).map(([from, to]) => (from === to ? from : `${from} → ${to}`)).join(', ')))
      : isPublic(m) || isOwn(m) ? null : el('p', { class: 'tr-facts' },
        /* the metric value leads the card in mono (#867); the words around it stay in the text font */
        val != null ? el('strong', null, `${metricName(m.metric)} `, el('span', { class: 'md-metric-v' }, fmtMetric(val))) : null,
        val != null && isBestFold(m) ? el('span', { class: 'muted' }, ` (${t('md.best_fold')})`) : null,
        val != null && replicaText(res.replicas, m.metric) ? el('span', { class: 'muted' }, ` (${t('md.best_seed')})`) : null,
        isBestFold(m) && typeof m.value === 'number' ? el('span', { class: 'muted', title: foldsNote(test != null, res.fold_epoch === 'last'), 'data-testid': 'md-folds-mean' }, ` · ${t('md.mean_folds_value', { v: fmtMetric(m.value) })}`) : null,
        replicaText(res.replicas, m.metric) ? el('span', { class: 'muted', 'data-testid': 'md-replicas' }, ` · ${replicaText(res.replicas, m.metric)}`) : null,
        test != null ? el('span', null, ` · ${t('md.test_value', { v: fmtMetric(test) })}`, isBestFold(m) ? el('span', { class: 'muted' }, ` (${t('md.test_no_selection')})`) : null) : null,
        el('span', { class: 'muted' }, ` · ${fmtBytes(m.size || 0)}`),
        m.sha256 ? el('span', { class: 'muted md-sha', title: m.sha256 }, ` · ${t('md.sha256', { hash: m.sha256.slice(0, 8) })}`) : null),
    renamedClasses(m).length ? el('p', { class: 'muted md-renamed' }, icon('info', 14), ` ${t('md.renamed', { list: renamedClasses(m).map(([from, to]) => `${from} → ${to}`).join(', ') })}`) : null,
    el('p', { class: 'md-note' },
      m.note ? el('span', null, m.note) : el('span', { class: 'muted' }, t('md.no_note')),
      el('button', { type: 'button', class: 'icon-btn', 'data-act': 'note', 'aria-label': t('md.edit_note_aria', { n: m.number }), title: t('md.edit_note'), onclick: () => editNote(fm, m) }, icon('edit', 16))),
    el('div', { class: 'tr-actions' },
      /* the current model leads on to pre-annotation: its button is the screen's one primary (#336) */
      busy(m) || m.blocker || m.can_predict === false ? null : el('button', { type: 'button', class: `btn small${m.current ? ' primary' : ''}`, 'data-act': 'preannotate', onclick: () => { fm.showTab('annotations'); fm.ctx.panels.annotations.preannotateWith(m.number); } }, icon('star', 14), t('md.preannotate')),
      busy(m) || m.blocker || m.can_predict === false ? null : evaluateControl(m, fm.evals),
      busy(m) || m.blocker || m.can_predict === false ? null : ttaControl(m, fm.evals),
      busy(m) || m.blocker || m.can_predict === false ? null : el('button', { type: 'button', class: 'btn small', 'data-act': 'batch-predict', title: t('md.batch_predict_help'), onclick: (e) => openBatchPredict({ projectId: fm.projectId, model: m, trigger: e.currentTarget }) }, icon('upload', 14), t('md.batch_predict')),
      busy(m) || m.blocker || !offersMaps(m) ? null : el('button', { type: 'button', class: 'btn small', 'data-act': 'gradcam', title: t('md.gradcam_help'), onclick: (e) => openGradcam({ projectId: fm.projectId, model: m, trigger: e.currentTarget }) }, icon('search', 14), t('md.gradcam')),
      ...(isOwn(m) ? ownActions(fm, m) : []),
      isPublic(m) ? el('span', { class: 'muted md-export' }, t('md.public_weights')) : null,
      isPublic(m) || isOwn(m) ? null : el('a', { class: 'btn small', href: download(fm, m, 'pytorch'), download: '', 'data-act': 'pt' }, icon('download', 14), t('md.download_pt')),
      isPublic(m) || isOwn(m) ? null : el('a', { class: 'btn small', href: `/api/projects/${fm.projectId}/models/${m.number}/package`, download: '', 'data-act': 'package', title: t('md.download_package_help') }, icon('download', 14), t('md.download_package')),
      ...(isPublic(m) || isOwn(m) ? [] : exportBlocks(fm, m)),
      busy(m) ? null : el('button', { type: 'button', class: 'icon-btn danger tr-del', 'data-act': 'delete', 'aria-label': t('md.delete_aria', { n: m.number }), title: t('md.delete'), onclick: () => removeModel(fm, m) }, icon('trash', 18))),
    evaluated);
}
function comparable(fm) {
  return fm.models.filter((m) => !isPublic(m) && !isOwn(m));
}
function choose(fm, numbers, on) {
  numbers.forEach((n) => (on ? fm.chosen.add(n) : fm.chosen.delete(n)));
  fm.sig = '';
  draw(fm);
}
/* how many images of each dataset version changed after it was made (#958), read once the comparison opens */
async function ensureStale(fm) {
  if (fm.staleOf) return;
  fm.staleOf = new Map();
  try {
    const d = await api('GET', `/projects/${fm.projectId}/datasets`);
    fm.staleOf = new Map((d.versions || []).map((v) => [v.version, staleCount(v)]));
  } catch (err) { return; }   // the comparison stays, without the changed versions
  fm.sig = '';
  draw(fm);
}
function compareBlock(fm) {
  const cols = comparable(fm).filter((m) => fm.chosen.has(m.number)).sort((a, b) => a.number - b.number);
  if (cols.length < 2) return null;
  ensureStale(fm);
  const modelOf = (id) => fm.catalog.find((x) => x.id === id);
  return compareTable({
    id: 'md-compare', title: t('md.compare'), help: t('md.compare_help'), cols, resultsOf: (m) => m.results, sizeOf: (m) => m.size, versionOf: (m) => m.dataset,
    foldOf: (m) => m.fold, staleOf: (v) => fm.staleOf.get(v) || 0, fieldsOf: (m) => configFields(m, modelOf),
    sourceOf: (m) => mapSource(m.results, (fm.catalog.find((x) => x.id === m.model) || {}).family),
    head: (m) => [`m${m.number}`, m.current ? el('span', { class: 'md-star', title: t('md.current') }, icon('star', 12)) : null, el('span', { class: 'md-arch' }, archName(fm, m))],
  });
}
/* an own model (#728): what it is, its licence and where it comes from */
function ownMeta(m) {
  const facts = [t(`md.own_format_${m.format}`), m.licence ? t('md.own_licence_is', { licence: m.licence }) : t('md.own_no_licence'), m.origin || null, fmtDateTime(m.created)];
  return el('p', { class: 'muted tr-meta' }, facts.filter(Boolean).join(' · '));
}
function ownActions(fm, m) {
  if (checking(m)) {
    return [el('button', { type: 'button', class: 'btn small', 'data-act': 'own-cancel', onclick: async () => { await cancelCheck(fm.projectId, m); await load(fm, true); } }, t('md.own_check_cancel'))];
  }
  /* what an own model still needs is filled only on the current model, the one pre-annotation would use (#336) */
  const lead = (blockers) => (m.current && blockers.includes(m.blocker) ? 'btn small primary' : 'btn small');
  const settings = el('button', { type: 'button', class: lead(['settings', 'mapping', 'licence']), 'data-act': 'own-settings',
    onclick: (e) => ownSettingsDialog({ projectId: fm.projectId, model: m, catalog: fm.catalog, projectClasses: (fm.ctx.project.classes || []), archName: (x) => fm.labels[x.id] || x.id, trigger: e.currentTarget, onSaved: () => load(fm, true) }) },
  icon('edit', 14), t('md.own_settings'));
  const check = el('button', { type: 'button', class: lead(['check']), 'data-act': 'own-check',
    onclick: async () => { await startCheck(fm.projectId, m); await load(fm, true); } }, t((m.check || {}).status === 'done' ? 'md.own_check_again' : 'md.own_check'));
  return [settings, check];
}
function importPackage(fm, trigger) {
  importPackageDialog({ projectId: fm.projectId, trigger, onAdded: () => load(fm, true) });
}
function addOwn(fm, trigger) {
  ownUploadDialog({ projectId: fm.projectId, trigger, onAdded: () => load(fm, true) });
}
/* a redraw keeps the keyboard focus on the same button of the same model */
function refocus(fm, redraw) {
  const a = /** @type {HTMLElement|null} */ (document.activeElement);
  const act = a && fm.box.contains(a) && a.dataset ? a.dataset.act : null;
  const owner = act ? a.closest('li[id]') : null;
  const ownerId = owner ? owner.id : null;
  redraw();
  if (!act) return;
  const scope = (ownerId && document.getElementById(ownerId)) || fm.box;
  const again = scope.querySelector(`[data-act="${act}"]`) || scope.querySelector('[data-act]');
  if (again) again.focus();
}
async function addPublic(fm, trigger) {
  const fx = { fm, trigger };
  fx.showClashFn = () => showClash(fx);
  fx.data = undefined;
  try { fx.data = await api('GET', `/projects/${fx.fm.projectId}/models/public-catalog`); } catch (err) { toastError(err); return; }
  if (!(fx.data.models || []).length) { toast(t('md.public_none'), 'info', 5000); return; }
  addPublicStage1(fx);
}

function addPublicStage1(fx) {
  fx.st = { id: fx.data.models[0].id };
  fx.choices = el('div', { class: 'md-public-list', role: 'radiogroup', 'aria-label': t('md.public_model') });
  fx.note = el('textarea', { id: 'md-public-note', rows: '2', maxlength: '500' });
  fx.save = el('button', { type: 'submit', class: 'btn primary' }, t('md.public_add'));
  fx.err = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  fx.editor = mappingEditor({ categories: modelOf(fx).classes, projectClasses: fx.data.project_classes, initial: modelOf(fx).suggested, onChange: fx.showClashFn });
  drawChoices(fx);
  fx.mapField = el('fieldset', { class: 'field' });
  fx.licence = el('p', { class: 'hint' });
  drawMapping(fx);
  fx.dlg = el('dialog', { class: 'dialog wide', 'aria-labelledby': 'md-pub-t' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-pub-t' }, t('md.public_title')),
      el('p', { class: 'muted' }, t('md.public_intro')),
      el('fieldset', { class: 'field' }, el('legend', null, t('md.public_model')), fx.choices),
      fx.mapField,
      el('div', { class: 'field' }, el('label', { for: 'md-public-note' }, t('md.note'), el('span', { class: 'optional' }, ` · ${t('step.optional')}`)), fx.note),
      fx.licence,
      fx.err,
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => fx.dlg.close() }, t('common.cancel')), fx.save)));
  fx.dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!openVocab(fx) && showClash(fx)) return;
    const mapping = openVocab(fx) ? {} : fx.editor.mapping();
    if (!openVocab(fx) && !Object.keys(mapping).length) { fx.err.textContent = t('md.mapping_empty'); fx.err.hidden = false; return; }
    fx.save.disabled = true;
    try {
      const m = await api('POST', `/projects/${fx.fm.projectId}/models/public`, { json: { public: fx.st.id, mapping, note: fx.note.value } });
      fx.dlg.close();
      toast(t('md.public_added', { n: m.number }), 'success', 4000);
      await load(fx.fm, true);
    } catch (e2) { fx.save.disabled = false; fx.err.textContent = e2.message; fx.err.hidden = false; }
  });
  fx.dlg.addEventListener('close', () => { fx.dlg.remove(); if (fx.trigger) fx.trigger.focus(); });
  document.body.appendChild(fx.dlg);
  openModal(fx.dlg, { dirty: fieldsChanged(fx.dlg, () => (openVocab(fx) ? null : fx.editor.mapping())) });
}

function modelOf(fx) {
  return fx.data.models.find((x) => x.id === fx.st.id);
}
function openVocab(fx) {
  return !!modelOf(fx).open_vocabulary;
} // looks for the classes by name: no mapping (#625)
/* a category goes to one class only: the first one chosen for two classes is said */
function showClash(fx) {
  const c = fx.editor.clash();
  fx.err.textContent = c ? t('md.mapping_duplicate', { category: c.category, classes: c.classes.join(', ') }) : '';
  fx.err.hidden = !c;
  return !!c;
}
function drawChoices(fx) {
  fill(fx.choices, ...fx.data.models.map((m) => {
    const id = `md-pub-${m.id}`;
    const input = el('input', { type: 'radio', name: 'md-pub', id, value: m.id, checked: m.id === fx.st.id, onchange: () => { fx.st.id = m.id; drawChoices(fx); fx.editor.reset(m.classes, m.suggested); drawMapping(fx); showClash(fx); } });
    return el('label', { class: `md-public-choice${m.id === fx.st.id ? ' selected' : ''}`, for: id }, input,
      el('span', { class: 'md-public-text' }, el('strong', null, m.label),
        el('span', { class: 'muted' }, `${tr(`md.pub.${m.id}`, m.note)} · ${publicStats(m)}`)));
  }));
}
function drawMapping(fx) {
  fill(fx.mapField, el('legend', null, t('md.mapping')), openVocab(fx) ? el('p', { class: 'hint md-open-vocab' }, tn('md.public_open_vocab', fx.data.project_classes.length)) : fx.editor.node);
  fx.licence.textContent = t(publicLicenceKey(modelOf(fx)));
}
function draw(fm) {
  const s = JSON.stringify(fm.models) + fm.publicAvailable + [...fm.chosen].join(',') + fm.evals.signature();
  if (s === fm.sig) return;
  fm.sig = s;
  fm.publicBtn.hidden = fm.publicAvailable === false;  // no public model for this type: nothing to add
  if (!fm.models.length) {
    fm.mdActions.hidden = true;  // the two ways to get a model are offered in the empty state instead
    fill(fm.box, emptyState('star', fm.publicAvailable === false ? t('md.empty_no_public') : t('md.empty'),
      fm.publicAvailable === false ? null : el('button', { type: 'button', class: 'btn primary', onclick: (e) => addPublic(fm, e.currentTarget) }, t('md.public_add_button')),
      el('button', { type: 'button', class: 'btn', onclick: (e) => addOwn(fm, e.currentTarget) }, t('md.own_add_button')),
      el('button', { type: 'button', class: 'btn', onclick: (e) => importPackage(fm, e.currentTarget) }, t('md.import_package')),
      el('a', { class: fm.publicAvailable === false ? 'btn primary' : 'btn', href: '#training' }, t('md.go_training'))));
    return;
  }
  fm.mdActions.hidden = false;
  refocus(fm, () => fill(fm.box, ...[
    comparable(fm).length >= 2
      ? compareBar({ prefix: 'md-cmp', chosen: comparable(fm).filter((m) => fm.chosen.has(m.number)).length, total: comparable(fm).length,
        onAll: (on) => choose(fm, comparable(fm).map((m) => m.number), on), onClear: () => choose(fm, [...fm.chosen], false) })
      : null,
    el('ul', { class: 'tr-cards' }, ...fm.models.map((m) => card(fm, m))),
    compareBlock(fm),
    fm.models.some((m) => !isPublic(m) && exportFormats(fm, m).length) ? el('p', { class: 'muted md-help' }, icon('info', 14), t('md.export_help')) : null,
  ].filter(Boolean)));
}
async function read(fm) {
  try {
    await ensureLabels(fm);
    await ensurePublic(fm);
    const d = await api('GET', `/projects/${fm.projectId}/models`);
    fm.models = d.models || [];
    await fm.evals.sync(fm.models.map((m) => m.number));
    fm.ctx.modelCount = fm.models.length;
    fm.ctx.models = fm.models;   // the overview lists them (#861)
    fm.ctx.currentModel = d.current;
    fm.renderStepper();
    draw(fm);
  } catch (err) { if (!fm.quiet) toastError(err); }
  fm.quiet = true;
  return !fm.node.hidden && (fm.models.some(busy) || fm.models.some(checking) || fm.evals.busy());
}
function load(fm, isQuiet = false) { fm.quiet = isQuiet; return fm.poller.start(); }
