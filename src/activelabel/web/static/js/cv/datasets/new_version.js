// @ts-check
/* Step 4, Data split: the dialog that makes a new dataset version (ratios or k folds, the grouping, the seed, the live
 * preview of the split and its checks). The dialog keeps its state in one object (`nv`) that each function receives. */
import { partBalance } from './distributions.js';
import { baseBody, baseFields, baseVersion, inheritRows, inheritText, syncBase } from './inherit_ui.js';
import { leakPanel } from './leaks.js';
import { partName } from '../common/names.js';
import { pixelPanel } from './pixel_stats.js';
import { GROUP_MODES, MAX_GROUP_CSV, MAX_SEED, MAX_NOTE, wholeNumber, kfoldSumText, realSumText } from './split_math.js';
import { targetPanel } from './target_stats.js';
import { api } from '../../shell/api.js';
import { once, openModal, returnFocus } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { lower, num, t, tn, tr } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { barLabel, cleanWarnings, isClassification, legend, normSizes, partItems, partsBar, pctOf, sharedAlert, sharedVideos, statFor, totalOf, trainBlockReason, videoInfos, videoText, warnText } from './version_card.js';

const SHOWN = 8;

/**
 * Opens the dialog that makes a new dataset version.
 * @param {object} fm The state of the Data split step (`projectId`, `ctx`, `versions`, `load`...).
 * @param {HTMLElement|null} trigger The button that opened it (the focus returns to it).
 * @param {{version: number}|null} [from] The version the new one starts from (its options fill the form).
 * @returns {Promise<void>} Resolves once the dialog is open.
 */
export async function openNewVersion(fm, trigger, from = null) {
  const nv = { fm, trigger, from };
  nv.opener = document.activeElement; // the empty state's own button when the header one is hidden
  nv.tasks = undefined;
  try {
    nv.tasks = ((await api('GET', `/projects/${nv.fm.projectId}/tasks`)).tasks || []).filter((x) => x.active > 0);
  } catch (err) {
    toastError(err);
    return;
  }
  stage1(nv);
  stage2(nv);
  stage3(nv);
}

