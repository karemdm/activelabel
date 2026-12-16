// @ts-check
/* Step 2, Annotations: the summary of the project's labels, importing annotation files, and the tabs of
 * pre-annotation, of the next images to annotate (active learning, #149) and of the external tools. */
import { annotateTabBlock } from './annotate_tab.js';
import { valueLabel } from './attributes.js';
import { boxMasksBlock } from './box_masks.js';
import { taskName } from '../common/names.js';
import { nextImagesBlock } from './next_images.js';
import { preannotateBlock } from './preannotate.js';
import { classColour } from '../common/class_colors.js';
import { annotateBlock } from '../../integrations/external.js';
import { toolName } from '../../integrations/tools.js';
import { api } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { fmtDateTime, num, t, tn, tr } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { blockedState, dropZone, nextStep, problemRow } from '../../shell/widgets.js';

const BARS_SHOWN = 8;
const BARS_SEARCH_FROM = 12;

export function annotationsPanel(page) {
  const fm = { page };

  stage1(fm);
  stage2(fm);
  return fm.panel;
}

function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.projectId = fm.page.projectId;
  fm.refreshProject = fm.page.refreshProject;
  fm.tabsView = fm.page.tabsView;
  fm.node = el('section', { class: 'panel', id: 'panel-annotations', hidden: true, 'aria-labelledby': 'h-annotations' });
  fm.panel = { node: fm.node, mounted: false };
  fm.fileInput = el('input', { type: 'file', multiple: true, class: 'sr-only', id: 'ann-input', tabindex: '-1' });
  fm.reportBox = el('div', { class: 'ann-report', 'aria-live': 'polite' });
  fm.gtBox = el('section', { class: 'annot-section gt-box', 'aria-label': t('ann.current') });
  fm.backupsBox = el('section', { class: 'annot-section backups-box', 'aria-label': t('ann.backups_title') });
  fm.busy = false;
  fm.annotate = annotateBlock(fm.page);
  // video tasks: files made for a video are matched to the frames of the chosen task
  fm.videoTasks = [];
  fm.chosenTask = '';
  fm.taskBox = el('div', { class: 'field ann-task', hidden: true });
  fm.drop = dropZone({ id: 'ann-drop', iconName: 'upload', title: t('ann.drop_title'), help: t('ann.drop_help') },
    (dt) => upload(fm, [...dt.files]),
    el('button', { type: 'button', class: 'btn primary', onclick: () => fm.fileInput.click() }, t('ann.choose')));
  fm.fileInput.addEventListener('change', () => { upload(fm, [...fm.fileInput.files]); fm.fileInput.value = ''; });
  /* A report whose files cannot be imported ("nothing matched") keeps no files on the server, so the server has
     nothing to give back after a reload: this browser keeps it until other files are checked (#651). */
  fm.lastKey = `al-ann-report-${fm.projectId}`;
  /* the classes with their counts: the biggest few, a search and "see all" when there are many; `colourOf` gives a
   * bar the colour of its class, as in the gallery and the viewer (attribute values keep the accent) */
  fm.pre = preannotateBlock(fm.page, {
    reviewCvat: (taskId) => { fm.annTabs.select('sync'); fm.annotate.focusCvatTask(taskId); },
    reviewFiftyone: () => { fm.annTabs.select('sync'); fm.annotate.focusScope('preannotated'); },
    reviewImages: (taskId) => { fm.ctx.panels.images.showTask(taskId); fm.page.showTab('images', true); },   // suggested values (#712)
    changed: () => { loadGt(fm); fm.refreshProject(); },
  });
  /* masks from boxes (#626): a segmentation project only; its masks are pre-annotations, reviewed above */
  fm.masks = boxMasksBlock(fm.page, { changed: () => { loadGt(fm); fm.refreshProject(); fm.pre.load(); } });
  fm.annotateTab = annotateTabBlock(fm.page, { compare: () => fm.annTabs.select('sync', true) });
  fm.next = nextImagesBlock(fm.page, {
    openImages: (ids, text) => { fm.ctx.panels.images.showIds(ids, null, text); fm.page.showTab('images', true); },
    showOnMap: (ids) => fm.ctx.panels.explore.showPicks(ids),
    preannotate: () => fm.annTabs.select('preannotate', true),
    computeMap: (button) => computeMap(fm, button),
  });
}

