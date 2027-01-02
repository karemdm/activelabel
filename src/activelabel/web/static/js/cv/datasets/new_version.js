// @ts-check
/* Step 4, Data split: the dialog that makes a new dataset version (ratios or k folds, the grouping, the seed, the live
 * preview of the split and its checks). The dialog keeps its state in one object (`state`) that each function receives. */
import { filePicker } from '../../shell/file_picker.js';
import { baseFields, baseMode, baseVersion, syncBase } from './inherit_ui.js';
import { blockedParts, drawReport } from './new_version_preview.js';
import { drawMode, drawRatios, field, int, kOff, limitK, linkShares, numInput, options } from './new_version_options.js';
import { GROUP_MODES, MAX_GROUP_CSV, MAX_K, wholeNumber, realSumText } from './split_math.js';
import { MAX_SEED, MAX_VERSION_NOTE } from '../common/limits.js';
import { api } from '../../shell/api.js';
import { fieldsChanged, openModal, returnFocus, dialogCancelButton } from '../../shell/dialogs.js';
import { onLanguage } from '../../shell/language.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { isClassification, normSizes, partItems } from './version_card.js';

/** From how many tasks the list has a search and "select all / none". */
const TASKS_TOOLS_FROM = 8;

/**
 * What the dialog reads of the Data split step.
 * @typedef {object} NewVersionHost
 * @property {number} projectId The project.
 * @property {Record<string, any>} ctx The context the steps share.
 * @property {HTMLElement} node The step's section.
 * @property {{version: number, options?: Record<string, any>}[]} versions The versions the project has, newest first.
 * @property {() => Promise<void>} reload Reads the list of versions again.
 * @property {Set<number>} open The versions unfolded: the one just created joins them.
 */

/**
 * What the dialog keeps: the step, the nodes of the form and what is chosen.
 * @typedef {object} NewVersionState
 * @property {NewVersionHost} step The Data split step.
 * @property {HTMLElement|null} trigger The button that opened the dialog (the focus returns to it).
 * @property {{version: number, options?: Record<string, any>}|null} from The version the new one starts from.
 * @property {Element|null} opener What had the focus when the dialog was asked for.
 * @property {{id: string, name: string, active: number}[]} tasks The tasks with images.
 * @property {Record<string, any>|null} [answer] The last answer of the preview, to draw the report again in another language.
 * @property {boolean} cls Whether the project is a classification one.
 * @property {{tasks: Set<string>, mode: 'split'|'kfold', bg: boolean, maxK: number|null, blocked: boolean, noMap: boolean, csv: {group_csv_upload: string}|{group_csv_version: number}|null}} st What is chosen.
 * @property {ReturnType<typeof setTimeout>|null} timer The wait before the preview is asked.
 * @property {number} token Counts the previews asked, so an old answer is dropped.
 * @property {AbortController|null} reading The preview under way, stopped when a newer one is asked.
 * @property {HTMLInputElement} train The training share.
 * @property {HTMLInputElement} val The validation share.
 * @property {HTMLInputElement} test The test share.
 * @property {HTMLInputElement} kInput The number of folds.
 * @property {HTMLElement} kHelp The text about the most folds.
 * @property {HTMLInputElement} allowBox The "create anyway" switch.
 * @property {HTMLInputElement} ktestInput The test share of the k-fold mode.
 * @property {HTMLInputElement} seed The seed.
 * @property {HTMLInputElement} note The note.
 * @property {HTMLInputElement} bgBox The switch that adds the background images.
 * @property {HTMLSelectElement} videosSel How the videos are split.
 * @property {HTMLSelectElement} groupSel What keeps images together.
 * @property {HTMLInputElement} balanceBox The switch that spreads the map groups.
 * @property {HTMLElement} mapNote The note that a similarity map is needed.
 * @property {HTMLInputElement} levelInput The folder level of the groups.
 * @property {HTMLElement} folderRow The row of the folder level.
 * @property {HTMLInputElement} csvInput The native input of the file of groups.
 * @property {ReturnType<typeof filePicker>} csvPicker The chooser of the file of groups.
 * @property {HTMLElement} csvNote What was read of the file.
 * @property {HTMLElement} csvRow The row of the file.
 * @property {boolean} [csvAsked] Whether the person has left the field of the file: until then "choose the file" is a plain hint (#3177).
 * @property {HTMLInputElement} gapInput The safety gap in seconds.
 * @property {HTMLInputElement} gapBox The switch of the safety gap.
 * @property {HTMLElement} gapField The field of the gap.
 * @property {HTMLElement} gapOff The warning shown with the gap off.
 * @property {HTMLButtonElement} create The "Create" button.
 * @property {HTMLSelectElement} baseSel The version to start from.
 * @property {HTMLInputElement} lockBox The switch that locks the test part.
 * @property {HTMLElement} baseHelp What starting from a version does (shown only when one is chosen).
 * @property {HTMLElement} lockRow The row of that switch.
 * @property {HTMLElement|null} baseRow The "start from" fieldset (null without versions).
 * @property {HTMLElement[]} taskBoxes One row per task.
 * @property {HTMLElement|null} taskTools The search and the "select all" of the task list (many tasks only).
 * @property {HTMLElement} ratioBar The bar of the shares.
 * @property {HTMLElement} sumText The line with the sum of the shares.
 * @property {HTMLElement} adjustNote The note that says what moved.
 * @property {HTMLElement} modeBox Where the fields of the chosen mode are drawn.
 * @property {HTMLElement} videoOpts The video options.
 * @property {HTMLElement} previewBox Where the preview is drawn.
 * @property {HTMLInputElement|null} kfoldRadio The radio of the k-fold mode.
 * @property {HTMLElement|null} bgRow The background switch (null in classification).
 * @property {HTMLFormElement} form The form.
 * @property {HTMLDialogElement} dlg The dialog.
 */