function stage1(nv) {
  nv.cls = isClassification(nv.fm);
  nv.st = { tasks: new Set(nv.tasks.map((x) => x.id)), mode: 'split', bg: false, maxK: null, blocked: false, noMap: false, csv: null };
  nv.timer = null;
  nv.token = 0;
  nv.train = numInput('ds-train', 70, 1, 100);
  nv.val = numInput('ds-val', 20, 0, 99);
  nv.test = numInput('ds-test', 10, 0, 99);
  nv.kInput = numInput('ds-k', 5, 2, 10);
  nv.kHelp = el('p', { class: 'muted ds-help', id: 'ds-k-help' });
  nv.kInput.setAttribute('aria-describedby', 'ds-k-help');
  nv.allowBox = el('input', { type: 'checkbox', id: 'ds-allow-empty', onchange: () => syncCreate(nv) });
  nv.ktestInput = numInput('ds-ktest', 10, 0, 90);
  nv.seed = el('input', { type: 'number', id: 'ds-seed', inputmode: 'numeric', min: '0', max: String(MAX_SEED), step: '1', value: '42' });
  nv.note = el('input', { type: 'text', id: 'ds-note', maxlength: String(MAX_NOTE), autocomplete: 'off' });
  nv.bgBox = el('input', { type: 'checkbox', id: 'ds-bg', role: 'switch' });
  nv.videosSel = el('select', { id: 'ds-videos' }, el('option', { value: 'auto' }, t('ds.videos_auto')), el('option', { value: 'whole' }, t('ds.videos_whole')));
  /* what keeps images together (#609); the map options wait for a preview that says a similarity map exists */
  nv.groupSel = el('select', { id: 'ds-group', 'aria-describedby': 'ds-group-help' }, ...GROUP_MODES.map((m) => el('option', { value: m }, t(`ds.group_${m}`))));
  nv.balanceBox = el('input', { type: 'checkbox', id: 'ds-balance-map', role: 'switch' });
  nv.mapNote = el('p', { class: 'muted ds-help', hidden: true }, t('ds.map_needed'));
  /* the groups the person defines (#976): a folder level of the original names, or a CSV image,group read here */
  nv.levelInput = numInput('ds-folder-level', 1, 1, 10);
  nv.folderRow = el('div', { class: 'ds-group-folder', hidden: true }, field(t('ds.folder_level'), nv.levelInput), el('p', { class: 'muted ds-help' }, t('ds.folder_level_help')));
  nv.csvInput = el('input', { type: 'file', id: 'ds-group-csv', accept: '.csv,.txt,text/csv', onchange: () => readGroupCsv(nv) });
  nv.csvNote = el('p', { class: 'muted ds-help', role: 'status' });
  nv.csvRow = el('div', { class: 'ds-group-csv', hidden: true }, el('div', { class: 'field' }, el('label', { for: 'ds-group-csv' }, t('ds.group_csv_file')), nv.csvInput),
    el('p', { class: 'muted ds-help' }, t('ds.group_csv_help')), nv.csvNote);
  nv.gapInput = el('input', { type: 'text', id: 'ds-gap', inputmode: 'decimal', autocomplete: 'off', value: num(0.5) }); // text: "0,5" in pt
  /* the safety gap is a choice: on by default, off sends 0 seconds (frames of one video may then sit on both sides) */
  nv.gapBox = el('input', { type: 'checkbox', id: 'ds-gap-on', role: 'switch', checked: true });
  nv.gapField = el('div', { class: 'ds-gap-field' }, el('div', { class: 'field ds-num' }, el('label', { for: 'ds-gap' }, t('ds.gap')), nv.gapInput),
    el('p', { class: 'muted ds-help' }, t('ds.gap_help')));
  nv.gapOff = el('p', { class: 'ds-gap-off', role: 'status', hidden: true }, icon('warning', 14), t('ds.gap_off_warn'));
  nv.gapBox.addEventListener('change', () => { syncGap(nv); changed(nv); });
  nv.create = el('button', { type: 'submit', class: 'btn primary' }, t('ds.create'));
  if (nv.from) {
    const o = nv.from.options || {};
    const asked = new Set(o.tasks || []);
    if (asked.size) nv.st.tasks = new Set(nv.tasks.filter((x) => asked.has(x.id)).map((x) => x.id));
    nv.st.bg = !!o.background && !nv.cls;
    nv.bgBox.checked = nv.st.bg;
    nv.seed.value = String(o.seed != null ? o.seed : 42);
    nv.videosSel.value = o.videos || 'auto';
    nv.groupSel.value = GROUP_MODES.includes(o.group_by) ? o.group_by : 'none';
    nv.balanceBox.checked = !!o.balance_map;
    nv.levelInput.value = String(o.folder_level || 1);
    if (o.group_by === 'csv' && o.group_csv && Object.keys(o.group_csv).length) {   // the pairs of that version, sent again as they are
      nv.st.csv = o.group_csv;
      nv.csvNote.textContent = tn('ds.group_csv_kept', Object.keys(o.group_csv).length, { n: num(Object.keys(o.group_csv).length) });
    }
    const gapSeconds = o.gap_seconds != null ? Number(o.gap_seconds) : 0.5;
    nv.gapBox.checked = gapSeconds > 0;
    nv.gapInput.value = num(gapSeconds > 0 ? gapSeconds : 0.5);
    const sp = o.split || {};
    if (o.kfold) {
      nv.st.mode = 'kfold';
      nv.kInput.value = String(o.kfold);
      nv.ktestInput.value = String(sp.test != null ? sp.test : 10);
    } else {
      [nv.train.value, nv.val.value, nv.test.value] = [sp.train, sp.val, sp.test].map((x, i) => String(x != null ? x : [70, 20, 10][i]));
    }
  }
  baseFields(nv);
  applyBase(nv);
}
/* a version made from another one keeps its mode and its K (#975); the shares of a split stay the ones asked */
function applyBase(nv) {
  const o = (baseVersion(nv) || {}).options;
  if (!o) return;
  nv.st.mode = o.kfold ? 'kfold' : 'split';
  if (!o.kfold) return;
  nv.kInput.value = String(o.kfold);
  nv.ktestInput.value = String(((o.split || {}).test) != null ? o.split.test : 10);
}

