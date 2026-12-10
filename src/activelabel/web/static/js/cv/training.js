// @ts-check
/* Step 5, Training: the runs of the project (list, progress, charts, detail), the new-run dialog (family,
 * architecture and size of the model, hyperparameters, grid search), comparing the chosen runs and saving a run as a model. */
import { compareBar, compareCheck, compareTable, isBestFold, mapSource } from './compare.js';
import { configFields } from './compare_config.js';
import { allTags, filterRuns, runStats, runsTable } from './runs_table.js';
import { compareCurves, curveSlots } from './run_curves.js';
import { modelName } from './model_picker.js';
import { metricName, startName } from './names.js';
import { staleCount } from './split_math.js';
import { openNewRun } from './training/new_run.js';
import { openRunDetail } from './training/run_detail.js';
import { REPLICAS } from './training/new_run_replicas.js';
import { datasetText, deviceOf, durationOf, fmtDuration, fmtScore, fmtVal, foldsNote, percentOf, phaseText } from './training/run_format.js';
import { api, errorParams, jobFailure } from '../shell/api.js';
import { confirmDialog, once, openModal } from '../shell/dialogs.js';
import { add, el, fill, icon, redraw } from '../shell/dom.js';
import { I18N, LOCALE, decimalSign, listSeparator, runName, num, t, tn, tr } from '../shell/i18n.js';
import { isActiveJob, poll } from '../shell/poll.js';
import { toast, toastError } from '../shell/toast.js';
import { emptyState } from '../shell/widgets.js';

/** The number of the run whose "Save as model" is the training screen's one primary action (#336): the newest
 *  finished run that is not saved yet and still has its weights (`weightless` holds the runs whose weights are known
 *  to be gone). Null when there is none: then "New run" is the primary. */
export function leadRun(runs, weightless = new Set()) {
  const ready = runs.filter((r) => r.status === 'done' && !r.model_number && r.has_weights !== false && !weightless.has(r.number));
  return ready.length ? Math.max(...ready.map((r) => r.number)) : null;
}

/**
 * The Training step: the runs of the project (cards or table, progress, comparison), the new-run and detail dialogs,
 * and saving a run as a model.
 * @param {object} page What the project page gives each step (`ctx`, `projectId`, `renderStepper`, ...).
 * @returns {object} The panel: its `node` and the functions the page calls (`mount`, `show`, `refresh`, `startWith`, `count`).
 */