/**
 * Opens the dialog that makes a new dataset version.
 * @param {NewVersionHost} step The Data split step.
 * @param {HTMLElement|null} trigger The button that opened it (the focus returns to it).
 * @param {{version: number}|null} [from] The version the new one starts from (its options fill the form).
 * @returns {Promise<void>} Resolves once the dialog is open.
 */
export async function openNewVersion(step, trigger, from = null) {
  const opener = document.activeElement; // the empty state's own button when the header one is hidden
  let tasks;
  try {
    tasks = ((await api('GET', `/projects/${step.projectId}/tasks`)).tasks || []).filter((x) => x.active > 0);
  } catch (err) {
    toastError(err);
    return;
  }
  const state = /** @type {NewVersionState} */ ({ step, trigger, from, opener, tasks });
  buildFields(state);
  buildTasksAndShares(state);
  buildDialog(state);
}

/**
 * Makes the inputs of the form and fills them from the version the new one starts from.
 * @param {NewVersionState} state The dialog.
 */
function buildFields(state) {
  state.cls = isClassification(state.step);
  state.st = { tasks: new Set(state.tasks.map((x) => x.id)), mode: 'split', bg: false, maxK: null, blocked: false, noMap: false, csv: null };
  state.timer = null;
  state.token = 0;
  state.reading = null;
  state.train = numInput('ds-train', 70, 1, 100);
  state.val = numInput('ds-val', 20, 0, 99);
  state.test = numInput('ds-test', 10, 0, 99);
  state.kInput = numInput('ds-k', 5, 2, 10);
  state.kHelp = el('p', { class: 'muted ds-help', id: 'ds-k-help' });
  state.kInput.setAttribute('aria-describedby', 'ds-k-help');
  state.allowBox = el('input', { type: 'checkbox', id: 'ds-allow-empty', onchange: () => syncCreate(state) });
  state.ktestInput = numInput('ds-ktest', 10, 0, 90);
  state.seed = el('input', { type: 'number', id: 'ds-seed', inputmode: 'numeric', min: '0', max: String(MAX_SEED), step: '1', value: '42' });
  state.note = el('input', { type: 'text', id: 'ds-note', maxlength: String(MAX_VERSION_NOTE), autocomplete: 'off' });
  state.bgBox = el('input', { type: 'checkbox', id: 'ds-bg', role: 'switch' });
  state.videosSel = el('select', { id: 'ds-videos' }, el('option', { value: 'auto' }, t('ds.videos_auto')), el('option', { value: 'whole' }, t('ds.videos_whole')));
  /* what keeps images together (#609); the map options wait for a preview that says a similarity map exists */
  state.groupSel = el('select', { id: 'ds-group', 'aria-describedby': 'ds-group-help' }, ...GROUP_MODES.map((m) => el('option', { value: m }, t(`ds.group_${m}`))));
  state.balanceBox = el('input', { type: 'checkbox', id: 'ds-balance-map', role: 'switch' });
  state.mapNote = el('p', { class: 'muted ds-help', hidden: true }, t('ds.map_needed'));
  /* the groups the person defines (#976): a folder level of the original names, or a CSV image,group read here */
  state.levelInput = numInput('ds-folder-level', 1, 1, 10);
  state.folderRow = el('div', { class: 'ds-group-folder', hidden: true }, field(t('ds.folder_level'), state.levelInput), el('p', { class: 'muted ds-help' }, t('ds.folder_level_help')));
  state.csvPicker = filePicker({ id: 'ds-group-csv', accept: '.csv,.txt,text/csv', onChange: () => readGroupCsv(state) });
  state.csvInput = state.csvPicker.input;
  state.csvNote = el('p', { class: 'muted ds-help', role: 'status' });
  state.csvRow = el('div', { class: 'ds-group-csv', hidden: true }, el('div', { class: 'field' }, el('label', { for: 'ds-group-csv' }, t('ds.group_csv_file')), state.csvPicker.node),
    el('p', { class: 'muted ds-help' }, t('ds.group_csv_help')), state.csvNote);
  state.gapInput = el('input', { type: 'text', id: 'ds-gap', inputmode: 'decimal', autocomplete: 'off', value: num(0.5) }); // text: "0,5" in pt
  /* the safety gap is a choice: on by default, off sends 0 seconds (frames of one video may then sit on both sides) */
  state.gapBox = el('input', { type: 'checkbox', id: 'ds-gap-on', role: 'switch', checked: true });
  state.gapField = el('div', { class: 'ds-gap-field' }, el('div', { class: 'field ds-num' }, el('label', { for: 'ds-gap' }, t('ds.gap')), state.gapInput),
    el('p', { class: 'muted ds-help' }, t('ds.gap_help')));
  state.gapOff = el('p', { class: 'ds-gap-off', role: 'status', hidden: true }, icon('warning', 14), t('ds.gap_off_warn'));
  state.gapBox.addEventListener('change', () => { syncGap(state); changed(state); });
  state.create = el('button', { type: 'submit', class: 'btn primary' }, t('ds.create'));
  /* the form starts from the version the person chose, or else from the newest one (its shares, grouping and seed) */
  const start = state.from || newest(state.step.versions || []);
  if (start) applyFrom(state, start.options || {});
  baseFields(state);
  applyBase(state);
}