function stage2(nv) {
  // tasks
  nv.taskBoxes = nv.tasks.map((x) => {
    const box = el('input', { type: 'checkbox', id: `ds-task-${x.id}`, checked: nv.st.tasks.has(x.id), onchange: (e) => { if (e.target.checked) nv.st.tasks.add(x.id); else nv.st.tasks.delete(x.id); changed(nv); } });
    return el('li', null, el('label', { for: box.id, class: 'ds-check' }, box, el('span', { class: 'ds-check-name' }, x.name), el('span', { class: 'muted' }, tn('tasks.meta_images', x.active))));
  });
  // ratios
  nv.ratioBar = el('div', { class: 'ds-bar', 'aria-hidden': 'true' });
  nv.sumText = el('p', { class: 'ds-sum', role: 'status' });
  /* the three shares stay linked, so changing one moves the others: say what moved, and that there is no test part (#1093) */
  nv.adjustNote = el('p', { class: 'hint ds-adjust', role: 'status', hidden: true });
  nv.modeBox = el('div', { class: 'ds-ratios' });
  /* the video options, shown once a preview says the chosen tasks have videos (#636) */
  nv.videoOpts = el('div', { class: 'ds-video-opts', hidden: true },
    field(t('ds.videos'), nv.videosSel), el('p', { class: 'muted ds-help' }, t('ds.videos_help')),
    el('div', { class: 'field ds-switch' }, el('label', { for: 'ds-gap-on', class: 'ds-check' }, nv.gapBox, el('span', null, t('ds.gap_switch')))),
    nv.gapField, nv.gapOff);
  nv.train.addEventListener('input', () => {
    const a = int(nv, nv.train);
    if (Number.isNaN(a)) return;
    linkShares(nv, () => {
      const v = Math.min(int(nv, nv.val) || 0, 100 - a);
      nv.val.value = String(v);
      nv.test.value = String(100 - a - v);
    });
  });
  nv.val.addEventListener('input', () => {
    const v = int(nv, nv.val);
    if (Number.isNaN(v)) return;
    linkShares(nv, () => {
      const m = Math.min(v, 100 - (int(nv, nv.train) || 0));
      if (m !== v) nv.val.value = String(m);
      nv.test.value = String(100 - (int(nv, nv.train) || 0) - m);
    });
  });
  nv.test.addEventListener('input', () => {
    const x = int(nv, nv.test);
    if (Number.isNaN(x)) return;
    linkShares(nv, () => {
      const m = Math.min(x, 100 - (int(nv, nv.train) || 0));
      if (m !== x) nv.test.value = String(m);
      nv.val.value = String(100 - (int(nv, nv.train) || 0) - m);
    });
  });
}