export function trainingPanel(page) {
  const fm = { page };
  fm.ctx = fm.page.ctx;
  fm.projectId = fm.page.projectId;
  fm.renderStepper = fm.page.renderStepper;
  fm.node = el('section', { class: 'panel', id: 'panel-training', 'aria-labelledby': 'h-training' });
  fm.panel = { node: fm.node, mounted: false };
  fm.listBox = el('div', { class: 'tr-list' });
  fm.tableBox = el('div', { class: 'rt-box' });
  fm.statsBox = el('div', { class: 'rt-stats', hidden: true });
  fm.cmpBarBox = el('div', { class: 'cmp-bar-box' });
  fm.cmpBox = el('div', { class: 'cmp-box' });
  fm.announcer = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.runs = [];
  fm.catalog = null;
  fm.quiet = false; // set by `load(true)`: the read does not toast its error
  fm.loaded = false;
  fm.cards = new Map(); // run number -> {sig, node}
  fm.lastText = new Map(); // run number -> last announced status text
  fm.modelOf = (id) => ((fm.catalog && fm.catalog.models) || []).find((m) => m.id === id);
  /* a run whose configuration file is damaged comes without model, dataset or start, with `config_error` instead */
  fm.configError = (r) => (r.config_error ? el('p', { class: 'tr-fail', title: r.config_error }, icon('error', 16), el('span', null, t('tr.config_error'))) : null); // the technical detail (a file path) stays in the tooltip
  /* a run's failure and warnings in the interface language, by their codes; the server's own words for a run made
     before the codes (#560) */
  fm.runError = (r) => jobFailure(r);
  fm.warningText = (w) => {
    if (!w.code) return w.message;
    if (`tr.warn.${w.code}_other` in I18N) return tn(`tr.warn.${w.code}`, (w.params || {}).n, errorParams(w.params));
    return tr(`tr.warn.${w.code}`, w.message, errorParams(w.params));
  };
  /* quality alerts of a finished run (#148): never block saving; the text comes from tr.alert.<code> */
  fm.alertText = (a) => tr(`tr.alert.${a.code}`, a.code, { ...errorParams(a.params), ...(a.params && a.params.metric ? { metric: metricName(a.params.metric) } : {}) });
  fm.alertsOf = (r) => (r.status === 'done' ? r.alerts || [] : []);
  /* a failed or cancelled single run with a checkpoint goes on from it (same number); grids and all-folds runs later */
  fm.resumable = (r) => (r.status === 'failed' || r.status === 'cancelled') && !!r.checkpoint_epoch && r.has_checkpoint !== false && !['grid', 'random', 'replicas'].includes(r.mode) && r.fold !== 'all';
  // ---------------------------------------------------------------- the runs as a table, or as cards (#866)
  fm.VIEW_KEY = 'al-runs-view';
  fm.view = 'table';
  try { fm.view = localStorage.getItem(fm.VIEW_KEY) === 'cards' ? 'cards' : 'table'; } catch (e) { /* no storage */ }
  /** @type {{key: string, dir: 'ascending'|'descending'}} */
  fm.runSort = { key: 'number', dir: 'descending' };
  fm.runFilter = { text: '', tags: new Set() };
  fm.searchInput = el('input', { type: 'search', id: 'tr-filter', class: 'rt-search', autocomplete: 'off', placeholder: t('rt.filter'), 'aria-label': t('rt.filter') });
  fm.searchInput.addEventListener('input', () => { fm.runFilter.text = fm.searchInput.value; draw(fm); });
  fm.tagBox = el('div', { class: 'rt-tag-filter', role: 'group', 'aria-label': t('rt.tags') });
  fm.viewBtns = {};
  fm.viewSwitch = el('div', { class: 'tabs rt-view', role: 'group', 'aria-label': t('rt.view') },
    ...['table', 'cards'].map((v) => (fm.viewBtns[v] = el('button', {
      type: 'button', class: `tab${v === fm.view ? ' active' : ''}`, 'aria-pressed': v === fm.view ? 'true' : 'false', 'data-view': v,
      'aria-label': t(`rt.view_${v}`), title: t(`rt.view_${v}`), onclick: () => setView(fm, v),
    }, icon(v === 'table' ? 'list' : 'grid', 16)))));
  fm.csvLink = el('a', { class: 'btn small', id: 'tr-runs-csv', download: '' }, icon('download', 16), t('rt.csv'));
  fm.toolbar = el('div', { class: 'rt-toolbar', hidden: true }, fm.searchInput, fm.tagBox, el('span', { class: 'rt-gap' }), fm.csvLink, fm.viewSwitch);
  fm.tagSig = '';
  fm.tableSig = '';
  fm.durationMs = (r) => (r.started && r.phase !== 'environment' ? (r.finished ? Date.parse(r.finished) : Date.now()) - Date.parse(r.started) : null);
  fm.modelText = (r) => {
    if (r.models && r.models.length > 1) return tn('tr.models_count', r.models.length);
    const m = fm.modelOf(r.model);
    return m ? modelName(m) : r.model || '';
  };
  /* the metric a run was selected by: the one it was set up with, else the default of its model */
  fm.runMetric = (r) => r.metric || (fm.modelOf(r.model) || {}).default_metric || '';
  fm.metricsOf = (list = fm.runs) => new Set(list.map(fm.runMetric).filter(Boolean));
  fm.slotsNow = () => curveSlots(fm.chosen, (n) => fm.runs.some((r) => r.number === n && fm.comparableRun(r)));
  fm.statsSig = '';
  // ---------------------------------------------------------------- comparing the chosen runs (#214)
  fm.chosen = new Set(); // run numbers chosen for the comparison
  fm.details = new Map(); // run number -> {sig, data}: the results read for the comparison
  fm.comparableRun = (r) => r.status === 'done' && !r.config_error;
  fm.cmpSig = '';
  fm.poller = poll(() => read(fm), { every: 2000, tries: Infinity });
  fm.load = (isQuiet = false) => { fm.quiet = isQuiet; return fm.poller.start(); };
  // ---------------------------------------------------------------- new run dialog
  /* The new-run dialog. `version`: the dataset version proposed first; `preset`: the configuration of a run to
     repeat (#327), with its `number` and `device`, whose values fill the form */
  fm.newRunEnv = { ensureCatalog: () => ensureCatalog(fm), ctx: fm.ctx, get catalog() { return fm.catalog; }, projectId: fm.projectId, load: fm.load, node: fm.node };
  stage1(fm);
  return fm.panel;
}