/**
 * The newest of the versions.
 * @param {{version: number}[]} versions The versions of the project.
 * @returns {{version: number, options?: Record<string, any>}|null} The one with the highest number, or null.
 */
function newest(versions) {
  return versions.reduce((best, v) => (!best || v.version > best.version ? v : best), null);
}

/**
 * Fills the form with the options of the version the new one starts from.
 * @param {NewVersionState} state The dialog.
 * @param {Record<string, any>} o The options of that version.
 */
function applyFrom(state, o) {
  const asked = new Set(o.tasks || []);
  if (asked.size) state.st.tasks = new Set(state.tasks.filter((x) => asked.has(x.id)).map((x) => x.id));
  state.st.bg = !!o.background && !state.cls;
  state.bgBox.checked = state.st.bg;
  state.seed.value = String(o.seed != null ? o.seed : 42);
  state.videosSel.value = o.videos || 'auto';
  state.groupSel.value = GROUP_MODES.includes(o.group_by) ? o.group_by : 'none';
  state.balanceBox.checked = !!o.balance_map;
  state.levelInput.value = String(o.folder_level || 1);
  if (o.group_by === 'csv' && !state.from) state.groupSel.value = 'none';   // the file of an older version is read only when it is the base
  if (o.group_by === 'csv' && o.group_csv_images && state.from) {   // the server reads the pairs of that version
    state.st.csv = { group_csv_version: state.from.version };
    state.csvNote.textContent = tn('ds.group_csv_kept', o.group_csv_images, { n: num(o.group_csv_images) });
  }
  const gapSeconds = o.gap_seconds != null ? Number(o.gap_seconds) : 0.5;
  state.gapBox.checked = gapSeconds > 0;
  state.gapInput.value = num(gapSeconds > 0 ? gapSeconds : 0.5);
  const sp = o.split || {};
  if (o.kfold) {
    state.st.mode = 'kfold';
    state.kInput.value = String(o.kfold);
    state.ktestInput.value = String(sp.test != null ? sp.test : 10);
  } else {
    [state.train.value, state.val.value, state.test.value] = [sp.train, sp.val, sp.test].map((x, i) => String(x != null ? x : [70, 20, 10][i]));
  }
}

