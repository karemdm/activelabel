// @ts-check
/* Step 6, Models: the saved models (from training runs, public ones and own ones sent as a file, #728), comparing the
 * chosen ones, downloading, choosing the current one and pre-annotating with one. */
import { mappingEditor } from './class_mapping.js';
import { compareBar, compareCheck, compareTable, isBestFold, mapSource } from './compare.js';
import { evaluateControl, evaluationResult, evaluationStore, openApp, ttaControl } from './model_evaluation.js';
import { modelName } from './model_picker.js';
import { blockerText, cancelCheck, checkLine, checking, isOwn, ownSettingsDialog, ownUploadDialog, startCheck } from './own_model.js';
import { openLicence } from './training.js';
import { api } from '../shell/api.js';
import { confirmDialog, fieldsChanged, openModal } from '../shell/dialogs.js';
import { add, el, fill, icon, redraw } from '../shell/dom.js';
import { fmtBytes, fmtDateTime, fmtMetric, nf3, num, t, tn, tr } from '../shell/i18n.js';
import { poll } from '../shell/poll.js';
import { toast, toastError } from '../shell/toast.js';
import { emptyState } from '../shell/widgets.js';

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
  const { ctx, projectId, renderStepper, showTab } = page;
  const node = el('section', { class: 'panel', id: 'panel-models', 'aria-labelledby': 'h-models' });
  const panel = { node, mounted: false };
  const box = el('div', { class: 'md-body' });
  const announcer = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  const labels = {};
  let catalog = [];
  let models = [];
  let quiet = false;   // the reads after the first one do not toast their errors
  let sig = '';
  /* the evaluation of each model (#611): its job, and what it found */
  const evals = evaluationStore(projectId, () => {
    sig = '';
    draw();
    if (evals.busy()) { quiet = true; poller.start(1000); }
  });
  const evalWays = {
    worst: (ids, n) => { ctx.panels.images.showIds(ids, n); showTab('images', true); },
    openApp: (result) => openApp(page, result),
  };
  const metricName = (m) => tr(`tr.metric.${m}`, String(m).replace(/_/g, ' '));
  const startName = (s) => tr(`tr.start_${s}`, s);
  /* the catalogue's name first, in the one style of every screen (#668); a public or own model keeps its own */
  const archName = (m) => (isOwn(m) ? m.label : labels[m.model]) || m.label || m.model;
  const isPublic = (m) => m.source === 'public';
  const busy = (m) => Object.values(m.exports || {}).some((e) => e && (e.status === 'queued' || e.status === 'running'));
  const download = (m, kind) => `/api/projects/${projectId}/models/${m.number}/download/${kind}`;

  /* whether the catalogue has public models for this project type (asked once; null = not known yet) */
  let publicAvailable = null;
  async function ensurePublic() {
    if (publicAvailable !== null) return;
    try {
      publicAvailable = ((await api('GET', `/projects/${projectId}/models/public-catalog`)).models || []).length > 0;
    } catch (err) { publicAvailable = true; }  // the button stays and says why when it is used
  }

  async function ensureLabels() {
    if (Object.keys(labels).length) return;
    try {
      const cat = await api('GET', `/training/catalog?type=${encodeURIComponent(ctx.project.task)}`);
      catalog = cat.models || [];
      catalog.forEach((x) => { labels[x.id] = modelName(x); });
    } catch (err) { /* the catalogue ids are shown instead */ }
  }

  async function change(m, body, message) {
    try {
      await api('PATCH', `/projects/${projectId}/models/${m.number}`, { json: body });
      if (message) { toast(message, 'success', 3000); announcer.textContent = message; }
    } catch (err) { toastError(err); }
    await load(true);
  }

  function editNote(m) {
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
      await change(m, { note: input.value }, t('md.note_saved'));
    });
    dlg.addEventListener('close', () => dlg.remove());
    document.body.appendChild(dlg);
    openModal(dlg);
    input.focus();
  }

  async function exportModel(m, fmt) {
    try {
      await api('POST', `/projects/${projectId}/models/${m.number}/export`, { json: { format: fmt } });
      announcer.textContent = t('md.export_queued', { format: FORMAT_NAMES[fmt] || fmt });
    } catch (err) { toastError(err); }
    await load(true);
  }

  async function removeModel(m) {
    const text = [isPublic(m) ? t('md.delete_text_public') : isOwn(m) ? t('md.delete_text_own') : t('md.delete_text'), m.current ? t('md.delete_text_current') : null].filter(Boolean).join(' ');
    const ok = await confirmDialog({ title: t('md.delete_title', { n: m.number }), text, confirmLabel: t('md.delete') });
    if (!ok) return;
    try {
      await api('DELETE', `/projects/${projectId}/models/${m.number}`, { json: { confirm: true } });
      if (m.run != null) ctx.weightless.add(m.run);
      toast(t('md.deleted', { n: m.number }), 'success', 3000);
    } catch (err) { toastError(err); }
    await load(true);
    ctx.panels.training.count();
    ctx.panels.training.refresh();
  }

  /* the export formats of the model (#326): what the server offers for its kind, and a finished export
     that a later version no longer offers stays downloadable */
  const FORMAT_NAMES = { onnx: 'ONNX', torchscript: 'TorchScript' };
  const exportFormats = (m) => [...new Set([...(m.export_formats || []), ...Object.keys(m.exports || {}).filter((f) => FORMAT_NAMES[f] && m.exports[f].status === 'done')])];
  function exportBlock(m, fmt) {
    const e = (m.exports || {})[fmt] || {};
    const format = FORMAT_NAMES[fmt] || fmt;
    if (e.status === 'queued' || e.status === 'running') {
      const text = e.status === 'queued' ? t('md.export_queued', { format }) : e.message && e.message.startsWith('train_env_install:') ? t('md.installing', { pkg: e.message.split(':')[1] }) : t('md.exporting', { format });
      return el('span', { class: 'md-export busy', 'data-format': fmt }, el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), text);
    }
    if (e.status === 'done') {
      return el('a', { class: 'btn small', href: download(m, fmt), download: '', 'data-act': fmt }, icon('download', 14), format, el('span', { class: 'muted' }, ` · ${fmtBytes(e.size || 0)}`));
    }
    return el('span', { class: 'md-export', 'data-format': fmt },
      el('button', { type: 'button', class: 'btn small', 'data-act': `export-${fmt}`, onclick: () => exportModel(m, fmt) }, t(e.status === 'failed' ? 'md.retry_export' : 'md.export_as', { format })),
      e.status === 'failed' ? el('span', { class: 'tr-fail' }, icon('error', 14), el('span', null, e.error === 'interrupted' ? t('md.interrupted') : e.error || '')) : null);
  }
  function exportBlocks(m) {
    const formats = exportFormats(m);
    return formats.length ? formats.map((fmt) => exportBlock(m, fmt)) : [el('span', { class: 'muted md-export' }, t('md.export_later'))];
  }

  /* the classes renamed since the model was trained: [name it was trained with, name now] (#521) */
  const renamedClasses = (m) => (m.trained_classes || []).map((c, i) => [c, (m.classes || [])[i]]).filter(([from, to]) => to && from !== to);

  /* the kind of a model as a chip in its card's head (#867): trained here, public or own */
  function kindChip(m) {
    const kind = isOwn(m) ? 'own' : isPublic(m) ? 'public' : 'trained';
    return el('span', { class: `md-kind kind-${kind}`, 'data-kind': kind }, t(`md.${kind}_badge`));
  }

  function card(m) {
    const res = m.results || {};
    const val = (res.val || {})[m.metric];
    const test = (res.test || {})[m.metric];
    const id = `model-${m.number}`;
    const evaluated = evaluationResult(m, evals.get(m.number), evalWays);
    return el('li', { class: `tr-run card md-model${m.current ? ' current' : ''}${evaluated ? ' has-eval' : ''}`, id, 'aria-labelledby': `${id}-t` },
      /* the same head on every card (#1166): name, kind and architecture on the left; the compare box (trained
         models only) and Current or Make current on the right, so the cards line up side by side */
      el('div', { class: 'tr-run-head' },
        el('h3', { id: `${id}-t` }, `m${m.number}`),
        kindChip(m),
        el('span', { class: 'tr-model' }, archName(m)),
        el('div', { class: 'md-head-end' },
          isPublic(m) || isOwn(m) ? null : compareCheck({ id: `${id}-cmp`, label: `m${m.number}`, checked: chosen.has(m.number), onChange: (on) => choose([m.number], on) }),
          m.current
          ? el('span', { class: 'tr-badge done md-current' }, icon('star', 14), t('md.current'))
          : el('button', { type: 'button', class: 'btn small', 'data-act': 'current', disabled: m.can_predict === false, title: m.can_predict === false ? t('md.cannot_predict') : null, onclick: () => change(m, { current: true }, t('md.made_current', { n: m.number })) }, t('md.make_current')))),
      isOwn(m) ? ownMeta(m) : isPublic(m)
        ? el('p', { class: 'muted tr-meta' }, t(m.open_vocabulary ? 'md.public_meta_open' : 'md.public_meta', { date: fmtDateTime(m.created) }))
        : el('p', { class: 'muted tr-meta' }, [t('tr.dataset_short', { n: m.dataset }), startName(m.start), t('md.from_run', { n: m.run }), fmtDateTime(m.created)].join(' · ')),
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
          isBestFold(m) && typeof m.value === 'number' ? el('span', { class: 'muted' }, ` · ${t('md.mean_folds_value', { v: fmtMetric(m.value) })}`) : null,
          test != null ? el('span', null, ` · ${t('md.test_value', { v: fmtMetric(test) })}`) : null,
          el('span', { class: 'muted' }, ` · ${fmtBytes(m.size || 0)}`)),
      renamedClasses(m).length ? el('p', { class: 'muted md-renamed' }, icon('info', 14), ` ${t('md.renamed', { list: renamedClasses(m).map(([from, to]) => `${from} → ${to}`).join(', ') })}`) : null,
      el('p', { class: 'md-note' },
        m.note ? el('span', null, m.note) : el('span', { class: 'muted' }, t('md.no_note')),
        el('button', { type: 'button', class: 'icon-btn', 'data-act': 'note', 'aria-label': t('md.edit_note_aria', { n: m.number }), title: t('md.edit_note'), onclick: () => editNote(m) }, icon('edit', 16))),
      el('div', { class: 'tr-actions' },
        /* the current model leads on to pre-annotation: its button is the screen's one primary (#336) */
        busy(m) || m.blocker || m.can_predict === false ? null : el('button', { type: 'button', class: `btn small${m.current ? ' primary' : ''}`, 'data-act': 'preannotate', onclick: () => { showTab('annotations'); ctx.panels.annotations.preannotateWith(m.number); } }, icon('star', 14), t('md.preannotate')),
        busy(m) || m.blocker || m.can_predict === false ? null : evaluateControl(m, evals),
        busy(m) || m.blocker || m.can_predict === false ? null : ttaControl(m, evals),
        ...(isOwn(m) ? ownActions(m) : []),
        isPublic(m) ? el('span', { class: 'muted md-export' }, t('md.public_weights')) : null,
        isPublic(m) || isOwn(m) ? null : el('a', { class: 'btn small', href: download(m, 'pytorch'), download: '', 'data-act': 'pt' }, icon('download', 14), t('md.download_pt')),
        ...(isPublic(m) || isOwn(m) ? [] : exportBlocks(m)),
        busy(m) ? null : el('button', { type: 'button', class: 'icon-btn danger tr-del', 'data-act': 'delete', 'aria-label': t('md.delete_aria', { n: m.number }), title: t('md.delete'), onclick: () => removeModel(m) }, icon('trash', 18))),
      evaluated);
  }

  /* the models chosen for the comparison (#214): only trained ones have metrics to compare */
  const chosen = new Set();
  const comparable = () => models.filter((m) => !isPublic(m) && !isOwn(m));
  function choose(numbers, on) {
    numbers.forEach((n) => (on ? chosen.add(n) : chosen.delete(n)));
    sig = '';
    draw();
  }
  function compareBlock() {
    const cols = comparable().filter((m) => chosen.has(m.number)).sort((a, b) => a.number - b.number);
    if (cols.length < 2) return null;
    return compareTable({
      id: 'md-compare', title: t('md.compare'), help: t('md.compare_help'), cols, resultsOf: (m) => m.results, sizeOf: (m) => m.size, versionOf: (m) => m.dataset,
      sourceOf: (m) => mapSource(m.results, (catalog.find((x) => x.id === m.model) || {}).family),
      head: (m) => [`m${m.number}`, m.current ? el('span', { class: 'md-star', title: t('md.current') }, icon('star', 12)) : null, el('span', { class: 'md-arch' }, archName(m))],
    });
  }

  /* an own model (#728): what it is, its licence and where it comes from */
  function ownMeta(m) {
    const facts = [t(`md.own_format_${m.format}`), m.licence ? t('md.own_licence_is', { licence: m.licence }) : t('md.own_no_licence'), m.origin || null, fmtDateTime(m.created)];
    return el('p', { class: 'muted tr-meta' }, facts.filter(Boolean).join(' · '));
  }
  function ownActions(m) {
    if (checking(m)) {
      return [el('button', { type: 'button', class: 'btn small', 'data-act': 'own-cancel', onclick: async () => { await cancelCheck(projectId, m); await load(true); } }, t('md.own_check_cancel'))];
    }
    /* what an own model still needs is filled only on the current model, the one pre-annotation would use (#336) */
    const lead = (blockers) => (m.current && blockers.includes(m.blocker) ? 'btn small primary' : 'btn small');
    const settings = el('button', { type: 'button', class: lead(['settings', 'mapping', 'licence']), 'data-act': 'own-settings',
      onclick: (e) => ownSettingsDialog({ projectId, model: m, catalog, projectClasses: (ctx.project.classes || []), archName: (x) => labels[x.id] || x.id, trigger: e.currentTarget, onSaved: () => load(true) }) },
    icon('edit', 14), t('md.own_settings'));
    const check = el('button', { type: 'button', class: lead(['check']), 'data-act': 'own-check',
      onclick: async () => { await startCheck(projectId, m); await load(true); } }, t((m.check || {}).status === 'done' ? 'md.own_check_again' : 'md.own_check'));
    return [settings, check];
  }
  function addOwn(trigger) {
    ownUploadDialog({ projectId, trigger, onAdded: () => load(true) });
  }

  /* a redraw keeps the keyboard focus on the same button of the same model */
  function refocus(redraw) {
    const a = /** @type {HTMLElement|null} */ (document.activeElement);
    const act = a && box.contains(a) && a.dataset ? a.dataset.act : null;
    const owner = act ? a.closest('li[id]') : null;
    const ownerId = owner ? owner.id : null;
    redraw();
    if (!act) return;
    const scope = (ownerId && document.getElementById(ownerId)) || box;
    const again = scope.querySelector(`[data-act="${act}"]`) || scope.querySelector('[data-act]');
    if (again) again.focus();
  }

  async function addPublic(trigger) {
    let data;
    try { data = await api('GET', `/projects/${projectId}/models/public-catalog`); } catch (err) { toastError(err); return; }
    if (!(data.models || []).length) { toast(t('md.public_none'), 'info', 5000); return; }
    const st = { id: data.models[0].id };
    const modelOf = () => data.models.find((x) => x.id === st.id);
    const openVocab = () => !!modelOf().open_vocabulary;   // looks for the classes by name: no mapping (#625)
    const licenceOf = () => modelOf().licence || null;   // YOLO-World: the Ultralytics licence, as for training (#213)
    const choices = el('div', { class: 'md-public-list', role: 'radiogroup', 'aria-label': t('md.public_model') });
    const note = el('textarea', { id: 'md-public-note', rows: '2', maxlength: '500' });
    const save = el('button', { type: 'submit', class: 'btn primary' }, t('md.public_add'));
    const err = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
    /* a category goes to one class only: the first one chosen for two classes is said */
    function showClash() {
      const c = editor.clash();
      err.textContent = c ? t('md.mapping_duplicate', { category: c.category, classes: c.classes.join(', ') }) : '';
      err.hidden = !c;
      return !!c;
    }
    const editor = mappingEditor({ categories: modelOf().classes, projectClasses: data.project_classes, initial: modelOf().suggested, onChange: showClash });
    function drawChoices() {
      fill(choices, ...data.models.map((m) => {
        const id = `md-pub-${m.id}`;
        const input = el('input', { type: 'radio', name: 'md-pub', id, value: m.id, checked: m.id === st.id, onchange: () => { st.id = m.id; drawChoices(); editor.reset(m.classes, m.suggested); drawMapping(); showClash(); } });
        return el('label', { class: `md-public-choice${m.id === st.id ? ' selected' : ''}`, for: id }, input,
          el('span', { class: 'md-public-text' }, el('strong', null, m.label),
            el('span', { class: 'muted' }, `${tr(`md.pub.${m.id}`, m.note)} · ${publicStats(m)}`)));
      }));
    }
    drawChoices();
    const mapField = el('fieldset', { class: 'field' });
    const licence = el('p', { class: 'hint' });
    function drawMapping() {
      fill(mapField, el('legend', null, t('md.mapping')), openVocab() ? el('p', { class: 'hint md-open-vocab' }, tn('md.public_open_vocab', data.project_classes.length)) : editor.node);
      const lic = licenceOf();
      licence.textContent = lic ? `${t('md.public_license_agpl', { name: lic.name })}${lic.accepted ? '' : ` ${t('md.public_license_ask', { name: lic.name })}`}`
        : t(publicLicenceKey(modelOf()));
    }
    drawMapping();
    const dlg = el('dialog', { class: 'dialog wide', 'aria-labelledby': 'md-pub-t' },
      el('form', { class: 'dialog-body form', method: 'dialog' },
        el('h2', { id: 'md-pub-t' }, t('md.public_title')),
        el('p', { class: 'muted' }, t('md.public_intro')),
        el('fieldset', { class: 'field' }, el('legend', null, t('md.public_model')), choices),
        mapField,
        el('div', { class: 'field' }, el('label', { for: 'md-public-note' }, t('md.note'), el('span', { class: 'optional' }, ` · ${t('step.optional')}`)), note),
        licence,
        err,
        el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')), save)));
    dlg.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!openVocab() && showClash()) return;
      const mapping = openVocab() ? {} : editor.mapping();
      if (!openVocab() && !Object.keys(mapping).length) { err.textContent = t('md.mapping_empty'); err.hidden = false; return; }
      const lic = licenceOf();
      if (lic && !lic.accepted) {   // accepted first, then added at once
        openLicence(lic, () => {
          data.models.forEach((m) => { if (m.licence && m.licence.id === lic.id) m.licence.accepted = true; });
          drawMapping();
          dlg.querySelector('form').requestSubmit();
        });
        return;
      }
      save.disabled = true;
      try {
        const m = await api('POST', `/projects/${projectId}/models/public`, { json: { public: st.id, mapping, note: note.value } });
        dlg.close();
        toast(t('md.public_added', { n: m.number }), 'success', 4000);
        await load(true);
      } catch (e2) { save.disabled = false; err.textContent = e2.message; err.hidden = false; }
    });
    dlg.addEventListener('close', () => { dlg.remove(); if (trigger) trigger.focus(); });
    document.body.appendChild(dlg);
    openModal(dlg, { dirty: fieldsChanged(dlg, () => (openVocab() ? null : editor.mapping())) });   // asks before losing a mapping (#852)
  }

  function draw() {
    const s = JSON.stringify(models) + publicAvailable + [...chosen].join(',') + evals.signature();
    if (s === sig) return;
    sig = s;
    publicBtn.hidden = publicAvailable === false;  // no public model for this type: nothing to add
    if (!models.length) {
      mdActions.hidden = true;  // the two ways to get a model are offered in the empty state instead
      fill(box, emptyState('star', publicAvailable === false ? t('md.empty_no_public') : t('md.empty'),
        publicAvailable === false ? null : el('button', { type: 'button', class: 'btn primary', onclick: (e) => addPublic(e.currentTarget) }, t('md.public_add_button')),
        el('button', { type: 'button', class: 'btn', onclick: (e) => addOwn(e.currentTarget) }, t('md.own_add_button')),
        el('a', { class: publicAvailable === false ? 'btn primary' : 'btn', href: '#training' }, t('md.go_training'))));
      return;
    }
    mdActions.hidden = false;
    refocus(() => fill(box, ...[
      comparable().length >= 2
        ? compareBar({ prefix: 'md-cmp', chosen: comparable().filter((m) => chosen.has(m.number)).length, total: comparable().length,
          onAll: (on) => choose(comparable().map((m) => m.number), on), onClear: () => choose([...chosen], false) })
        : null,
      el('ul', { class: 'tr-cards' }, ...models.map(card)),
      compareBlock(),
      models.some((m) => !isPublic(m) && exportFormats(m).length) ? el('p', { class: 'muted md-help' }, icon('info', 14), t('md.export_help')) : null,
    ].filter(Boolean)));
  }

  async function read() {
    try {
      await ensureLabels();
      await ensurePublic();
      const d = await api('GET', `/projects/${projectId}/models`);
      models = d.models || [];
      await evals.sync(models.map((m) => m.number));
      ctx.modelCount = models.length;
      ctx.models = models;   // the overview lists them (#861)
      ctx.currentModel = d.current;
      renderStepper();
      draw();
    } catch (err) { if (!quiet) toastError(err); }
    quiet = true;
    return !node.hidden && (models.some(busy) || models.some(checking) || evals.busy());
  }
  const poller = poll(read, { every: 2000, tries: Infinity });
  const load = (isQuiet = false) => { quiet = isQuiet; return poller.start(); };

  const publicBtn = el('button', { type: 'button', class: 'btn', onclick: (e) => addPublic(e.currentTarget) }, t('md.public_add_button'));
  const mdActions = el('div', { class: 'md-head-actions' },
    publicBtn,
    el('button', { type: 'button', class: 'btn', 'data-act': 'own-add', onclick: (e) => addOwn(e.currentTarget) }, icon('upload', 14), t('md.own_add_button')),
    el('a', { class: 'btn', href: '#training' }, t('md.go_training')));
  add(node,
    el('div', { class: 'ds-head' },
      el('div', null, el('h2', { id: 'h-models' }, t('step.models')), el('p', { class: 'muted' }, t('md.intro'))),
      mdActions),
    announcer,
    box);
  panel.mount = () => load();
  panel.show = () => load(true);
  /** The project changed (its task type may have): model names come from the new catalogue. */
  panel.refresh = () => {
    for (const id of Object.keys(labels)) delete labels[id];
    publicAvailable = null;
    if (panel.mounted) load(true);
  };
  panel.count = async () => {
    try {
      const d = await api('GET', `/projects/${projectId}/models`);
      ctx.models = d.models || [];
      ctx.modelCount = ctx.models.length;
      ctx.currentModel = d.current;
      renderStepper();
    } catch (err) { /* the status stays "no models" */ }
  };
  return panel;
}