function stage1(fm) {
  fm.openNew = (trigger, version = null, preset = null) => openNewRun(fm.newRunEnv, trigger, version, preset);
  // ---------------------------------------------------------------- run detail
  /* `section`: the id of the heading to show first (the alerts badge of a card opens the details at the alerts) */
  fm.openDetail = (number, section = '') => openRunDetail({
    ctx: fm.ctx, projectId: fm.projectId, modelOf: fm.modelOf, load: fm.load, configError: fm.configError, warningsBlock: (...args) => warningsBlock(fm, ...args), alertsBlock: (...args) => alertsBlock(fm, ...args), runError: fm.runError, repeatButton: (...args) => repeatButton(fm, ...args), replicasButton: (...args) => replicasButton(fm, ...args), saveModel: (...args) => saveModel(fm, ...args), badge: (...args) => badge(fm, ...args), keepFocus: (...args) => keepFocus(fm, ...args),
  }, number, section);
  // ---------------------------------------------------------------- assemble
  fm.newBtn = el('button', { type: 'button', class: 'btn primary', id: 'tr-new', onclick: once(() => fm.openNew(fm.newBtn)) }, icon('plus', 16), t('tr.new'));
  add(fm.node,
    el('div', { class: 'ds-head' },
      el('div', null, el('h2', { id: 'h-training' }, t('step.training')), el('p', { class: 'muted' }, t('tr.intro'))),
      fm.newBtn),
    fm.announcer,
    fm.statsBox,
    fm.toolbar,
    fm.cmpBarBox,
    fm.tableBox,
    fm.listBox,
    fm.cmpBox);
  fm.panel.mount = () => fm.load();
  fm.panel.show = () => fm.load(true);
  /** Step 4 sends the person here with a dataset version to train on. */
  fm.panel.startWith = (version) => fm.openNew(fm.newBtn, version);
  /** The project changed (its task type may have): the models on offer and their names are asked again. */
  fm.panel.refresh = () => {
    fm.catalog = null;
    fm.cards.clear();
    fm.tableSig = '';
    fm.statsSig = '';
    if (fm.panel.mounted) fm.load(true);
  };
  /** Run counts for the step's status line, before the panel is opened. */
  fm.panel.count = async () => {
    try {
      fm.runs = (await api('GET', `/projects/${fm.projectId}/runs`)).runs || [];
      fm.ctx.runs = fm.runs;
      fm.ctx.runCount = fm.runs.length;
      fm.ctx.runActive = fm.runs.filter(isActiveJob).length;
      fm.renderStepper();
    } catch (err) { /* the status stays "no runs" */ }
  };
}