/**
 * A version made from another one keeps its mode and its K (#975); the shares of a split stay the ones asked.
 * @param {NewVersionState} state The dialog.
 */
function applyBase(state) {
  const o = (baseVersion(state) || {}).options;
  if (!o) return;
  state.st.mode = o.kfold ? 'kfold' : 'split';
  if (!o.kfold) return;
  state.kInput.value = String(o.kfold);
  state.ktestInput.value = String(((o.split || {}).test) != null ? o.split.test : 10);
}

/**
 * Makes the task list and the share fields, and links the three shares.
 * @param {NewVersionState} state The dialog.
 */
function buildTasksAndShares(state) {
  // tasks
  state.taskBoxes = state.tasks.map((x) => {
    const box = el('input', { type: 'checkbox', id: `ds-task-${x.id}`, checked: state.st.tasks.has(x.id), onchange: (e) => { if (e.target.checked) state.st.tasks.add(x.id); else state.st.tasks.delete(x.id); changed(state); } });
    return el('li', { 'data-name': x.name.toLowerCase() }, el('label', { for: box.id, class: 'ds-check' }, box, el('span', { class: 'ds-check-name' }, x.name), el('span', { class: 'muted' }, tn('tasks.meta_images', x.active))));
  });
  state.taskTools = taskTools(state);
  // ratios
  state.ratioBar = el('div', { class: 'ds-bar', 'aria-hidden': 'true' });
  state.sumText = el('p', { class: 'ds-sum', role: 'status' });
  /* the three shares stay linked, so changing one moves the others: say what moved, and that there is no test part (#1093) */
  state.adjustNote = el('p', { class: 'hint ds-adjust', role: 'status', hidden: true });
  state.modeBox = el('div', { class: 'ds-ratios' });
  /* the video options, shown once a preview says the chosen tasks have videos (#636) */
  state.videoOpts = el('div', { class: 'ds-video-opts', hidden: true },
    field(t('ds.videos'), state.videosSel), el('p', { class: 'muted ds-help' }, t('ds.videos_help')),
    el('div', { class: 'field ds-switch' }, el('label', { for: 'ds-gap-on', class: 'ds-check' }, state.gapBox, el('span', null, t('ds.gap_switch')))),
    state.gapField, state.gapOff);
  state.train.addEventListener('input', () => {
    const a = int(state.train);
    if (Number.isNaN(a)) return;
    linkShares(state, () => {
      const v = Math.min(int(state.val) || 0, 100 - a);
      state.val.value = String(v);
      state.test.value = String(100 - a - v);
    });
  });
  state.val.addEventListener('input', () => {
    const v = int(state.val);
    if (Number.isNaN(v)) return;
    linkShares(state, () => {
      const m = Math.min(v, 100 - (int(state.train) || 0));
      if (m !== v) state.val.value = String(m);
      state.test.value = String(100 - (int(state.train) || 0) - m);
    });
  });
  state.test.addEventListener('input', () => {
    const x = int(state.test);
    if (Number.isNaN(x)) return;
    linkShares(state, () => {
      const m = Math.min(x, 100 - (int(state.train) || 0));
      if (m !== x) state.test.value = String(m);
      state.val.value = String(100 - (int(state.train) || 0) - m);
    });
  });
}