/** "Calculate map" of the rounds: starts the similarity map and shows it, where its progress is. */
function computeMap(fm, button) {
  const explore = fm.ctx.panels && fm.ctx.panels.explore;
  if (!explore) return;
  explore.compute(button);
  const tabs = fm.ctx.subtabs && fm.ctx.subtabs.explore;
  if (tabs) tabs.select('map');
  fm.page.showTab('explore', true);
}

function stage2(fm) {
  /* simple tabs (#1401): the rounds first, then the way into the annotator (#1420), what the project has, pre-annotation, and the ways to bring annotations in */
  fm.annTabs = fm.tabsView('annotations', t('step.annotations'), [
    { id: 'rounds', label: t('ann.tab_rounds'), nodes: [fm.next.node], onShow: () => fm.next.load() },
    { id: 'annotate', label: t('ann.tab_annotate'), nodes: [fm.annotateTab.node], onShow: () => fm.annotateTab.load() },
    { id: 'summary', label: t('ann.tab_summary'), nodes: [fm.gtBox, fm.backupsBox] },
    { id: 'preannotate', label: t('pre.tab'), nodes: [fm.pre.node, fm.masks.node], onShow: () => { fm.pre.load(); fm.masks.load(); } },
    { id: 'sync', label: t('ann.tab_sync'), nodes: [syncPanels(fm)] },
  ], 'rounds');
  add(fm.node,
    el('h2', { id: 'h-annotations' }, t('step.annotations')),
    fm.annTabs.node);
  fm.panel.mount = () => {
    placeTabs(fm);
    const reading = Promise.allSettled([loadGt(fm), loadVideoTasks(fm), loadPending(fm)]);
    const loaded = fm.annotate.mount();
    /* the link of the FiftyOne button "Enviar ao ActiveLabel" (#703): ?review=<session> opens that session's card */
    const review = new URLSearchParams(window.location.search).get('review');
    if (review) loaded.then(() => fm.panel.reveal(review));
    return Promise.allSettled([reading, loaded]);   // a skeleton shows until the step has read its data (#1103)
  };
  fm.panel.refresh = () => { placeTabs(fm); loadGt(fm); loadVideoTasks(fm); fm.annotate.refresh(); };
  fm.panel.show = fm.annotate.show;
  /* from step 1, after a zip with annotation files: open "Load files" on the report the server kept for them */
  fm.panel.openFiles = () => { fm.annTabs.select('sync', true); loadPending(fm, true); };
  /* a finished activity opens the tab it belongs to, then its card */
  fm.panel.preannotateWith = (number) => { fm.pre.choose(number); fm.annTabs.select('preannotate'); };
  fm.panel.reveal = (sessionId) => { fm.annTabs.select('sync'); fm.annotate.reveal(sessionId); };
}