// ---- small helpers
async function ensureCatalog(fm) {
  if (!fm.catalog) fm.catalog = await api('GET', `/training/catalog?type=${encodeURIComponent(fm.ctx.project.task)}`);
  return fm.catalog;
}
function badge(fm, r) {
  const glyph = r.status === 'done' ? icon('check', 14) : r.status === 'failed' ? icon('error', 14) : r.status === 'cancelled' ? icon('close', 14) : el('span', { class: 'tr-dot', 'aria-hidden': 'true' });
  return el('span', { class: `tr-badge ${r.status}` }, glyph, phaseText(r));
}
/* keeps the keyboard focus on the same button when a card or the detail is redrawn */
function keepFocus(fm, container, redraw) {
  const a = /** @type {HTMLElement|null} */ (document.activeElement);
  const act = a && container.contains(a) && a.dataset ? a.dataset.act : null;
  redraw();
  if (act) {
    const again = container.querySelector(`[data-act="${act}"]`);
    if (again) again.focus();
  }
}
function announce(fm, r) {
  const text = phaseText(r);
  if (fm.lastText.get(r.number) === text) return;
  const first = !fm.lastText.has(r.number);
  fm.lastText.set(r.number, text);
  if (!first || isActiveJob(r)) fm.announcer.textContent = `${t('tr.run_n', { n: r.number })}: ${text}`;
}
function warningsBlock(fm, r) {
  const list = (r.warnings || []).map(fm.warningText).filter(Boolean);
  return list.length
    ? el('ul', { class: 'tr-warnings', 'aria-label': t('tr.warnings') }, ...list.map((w) => el('li', null, icon('warning', 14), el('span', null, w))))
    : null;
}
function alertsBadge(fm, r) {
  const list = fm.alertsOf(r);
  return list.length
    ? el('p', { class: 'tr-alerts' }, el('button', {
      type: 'button', class: 'tr-badge alert', 'data-act': 'alerts', title: list.map(fm.alertText).join(' · '), onclick: () => fm.openDetail(r.number, 'trd-alerts'),
    }, icon('warning', 14), tn('tr.alerts_badge', list.length)))
    : null;
}
function alertsBlock(fm, r) {
  const list = fm.alertsOf(r);
  return list.length
    ? el('section', { class: 'tr-section', 'aria-labelledby': 'trd-alerts' },
      el('h3', { id: 'trd-alerts', class: 'section-title' }, t('tr.alerts')),
      el('p', { class: 'muted' }, t('tr.alerts_hint')),
      el('ul', { class: 'tr-warnings' }, ...list.map((a) => el('li', null, icon('warning', 14), el('span', null, fm.alertText(a))))))
    : null;
}
async function resumeRun(fm, r) {
  try {
    await api('POST', `/projects/${fm.projectId}/runs/${r.number}/resume`);
    toast(t('tr.resumed', { n: r.number, epoch: num(r.checkpoint_epoch) }), 'success', 4000);
  } catch (err) { toastError(err); }
  await fm.load(true);
}
// ---- list
/** One run's card; `lead` makes its "Save as model" the screen's one primary button (#336). */
function runCard(fm, r, lead = false) {
  const m = fm.modelOf(r.model);
  const metric = (m && m.default_metric) || '';
  const pct = percentOf(r);
  const id = `run-${r.number}`;
  const best = r.best && r.best.value != null ? `${metricName(metric)} ${fmtVal(r.best.value)}${isBestFold(r) ? ` (${t('tr.mean_of_folds')})` : ''}` : '';
  const meta = r.config_error ? [] : [datasetText(r), startName(r.start), ['grid', 'random', 'replicas'].includes(r.mode) ? t(`tr.mode_${r.mode}`) : null, r.trainings ? tn('tr.trainings', r.trainings) : null].filter(Boolean);
  const facts = [durationOf(r), deviceOf(r)].filter(Boolean);
  const act = (name, label, fn, cls = '') => el('button', { type: 'button', class: `btn small ${cls}`, 'data-act': name, onclick: fn }, label);
  const noWeights = r.status === 'done' && !r.model_number && (r.has_weights === false || fm.ctx.weightless.has(r.number));
  const saveButton = act('save', t('md.save'), () => saveModel(fm, r), lead ? 'primary' : '');
  if (noWeights) {
    saveButton.disabled = true;
    saveButton.setAttribute('aria-describedby', `${id}-noweights`);
  }
  return el('li', { class: `tr-run card st-${r.status}`, id, 'aria-labelledby': `${id}-t` },
    el('div', { class: 'tr-run-head' },
      fm.comparableRun(r) ? compareCheck({ id: `${id}-cmp`, label: runName(r.number), checked: fm.chosen.has(r.number), onChange: (on) => choose(fm, [r.number], on) }) : null,
      el('h3', { id: `${id}-t` }, runName(r.number)),
      el('span', { class: 'tr-model' }, r.models && r.models.length > 1 ? tn('tr.models_count', r.models.length) : m ? modelName(m) : r.model),
      badge(fm, r)),
    el('p', { class: 'muted tr-meta' }, meta.join(' · ')),
    pct != null ? el('progress', { class: 'tr-progress', max: '100', value: String(pct), 'aria-label': t('common.progress') }) : null,
    r.status === 'running' && r.message ? el('p', { class: 'muted tr-msg' }, r.message) : null,
    fm.configError(r),
    r.status === 'failed' && fm.runError(r) ? el('p', { class: 'tr-fail' }, icon('error', 16), el('span', null, fm.runError(r))) : null,
    warningsBlock(fm, r),
    alertsBadge(fm, r),
    noWeights ? el('p', { class: 'muted tr-msg tr-noweights', id: `${id}-noweights` }, icon('info', 14), t('md.no_weights')) : null,
    best || facts.length
      ? el('p', { class: 'tr-facts' }, best ? el('strong', { title: isBestFold(r) ? foldsNote(false, r.best.fold_epoch === 'last') : null }, best) : null, best && facts.length ? ' · ' : null, el('span', { class: 'muted' }, facts.join(' · ')))
      : null,
    el('div', { class: 'tr-actions' },
      act('detail', t('tr.details'), () => fm.openDetail(r.number)),
      r.status === 'done' && r.model_number
        ? el('a', { class: 'btn small tr-saved', href: '#models', 'data-act': 'model' }, icon('star', 14), t('md.saved_as', { n: r.model_number }))
        : null,
      r.status === 'done' && !r.model_number ? saveButton : null,
      isActiveJob(r) ? act('cancel', t('tr.cancel'), () => cancelRun(fm, r), 'danger-outline') : null,
      fm.resumable(r) ? el('button', { type: 'button', class: 'btn small', 'data-act': 'resume', title: t('tr.resume_from', { epoch: num(r.checkpoint_epoch) }), onclick: once(() => resumeRun(fm, r)) }, t('tr.resume')) : null,
      r.config_error ? null : repeatButton(fm, r),
      isActiveJob(r) ? null : el('button', { type: 'button', class: 'icon-btn danger tr-del', 'data-act': 'delete', 'aria-label': t('tr.delete_aria', { n: r.number }), title: t('tr.delete'), onclick: () => removeRun(fm, r) }, icon('trash', 18))));
}
function setView(fm, v) {
  fm.view = v;
  try { localStorage.setItem(fm.VIEW_KEY, v); } catch (e) { /* not remembered */ }
  for (const [k, b] of Object.entries(fm.viewBtns)) {
    b.classList.toggle('active', k === v);
    b.setAttribute('aria-pressed', k === v ? 'true' : 'false');
  }
  draw(fm);
}
/* one chip per tag of the runs; the chosen ones keep only the runs that have them all */
function drawTagFilter(fm) {
  const tags = allTags(fm.runs);
  for (const tag of [...fm.runFilter.tags]) if (!tags.includes(tag)) fm.runFilter.tags.delete(tag);
  const sig = JSON.stringify([tags, [...fm.runFilter.tags]]);
  if (sig === fm.tagSig) return;
  fm.tagSig = sig;
  const focused = document.activeElement && fm.tagBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.tag : null;
  fill(fm.tagBox, ...tags.map((tag) => el('button', {
    type: 'button', class: `chip-btn${fm.runFilter.tags.has(tag) ? ' active' : ''}`, 'aria-pressed': fm.runFilter.tags.has(tag) ? 'true' : 'false', 'data-tag': tag,
    onclick: () => { if (fm.runFilter.tags.has(tag)) fm.runFilter.tags.delete(tag); else fm.runFilter.tags.add(tag); draw(fm); },
  }, tag)));
  if (focused) { const again = [...fm.tagBox.children].find((b) => b.dataset.tag === focused); if (again) again.focus(); }
}
/* the best result (one metric for all runs), how many runs and how long they trained (#866) */
function drawStats(fm) {
  const metrics = fm.metricsOf();
  const st = runStats(fm.runs, fm.durationMs, metrics.size === 1);
  const sig = JSON.stringify([st.best && st.best.number, st.best && st.best.best, st.total, st.running, st.failed, Math.round(st.totalMs / 60000), [...metrics], fm.catalog ? 1 : 0]);
  fm.statsBox.hidden = !fm.runs.length;
  if (sig === fm.statsSig) return;
  fm.statsSig = sig;
  const stat = (key, value, detail) => el('div', { class: 'rt-stat', 'data-stat': key },
    el('span', { class: 'rt-stat-k' }, t(`rs.${key}`, { metric: metrics.size === 1 ? metricName([...metrics][0]) : '' })),
    el('strong', { class: 'rt-stat-v' }, value), detail ? el('span', { class: 'rt-stat-d muted' }, detail) : null);
  const b = st.best;
  fill(fm.statsBox,
    b ? stat('best', fmtScore(b.best.value), [b.name ? `${runName(b.number)} ${b.name}` : runName(b.number), fm.modelText(b)].filter(Boolean).join(' · ')) : null,
    stat('runs', String(st.total), [st.running ? t('rs.running', { n: st.running }) : '', st.failed ? t('rs.failed', { n: st.failed }) : ''].filter(Boolean).join(' · ')),
    st.timed ? stat('time', fmtDuration(st.totalMs), t('rs.mean', { time: fmtDuration(st.totalMs / st.timed) })) : null);
}
function drawTable(fm, shown) {
  const metrics = fm.metricsOf(shown);
  const slots = fm.slotsNow();
  const sig = JSON.stringify([shown, fm.runSort, [...fm.chosen], fm.catalog ? 1 : 0]);
  if (sig === fm.tableSig) return;
  fm.tableSig = sig;
  const focused = document.activeElement && fm.tableBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement) : null;
  const key = focused ? (focused.closest('tr') || {}).dataset : null;
  const again = focused ? { sort: focused.dataset.sort, act: focused.dataset.act, row: key && key.key, id: focused.id } : null;
  if (!shown.length) {
    fill(fm.tableBox, emptyState('search', { text: t('rt.none'), compact: true }));
    return;
  }
  fill(fm.tableBox, runsTable({
    runs: shown, sort: fm.runSort, onSort: (s) => { fm.runSort = s; draw(fm); },
    chosen: fm.chosen, comparable: fm.comparableRun, onChoose: (n, on) => choose(fm, [n], on), onOpen: (n) => fm.openDetail(n),
    status: (r) => {
      const pct = percentOf(r);
      return el('span', { class: 'rt-status' }, badge(fm, r),
        pct != null ? el('progress', { class: 'tr-progress rt-progress', max: '100', value: String(pct), 'aria-label': t('common.progress') }) : null);
    },
    modelText: fm.modelText, metricLabel: metrics.size === 1 ? metricName([...metrics][0]) : '', fmtVal: fmtScore, durationMs: fm.durationMs, fmtDuration,
    colorOf: (n) => (slots.size >= 2 ? slots.get(n) || null : null),
  }));
  if (again) {
    const target = (again.id && document.getElementById(again.id))
      || (again.sort && fm.tableBox.querySelector(`[data-sort="${again.sort}"]`))
      || (again.row && again.act && fm.tableBox.querySelector(`tr[data-key="${again.row}"] [data-act="${again.act}"]`));
    if (target) target.focus();
  }
}
function draw(fm) {
  const ul = fm.listBox.querySelector('ul.tr-cards');
  fm.newBtn.hidden = !fm.runs.length;
  fm.toolbar.hidden = !fm.runs.length;
  fm.tableBox.hidden = !fm.runs.length || fm.view !== 'table';
  fm.listBox.hidden = !!fm.runs.length && fm.view !== 'cards';
  if (!fm.runs.length) {
    fm.cards.clear();
    fill(fm.tableBox);
    fm.tableSig = '';
    fill(fm.cmpBarBox);
    fill(fm.cmpBox);
    fm.statsBox.hidden = true;
    fill(fm.listBox, emptyState('chart', t('tr.empty'),
      el('button', { type: 'button', class: 'btn primary', onclick: once(() => fm.openNew(fm.newBtn)) }, icon('plus', 16), t('tr.new'))));
    return;
  }
  const list = ul || el('ul', { class: 'tr-cards' });
  const focused = /** @type {HTMLElement|null} */ (document.activeElement);
  const act = focused && list.contains(focused) && focused.dataset ? focused.dataset.act : null;
  const owner = act ? [...list.children].findIndex((li) => li.contains(focused)) : -1;
  const ownerNumber = owner >= 0 ? Number(list.children[owner].id.replace('run-', '')) : null;
  const keep = new Set();
  const lead = leadRun(fm.runs, fm.ctx.weightless);
  fm.newBtn.classList.toggle('primary', lead == null);
  fm.csvLink.href = `/api/projects/${fm.projectId}/runs.csv?lang=${LOCALE.slice(0, 2)}`;
  drawTagFilter(fm);
  drawStats(fm);
  const shown = filterRuns(fm.runs, fm.runFilter);
  if (fm.view === 'table') drawTable(fm, shown);
  const nodes = shown.map((r) => {
    keep.add(r.number);
    const sig = JSON.stringify(r) + (fm.catalog ? '1' : '0') + (fm.ctx.weightless.has(r.number) ? 'w' : '') + (fm.chosen.has(r.number) ? 'c' : '') + (lead === r.number ? 'l' : '');
    const old = fm.cards.get(r.number);
    if (old && old.sig === sig) return old.node;
    const fresh = runCard(fm, r, lead === r.number);
    fm.cards.set(r.number, { sig, node: fresh });
    return fresh;
  });
  for (const k of [...fm.cards.keys()]) if (!keep.has(k)) fm.cards.delete(k);
  const same = nodes.length === list.children.length && nodes.every((n, i) => list.children[i] === n);
  if (!same) fill(list, ...nodes);
  if (!ul) fill(fm.listBox, list);
  drawCompare(fm).catch(toastError);
  if (act && ownerNumber != null && fm.cards.has(ownerNumber) && !list.contains(document.activeElement)) {
    const again = fm.cards.get(ownerNumber).node.querySelector(`[data-act="${act}"]`);
    if (again) again.focus();
  }
}
function choose(fm, numbers, on) {
  numbers.forEach((n) => (on ? fm.chosen.add(n) : fm.chosen.delete(n)));
  draw(fm);
}
/* the results of the chosen runs are read from each run's detail, once per state of the run */
/* the details of the chosen runs, and how many images of each dataset version changed after it was made (#958) */
async function chosenDetails(fm, cols) {
  const versions = api('GET', `/projects/${fm.projectId}/datasets`)
    .then((d) => { fm.staleOf = new Map((d.versions || []).map((v) => [v.version, staleCount(v)])); })
    .catch(() => { fm.staleOf = new Map(); });   // the comparison still opens, without the changed versions
  await Promise.all([versions, ...cols.map(async (r) => {
    const sig = JSON.stringify([r.status, r.best, r.finished]);
    if (fm.details.has(r.number) && fm.details.get(r.number).sig === sig) return;
    const data = await api('GET', `/projects/${fm.projectId}/runs/${r.number}`);
    fm.details.set(r.number, { sig, data });
  })]);
}
async function drawCompare(fm) {
  const pool = fm.runs.filter(fm.comparableRun);
  for (const n of [...fm.chosen]) if (!pool.some((r) => r.number === n)) fm.chosen.delete(n);
  for (const n of [...fm.details.keys()]) if (!pool.some((r) => r.number === n)) fm.details.delete(n);
  const focusedAct = document.activeElement && fm.cmpBarBox.contains(document.activeElement) ? /** @type {HTMLElement} */ (document.activeElement).dataset.act : null;
  fill(fm.cmpBarBox, pool.length >= 2
    ? compareBar({ prefix: 'tr-cmp', chosen: fm.chosen.size, total: pool.length, onAll: (on) => choose(fm, pool.map((r) => r.number), on), onClear: () => choose(fm, [...fm.chosen], false) })
    : null);
  if (focusedAct) { const again = fm.cmpBarBox.querySelector(`[data-act="${focusedAct}"]`) || fm.cmpBarBox.querySelector('[data-act]'); if (again) again.focus(); }
  const cols = pool.filter((r) => fm.chosen.has(r.number)).sort((a, b) => a.number - b.number);
  const slots = fm.slotsNow();
  const sig = JSON.stringify([cols, [...slots]]);
  if (sig === fm.cmpSig) return;
  fm.cmpSig = sig;
  if (cols.length < 2) { fill(fm.cmpBox); return; }
  try { await chosenDetails(fm, cols); } catch (err) { fm.cmpSig = ''; toastError(err); return; }   // the next redraw tries again
  if (sig !== fm.cmpSig) return;   // the choice changed while reading
  fill(fm.cmpBox, compareTable({
    id: 'tr-compare', title: t('tr.compare'), help: t('tr.compare_help'), cols,
    resultsOf: (r) => (fm.details.get(r.number) || {}).data && fm.details.get(r.number).data.results,
    versionOf: (r) => configOf(fm, r).dataset, foldOf: (r) => configOf(fm, r).fold, staleOf: (v) => fm.staleOf.get(v) || 0,
    fieldsOf: (r) => configFields(configOf(fm, r), fm.modelOf),
    sourceOf: (r) => mapSource(((fm.details.get(r.number) || {}).data || {}).results, (fm.modelOf(r.model) || {}).family),
    head: (r) => { const m = fm.modelOf(r.model); return [`#${r.number}`, el('span', { class: 'md-arch' }, m ? modelName(m) : r.model)]; },
  }), curvesOf(fm, cols, slots));
}
const configOf = (fm, r) => ((fm.details.get(r.number) || {}).data || {}).config || {};
/* the curves of the first three chosen runs, each in its colour (#866): the selection metric, the other validation
   metrics every run has (one more at most) and the validation loss */