/**
 * The search and the "select all / none" of the task list, for a project with many tasks (those shown are the ones acted on).
 * @param {NewVersionState} state The dialog.
 * @returns {HTMLElement|null} The row, or null when the project has few tasks.
 */
function taskTools(state) {
  if (state.taskBoxes.length < TASKS_TOOLS_FROM) return null;
  const search = /** @type {HTMLInputElement} */ (el('input', { type: 'text', class: 'bars-search', 'aria-label': t('ds.tasks_search'), placeholder: t('ds.tasks_search') }));
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    state.taskBoxes.forEach((li) => { li.hidden = !!q && !(li.dataset.name || '').includes(q); });
  });
  const setAll = (on) => {
    state.taskBoxes.forEach((li, i) => {
      if (li.hidden) return;
      /** @type {HTMLInputElement} */ (li.querySelector('input')).checked = on;
      if (on) state.st.tasks.add(state.tasks[i].id); else state.st.tasks.delete(state.tasks[i].id);
    });
    changed(state);
  };
  return el('div', { class: 'row-actions ds-tasks-tools' }, search,
    el('button', { type: 'button', class: 'btn small', 'data-act': 'tasks-all', onclick: () => setAll(true) }, t('ds.tasks_all')),
    el('button', { type: 'button', class: 'btn small', 'data-act': 'tasks-none', onclick: () => setAll(false) }, t('ds.tasks_none')));
}

/**
 * Builds the form and the dialog, binds their events and opens the dialog with the first preview.
 * @param {NewVersionState} state The dialog.
 */
