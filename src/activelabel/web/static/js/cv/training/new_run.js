// @ts-check
/* The Training step, the new run (#4098): a view of the page with its own address, in place of the list of the runs,
 * as the CL's Train (train-panel.js): the dataset, the family, kind and size of the model in numbered steps, the way to
 * start, the hyperparameters (one value, a grid, a random search or replicas with several seeds), the augmentation,
 * the column "This run" with the button that starts it in one click, and the plan the server answers for what is
 * asked. The view keeps its state in one object (`NewRunState`, see `new_run_state.js`) that each function receives;
 * `env` carries what the step gives it. */
import { countText, gridFactors, levelOf, trainingsOf } from './grid_plan.js';
import { foldCount, paramName } from './run_format.js';
import { api } from '../../shell/api.js';
import { fill } from '../../shell/dom.js';
import { lower, num, t, tn, tr } from '../../shell/i18n.js';
import { onLanguage } from '../../shell/language.js';
import { toast } from '../../shell/toast.js';
import { scheduleClash } from './new_run_rules.js';
import { drawReplicas, readReplicas } from './new_run_replicas.js';
import { drawDefaults, drawParams, readParam, relocalize, syncAug } from './new_run_params.js';
import { readSearch, searchSpace } from './new_run_search.js';
import { buildForm, drawFolds, drawStale } from './new_run_form.js';
import { applyPreset, drawFamilies, drawModel } from './new_run_model.js';
import { askPlan, changedLine, drawLrNote, drawReview, drawSizeNote, dropPlan, loadSizes, requestBody } from './new_run_plan.js';
import { createState } from './new_run_state.js';
import { drawSide } from './new_run_side.js';
import { placeNewChoice } from './run_address.js';

/** @typedef {import('./new_run_state.js').NewRunState} NewRunState */

/**
 * What the settings read so far found wrong.
 *
 * @typedef {object} Problems
 * @property {number} bad How many settings have a wrong value.
 * @property {string[]} wrong The names of the settings to fix, said next to the disabled button.
 */

/**
 * Opens the new run: reads the catalog, the licenses and the dataset versions, builds the form and gives its view to
 * `env.show`.
 *
 * @param {import('./new_run_state.js').NewRunEnv} env What the step gives the new run: `ensureCatalog`, `ctx`, `catalog`, `projectId`, `load`, `node`, `show` and `close`.
 * @param {HTMLElement|null} trigger The button that opened it (the focus returns to it), null when the address opened it.
 * @param {number|null} [version] The dataset version proposed first.
 * @param {object|null} [preset] The configuration of a run to repeat, with its `number` and `device`.
 * @param {{family?: string, network?: string, size?: string}} [asked] The family, network and size the address names.
 * @returns {Promise<NewRunState|null>} The state once the view is shown; null when it cannot open (the reason is shown).
 */
export async function openNewRun(env, trigger, version = null, preset = null, asked = {}) {
  /** @type {NewRunState|null} */
  let state = null;
  state = await createState({ env, trigger: trigger || env.node, version, preset, asked, onChange: () => changed(state) });
  if (!state) return null;
  buildForm(state);
  wireView(state);
  return state;
}

/**
 * Takes the view of a new run away: the plan asked for is forgotten.
 *
 * @param {NewRunState} state The new run's state.
 */
export function dropNewRun(state) {
  dropPlan(state);
  state.view.remove();
}

/** Closes the details of a run left open under the new run (a repeat started from them), so the run just created shows in the table (#2966). */
export function closeRunDetails() {
  document.querySelectorAll('dialog.tr-run-detail[open]').forEach((d) => /** @type {HTMLDialogElement} */ (d).close());
}

/**
 * Starts the run the form holds, in one click (#4098): the view closes and the list says the run was queued; a refusal
 * is said beside the button.
 *
 * @param {NewRunState} state The new run's state.
 * @returns {Promise<void>} Resolves once the run is queued or its refusal is shown.
 */
async function startRun(state) {
  if (state.create.disabled) return;
  state.create.disabled = true;
  state.formError.hidden = true;
  try {
    const made = await api('POST', `/projects/${state.env.projectId}/runs`, { json: requestBody(state) });
    closeRunDetails();
    state.env.close(true);
    toast(t('tr.created', { n: made.number }), 'success', 4000);
    await state.env.load(true);
  } catch (err) {
    state.formError.textContent = err.message || String(err);
    state.formError.hidden = false;
    state.create.disabled = false;
  }
}

/**
 * Makes the form start the run, draws it for the first time and shows the view.
 *
 * @param {NewRunState} state The new run's state, with its form built.
 */
