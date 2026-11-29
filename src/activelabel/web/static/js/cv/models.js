/* Step 6, Models: the saved models (from training runs and public ones), comparing the chosen ones, downloading,
 * choosing the current one and pre-annotating with one. */
import { compareBar, compareCheck, compareTable, isBestFold } from './compare.js';
import { evaluateControl, evaluationResult, evaluationStore, openApp } from './model_evaluation.js';
import { modelName } from './model_picker.js';
import { api } from '../shell/api.js';
import { confirmDialog, openModal } from '../shell/dialogs.js';
import { add, el, fill, icon, redraw } from '../shell/dom.js';
import { fmtBytes, fmtDateTime, nf3, num, t, tn, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { emptyState } from '../shell/widgets.js';

export function modelsPanel(page) {
  const { ctx, projectId, renderStepper, showTab } = page;
  const node = el('section', { class: 'panel', id: 'panel-models', 'aria-labelledby': 'h-models' });
  const panel = { node, mounted: false };
  const box = el('div', { class: 'md-body' });
  const announcer = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  const labels = {};
  let models = [];
  let timer = null;
  let sig = '';
  /* the evaluation of each model (#611): its job, and what it found */
  const evals = evaluationStore(projectId, () => {
    sig = '';
    draw();
    if (evals.busy()) { clearTimeout(timer); timer = setTimeout(() => load(true), 1000); }
  });
  const evalWays = {
    worst: (ids, n) => { ctx.panels.images.showIds(ids, n); showTab('images', true); },
    openApp: (result) => openApp(page, result),
  };
  const metricName = (m) => tr(`tr.metric.${m}`, String(m).replace(/_/g, ' '));
  const startName = (s) => tr(`tr.start_${s}`, s);
  /* the catalogue's name first, in the one style of every screen (#668); a public model keeps its own */
  const archName = (m) => labels[m.model] || m.label || m.model;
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
      (cat.models || []).forEach((x) => { labels[x.id] = modelName(x); });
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
        el('div', { class: 'form-actions' }, save, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')))));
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
    const text = [isPublic(m) ? t('md.delete_text_public') : t('md.delete_text'), m.current ? t('md.delete_text_current') : null].filter(Boolean).join(' ');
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

  function card(m) {
    const res = m.results || {};
    const val = (res.val || {})[m.metric];
    const test = (res.test || {})[m.metric];
    const id = `model-${m.number}`;
    const evaluated = evaluationResult(m, evals.get(m.number), evalWays);
    return el('li', { class: `tr-run card md-model${m.current ? ' current' : ''}${evaluated ? ' has-eval' : ''}`, id, 'aria-labelledby': `${id}-t` },
      el('div', { class: 'tr-run-head' },
        isPublic(m) ? null : compareCheck({ id: `${id}-cmp`, label: `m${m.number}`, checked: chosen.has(m.number), onChange: (on) => choose([m.number], on) }),
        el('h3', { id: `${id}-t` }, `m${m.number}`),
        el('span', { class: 'tr-model' }, archName(m)),
        m.current
          ? el('span', { class: 'tr-badge done md-current' }, icon('star', 14), t('md.current'))
          : el('button', { type: 'button', class: 'btn small', 'data-act': 'current', onclick: () => change(m, { current: true }, t('md.made_current', { n: m.number })) }, t('md.make_current'))),
      isPublic(m)
        ? el('p', { class: 'muted tr-meta' }, el('span', { class: 'md-public' }, t('md.public_badge')), ` ${t('md.public_meta', { date: fmtDateTime(m.created) })}`)
        : el('p', { class: 'muted tr-meta' }, [t('tr.dataset_short', { n: m.dataset }), startName(m.start), t('md.from_run', { n: m.run }), fmtDateTime(m.created)].join(' · ')),
      isPublic(m)
        ? el('details', { class: 'md-mapping' }, el('summary', null, tn('md.classes_n', new Set(Object.values(m.mapping || {})).size)),
          el('p', null, el('span', { class: 'muted' }, `${t('md.mapping')}: `),
            Object.entries(m.mapping || {}).map(([from, to]) => (from === to ? from : `${from} → ${to}`)).join(', ')))
        : el('p', { class: 'tr-facts' },
          val != null ? el('strong', null, `${metricName(m.metric)} ${nf3.format(val)}`) : null,
          val != null && isBestFold(m) ? el('span', { class: 'muted' }, ` (${t('md.best_fold')})`) : null,
          isBestFold(m) && typeof m.value === 'number' ? el('span', { class: 'muted' }, ` · ${t('md.mean_folds_value', { v: nf3.format(m.value) })}`) : null,
          test != null ? el('span', null, ` · ${t('md.test_value', { v: nf3.format(test) })}`) : null,
          el('span', { class: 'muted' }, ` · ${fmtBytes(m.size || 0)}`)),
      renamedClasses(m).length ? el('p', { class: 'muted md-renamed' }, icon('info', 14), ` ${t('md.renamed', { list: renamedClasses(m).map(([from, to]) => `${from} → ${to}`).join(', ') })}`) : null,
      el('p', { class: 'md-note' },
        m.note ? el('span', null, m.note) : el('span', { class: 'muted' }, t('md.no_note')),
        el('button', { type: 'button', class: 'icon-btn', 'data-act': 'note', 'aria-label': t('md.edit_note_aria', { n: m.number }), title: t('md.edit_note'), onclick: () => editNote(m) }, icon('edit', 16))),
      el('div', { class: 'tr-actions' },
        busy(m) ? null : el('button', { type: 'button', class: 'btn small', 'data-act': 'preannotate', onclick: () => { showTab('annotations'); ctx.panels.annotations.preannotateWith(m.number); } }, icon('star', 14), t('md.preannotate')),
        busy(m) ? null : evaluateControl(m, evals),
        isPublic(m) ? el('span', { class: 'muted md-export' }, t('md.public_weights')) : null,
        isPublic(m) ? null : el('a', { class: 'btn small', href: download(m, 'pytorch'), download: '', 'data-act': 'pt' }, icon('download', 14), t('md.download_pt')),
        ...(isPublic(m) ? [] : exportBlocks(m)),
        busy(m) ? null : el('button', { type: 'button', class: 'icon-btn danger tr-del', 'data-act': 'delete', 'aria-label': t('md.delete_aria', { n: m.number }), title: t('md.delete'), onclick: () => removeModel(m) }, icon('trash', 18))),
      evaluated);
  }

  /* the models chosen for the comparison (#214): only trained ones have metrics to compare */
  const chosen = new Set();
  const comparable = () => models.filter((m) => !isPublic(m));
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
      head: (m) => [`m${m.number}`, m.current ? el('span', { class: 'md-star', title: t('md.current') }, icon('star', 12)) : null, el('span', { class: 'md-arch' }, archName(m))],
    });
  }

  /* a redraw keeps the keyboard focus on the same button of the same model */
  function refocus(redraw) {
    const a = document.activeElement;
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
    const st = { id: data.models[0].id, map: {} };
    const modelOf = () => data.models.find((x) => x.id === st.id);
    const choices = el('div', { class: 'md-public-list', role: 'radiogroup', 'aria-label': t('md.public_model') });
    const mapBox = el('div', { class: 'md-map' });
    const note = el('textarea', { id: 'md-public-note', rows: '2', maxlength: '500' });
    const save = el('button', { type: 'submit', class: 'btn primary' }, t('md.public_add'));
    const err = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
    /* st.map: project class -> the public categories chosen for it (several may name one class). Returns the first category chosen for two project classes ({category, classes}), or null: a category goes to one class only */
    function clash() {
      const by = {};
      for (const [cls, froms] of Object.entries(st.map)) for (const from of froms) (by[from] = by[from] || []).push(cls);
      const found = Object.entries(by).find(([, classes]) => classes.length > 1);
      return found ? { category: found[0], classes: found[1] } : null;
    }
    function showClash() {
      const c = clash();
      err.textContent = c ? t('md.mapping_duplicate', { category: c.category, classes: c.classes.join(', ') }) : '';
      err.hidden = !c;
      return !!c;
    }
    function suggested() {
      /* project class -> the public categories suggested for it (same name) */
      const out = {};
      for (const [from, to] of Object.entries(modelOf().suggested || {})) (out[to] = out[to] || []).push(from);
      return out;
    }
    function drawChoices() {
      fill(choices, ...data.models.map((m) => {
        const id = `md-pub-${m.id}`;
        const input = el('input', { type: 'radio', name: 'md-pub', id, value: m.id, checked: m.id === st.id, onchange: () => { st.id = m.id; st.map = suggested(); drawMap(); showClash(); } });
        return el('label', { class: `md-public-choice${m.id === st.id ? ' selected' : ''}`, for: id }, input,
          el('span', { class: 'md-public-text' }, el('strong', null, m.label),
            el('span', { class: 'muted' }, `${tr(`md.pub.${m.id}`, m.note)} · ${t('md.public_stats', { map: nf3.format(m.box_map), mb: num(m.size_mb) })}`)));
      }));
    }
    let mapOpen = false;
    const linked = () => data.project_classes.filter((cls) => (st.map[cls] || []).length).length;
    const mapLine = () => t('md.mapping_summary', { n: num(linked()), total: num(data.project_classes.length) });
    /* one row per project class (#650): its categories as chips, each with its own remove button, a list and Add
       for one more (a category another class has is shown, disabled, with that class) and Clear. No Ctrl needed,
       and the list adds nothing by itself: typing or arrowing through it only moves the choice. */
    function owner(category) {
      return Object.keys(st.map).find((cls) => st.map[cls].includes(category)) || null;
    }
    function setCategories(cls, list, focusId) {
      st.map[cls] = list;
      drawRows();
      showClash();
      const again = document.getElementById(focusId);
      if (again) again.focus();
    }
    let rows = null;
    let line = null;
    function mapRow(cls, k) {
      const id = `md-map-${k}`;
      const mine = st.map[cls] || [];
      const adder = el('select', { id, class: 'tr-select md-map-add' },
        el('option', { value: '' }, t('md.mapping_add')),
        ...modelOf().classes.filter((c) => !mine.includes(c)).map((c) => {
          const other = owner(c);
          return el('option', { value: c, disabled: !!other }, other ? t('md.mapping_used', { category: c, cls: other }) : c);
        }));
      const chips = mine.length
        ? el('ul', { class: 'chips md-map-chips', 'aria-label': t('md.mapping_of', { cls }) }, ...mine.map((c) => el('li', { class: 'chip' }, c,
          el('button', { type: 'button', class: 'chip-x', 'aria-label': t('md.mapping_remove', { category: c, cls }), onclick: () => setCategories(cls, mine.filter((x) => x !== c), id) }, icon('close', 12)))))
        : el('p', { class: 'muted md-map-none' }, t('md.mapping_unused'));
      const clear = mine.length
        ? el('button', { type: 'button', class: 'btn small md-map-clear', 'aria-label': t('md.mapping_clear_label', { cls }), onclick: () => setCategories(cls, [], id) }, t('md.mapping_clear'))
        : null;
      const addBtn = el('button', { type: 'button', class: 'btn small md-map-addbtn', 'aria-label': t('md.mapping_add_label', { cls }),
        onclick: () => { if (adder.value) setCategories(cls, [...mine, adder.value], id); else adder.focus(); } }, t('md.mapping_add_button'));
      return el('div', { class: 'md-map-row' }, el('label', { for: id }, cls), el('div', { class: 'md-map-cell' }, el('div', { class: 'md-map-chipline' }, chips, clear), el('div', { class: 'md-map-tools' }, adder, addBtn)));
    }
    function drawRows() {
      fill(rows, ...data.project_classes.map(mapRow));
      line.textContent = mapLine();
    }
    function drawMap() {
      drawChoices();
      line = el('span', null, mapLine());
      rows = el('div', { class: 'md-map-rows' });
      drawRows();
      const box = el('details', { class: 'md-map', open: mapOpen || !linked() },
        el('summary', null, line, el('span', { class: 'md-map-review' }, t('md.mapping_review'))), rows);
      box.addEventListener('toggle', () => { mapOpen = box.open; });
      fill(mapBox, el('p', { class: 'hint' }, t('md.mapping_help')), box);
    }
    st.map = suggested();
    drawMap();
    const dlg = el('dialog', { class: 'dialog wide', 'aria-labelledby': 'md-pub-t' },
      el('form', { class: 'dialog-body form', method: 'dialog' },
        el('h2', { id: 'md-pub-t' }, t('md.public_title')),
        el('p', { class: 'muted' }, t('md.public_intro')),
        el('fieldset', { class: 'field' }, el('legend', null, t('md.public_model')), choices),
        el('fieldset', { class: 'field' }, el('legend', null, t('md.mapping')), mapBox),
        el('div', { class: 'field' }, el('label', { for: 'md-public-note' }, t('md.note'), el('span', { class: 'optional' }, ` · ${t('step.optional')}`)), note),
        el('p', { class: 'hint' }, t('md.public_license')),
        err,
        el('div', { class: 'form-actions' }, save, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')))));
    dlg.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (showClash()) return;
      const mapping = {};
      for (const [cls, froms] of Object.entries(st.map)) for (const from of froms) mapping[from] = cls;
      if (!Object.keys(mapping).length) { err.textContent = t('md.mapping_empty'); err.hidden = false; return; }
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
    openModal(dlg);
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

  async function load(quiet = false) {
    clearTimeout(timer);
    try {
      await ensureLabels();
      await ensurePublic();
      const d = await api('GET', `/projects/${projectId}/models`);
      models = d.models || [];
      await evals.sync(models.map((m) => m.number));
      ctx.modelCount = models.length;
      ctx.currentModel = d.current;
      renderStepper();
      draw();
    } catch (err) { if (!quiet) toastError(err); }
    if (!node.hidden && (models.some(busy) || evals.busy())) timer = setTimeout(() => load(true), 2000);
  }

  const publicBtn = el('button', { type: 'button', class: 'btn', onclick: (e) => addPublic(e.currentTarget) }, t('md.public_add_button'));
  const mdActions = el('div', { class: 'md-head-actions' },
    publicBtn,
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
      ctx.modelCount = (d.models || []).length;
      ctx.currentModel = d.current;
      renderStepper();
    } catch (err) { /* the status stays "no models" */ }
  };
  return panel;
}