function buildDialog(state) {
  // ---- live preview
  state.previewBox = el('div', { class: 'ds-preview', 'aria-live': 'polite' });
  state.groupSel.addEventListener('change', () => { state.csvAsked = false; syncGroup(state); changed(state); });
  state.csvRow.addEventListener('focusout', () => { if (!state.csvAsked) { state.csvAsked = true; changed(state); } });
  state.balanceBox.addEventListener('change', () => changed(state));
  state.kfoldRadio = null;
  state.bgRow = state.cls ? null : el('div', { class: 'field ds-switch' },
    el('label', { for: 'ds-bg', class: 'ds-check' }, state.bgBox, el('span', null, t('ds.background_switch'))),
    el('p', { class: 'muted ds-help' }, t('ds.background_help')));
  state.bgBox.addEventListener('change', () => { state.st.bg = state.bgBox.checked; changed(state); });
  state.form = el('form', { class: 'dialog-body form ds-form', method: 'dialog', novalidate: true },
    el('h2', null, t('ds.new_title')),
    el('div', { class: 'ds-form-grid' },
      el('div', { class: 'ds-opts' },
        el('fieldset', { class: 'field' }, el('legend', null, t('ds.tasks')), state.taskTools, el('ul', { class: 'ds-tasks' }, ...state.taskBoxes)),
        state.baseRow,
        el('fieldset', { class: 'field' }, el('legend', null, t('ds.split')),
          el('div', { class: 'seg', role: 'radiogroup', 'aria-label': t('ds.split') }, modeOpt(state, 'split', t('ds.mode_split')), modeOpt(state, 'kfold', t('ds.mode_kfold'))),
          state.modeBox),
        el('fieldset', { class: 'field ds-group' }, el('legend', null, t('ds.group_by')),
          field(t('ds.group_label'), state.groupSel), el('details', { class: 'ds-more' }, el('summary', null, t('ds.group_more')), el('p', { class: 'muted ds-help', id: 'ds-group-help' }, t('ds.group_help'))), state.folderRow, state.csvRow,
          el('div', { class: 'field ds-switch' }, el('label', { for: 'ds-balance-map', class: 'ds-check' }, state.balanceBox, el('span', null, t('ds.balance_map'))),
            el('p', { class: 'muted ds-help' }, t('ds.balance_map_help')), state.mapNote)),
        state.bgRow,
        el('details', { class: 'ds-adv field' }, el('summary', null, t('ds.advanced')),
          field(t('ds.seed'), state.seed), el('p', { class: 'muted ds-help' }, t('ds.seed_help')),
          state.videoOpts),
        el('div', { class: 'field' }, el('label', { for: 'ds-note' }, `${t('ds.note')} `, el('span', { class: 'optional' }, ` · ${t('step.optional')}`)), state.note)),
      el('aside', { class: 'ds-side', 'aria-label': t('ds.preview') }, state.previewBox)),
    el('div', { class: 'form-actions' }, dialogCancelButton(), state.create));
  state.dlg = el('dialog', { class: 'dialog wide ds-dialog', 'aria-label': t('ds.new_title') }, state.form);
  [state.seed, state.kInput, state.ktestInput, state.train, state.val, state.test, state.gapInput, state.levelInput].forEach((i) => i.addEventListener('input', () => changed(state)));
  state.videosSel.addEventListener('change', () => changed(state));
  state.lockBox.addEventListener('change', () => changed(state));
  state.baseSel.addEventListener('change', () => {
    applyBase(state);
    syncBase(state);
    /** @type {HTMLInputElement} */ (state.form.querySelector(`#ds-mode-${state.st.mode}`)).checked = true;
    syncModes(state);
    drawMode(state);
    changed(state);
  });
  /* the most folds depends on the test share: an older preview's limit must not clamp the new K (#636) */
  state.ktestInput.addEventListener('input', () => { state.st.maxK = null; state.kInput.max = String(MAX_K); });
  state.kInput.addEventListener('change', () => {
    const k = wholeNumber(state.kInput.value);
    if (state.st.maxK >= 2 && k > state.st.maxK) { state.kInput.value = String(state.st.maxK); changed(state); }
  });
  state.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const opts = options(state);
    if (opts.error) return;
    state.create.disabled = true;
    state.create.textContent = t('ds.creating');   // a large project takes some seconds (#1951)
    try {
      /** @type {Record<string, any>} */
      const body = { ...opts.body, note: state.note.value.trim() };
      if (state.st.blocked && state.allowBox.checked) body.allow_empty = true;
      const v = await api('POST', `/projects/${state.step.projectId}/datasets`, { json: body });
      state.dlg.close();
      if (v.existing) toast(t('ds.same_as_existing', { n: v.version }), 'info', 5000);   // nothing new to save (#2033)
      else toast(t('ds.created', { n: v.version }), 'success', 4000);
      state.step.open.add(v.version);   // the version just made shows its parts and checks at once
      await state.step.reload();
    } catch (err) {
      state.create.disabled = false;
      state.create.textContent = t('ds.create');
      toastError(err);
    }
  });
  state.dlg.addEventListener('close', () => { stopPreview(state); state.dlg.remove(); returnFocus(state.trigger, state.opener, state.step.node.querySelector('.ds-empty-actions .btn')); });
  drawMode(state);
  syncModes(state);
  syncGap(state);
  syncGroup(state);
  document.body.appendChild(state.dlg);
  onLanguage(state.dlg, () => { if (state.answer) renderPreview(state, state.answer); });
  /* Esc, X, Cancel or Back with a changed choice ask first (#2350); only the choices count, not the "create anyway" switch
     the preview adds when a part is empty (#4499) */
  openModal(state.dlg, { dirty: fieldsChanged(/** @type {HTMLElement} */ (state.form.querySelector('.ds-opts'))) });
  changed(state);
  const first = state.dlg.querySelector('input');
  if (first) first.focus();
}