function curvesOf(fm, cols, slots) {
  const entries = [...slots].map(([n, cls]) => {
    const r = cols.find((c) => c.number === n);
    const data = (fm.details.get(n) || {}).data;
    return r && data ? { r, cls, end: runName(n), label: r.name ? `${runName(n)} ${r.name}` : runName(n), metrics: data.metrics || [], metric: (data.config && data.config.metric) || (fm.modelOf(r.model) || {}).default_metric || '' } : null;
  }).filter(Boolean);
  if (entries.length < 2) return null;
  const keysOf = (e) => new Set(e.metrics.flatMap((row) => Object.keys(row)).filter((k) => k.startsWith('val_') && k !== 'val_loss'));
  const shared = [...keysOf(entries[0])].filter((k) => entries.every((e) => keysOf(e).has(k)));
  const first = `val_${entries[0].metric}`;
  const metricKeys = (shared.includes(first) ? [first, ...shared.filter((k) => k !== first)] : shared).slice(0, 2);
  const charts = [...metricKeys.map((k) => ({ key: k, title: `${metricName(k.slice(4))} (${t('tr.val').toLowerCase()})` })), { key: 'val_loss', title: t('tr.chart_loss') }];
  return compareCurves({ entries, charts, more: fm.chosen.size - entries.length, csv: { sep: listSeparator(), decimal: decimalSign() } });
}
async function read(fm) {
  try {
    await ensureCatalog(fm).catch(() => null);
    const d = await api('GET', `/projects/${fm.projectId}/runs`);
    fm.runs = d.runs || [];
    fm.loaded = true;
  } catch (err) {
    if (!fm.quiet && !fm.loaded) toastError(err);
    return fm.runs.some(isActiveJob);
  }
  fm.ctx.runs = fm.runs;
  fm.ctx.runCount = fm.runs.length;
  fm.ctx.runActive = fm.runs.filter(isActiveJob).length;
  fm.runs.forEach((...args) => announce(fm, ...args));
  if (fm.node.isConnected) draw(fm);
  fm.renderStepper();
  return fm.runs.some(isActiveJob);
}
async function cancelRun(fm, r) {
  const ok = await confirmDialog({ title: t('tr.cancel_title', { n: r.number }), text: t('tr.cancel_text'), confirmLabel: t('tr.cancel') });
  if (!ok) return;
  try {
    await api('POST', `/projects/${fm.projectId}/runs/${r.number}/cancel`);
    toast(t('tr.cancelled', { n: r.number }), 'success', 3000);
  } catch (err) { toastError(err); }
  await fm.load(true);
}
/* "Repeat" (#327): the new-run dialog, filled with the configuration of run `r` (model, start, mode, metric,
   hyperparameters or grid lists, augmentation list, dataset version and fold, device), to start as it is or changed */