function stage3(nv) {
  // ---- live preview
  nv.previewBox = el('div', { class: 'ds-preview', 'aria-live': 'polite' });
  nv.groupSel.addEventListener('change', () => { syncGroup(nv); changed(nv); });
  nv.balanceBox.addEventListener('change', () => changed(nv));
  nv.kfoldRadio = null;
  nv.bgRow = nv.cls ? null : el('div', { class: 'field ds-switch' },
    el('label', { for: 'ds-bg', class: 'ds-check' }, nv.bgBox, el('span', null, t('ds.background_switch'))),
    el('p', { class: 'muted ds-help' }, t('ds.background_help')));
  nv.bgBox.addEventListener('change', () => { nv.st.bg = nv.bgBox.checked; changed(nv); });
  nv.form = el('form', { class: 'dialog-body form ds-form', method: 'dialog', novalidate: true },
    el('h2', null, t('ds.new_title')),
    el('div', { class: 'ds-form-grid' },
      el('div', { class: 'ds-opts' },
        el('fieldset', { class: 'field' }, el('legend', null, t('ds.tasks')), el('ul', { class: 'ds-tasks' }, ...nv.taskBoxes)),
        nv.baseRow,
        el('fieldset', { class: 'field' }, el('legend', null, t('ds.split')),
          el('div', { class: 'seg', role: 'radiogroup', 'aria-label': t('ds.split') }, modeOpt(nv, 'split', t('ds.mode_split')), modeOpt(nv, 'kfold', t('ds.mode_kfold'))),
          nv.modeBox),
        el('fieldset', { class: 'field ds-group' }, el('legend', null, t('ds.group_by')),
          field(t('ds.group_label'), nv.groupSel), el('p', { class: 'muted ds-help', id: 'ds-group-help' }, t('ds.group_help')), nv.folderRow, nv.csvRow,
          el('div', { class: 'field ds-switch' }, el('label', { for: 'ds-balance-map', class: 'ds-check' }, nv.balanceBox, el('span', null, t('ds.balance_map'))),
            el('p', { class: 'muted ds-help' }, t('ds.balance_map_help')), nv.mapNote)),
        nv.bgRow,
        el('details', { class: 'ds-adv field' }, el('summary', null, t('ds.advanced')),
          field(t('ds.seed'), nv.seed), el('p', { class: 'muted ds-help' }, t('ds.seed_help')),
          nv.videoOpts),
        el('div', { class: 'field' }, el('label', { for: 'ds-note' }, `${t('ds.note')} `, el('span', { class: 'muted' }, `(${t('step.optional')})`)), nv.note)),
      el('aside', { class: 'ds-side', 'aria-label': t('ds.preview') }, nv.previewBox)),
    el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => nv.dlg.close() }, t('common.cancel')), nv.create));
  nv.dlg = el('dialog', { class: 'dialog wide ds-dialog', 'aria-label': t('ds.new_title') }, nv.form);
  [nv.seed, nv.kInput, nv.ktestInput, nv.train, nv.val, nv.test, nv.gapInput, nv.levelInput].forEach((i) => i.addEventListener('input', () => changed(nv)));
  nv.videosSel.addEventListener('change', () => changed(nv));
  nv.lockBox.addEventListener('change', () => changed(nv));
  nv.baseSel.addEventListener('change', () => {
    applyBase(nv);
    syncBase(nv);
    nv.form.querySelector(`#ds-mode-${nv.st.mode}`).checked = true;
    drawMode(nv);
    changed(nv);
  });
  /* the most folds depends on the test share: an older preview's limit must not clamp the new K (#636) */
  nv.ktestInput.addEventListener('input', () => { nv.st.maxK = null; nv.kInput.max = '10'; });
  nv.kInput.addEventListener('change', () => {
    const k = wholeNumber(nv.kInput.value);
    if (nv.st.maxK >= 2 && k > nv.st.maxK) { nv.kInput.value = String(nv.st.maxK); changed(nv); }
  });
  nv.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const opts = options(nv);
    if (opts.error) return;
    nv.create.disabled = true;
    try {
      /** @type {Record<string, any>} */
      const body = { ...opts.body, note: nv.note.value.trim() };
      if (nv.st.blocked && nv.allowBox.checked) body.allow_empty = true;
      const v = await api('POST', `/projects/${nv.fm.projectId}/datasets`, { json: body });
      nv.dlg.close();
      toast(t('ds.created', { n: v.version }), 'success', 4000);
      await nv.fm.reload();
    } catch (err) {
      nv.create.disabled = false;
      toastError(err);
    }
  });
  nv.dlg.addEventListener('close', () => { clearTimeout(nv.timer); nv.token += 1; nv.dlg.remove(); returnFocus(nv.trigger, nv.opener, nv.fm.node.querySelector('.ds-empty-actions .btn')); });
  drawMode(nv);
  syncGap(nv);
  syncGroup(nv);
  document.body.appendChild(nv.dlg);
  openModal(nv.dlg);
  changed(nv);
  nv.first = nv.dlg.querySelector('input');
  if (nv.first) nv.first.focus();
}