/**
 * A version made from another one keeps that version's mode: the other mode is off, and says why (#1771).
 * @param {NewVersionState} state The dialog.
 */
function syncModes(state) {
  const fixed = baseMode(state);
  for (const mode of ['split', 'kfold']) {
    const radio = /** @type {HTMLInputElement|null} */ (state.form.querySelector(`#ds-mode-${mode}`));
    if (!radio) continue;
    const other = fixed != null && mode !== fixed;
    radio.disabled = other || (mode === 'kfold' && kOff(state));
    const label = radio.closest('label');
    if (label) label.title = other ? t('ds.base_mode_fixed', { n: num(Number(state.baseSel.value)) }) : '';
  }
}

/** @param {NewVersionState} state The dialog. */
function syncGroup(state) {
  const grouped = state.groupSel.value !== 'none';
  if (state.groupSel.value === 'cluster') state.balanceBox.checked = false;   // one map group cannot stay together and be spread too
  state.balanceBox.disabled = state.groupSel.value === 'cluster' || state.st.noMap;
  state.videosSel.disabled = grouped;   // a Task or a map group holds whole videos
  state.folderRow.hidden = state.groupSel.value !== 'folder';
  state.csvRow.hidden = state.groupSel.value !== 'csv';
}
/* sends the chosen CSV of groups once (the server reads it and keeps its pairs); a file too big is refused here */
/** @param {NewVersionState} state The dialog. */
async function readGroupCsv(state) {
  const file = state.csvInput.files && state.csvInput.files[0];
  if (!file) return;
  if (file.size > MAX_GROUP_CSV) { state.st.csv = null; state.csvNote.textContent = t('ds.group_csv_too_big', { mb: num(MAX_GROUP_CSV / 1024 / 1024) }); changed(state); return; }
  try {
    const { token } = await api('POST', `/projects/${state.step.projectId}/datasets/group-csv`, { json: { text: await file.text() } });
    state.st.csv = { group_csv_upload: token };
    state.csvNote.textContent = t('ds.group_csv_loaded', { name: file.name });
  } catch (err) {
    state.st.csv = null;
    state.csvNote.textContent = err.message || String(err);
  }
  changed(state);
}
/** @param {NewVersionState} state The dialog. */
function syncGap(state) { state.gapField.hidden = !state.gapBox.checked; state.gapOff.hidden = state.gapBox.checked; }
/**
 * A version whose training or validation part is empty is created only on an explicit "create anyway".
 * @param {NewVersionState} state The dialog.
 */
function syncCreate(state) { state.create.disabled = state.st.blocked && !state.allowBox.checked; }
/**
 * Shows one line in the preview area (the "previewing" note or an error).
 * @param {NewVersionState} state The dialog.
 * @param {string} text The text.
 * @param {string} [cl] The CSS class of the line (`ds-error` also makes it an alert).
 * @returns {HTMLElement} The preview area.
 */
function showMsg(state, text, cl = 'muted') {
  return fill(state.previewBox, el('p', { class: cl, role: cl === 'ds-error' ? 'alert' : null }, text));
}
/**
 * What moved the real shares of a preview away from the asked ones: the frames the safety gap of the cut videos left
 * out, else the parts kept from the version it starts from, else groups and rare classes ('').
 * @param {Record<string, any>} d The answer of the preview.
 * @returns {''|'gap'|'inherit'} The cause.
 */
export function driftCause(d) {
  if (d.stats && Number(d.stats.gap) > 0) return 'gap';
  return d.inherit ? 'inherit' : '';
}
/**
 * Shows the answer of a preview: the real shares under the fields, the options that depend on it and the report.
 * @param {NewVersionState} state The dialog.
 * @param {Record<string, any>} d The answer of the preview.
 */