function repeatButton(fm, r) {
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'again', title: t('tr.repeat_help'), onclick: once(() => repeatRun(fm, r, button)) }, t('tr.reproduce'));
  return button;
}
/* "Repeat with N seeds" (#965): the same dialog in the replicas mode, the run's seed first */
function replicasButton(fm, r) {
  if (r.status !== 'done' || r.config_error || r.mode !== 'single') return null;
  const button = el('button', { type: 'button', class: 'btn small', 'data-act': 'replicas', title: t('tr.replicas_repeat_help'),
    onclick: once(() => repeatRun(fm, r, button, { mode: 'replicas', replicas: REPLICAS.preset })) }, t('tr.replicas_repeat', { count: num(REPLICAS.preset) }));
  return button;
}
async function repeatRun(fm, r, trigger, change = {}) {
  let run;
  try { run = await api('GET', `/projects/${fm.projectId}/runs/${r.number}`); } catch (err) { toastError(err); return; }
  if (!run.config) { toast(t('tr.config_error'), 'error'); return; }
  await fm.openNew(trigger, run.config.dataset, { ...run.config, number: r.number, device: run.device_choice || 'auto', packages: run.packages, ...change });
}
function saveModel(fm, r, onSaved = null) {
  const spec = fm.modelOf(r.model);
  const canOnnx = !!spec && (spec.export_formats || []).includes('onnx');
  const onnx = el('input', { type: 'checkbox', id: 'md-onnx', disabled: !canOnnx });
  const formats = el('fieldset', { class: 'field md-formats' },
    el('legend', null, t('md.formats')),
    el('p', { class: 'md-always' }, icon('check', 14), el('span', null, t('md.format_pt'))),
    el('label', { class: 'ds-check', for: 'md-onnx' }, onnx, el('span', null, t('md.format_onnx'))),
    el('p', { class: 'hint' }, canOnnx ? t('md.format_onnx_help') : t('md.export_later')));
  const note = el('textarea', { id: 'md-note', rows: '2', maxlength: '500', placeholder: t('md.note_placeholder') });
  const save = el('button', { type: 'submit', class: 'btn primary' }, icon('star', 16), t('md.save'));
  const dlg = el('dialog', { class: 'dialog', 'aria-labelledby': 'md-save-t' },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', { id: 'md-save-t' }, t('md.save_title', { n: r.number })),
      el('p', { class: 'muted' }, t('md.save_help')),
      formats,
      el('div', { class: 'field' }, el('label', { for: 'md-note' }, t('md.note'), el('span', { class: 'optional' }, ` · ${t('step.optional')}`)), note),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.cancel')), save)));
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    save.disabled = true;
    try {
      const m = await api('POST', `/projects/${fm.projectId}/models`, { json: { run: r.number, note: note.value } });
      let exportFailed = false;
      if (onnx.checked) {
        try { await api('POST', `/projects/${fm.projectId}/models/${m.number}/export`, { json: { format: 'onnx' } }); } catch (err) { exportFailed = true; toastError(err); }
      }
      dlg.close();
      toast(t(onnx.checked && !exportFailed ? 'md.saved_onnx' : 'md.saved', { n: m.number }), 'success', 4000);
      await fm.load(true);
      fm.ctx.panels.models.count();
      if (onSaved) onSaved();
    } catch (err) {
      toastError(err);
      if (err.code !== 'run_no_weights') { save.disabled = false; return; }
      fm.ctx.weightless.add(r.number);  // the weights are gone: the card says so instead of offering the save again
      dlg.close();
      await fm.load(true);
    }
  });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg);
  note.focus();
}
async function removeRun(fm, r) {
  const ok = await confirmDialog({ title: t('tr.delete_title', { n: r.number }), text: t('tr.delete_text'), confirmLabel: t('tr.delete') });
  if (!ok) return;
  try {
    await api('DELETE', `/projects/${fm.projectId}/runs/${r.number}`, { json: { confirm: true } });
    toast(t('tr.deleted', { n: r.number }), 'success', 3000);
  } catch (err) { toastError(err); }
  await fm.load(true);
}