/* numbers per image: CVAT has no place for them, so a regression project has no CVAT tab (#619); the project is read after the panels are built */
function isRegression(fm) {
  return !!fm.ctx.project && fm.ctx.project.task === 'regression';
}
function drawTask(fm) {
  fm.taskBox.hidden = !fm.videoTasks.length;
  if (!fm.videoTasks.length) return;
  if (!fm.videoTasks.some((x) => String(x.id) === fm.chosenTask)) fm.chosenTask = fm.videoTasks.length === 1 ? String(fm.videoTasks[0].id) : '';
  fill(fm.taskBox,
    el('label', { for: 'ann-task' }, t('ann.for_task')),
    el('select', { id: 'ann-task', onchange: (e) => { fm.chosenTask = e.target.value; } },
      el('option', { value: '', selected: fm.chosenTask === '' }, t('ann.task_images')),
      ...fm.videoTasks.map((x) => el('option', { value: String(x.id), selected: String(x.id) === fm.chosenTask }, x.name))));
}
async function loadVideoTasks(fm) {
  try {
    fm.videoTasks = ((await api('GET', `/projects/${fm.projectId}/tasks`)).tasks || []).filter((x) => x.source && x.source.video);
  } catch (err) { fm.videoTasks = []; }
  drawTask(fm);
}
async function upload(fm, files) {
  if (!files.length || fm.busy) return;
  fm.busy = true;
  fill(fm.reportBox, el('p', { class: 'muted' }, t('ann.checking')));
  const form = new FormData();
  files.forEach((f) => form.append('files', f, f.webkitRelativePath || f.name));
  if (fm.chosenTask) form.append('task', fm.chosenTask);
  try {
    const report = await api('POST', `/projects/${fm.projectId}/annotations`, { body: form });
    keepLast(fm, report);
    renderValidation(fm, report);
  } catch (err) {
    fill(fm.reportBox);
    fm.drop.hidden = false;
    toastError(err);
  } finally {
    fm.busy = false;
  }
}
function keepLast(fm, report) {
  try {
    if (report && !report.can_import) sessionStorage.setItem(fm.lastKey, JSON.stringify(report));
    else sessionStorage.removeItem(fm.lastKey);
  } catch (err) { /* storage off: the report is simply not kept */ }
}
function lastKept(fm) {
  try { return JSON.parse(sessionStorage.getItem(fm.lastKey) || 'null'); } catch (err) { return null; }
}
/* the report of a check not yet applied or discarded comes back after a reload of the page */
async function loadPending(fm, force = false) {
  if (fm.busy || (!force && fm.reportBox.childNodes.length)) return;
  let report = null;
  try {
    ({ report } = await api('GET', `/projects/${fm.projectId}/annotations/pending`));
  } catch (err) { /* no report to show */ }
  report = report || lastKept(fm);
  if (report && !fm.busy && (force || !fm.reportBox.childNodes.length)) renderValidation(fm, report);
}
/* one number of the import report as a stat tile (#867) */
function factTile(label, value) {
  return el('div', { class: 'stat-tile' }, el('dd', null, num(value || 0)), el('dt', null, label));
}
function renderValidation(fm, report) {
  fm.drop.hidden = true;  // the report takes its place; "choose other files" is in the report
  const found = report.inferred_task;
  const proj = fm.ctx.project.task;
  const counts = report.counts || {};
  const hasExisting = ((fm.ctx.project.counts || {}).annotated || 0) > 0;
  let mode = 'merge';

  let taskLine;
  if (!found) taskLine = t('ann.task_none');
  else if (found === proj) taskLine = t('ann.task_same', { task: taskName(found) });
  else taskLine = t('ann.task_diff', { found: taskName(found), project: taskName(proj) });

  const perClass = counts.labels_per_class || {};
  /* a class the file names but never uses (a COCO category list, say) is not listed with a 0 (#651) */
  const named = report.classes_found || [];
  const classes = named.filter((c) => (perClass[c] || 0) > 0);
  const unused = named.length - classes.length;
  const fresh = new Set(report.classes_new || []);

  const optionMeta = {
    import: { label: t('option.import'), help: t('option.import.help'), primary: true },
    change_task_and_import: { label: t('option.change_task_and_import', { task: taskName(found) }), help: t('option.change_task_and_import.help', { task: taskName(found) }) },
    convert_and_import: { label: t('option.convert_and_import', { task: taskName(proj) }), help: t('option.convert_and_import.help', { task: taskName(proj) }) },
    discard: { label: t('option.discard'), help: t('option.discard.help') },
  };
  const options = (report.options || []).filter((o) => optionMeta[o]);
  const needsMode = (o) => o !== 'discard' && hasExisting;
  const nothing = !(counts.labels_total > 0);  // nothing the project could use: the way on is another file
  const other = el('button', { type: 'button', class: `btn${nothing ? ' primary' : ' small'}`, 'data-action': 'other', onclick: () => fm.fileInput.click() }, t('ann.choose_other'));

  /* "Complete" leaves the annotated images as they are: say how many, and how many annotations stay out */
  const skip = report.completion || {};
  const skipNote = el('div', { class: 'hint', 'data-role': 'completion-skipped' },
    el('p', null, tn('ann.completion_images', skip.images_skipped || 0)),
    el('p', null, tn('ann.completion_labels', skip.labels_skipped || 0)));
  skipNote.hidden = !(skip.images_skipped > 0);
  /* "Add objects": how many objects of the file enter and how many are left out as already there */
  const add = report.addition || {};
  const addNote = el('div', { class: 'hint', 'data-role': 'addition-counts' },
    el('p', null, tn('ann.addition_objects', add.objects_added || 0)),
    el('p', null, tn('ann.addition_skipped', add.objects_skipped || 0)));
  const showNotes = (m) => { skipNote.hidden = m !== 'merge' || !(skip.images_skipped > 0); addNote.hidden = m !== 'add'; };
  addNote.hidden = true;
  const modeBox = el('fieldset', { class: 'mode-box' },
    el('legend', null, t('ann.mode_title')),
    ...['merge', 'add', 'replace'].map((m) =>
      el('label', { class: 'radio-row' },
        el('input', { type: 'radio', name: 'ann-mode', value: m, checked: m === mode, onchange: () => { mode = m; showNotes(m); } }),
        el('span', null, el('strong', null, t(`ann.mode_${m}`)), el('span', { class: 'muted' }, ` — ${t(`ann.mode_${m}.help`)}`)))),
    skipNote, addNote);

  const optionList = el('ul', { class: 'options' },
    nothing ? el('li', null, other, el('span', { class: 'muted' }, t('ann.nothing_usable'))) : null,
    ...options.map((o) => {
      const meta = optionMeta[o];
      return el('li', null,
        el('button', { type: 'button', class: `btn ${meta.primary ? 'primary' : o === 'discard' ? 'danger-outline' : ''}`, 'data-action': o, onclick: (e) => apply(fm, report, o, needsMode(o) ? mode : 'replace', e.currentTarget) }, meta.label),
        el('span', { class: 'muted' }, meta.help));
    }));

  fill(fm.reportBox,
    el('div', { class: 'card report-card' },
      el('div', { class: 'row-between' }, el('h3', null, t('ann.report_title')), nothing ? null : other),
      el('p', { class: 'task-line' }, el('span', { class: 'badge' }, tr(`format.${report.format}`, report.format || '?')), ' ', taskLine),
      nothing ? null : el('dl', { class: 'stat-tiles' },
        factTile(t('ann.matched'), counts.images_matched),
        factTile(t('ann.unlabeled'), counts.images_without_labels),
        factTile(t('ann.labels'), counts.labels_total)),
      /* the problems below already say it when a problem row covers the unmatched entries */
      report.unmatched && report.unmatched.count && !(report.problems || []).some((p) => p.code === 'unmatched_entries' || p.code === 'no_images_matched')
        ? el('p', { class: 'muted' }, tn('ann.unmatched', report.unmatched.count))
        : null,
      nothing ? null : el('h4', null, t('ann.classes_found')),
      nothing ? null : classes.length
        ? el('ul', { class: 'chips static' }, ...classes.map((c) => el('li', { class: `chip static${fresh.has(c) ? ' is-new' : ''}` },
            el('span', null, c),
            el('span', { class: 'count' }, num(perClass[c] || 0)),
            fresh.has(c) ? el('span', { class: 'new-mark' }, t('ann.new')) : null)))
        : el('p', { class: 'muted' }, t('ann.no_classes')),
      nothing || !unused ? null : el('p', { class: 'hint' }, tn('ann.classes_unused', unused)),
      el('h4', null, t('ann.problems')),
      (report.problems || []).length
        ? el('ul', { class: 'plain problems' }, ...report.problems.map(problemRow))
        : el('p', { class: 'report-line ok' }, icon('check'), t('ann.no_problems')),
      el('h4', null, t('ann.what_now')),
      options.some(needsMode) ? modeBox : null,
      optionList));
}
async function apply(fm, report, action, mode, button) {
  const all = fm.reportBox.querySelectorAll('button');
  all.forEach((b) => { b.disabled = true; });
  try {
    if (action === 'discard') {
      await api('DELETE', `/projects/${fm.projectId}/annotations/${report.token}`);
      keepLast(fm, null);
      fill(fm.reportBox, el('p', { class: 'report-line ok' }, icon('check'), t('ann.discarded')));
      fm.drop.hidden = false;
      return;
    }
    const summary = await api('POST', `/projects/${fm.projectId}/annotations/${report.token}/apply`, { json: { action, mode } });
    renderSummary(fm, summary || {}, report);
    fm.drop.hidden = false;
    await fm.refreshProject();
    loadGt(fm);
  } catch (err) {
    all.forEach((b) => { b.disabled = false; });
    toastError(err);
  }
  if (button) button.blur();
}
function renderSummary(fm, s, report) {
  /* what the person needs to know, in plain words; zero counts of optional facts are left out */
  const always = ['images_imported', 'labels_imported'];
  const optional = ['images_kept', 'converted', 'classes_added', 'problems'];
  const count = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);
  const lines = [...always, ...optional]
    .filter((k) => k in s && (always.includes(k) || count(s[k]) > 0))
    .map((k) => factTile(t(`summary.${k}`), count(s[k])));
  fill(fm.reportBox, el('div', { class: 'card report-card' },
    el('p', { class: 'report-line ok' }, icon('check'), el('strong', null, t('ann.applied'))),
    lines.length ? el('dl', { class: 'stat-tiles' }, ...lines) : null,
    /* the ids of the file are not the positions of the project's classes: say which class each id became */
    (s.class_map || []).length ? el('div', { class: 'class-map' },
      el('p', { class: 'muted' }, t('summary.class_map')),
      el('ul', { class: 'plain' }, ...s.class_map.map((row) => el('li', null, `${row.id} → ${row.class}`)))) : null,
    /* the problems of the check stay in view: the summary counts them and points here */
    (report.problems || []).length ? el('ul', { class: 'plain problems' }, ...report.problems.map(problemRow)) : null));
}
/* the safety copies of the annotations: a closed list under the summary, each with Restore */
async function loadBackups(fm) {
  let items = [];
  try {
    items = ((await api('GET', `/projects/${fm.projectId}/annotations/backups`)) || {}).items || [];
  } catch (err) {
    if (err.status !== 404) toastError(err);
  }
  if (!items.length) { fill(fm.backupsBox); return; }
  const restore = async (copy, button) => {
    const when = fmtDateTime(copy.created);
    const ok = await confirmDialog({ title: t('ann.backup_restore_title'), text: t('ann.backup_restore_text', { when }), confirmLabel: t('ann.backup_restore'), danger: false });
    if (!ok) return;
    button.disabled = true;
    try {
      await api('POST', `/projects/${fm.projectId}/annotations/backups/${encodeURIComponent(copy.name)}/restore`);
      toast(t('ann.backup_restored', { when }), 'success');
      fm.refreshProject();
      loadGt(fm);
    } catch (err) {
      button.disabled = false;
      toastError(err);
    }
  };
  const row = (copy) => el('li', { class: 'backup-row' },
    el('span', { class: 'backup-when', title: copy.created }, fmtDateTime(copy.created)),
    el('span', { class: 'muted' }, copy.reason ? t(`ann.backup_reason_${copy.reason}`) : t('ann.backup_reason_unknown')),
    el('span', { class: 'muted' }, copy.valid ? `${tn('ann.backup_images', copy.images)}, ${tn('ann.backup_labels', copy.labels)}` : t('ann.backup_unreadable')),
    copy.valid ? el('button', { type: 'button', class: 'btn small', onclick: (e) => restore(copy, e.currentTarget) }, t('ann.backup_restore')) : null);
  fill(fm.backupsBox, el('details', { class: 'backups' },
    el('summary', null, tn('ann.backups_summary', items.length)),
    el('p', { class: 'muted' }, t('ann.backups_help')),
    el('ul', { class: 'plain backup-list' }, ...items.map(row))));
}
async function loadGt(fm) {
  loadBackups(fm);
  /** @type {any} */
  let data;
  try {
    data = await api('GET', `/projects/${fm.projectId}/annotations`);
  } catch (err) {
    fill(fm.gtBox);
    if (err.status !== 404) toastError(err);
    return;
  }
  data = data || {};
  const classes = Object.entries(data.labels_per_class || {}).map(([name, count]) => ({ name, count }));
  const labels = data.labels_total || 0;
  const images = data.images_annotated || 0;
  const emptyImages = data.images_empty || 0;   // reviewed with no objects
  const waitingReview = data.images_preannotated || 0;   // pre-annotations are counted apart until reviewed
  /* pre-annotations waiting for review are the step's next action (#336): the one primary button, and the tile opens it too */
  const review = () => fm.annTabs.select('preannotate', true);
  const waitingNote = waitingReview ? el('div', { class: 'review-line' },
    el('p', { class: 'report-line' }, icon('info'), tn('ann.to_review', waitingReview)),
    el('button', { type: 'button', class: 'btn primary', 'data-act': 'review', onclick: review }, tn('ann.review_n', waitingReview))) : null;
  if (!images && !labels && !emptyImages) {
    /* the blocked state (#868): importing files leads (the one primary, unless reviews wait), the other ways follow */
    const way = (tab, key, lead = false) => el('button', { type: 'button', class: lead ? 'btn primary' : 'btn', 'data-way': tab, onclick: () => fm.annTabs.select(tab, true) }, t(`ann.way_${key}`));
    fill(fm.gtBox, waitingNote, blockedState({ title: t('ann.current'), level: 3, text: t('ann.current_none') },
      way('files', 'files', !waitingNote), isRegression(fm) ? null : way('cvat', 'cvat'), way('fiftyone', 'fiftyone'), way('preannotate', 'model')));
    return;
  }
  const tile = (label, value, extra = '', open = null) => el('div', { class: `stat-tile${extra}${open ? ' is-link' : ''}` },
    el('dd', null, open ? el('button', { type: 'button', class: 'stat-link', 'aria-label': t('ann.tile_review_open', { n: num(value) }), onclick: open }, num(value)) : num(value)),
    el('dt', null, label));
  fill(fm.gtBox,
    el('h3', null, t('ann.current')),
    el('dl', { class: 'stat-tiles' },
      tile(t('ann.tile_images'), images), tile(t('ann.tile_labels'), labels), tile(t('ann.tile_classes'), classes.length),
      waitingReview ? tile(t('ann.tile_review'), waitingReview, ' is-attention', review) : null),
    waitingNote,
    classes.length ? classBars(fm, classes, t('ann.classes_title'), (name) => classColour(fm.ctx.project, name).color) : el('span'),
    attributeBars(fm, data.attribute_counts || {}),
    waitingReview ? null : nextStep(t('step.datasets'), () => fm.page.showTab('datasets', true)));
}
/* how many labels have each value of each label attribute (#702), with the class bars' look */
function attributeBars(fm, counts) {
  const used = Object.entries(counts).filter(([, values]) => Object.keys(values).length);
  if (!used.length) return null;
  return el('div', { class: 'ann-attrs', id: 'ann-attr-counts' }, el('h4', null, t('ann.attributes')),
    ...used.map(([name, values]) => el('div', { class: 'ann-attr' },
      classBars(fm, Object.entries(values).map(([value, count]) => ({ name: valueLabel(value), count })), name))));
}
function classBars(fm, classes, title = t('ann.classes_title'), colourOf = null) {
  const fx = { fm, classes, title, colourOf };

  classBarsStage1(fx);
  return el('div', { class: 'class-bars' }, el('div', { class: 'row-between' }, el('h4', null, fx.title), fx.search), fx.list, fx.more);
}