function renderPreview(state, d) {
  state.answer = d;   // drawn again when the language changes (the warnings join texts that the in-place swap cannot match)
  const sizes = normSizes(d);
  const items = partItems(sizes, d.options);
  if (limitK(state, d.max_kfold) && state.st.mode === 'kfold') { changed(state); return; } // the preview again, with the K allowed
  const asked = state.st.mode === 'split' ? [int(state.train), int(state.val), int(state.test)] : [int(state.ktestInput)];
  syncModes(state);   // the preview may have changed the most folds
  const realSum = realSumText(sizes, asked, driftCause(d));
  if (realSum) { state.sumText.className = 'ds-sum warn'; state.sumText.textContent = realSum; } // the real shares, not the asked ones, under the fields
  state.videoOpts.hidden = !(Array.isArray(d.videos) && d.videos.length);
  noMap(state, !(d.map_groups > 0));
  state.st.blocked = blockedParts(d).length > 0;
  drawReport(state, d, sizes, items, !!realSum);
}

/** @param {NewVersionState} state The dialog. */
async function runPreview(state) {
  const opts = options(state);
  if (opts.error) return;
  const mine = ++state.token;
  state.reading = new AbortController();
  try {
    const d = await api('POST', `/projects/${state.step.projectId}/datasets/preview`, { json: opts.body, signal: state.reading.signal });
    if (mine !== state.token) return;
    renderPreview(state, d);
    syncCreate(state);
  } catch (err) {
    if (mine !== state.token) return;
    state.create.disabled = true;  // a version the server refuses to preview cannot be created
    if (err.code === 'group_csv_expired') { state.st.csv = null; state.csvPicker.reset(); state.csvNote.textContent = ''; }
    if (err.code === 'kfold_too_few_groups' && limitK(state, err.params.groups)) { changed(state); return; }  // that many groups is the most folds
    if (err.code === 'split_no_map') noMap(state, true);
    showMsg(state, err.message || String(err), 'ds-error');
  }
}
/** Drops the preview that waits and stops the one under way: their answer would be for older choices.
 * @param {NewVersionState} state The dialog. */
function stopPreview(state) {
  clearTimeout(state.timer);
  state.token += 1;
  if (state.reading) state.reading.abort();
  state.reading = null;
}
/** @param {NewVersionState} state The dialog. */
function changed(state) {
  drawRatios(state);
  stopPreview(state);
  state.allowBox.checked = false;  // a new choice of proportions needs a new "create anyway"
  state.st.blocked = false;
  const opts = options(state);
  state.create.disabled = true;   // off while the preview is worked out (the answer turns it on, see syncCreate)
  if (opts.error) { showMsg(state, opts.error, opts.pending && !state.csvAsked ? 'muted' : 'ds-error'); return; }   // the file still to choose is red only after the person left its field (#3177)
  showMsg(state, t('ds.previewing'));
  state.timer = setTimeout(() => runPreview(state), 400);
}
/* without a similarity map its groups cannot be used: the options say so instead of failing */
/**
 * Says whether the project has no similarity map, which turns off the grouping by cluster.
 * @param {NewVersionState} state The dialog.
 * @param {boolean} missing True when there is no map.
 * @returns {void}
 */
function noMap(state, missing) {
  state.st.noMap = missing;
  /** @type {HTMLOptionElement} */ (state.groupSel.querySelector('option[value="cluster"]')).disabled = missing;
  state.mapNote.hidden = !missing;
  syncGroup(state);
}
/**
 * One option of the way to split the images (a radio button in a segmented control).
 * @param {NewVersionState} state The dialog.
 * @param {'split'|'kfold'} mode The way to split: one split or k folds.
 * @param {string} label The text of the option.
 * @returns {HTMLElement} The option.
 */
function modeOpt(state, mode, label) {
  const input = el('input', { type: 'radio', name: 'ds-mode', id: `ds-mode-${mode}`, value: mode, class: 'sr-only', checked: state.st.mode === mode, onchange: () => { state.st.mode = mode; drawMode(state); changed(state); } });
  if (mode === 'kfold') state.kfoldRadio = input;
  return el('label', { for: input.id, class: 'seg-opt' }, input, label);
}