function numInput(id, value, min, max) {
  return el('input', { type: 'number', id, inputmode: 'numeric', min: String(min), max: String(max), step: '1', value: String(value) });
}
/* the most folds allowed: 10, or fewer when the images allow fewer (from the preview) */
function kLimit(nv) {
  return (nv.st.maxK == null ? 10 : Math.min(10, nv.st.maxK));
}
function kValid(nv) { const k = wholeNumber(nv.kInput.value); return k >= 2 && k <= kLimit(nv); }
function kOff(nv) {
  return nv.st.maxK != null && nv.st.maxK < 2;
} // not even two folds: the K-fold mode is off
function syncGroup(nv) {
  const grouped = nv.groupSel.value !== 'none';
  if (nv.groupSel.value === 'cluster') nv.balanceBox.checked = false;   // one map group cannot stay together and be spread too
  nv.balanceBox.disabled = nv.groupSel.value === 'cluster' || nv.st.noMap;
  nv.videosSel.disabled = grouped;   // a Task or a map group holds whole videos
  nv.folderRow.hidden = nv.groupSel.value !== 'folder';
  nv.csvRow.hidden = nv.groupSel.value !== 'csv';
}
/* reads the chosen CSV of groups as text (the server matches its names); a file too big is refused here */
async function readGroupCsv(nv) {
  const file = nv.csvInput.files && nv.csvInput.files[0];
  if (!file) return;
  if (file.size > MAX_GROUP_CSV) { nv.st.csv = null; nv.csvNote.textContent = t('ds.group_csv_too_big', { mb: num(MAX_GROUP_CSV / 1024 / 1024) }); changed(nv); return; }
  nv.st.csv = await file.text();
  nv.csvNote.textContent = t('ds.group_csv_loaded', { name: file.name });
  changed(nv);
}
function syncGap(nv) { nv.gapField.hidden = !nv.gapBox.checked; nv.gapOff.hidden = nv.gapBox.checked; }
/* a version whose training or validation part is empty is created only on an explicit "create anyway" */
function syncCreate(nv) { nv.create.disabled = nv.st.blocked && !nv.allowBox.checked; }
function raw(nv, inp) {
  return wholeNumber(inp.value);
} // as typed: a negative or a too big value stays visible
function int(nv, inp) { const n = raw(nv, inp); return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : NaN; }
function validPct(nv, inp) {
  return Number.isFinite(raw(nv, inp)) && raw(nv, inp) >= 0 && raw(nv, inp) <= 100;
}
function field(label, input) {
  return el('div', { class: 'field ds-num' }, el('label', { for: input.id }, label), input);
}
function drawRatios(nv) {
  const parts = nv.st.mode === 'split'
    ? [['train', int(nv, nv.train)], ['val', int(nv, nv.val)], ['test', int(nv, nv.test)]]
    : [['fold-0', 100 - (int(nv, nv.ktestInput) || 0)], ['test', int(nv, nv.ktestInput) || 0]];
  fill(nv.ratioBar, ...parts.map(([cl, n]) => el('span', { class: `ds-seg ds-${cl}`, style: `flex-grow:${Number.isFinite(n) ? n : 0}` })));
  if (nv.st.mode === 'split') {
    const sum = [nv.train, nv.val, nv.test].reduce((a, i) => a + (raw(nv, i) || 0), 0);
    nv.sumText.className = `ds-sum ${sum === 100 && [nv.train, nv.val, nv.test].every((inp) => validPct(nv, inp)) ? 'ok' : 'bad'}`;
    nv.sumText.textContent = t('ds.sum', { n: sum });
  } else {
    const k = kValid(nv) ? wholeNumber(nv.kInput.value) : NaN;   // no green sum line while K is not allowed
    nv.sumText.className = `ds-sum ${Number.isFinite(k) ? 'ok' : 'bad'}`;
    nv.sumText.textContent = kfoldSumText(k, 100 - (int(nv, nv.ktestInput) || 0), int(nv, nv.ktestInput) || 0);
  }
}
function drawMode(nv) {
  fill(nv.modeBox,
    nv.st.mode === 'split'
      ? el('div', { class: 'ds-nums' }, field(t('ds.pct_train'), nv.train), field(t('ds.pct_val'), nv.val), field(t('ds.pct_test'), nv.test))
      : el('div', { class: 'ds-nums' }, field(t('ds.k'), nv.kInput), field(t('ds.pct_test'), nv.ktestInput)),
    nv.st.mode === 'split' && !kOff(nv) ? null : nv.kHelp,
    nv.ratioBar, nv.sumText, nv.adjustNote);
  drawRatios(nv);
}
/* the three percentages stay linked: changing one adjusts the next so the sum is 100; the note says what moved */
function linkShares(nv, apply) {
  const before = [int(nv, nv.val), int(nv, nv.test)];
  apply();
  const after = [int(nv, nv.val), int(nv, nv.test)];
  const moved = before[0] !== after[0] || before[1] !== after[1];
  nv.adjustNote.textContent = [
    moved ? t('ds.adjusted', { val: after[0], test: after[1] }) : '',
    after[1] === 0 ? t('ds.no_test') : '',
  ].filter(Boolean).join(' ');
  nv.adjustNote.hidden = !nv.adjustNote.textContent;
}
/* the request body, or the reason it cannot be sent */
function options(nv) {
  if (!nv.st.tasks.size) return { error: t('ds.err_tasks') };
  const sd = wholeNumber(nv.seed.value);
  if (!(sd >= 0 && sd <= MAX_SEED)) return { error: t('ds.err_seed', { max: num(MAX_SEED) }) };
  const gap = nv.gapBox.checked ? parseFloat(String(nv.gapInput.value).replace(',', '.')) : 0;
  const badGap = !(gap >= 0 && gap <= 3600) || (nv.gapBox.checked && gap === 0);
  if (badGap) nv.gapInput.setAttribute('aria-invalid', 'true'); else nv.gapInput.removeAttribute('aria-invalid');
  if (badGap) return { error: t('ds.err_gap') };
  /** @type {Record<string, any>} */
  const body = { tasks: [...nv.st.tasks], background: nv.cls ? false : nv.st.bg, seed: sd, videos: nv.videosSel.value, gap_seconds: gap, group_by: nv.groupSel.value, balance_map: nv.balanceBox.checked };
  if (body.group_by === 'folder') {
    const level = wholeNumber(nv.levelInput.value);
    if (!(level >= 1 && level <= 10)) return { error: t('ds.err_folder_level') };
    body.folder_level = level;
  }
  if (body.group_by === 'csv') {
    if (!nv.st.csv) return { error: t('ds.err_group_csv') };
    body.group_csv = nv.st.csv;
  }
  if (nv.st.mode === 'split') {
    const s = { train: raw(nv, nv.train), val: raw(nv, nv.val), test: raw(nv, nv.test) };
    const bad = ['train', 'val', 'test'].find((k) => !validPct(nv, { train: nv.train, val: nv.val, test: nv.test }[k]));
    if (bad) return { error: t('ds.err_pct_range', { part: partName(bad) }) };
    if (s.train < 1) return { error: t('ds.err_train_min') };
    if (s.train + s.val + s.test !== 100) return { error: t('ds.err_sum_is', { n: s.train + s.val + s.test }) };
    body.split = s;
    body.kfold = null;
  } else {
    const k = wholeNumber(nv.kInput.value);
    const tp = int(nv, nv.ktestInput);
    if (nv.st.maxK != null && nv.st.maxK < 2) return { error: t('ds.k_none') };
    if (nv.st.maxK != null && k > nv.st.maxK) return { error: t('ds.err_k_max', { max: num(nv.st.maxK) }) };
    if (!(k >= 2 && k <= 10)) return { error: t('ds.err_k') };
    if (!validPct(nv, nv.ktestInput) || tp > 90) return { error: t('ds.err_test_range') };
    body.split = { train: 100 - tp, val: 0, test: tp };
    body.kfold = k;
  }
  baseBody(nv, body);
  return { body };
}
function showMsg(nv, text, cl = 'muted') {
  return fill(nv.previewBox, el('p', { class: cl, role: cl === 'ds-error' ? 'alert' : null }, text));
}
/* the most folds the images allow (from the preview): limits K in the field and says why; a K above it is
   brought down to it (true then, so the caller asks the preview again) */