function wireView(state) {
  state.form.addEventListener('submit', (e) => { e.preventDefault(); startRun(state); });
  state.advBox.addEventListener('focusout', () => {   // the first hyperparameter field the person leaves: what is still needed may now be said in red (#3177)
    if (state.acted) return;
    state.acted = true;
    changed(state);
  });
  drawFolds(state);
  drawStale(state);
  loadSizes(state);
  drawModel(state);
  if (state.presetModel) applyPreset(state);
  onLanguage(state.view, (language) => {   // the lists typed in the fields, the family with its reason and the review join numbers and words
    relocalize(state, language === 'pt' ? 'en' : 'pt-BR');
    drawFamilies(state);
    drawParams(state);
    drawReview(state);
    drawSide(state);
  });
  state.env.show(state.view);
  /** @type {HTMLElement} */ (state.view.querySelector('#tr-new-title')).focus();
}

/**
 * Reads every setting shown: its message and `aria-invalid` mark, the values in `state.reads` and the ranges of a random search.
 *
 * @param {NewRunState} state The new run's state.
 * @param {Problems} problems Where a wrong value is counted.
 */
function readSettings(state, problems) {
  state.reads = {};
  state.ranges = {};
  for (const spec of state.active) {
    const r = readParam(state, spec);
    const box = state.errEls[spec.name];
    const input = document.getElementById(`tr-p-${spec.name}`);
    if (box) box.textContent = r.error || '';
    if (input) { if (r.error) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid'); }
    if (r.error) { problems.bad += 1; problems.wrong.push(paramName(spec.name)); continue; }
    state.reads[spec.name] = r.list;
    if (r.range) state.ranges[spec.name] = r.range;
  }
}

/**
 * Checks what the settings say together: a warmup or patience longer than the training, a custom augmentation list in a
 * grid, and the settings of the custom augmentation. Also keeps the augmentation list in step with its level.
 *
 * @param {NewRunState} state The new run's state, with its settings read.
 * @param {Problems} problems Where a wrong value is counted.
 */
function checkSettings(state, problems) {
  const clash = scheduleClash(state.reads);   // a warmup or a patience longer than the training (the server refuses it too)
  if (clash) {
    const box = state.errEls[clash.field];
    if (box) box.textContent = t(clash.key, { [clash.field === 'patience' ? 'patience' : 'warmup']: num(clash.value), epochs: num(clash.epochs) });
    const input = document.getElementById(`tr-p-${clash.field}`);
    if (input) input.setAttribute('aria-invalid', 'true');
    problems.bad += 1;
  }
  const levels = state.reads.augmentation || [];
  if (levels.length > 1 && levels.includes('custom')) {   // a custom list cannot be one value of a grid
    if (state.errEls.augmentation) state.errEls.augmentation.textContent = t('tr.aug_custom_alone');
    problems.bad += 1;
    problems.wrong.push(paramName('augmentation'));
  }
  if ((levels.length === 1 ? levels[0] : null) !== state.st.augLevel) syncAug(state);
  if (levels.length === 1 && levels[0] === 'custom') {
    problems.bad += state.st.augBad.size;
    state.st.augBad.forEach((key) => { const [tech, param] = key.split('.'); problems.wrong.push(`${tr(`tr.aug.${tech}`, tech)}: ${param === 'flip_pairs' ? t('tr.aug_pairs') : `${tr(`tr.augp.${param}`, param)} (${state.st.augRange[key] || ''})`}`); });
  }
}

/**
 * Reads the search and the replicas, and counts the trainings the settings make.
 *
 * @param {NewRunState} state The new run's state, with its settings read.
 * @param {Problems} problems Where a wrong value is counted.
 * @returns {{grid: boolean, random: boolean, folds: number, factors: {name: string, count: number}[], unsearched: boolean, total: number}}
 *   Whether the mode is a grid or a random search, the folds, the factors of the count, whether a random search has
 *   nothing to search, and the number of trainings.
 */
function readCount(state, problems) {
  const grid = state.st.mode !== 'single';   // a grid or a random search
  const random = state.st.mode === 'random';
  const search = random ? readSearch(state) : {};
  state.searchErr.textContent = search.error || '';
  if (search.error) { problems.bad += 1; problems.wrong.push(t('tr.search_trials')); }
  const replicas = state.st.mode === 'replicas' ? readReplicas(state.st.replicas, (state.reads.seed || [])[0]) : null;
  if (replicas) drawReplicas(state, replicas);
  if (replicas && replicas.error) { problems.bad += 1; problems.wrong.push(t('tr.replicas_count')); }
  const folds = state.st.fold === 'all' ? Math.max(1, foldCount(state.versionOf())) : 1;   // a hold-out version has 0 folds: one run per combination
  const nModels = grid && !replicas ? state.compare.ids().length : 1;
  const lists = replicas ? { seed: (replicas.seeds || []).length || 1 } : random ? {} : Object.fromEntries(Object.entries(state.reads).map(([name, list]) => [name, grid ? list.length : 1]));
  const factors = gridFactors({ models: nModels, lists, folds, trials: search.trials || 1 });
  const unsearched = random && !Object.keys(searchSpace(state.reads, state.ranges)).length;
  return { grid, random, folds, factors, unsearched, total: trainingsOf(factors) };
}

/**
 * Draws the count of the trainings in the summary: how many, and whether it is fine, near the limit or over it.
 *
 * @param {NewRunState} state The new run's state.
 * @param {ReturnType<typeof readCount>} count What the settings make.
 * @param {number} bad How many settings have a wrong value.
 * @returns {boolean} Whether "Start" must be off because of the count.
 */
function drawSummary(state, count, bad) {
  const { grid, random, factors, unsearched, total } = count;
  state.summary.hidden = !grid;
  state.needMessage = false;
  state.summary.classList.remove('bad', 'ok', 'warn');
  let blocked = bad > 0;
  const countLine = () => countText(factors, (n) => lower(paramName(n)));
  if (grid && !bad) {
    const level = levelOf(total, state.limits);
    if (unsearched || (!random && factors.every((f) => f.name === 'fold'))) {
      state.summary.textContent = t(random ? 'tr.search_need' : 'tr.grid_need');
      if (state.acted) state.summary.classList.add('bad');   // red only once the person has been in a field (#3177): before, it is a plain hint
      blocked = true;
      state.needMessage = true;   // said once, in the footer; the first field only says it is invalid (#2521)
      const first = state.active.find((spec) => spec.kind === 'int' || spec.kind === 'float');   // the field that takes a list (#1110)
      const field = first && document.getElementById(`tr-p-${first.name}`);
      if (field && state.acted) field.setAttribute('aria-invalid', 'true');
    }
    else if (level === 'over') { state.summary.textContent = `${countLine()} · ${tn('tr.trainings_max', state.limits.max)}`; state.summary.classList.add('bad'); blocked = true; }
    else if (level === 'warn') { state.summary.textContent = `${countLine()} · ${tn('tr.near_limit', state.limits.max)}`; state.summary.classList.add('warn'); }
    else { state.summary.textContent = countLine(); state.summary.classList.add('ok'); }
  } else state.summary.textContent = '';
  return blocked;
}

/**
 * Reads the form again after any change: the settings, the count of the trainings, the notes, the server's plan, and
 * whether "Start" is on.
 *
 * @param {NewRunState} state The new run's state.
 */
function changed(state) {
  const problems = { bad: 0, wrong: [] };
  readSettings(state, problems);
  checkSettings(state, problems);
  const count = readCount(state, problems);
  const noData = state.st.dataset == null;   // a repeated run whose version is gone: the person picks another (#1772)
  if (noData) problems.wrong.unshift(t('tr.dataset'));
  const noLicence = state.blocked(state.st.family);   // the family chosen waits for its license to be accepted
  if (noLicence) problems.wrong.unshift(t('tr.licence_field'));
  const blocked = drawSummary(state, count, problems.bad) || noData || noLicence;
  drawLrNote(state, problems.bad);
  drawSizeNote(state);
  state.planBlocked = false;
  if (!problems.bad && !blocked) askPlan(state); else dropPlan(state);   // the plan of one run too: its time and its review (#4098)
  if (!count.grid) state.modeHelp.textContent = count.folds > 1 ? t('tr.mode_single_folds_help', { k: count.folds }) : t('tr.mode_single_help');   // one run per fold, not one run
  drawFooter(state, problems, blocked);
  drawSide(state);
  placeAddress(state);
}

/**
 * Keeps the family, the network and the size chosen in the address of the new run (#4098), so F5 and Back bring them back.
 *
 * @param {NewRunState} state The new run's state.
 */
function placeAddress(state) {
  const m = state.modelNow();
  if (m) placeNewChoice({ family: m.family, network: m.arch || m.label, size: m.variant || null });
}

/**
 * Draws what sits next to "Start" and on the settings bar: the count, why it is off, and what differs from the defaults.
 *
 * @param {NewRunState} state The new run's state.
 * @param {Problems} problems What the settings read found wrong.
 * @param {boolean} blocked Whether the count makes "Start" off.
 */
function drawFooter(state, problems, blocked) {
  const { bad, wrong } = problems;
  state.create.disabled = blocked || state.planBlocked;
  state.countFoot.hidden = state.summary.hidden || !state.summary.textContent;
  state.countFoot.className = `${state.summary.className} tr-count-foot`;
  state.countFoot.textContent = state.summary.textContent;
  if (!state.countFoot.hidden) state.summary.hidden = true;   // the count is said once, in the footer next to Start (#3176)
  state.blockedWhy.hidden = !wrong.length;
  state.blockedWhy.textContent = wrong.length ? t('tr.blocked_fields', { fields: wrong.join(', ') }) : '';
  state.formError.hidden = true;
  if (bad) state.advBox.open = true;  // the field with the problem must be in view
  state.advLine.textContent = bad ? `${changedLine(state, true)} · ${tn('tr.params_invalid', bad, { n: bad })}` : changedLine(state);
  drawDefaults(state);
}