function classBarsStage1(fx) {
  fx.max = Math.max(1, ...fx.classes.map((c) => c.count || 0));
  fx.all = false;
  fx.query = '';
  fx.list = el('ul', { class: 'bars' });
  fx.more = el('button', { type: 'button', class: 'btn small', onclick: () => { fx.all = !fx.all; draw(fx); } });
  fx.search = el('input', { type: 'search', class: 'bars-search', placeholder: t('ann.classes_search'), 'aria-label': t('ann.classes_search'), oninput: (e) => { fx.query = e.target.value.trim().toLowerCase(); draw(fx); } });
  fx.search.hidden = fx.classes.length <= BARS_SEARCH_FROM;
  draw(fx);
}

function draw(fx) {
  const found = fx.query ? fx.classes.filter((c) => c.name.toLowerCase().includes(fx.query)) : fx.classes;
  const shown = fx.query || fx.all ? found : found.slice(0, BARS_SHOWN);
  fill(fx.list, ...shown.map((c) =>
    el('li', null,
      el('span', { class: 'bar-label', title: c.name }, c.name),
      el('span', { class: 'bar-track' }, el('span', { class: 'bar-fill', style: `width:${Math.round(((c.count || 0) / fx.max) * 100)}%${fx.colourOf ? `;background:${fx.colourOf(c.name)}` : ''}` })),
      el('span', { class: 'bar-value' }, num(c.count || 0)))),
    found.length ? null : el('li', { class: 'muted' }, t('ann.no_classes')));
  fx.more.hidden = !!fx.query || fx.classes.length <= BARS_SHOWN;
  fx.more.textContent = fx.all ? t('ann.show_less') : t('ann.show_all', { n: num(fx.classes.length) });
}
function placeTabs(fm) { fm.cvatPanel.hidden = isRegression(fm); }
/** The three ways to bring annotations in, side by side (#1401): files, CVAT and FiftyOne, each with its own title. */
function syncPanels(fm) {
  const panel = (key, title, ...nodes) => el('section', { class: 'sync-panel', 'data-panel': key, 'aria-labelledby': `h-sync-${key}` },
    el('h3', { id: `h-sync-${key}` }, title), ...nodes);
  fm.cvatPanel = panel('cvat', toolName('cvat'), fm.annotate.cvatSection);
  return el('div', { class: 'sync-panels' },
    panel('files', t('ann.sync_files'), el('p', { class: 'muted' }, t('ann.load_intro')), fm.taskBox, fm.drop, fm.fileInput, fm.reportBox),
    fm.cvatPanel,
    panel('fiftyone', toolName('fiftyone'), fm.annotate.fiftyoneSection));
}