function limitK(nv, maxK) {
  nv.st.maxK = Number.isFinite(maxK) ? maxK : null;
  if (nv.st.maxK == null) return false;
  const cap = Math.max(2, kLimit(nv));
  nv.kInput.max = String(cap);
  nv.kHelp.textContent = nv.st.maxK < 2 ? t('ds.k_none') : t('ds.k_max', { max: num(nv.st.maxK) });
  nv.kfoldRadio.disabled = kOff(nv);
  if (!(wholeNumber(nv.kInput.value) > cap)) return false;
  nv.kInput.value = String(cap);
  return true;
}
function renderPreview(nv, d) {
  const fm = { nv, d };
  fm.sizes = normSizes(fm.d);
  fm.items = partItems(fm.sizes, fm.d.options);
  if (limitK(fm.nv, fm.d.max_kfold) && fm.nv.st.mode === 'kfold') { changed(fm.nv); return; } // the preview again, with the K allowed
  renderPreviewStage1(fm);
}

function renderPreviewStage1(fm) {
  fm.realSum = realSumText(fm.sizes, fm.nv.st.mode === 'split' ? [int(fm.nv, fm.nv.train), int(fm.nv, fm.nv.val), int(fm.nv, fm.nv.test)] : [int(fm.nv, fm.nv.ktestInput)]);
  if (fm.realSum) { fm.nv.sumText.className = 'ds-sum warn'; fm.nv.sumText.textContent = fm.realSum; } // the real shares, not the asked ones, under the fields
  fm.nv.videoOpts.hidden = !(Array.isArray(fm.d.videos) && fm.d.videos.length);
  noMap(fm.nv, !(fm.d.map_groups > 0));
  fm.blocked = (fm.d.empty_parts || []).filter((p) => p === 'train' || p === 'val');
  fm.nv.st.blocked = fm.blocked.length > 0;
  fm.reason = trainBlockReason(fm.sizes);
  fm.emptyNote = fm.blocked.length
    ? el('li', { class: 'report-line ds-warn ds-blocked', role: 'alert' }, icon('warning'),
      el('div', null,
        el('p', null, t('ds.empty_blocked', { parts: fm.blocked.map((p) => lower(partName(p))).join(t('ds.and')) })),
        el('label', { for: fm.nv.allowBox.id, class: 'ds-check' }, fm.nv.allowBox, el('span', null, t('ds.allow_empty')))))
    : fm.reason ? el('li', { class: 'report-line ds-warn ds-blocked' }, icon('warning'), fm.reason) : null;
  fm.total = totalOf(fm.items);
  fm.stats = fm.d.stats || {};
  fm.per = fm.items.map((x) => statFor(fm.stats, x));
  fm.bgTotal = fm.per.reduce((a, s) => a + (Number(s.background) || 0), 0);
  fm.names = [];
  fm.per.forEach((s) => Object.keys(s.objects || {}).forEach((c) => { if (!fm.names.includes(c)) fm.names.push(c); }));
  fm.head = el('tr', null, el('th', { scope: 'col' }, ''), ...fm.items.map((x) => el('th', { scope: 'col' }, x.label)));
  /* the rarest classes first (those missing from a part before the others): they are the ones at risk */
  fm.ranked = fm.names.map((c) => {
    const cells = fm.per.map((s) => (s.objects || {})[c] || 0);
    const zero = cells.some((n, i) => n === 0 && fm.items[i].n > 0);
    return { c, cells, zero, sum: cells.reduce((a, n) => a + n, 0) };
  }).sort((a, b) => (Number(b.zero) - Number(a.zero)) || (a.sum - b.sum) || a.c.localeCompare(b.c));
  fm.classList = fm.ranked.map((r) => r.c);
  fm.classRows = fm.ranked.map((r) => classRow(fm, r.c, r.cells, r.zero));
  fm.all = false;
  fm.body = el('tbody');
  fm.balanceBox = el('div', { class: 'ds-balance' });
  fm.more = el('button', { type: 'button', class: 'btn small', 'aria-expanded': 'false', onclick: () => { fm.all = !fm.all; paint(fm); } });
  paint(fm);
  fm.warns = cleanWarnings(fm.d.warnings, fm.items).filter((w) => !(w.code === 'part_empty' && fm.blocked.includes(w.part)))  // said above, with the choice
    .filter((w) => !['video_parts_shared', 'split_leaks', 'split_group_leaks'].includes(w.code))   // said by the leak report
    .map((w) => el('li', { class: 'report-line ds-warn' }, icon('warning'), warnText(w, fm.items)));
  fm.infos = videoInfos(fm.d.warnings).map((w) => el('li', { class: 'report-line ds-info' }, icon('info'), videoText(fm.nv.fm, w, fm.d.videos)));
  if (fm.d.inherit) fm.infos.unshift(el('li', { class: 'report-line ds-info' }, icon('info'), inheritText(fm.d.inherit)));
  fill(fm.nv.previewBox,
    el('h3', { class: 'section-title' }, t('ds.preview'), el('span', { class: 'muted' }, ` · ${tn('status.images_active', fm.total)}`)),
    partsBar(fm.items, barLabel(fm.items)),
    legend(fm.items),
    el('div', { class: 'ds-table-wrap' }, el('table', { class: 'ds-table' }, el('thead', null, fm.head), fm.body)),
    fm.more,
    fm.balanceBox,
    targetPanel(fm.d.stats && fm.d.stats.targets, fm.items, fm.nv.fm.projectId),
    pixelPanel(fm.d.stats && fm.d.stats.pixels, fm.items),
    sharedAlert(sharedVideos(fm.d.warnings)),
    leakPanel(fm.d.leaks, fm.nv.fm.projectId),
    fm.warns.length || fm.emptyNote ? el('ul', { class: 'ds-warns', 'aria-label': t('ds.warnings') }, fm.emptyNote, ...fm.warns) : el('p', { class: 'report-line ds-ok' }, icon('check'), t('ds.no_warnings')),
    fm.infos.length ? el('ul', { class: 'ds-warns ds-infos' }, ...fm.infos) : null);
}

function row(label, cells, cl = '') {
  return el('tr', { class: cl }, el('th', { scope: 'row' }, label), ...cells.map((c) => el('td', null, num(c))));
}
/* a class row: the count, the share of the class in each part, and a marked 0 in a part that has images */
function classRow(fm, c, cells, zero) {
  const sum = cells.reduce((a, n) => a + n, 0);
  return el('tr', { class: zero ? 'ds-rare' : '' }, el('th', { scope: 'row' }, c),
    ...cells.map((n, i) => (n === 0 && fm.items[i].n > 0
      ? el('td', { class: 'ds-zero', title: t('ds.zero_help', { class: c, part: fm.items[i].label }) }, icon('warning', 12), el('strong', null, '0'), el('span', { class: 'sr-only' }, ` ${t('ds.zero_sr')}`))
      : el('td', { title: sum ? t('ds.class_share', { pct: pctOf(n, sum) }) : null }, num(n), el('small', { class: 'ds-share' }, sum ? `${pctOf(n, sum)}%` : '')))));
}
function paint(fm) {
  fill(fm.body,
    row(fm.bgTotal > 0 ? t('ds.images_with_bg') : t('ds.images'), fm.items.map((x, i) => (fm.per[i].images != null ? fm.per[i].images : x.n)), 'strong'),
    fm.bgTotal > 0 ? row(t('ds.background'), fm.per.map((s) => s.background || 0)) : null,
    ...inheritRows(fm.d.inherit, fm.items).map((r) => row(r.label, r.cells, 'ds-inherit')),
    fm.classRows.length ? el('tr', { class: 'sub' }, el('th', { scope: 'colgroup', colspan: String(fm.items.length + 1) }, fm.nv.cls ? t('ds.images_per_class') : t('ds.objects_per_class'))) : null,
    ...(fm.all ? fm.classRows : fm.classRows.slice(0, SHOWN)));
  const shown = (fm.all ? fm.classRows : fm.classRows.slice(0, SHOWN)).length;
  const chart = partBalance(fm.items, fm.per, fm.classList.slice(0, shown));
  fill(fm.balanceBox, chart ? el('h4', { class: 'section-title' }, t('dist.balance_title')) : null, chart ? el('p', { class: 'muted ds-help' }, t('dist.balance_help')) : null, chart);
  fm.more.hidden = fm.classRows.length <= SHOWN;
  fm.more.textContent = fm.all ? t('ds.show_less') : t('ds.show_all', { n: num(fm.classRows.length) });
  fm.more.setAttribute('aria-expanded', String(fm.all));
}
async function runPreview(nv) {
  const opts = options(nv);
  if (opts.error) return;
  const mine = ++nv.token;
  try {
    const d = await api('POST', `/projects/${nv.fm.projectId}/datasets/preview`, { json: opts.body });
    if (mine !== nv.token) return;
    renderPreview(nv, d);
    syncCreate(nv);
  } catch (err) {
    if (mine !== nv.token) return;
    nv.create.disabled = true;  // a version the server refuses to preview cannot be created
    if (err.code === 'kfold_too_few_groups' && limitK(nv, err.params.groups)) { changed(nv); return; }  // that many groups is the most folds
    if (err.code === 'split_no_map') noMap(nv, true);
    showMsg(nv, err.message || String(err), 'ds-error');
  }
}
function changed(nv) {
  drawRatios(nv);
  clearTimeout(nv.timer);
  nv.token += 1;
  nv.allowBox.checked = false;  // a new choice of proportions needs a new "create anyway"
  nv.st.blocked = false;
  const opts = options(nv);
  nv.create.disabled = true;   // off while the preview is worked out (the answer turns it on, see syncCreate)
  if (opts.error) { showMsg(nv, opts.error, 'ds-error'); return; }
  showMsg(nv, t('ds.previewing'));
  nv.timer = setTimeout(() => runPreview(nv), 400);
}
/* without a similarity map its groups cannot be used: the options say so instead of failing */
function noMap(nv, missing) {
  nv.st.noMap = missing;
  nv.groupSel.querySelector('option[value="cluster"]').disabled = missing;
  nv.mapNote.hidden = !missing;
  syncGroup(nv);
}
function modeOpt(nv, mode, label) {
  const input = el('input', { type: 'radio', name: 'ds-mode', id: `ds-mode-${mode}`, value: mode, class: 'sr-only', checked: nv.st.mode === mode, onchange: () => { nv.st.mode = mode; drawMode(nv); changed(nv); } });
  if (mode === 'kfold') nv.kfoldRadio = input;
  return el('label', { for: input.id, class: 'seg-opt' }, input, label);
}
