// @ts-check
/* Pre-annotation, a tab of the Annotations step: run a saved or public model on the images and review the
 * result. */
import { deviceName, metricName } from '../common/names.js';
import { api } from '../../shell/api.js';
import { dataTable, dateCell } from '../../shell/data_table.js';
import { confirmDialog, menuButton } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fmtMetric, nf3, nf4, num, t, tn, tr } from '../../shell/i18n.js';
import { isActiveJob, poll } from '../../shell/poll.js';
import { toast, toastError } from '../../shell/toast.js';
import { blockedState } from '../../shell/widgets.js';

const SETTINGS_KEY = 'al-pre-settings';
const MANY_CLASSES = 12; // up to this many classes: chips; more: a search and a list
const LIST_LIMIT = 100; // classes listed at once in a long list

/* A saved model suggests labels for new images; a person reviews them in CVAT or FiftyOne. A regression model (#712)
   suggests values, reviewed one by one on the Images screen (or all of a task at once here).
   Three blocks, in the order of the work: pre-annotate, to review, history. */

/** The text of a model in the model list: its number and "Current" come first, so a narrow list that cuts the end
 *  of a long name still tells the models apart; the result of the model is said under the list (#338).
 *  @param {{number: number, label: string, current?: boolean}} m A saved model.
 *  @returns {string} For example "m1 (Current) · Faster R-CNN MobileNetV3 FPN". */
export function modelOptionText(m) {
  return [m.current ? `m${m.number} (${t('md.current')})` : `m${m.number}`, m.label].filter(Boolean).join(' · ');
}

/* the texts an open-vocabulary model looks for (#625): the server checks the same limits */
const PROMPT_MAX = 200;
const PROMPTS_PER_CLASS = 10;

/** The texts written for one class of an open-vocabulary model (#625), split as the server does: by commas or lines,
 *  trimmed, without empty ones or repeats.
 *  @param {string} text What the person wrote.
 *  @returns {string[]} The texts, in the order written. */
export const splitPrompts = (text) => [...new Set(String(text).split(/[,\n]/).map((p) => p.trim()).filter(Boolean))];

/** What is wrong with the texts of one class, as a text key, or null.
 *  @param {string} text What the person wrote.
 *  @returns {string|null} `pre.prompt_empty`, `pre.prompt_long`, `pre.prompt_many` or null. */
export function promptProblem(text) {
  const texts = splitPrompts(text);
  if (!texts.length) return 'pre.prompt_empty';
  if (texts.some((p) => p.length > PROMPT_MAX)) return 'pre.prompt_long';
  return texts.length > PROMPTS_PER_CLASS ? 'pre.prompt_many' : null;
}

/* the texts that say "values" instead of "labels" or "classes" in a regression project (#712) */
const VALUE_TEXTS = {
  'pre.accept_text': 'pre.accept_text_values',
  'pre.classes_count': 'pre.classes_count_values',
  'pre.classes_none': 'pre.classes_none_values',
  'pre.classes_title': 'pre.classes_title_values',
  'pre.form_intro': 'pre.form_intro_values',
  'pre.pending': 'pre.pending_values',
  'pre.result': 'pre.result_values',
  'pre.result_done': 'pre.result_done_values',
  'pre.review_help': 'pre.review_help_values',
  'pre.scope_unlabeled': 'pre.scope_unlabeled_values',
  'pre.set_classes': 'pre.set_classes_values',
  'pre.task_unlabeled': 'pre.task_unlabeled_values',
};

/** The key of a text, or of its variant for regression projects, whose pre-annotations are values (#712).
 *  @param {string} key A text key of the pre-annotation tab.
 *  @param {boolean} values Whether the project is a regression project.
 *  @returns {string} The key to use. */
export const textKey = (key, values) => (values && VALUE_TEXTS[key]) || key;

/** The pre-annotation tab. `hooks` are the callbacks of the Annotations step: `changed()` after a run ends or
 *  is accepted or rejected, `reviewCvat(taskId)`, `reviewFiftyone()` and `reviewImages(taskId)` (regression: the
 *  suggested values are reviewed on the Images screen). Returns {node, load, choose}. */
export function preannotateBlock(page, hooks) {
  const fm = { page, hooks };

  stage1(fm);
  return { node: fm.node, load: () => load(fm), choose: (number) => choose(fm, number) };
}

function stage1(fm) {
  fm.projectId = fm.page.projectId;
  fm.node = el('div', { class: 'pre' });
  fm.live = el('p', { class: 'sr-only', 'aria-live': 'polite' });
  fm.form = { model: null, task: null, scope: 'unlabeled', device: 'auto', open: false, more: false, query: '' };
  /* the settings of each model (#86): only what differs from the defaults the server describes. `options` holds
     values by name (a number field keeps a wrong value as typed, to show its error); `classes` null means every
     class of the model. Remembered in this browser, per project and model. */
  fm.settings = {};
  try { fm.settings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')[fm.projectId] || {}; } catch (err) { fm.settings = {}; }
  fm.data = null;
  fm.sig = '';
  fm.wasActive = false;
  fm.seenRun = null;
  /* where the model runs (#553): the devices of the training environment, read once; the list keeps auto and CPU
     when the environment cannot be read */
  fm.devices = null;
  /* whether the catalogue has public models for this project type (asked once, only when no model is saved; null =
     not known yet): the empty state sends the person to Models only when it can offer one there (#342) */
  fm.publicAvailable = null;
  /* when a read fails the error is shown, and a run that may still be going is asked again */
  fm.poller = poll(() => read(fm), { every: 2000, retry: 5000, tries: Infinity, node: fm.node, onError: (err) => { toastError(err); return fm.wasActive ? undefined : false; } });
}

function regression(fm) {
  return !!(fm.page.ctx && fm.page.ctx.project) && fm.page.ctx.project.task === 'regression';
} // #619, #712
function tk(fm, key) {
  return textKey(key, regression(fm));
}
function loadDevices(fm) {
  if (fm.devices) return;
  fm.devices = ['auto', 'cpu'];
  api('GET', '/training/environment').then((env) => { fm.devices = env.devices || fm.devices; if (fm.data) draw(fm, true); }).catch(() => {});
}
function loadPublic(fm) {
  if (fm.publicAvailable !== null) return;
  fm.publicAvailable = true;   // until the answer comes, and when it cannot be read
  api('GET', `/projects/${fm.projectId}/models/public-catalog`)
    .then((r) => { fm.publicAvailable = (r.models || []).length > 0; if (!fm.publicAvailable && fm.data) draw(fm, true); })
    .catch(() => {});
}
async function read(fm) {
  loadDevices(fm);
  fm.data = await api('GET', `/projects/${fm.projectId}/preannotations`);
  if (fm.seenRun == null) fm.seenRun = ((fm.data.runs || [])[0] || {}).number || 0;   // runs before this visit are history
  const active = (fm.data.runs || []).some(isActiveJob);
  if (fm.wasActive && !active) fm.hooks.changed();
  fm.wasActive = active;
  draw(fm);
  return active;
}
function load(fm) {
  return fm.poller.start();
}
function pickDefaults(fm) {
  const models = (fm.data.models || []).filter((m) => m.supported);
  if (!models.some((m) => m.number === fm.form.model)) fm.form.model = ((models.find((m) => m.current) || models[0]) || {}).number || null;
  const tasks = fm.data.tasks || [];
  if (!tasks.some((x) => x.id === fm.form.task)) fm.form.task = ((tasks.slice().reverse().find((x) => x.unlabeled > 0)) || tasks[tasks.length - 1] || {}).id || null;
  const task = tasks.find((x) => x.id === fm.form.task);
  if (task && !task[fm.form.scope] && task[fm.form.scope === 'unlabeled' ? 'unreviewed' : 'unlabeled']) fm.form.scope = fm.form.scope === 'unlabeled' ? 'unreviewed' : 'unlabeled';
}
async function start(fm, button) {
  button.disabled = true;
  try {
    const model = (fm.data.models || []).find((m) => m.number === fm.form.model);
    const s = model ? settingsOf(fm, model) : { options: {}, classes: null };
    const json = { model: fm.form.model, task: fm.form.task, scope: fm.form.scope, device: fm.form.device, options: sentOptions(fm, model) };
    if (s.classes) json.classes = s.classes;
    if (model && model.open_vocabulary) json.prompts = Object.fromEntries(chosenClasses(fm, model).map((c) => [c, promptOf(fm, model, c)]));
    await api('POST', `/projects/${fm.projectId}/preannotations`, { json });
    fm.live.textContent = t('pre.started');
  } catch (err) { toastError(err); }
  await load(fm);
}
async function cancel(fm, run) {
  try { await api('POST', `/projects/${fm.projectId}/preannotations/${run.number}/cancel`); } catch (err) { toastError(err); }
  await load(fm);
}
async function acceptTask(fm, task) {
  const ok = await confirmDialog({ title: t('pre.accept_title', { task: task.name }), text: tn(tk(fm, 'pre.accept_text'), task.unreviewed), confirmLabel: t('pre.accept'), danger: false });
  if (!ok) return;
  try {
    const r = await api('POST', `/projects/${fm.projectId}/preannotations/accept`, { json: { task: task.id } });
    toast(tn('pre.accepted', r.accepted), 'success', 3500);
  } catch (err) { toastError(err); }
  fm.hooks.changed();
  await load(fm);
}
/* regression (#712): the suggested values of a task go; the values people gave stay */
async function rejectTask(fm, task) {
  const ok = await confirmDialog({ title: t('pre.reject_title', { task: task.name }), text: tn('pre.reject_text', task.unreviewed), confirmLabel: t('pre.reject'), danger: true });
  if (!ok) return;
  try {
    const r = await api('POST', `/projects/${fm.projectId}/preannotations/reject`, { json: { task: task.id } });
    toast(tn('pre.rejected', r.rejected), 'success', 3500);
  } catch (err) { toastError(err); }
  fm.hooks.changed();
  await load(fm);
}
function formBlock(fm) {
  const models = (fm.data.models || []).filter((m) => m.supported);
  const tasks = fm.data.tasks || [];
  const task = tasks.find((x) => x.id === fm.form.task);
  const model = models.find((m) => m.number === fm.form.model);
  const n = task ? task[fm.form.scope] || 0 : 0;
  const running = (fm.data.runs || []).find(isActiveJob);
  /* a saved model this version no longer knows is listed, disabled, and says why */
  const gone = (fm.data.models || []).filter((m) => m.missing);
  const modelSel = el('select', { id: 'pre-model', class: 'tr-select', 'aria-describedby': [model && model.value != null ? 'pre-model-detail' : null, model && model.open_vocabulary ? 'pre-model-open' : null, gone.length ? 'pre-model-hint' : null].filter(Boolean).join(' ') || null, onchange: (e) => { fm.form.model = Number(e.target.value); fm.form.query = ''; draw(fm, true); } },
    ...models.map((m) => el('option', { value: String(m.number), selected: m.number === fm.form.model },
      modelOptionText(m))),
    ...gone.map((m) => el('option', { value: String(m.number), disabled: true }, `m${m.number} · ${m.label} · ${t('pre.model_missing')}`)));
  const taskSel = el('select', { id: 'pre-task', class: 'tr-select', onchange: (e) => { fm.form.task = Number(e.target.value); draw(fm, true); } },
    ...tasks.map((x) => el('option', { value: String(x.id), selected: x.id === fm.form.task }, `${x.name} · ${tn(tk(fm, 'pre.task_unlabeled'), x.unlabeled)}`)));
  const scopeOpt = (scope, label, count) => {
    const id = `pre-scope-${scope}`;
    const input = el('input', { type: 'radio', name: 'pre-scope', id, class: 'sr-only', checked: fm.form.scope === scope, disabled: !count, onchange: () => { fm.form.scope = scope; draw(fm, true); } });
    return el('label', { for: id, class: `seg-opt${count ? '' : ' is-disabled'}` }, input, label, el('span', { class: 'count' }, num(count)));
  };
  const blocked = model ? settingsProblem(fm, model) : null;
  const go = el('button', { type: 'button', class: 'btn primary', id: 'pre-start', disabled: !n || !!running || !!blocked, 'aria-describedby': !n && !running ? 'pre-start-hint' : blocked ? 'pre-set-problem' : null, onclick: (e) => start(fm, e.currentTarget) }, icon('star', 16), tn('pre.start', n));
  return el('section', { class: 'pre-section', 'aria-labelledby': 'pre-h-form' },
    el('h3', { id: 'pre-h-form' }, t('pre.form_title')),
    el('p', { class: 'muted' }, t(tk(fm, 'pre.form_intro'))),
    el('div', { class: 'pre-form' },
      el('div', { class: 'field' }, el('label', { for: 'pre-model' }, t('pre.model')), modelSel,
        model && model.value != null ? el('p', { class: 'hint', id: 'pre-model-detail' }, t('pre.model_result', { metric: metricName(model.metric), value: fmtMetric(model.value) })) : null,
        /* an open-vocabulary model (#625) looks for the chosen classes by their names */
        model && model.open_vocabulary ? el('p', { class: 'hint', id: 'pre-model-open' }, t('pre.model_open_vocab')) : null,
        gone.length ? el('p', { class: 'hint', id: 'pre-model-hint' }, t('pre.model_missing_hint')) : null),
      el('div', { class: 'field' }, el('label', { for: 'pre-task' }, t('pre.task')), taskSel),
      el('fieldset', { class: 'field pre-scope' }, el('legend', null, t('pre.images')),
        el('div', { class: 'seg' }, scopeOpt('unlabeled', t(tk(fm, 'pre.scope_unlabeled')), task ? task.unlabeled : 0), scopeOpt('unreviewed', t('pre.scope_unreviewed_short'), task ? task.unreviewed : 0))),
      el('div', { class: 'field' }, el('label', { for: 'pre-device' }, t('tr.device_label')),
        el('select', { id: 'pre-device', class: 'tr-select', 'aria-describedby': 'pre-device-hint', onchange: (e) => { fm.form.device = e.target.value; } },
          ...(fm.devices || ['auto', 'cpu']).map((d) => el('option', { value: d, selected: d === fm.form.device }, deviceName(d)))),
        el('p', { class: 'hint', id: 'pre-device-hint' }, t('pre.device_help')))),
    model ? settingsBlock(fm, model) : null,
    el('div', { class: 'pre-actions' }, go, running ? liveLine(fm, running) : (n ? null : el('p', { class: 'hint', id: 'pre-start-hint' }, t('pre.start_none'))) || lastOutcome(fm)));
}
/* --- settings of the pre-annotation (#86): classes and the parameters of the model's kind --- */

function optLabel(name) {
  return (name === 'confidence' ? t('pre.threshold') : tr(`pre.opt.${name}`, name.replace(/_/g, ' ')));
}
function optHint(model, name) {
  return (name === 'confidence' ? t(model.task_kind === 'classification' ? 'pre.threshold_cls' : 'pre.threshold_det') : tr(`pre.opt_hint.${name}`, ''));
}
function fmtValue(o, v) {
  return (o.type === 'bool' ? t(v ? 'pre.yes' : 'pre.no') : nf4.format(Number(v)));
}
/* where a default comes from: the training's validation (confidence), the training's tiles (#331) or the kind */
function defaultKey(o) {
  return (o.trained ? 'pre.opt_trained' : o.suggested ? 'pre.opt_suggested' : 'pre.opt_default');
}
function settingsOf(fm, model) {
  if (!fm.settings[model.number]) fm.settings[model.number] = { options: {}, classes: null };
  return fm.settings[model.number];
}
function remember(fm) {
  try {
    const all = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    all[fm.projectId] = fm.settings;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(all));
  } catch (err) { /* not remembered: the settings still apply to this visit */ }
}
function usableClasses(model) {
  return (model.classes || []).filter((c) => c.in_project).map((c) => c.name);
}
/* the classes chosen, in the model's order (null in the settings: all of them) */
function chosenClasses(fm, model) {
  const usable = usableClasses(model);
  const s = settingsOf(fm, model);
  return s.classes ? usable.filter((c) => s.classes.includes(c)) : usable;
}
function setClasses(fm, model, names) {
  const usable = usableClasses(model);
  const picked = usable.filter((c) => names.includes(c));
  settingsOf(fm, model).classes = picked.length === usable.length ? null : picked;
  remember(fm);
  draw(fm, true);
}
/* the error of a value, or null; `v` is what the person typed (a string) or a boolean */
function optionError(o, v) {
  if (o.type === 'bool') return null;
  const x = typeof v === 'number' ? v : (String(v).trim() === '' ? NaN : Number(String(v).replace(',', '.')));
  if (!Number.isFinite(x) || x < o.min || x > o.max) return t('pre.opt_range', { min: nf4.format(o.min), max: nf4.format(o.max) });
  if (o.type === 'int' && !Number.isInteger(x)) return t('pre.opt_whole');
  return null;
}
function valueOf(o, s) {
  return (o.name in s.options ? s.options[o.name] : o.default);
}
function changed(o, s) {
  return o.name in s.options && Number(s.options[o.name]) !== Number(o.default);
}
/* the options sent: only those changed, as numbers or booleans (the server fills the defaults) */
function sentOptions(fm, model) {
  const out = {};
  if (!model) return out;
  const s = settingsOf(fm, model);
  for (const o of model.options || []) {
    if (!(o.name in s.options)) continue;
    const v = s.options[o.name];
    out[o.name] = o.type === 'bool' ? !!v : Number(String(v).replace(',', '.'));
  }
  return out;
}
function settingsProblem(fm, model) {
  const s = settingsOf(fm, model);
  if (usableClasses(model).length && !chosenClasses(fm, model).length) return t(tk(fm, 'pre.classes_none'));
  if (model.open_vocabulary && chosenClasses(fm, model).some((c) => promptProblem(promptOf(fm, model, c)))) return t('pre.opt_fix');
  return (model.options || []).some((o) => o.name in s.options && optionError(o, s.options[o.name])) ? t('pre.opt_fix') : null;
}
/* one line: what differs from the defaults (the first three, then "+n") */
function summaryParts(fm, options, schema, classes, total) {
  const parts = [];
  if (classes != null && classes < total) parts.push(t(tk(fm, 'pre.set_classes'), { n: num(classes), total: num(total) }));
  for (const o of schema) {
    if (o.name in options && Number(options[o.name]) !== Number(o.default) && !optionError(o, options[o.name])) parts.push(`${optLabel(o.name)} ${fmtValue(o, options[o.name])}`);
  }
  return parts.length > 4 ? [...parts.slice(0, 3), `+${parts.length - 3}`] : parts;
}
function setOption(fm, model, o, value) {
  const s = settingsOf(fm, model);
  if (value === undefined || (o.type === 'bool' ? value === o.default : Number(value) === Number(o.default) && String(value).trim() !== '')) delete s.options[o.name];
  else s.options[o.name] = value;
  remember(fm);
  draw(fm, true);
}
function optionField(fm, model, o) {
  const s = settingsOf(fm, model);
  const id = `pre-opt-${o.name}`;
  const v = valueOf(o, s);
  const isChanged = changed(o, s) || (o.name in s.options && optionError(o, s.options[o.name]));
  const error = o.name in s.options ? optionError(o, s.options[o.name]) : null;
  const hintId = `${id}-hint`;
  const reset = isChanged ? el('button', { type: 'button', class: 'pre-reset', 'aria-label': t('pre.opt_reset_one', { name: optLabel(o.name) }), onclick: () => setOption(fm, model, o, undefined) }, t('pre.opt_reset')) : null;
  const hint = el('p', { class: `hint${error ? ' pre-opt-error' : ''}`, id: hintId }, error || `${optHint(model, o.name)} ${t(defaultKey(o), { v: fmtValue(o, o.default) })}`.trim());
  if (o.type === 'bool') {
    return el('div', { class: `field pre-opt${isChanged ? ' is-changed' : ''}` },
      el('div', { class: 'pre-opt-head' }, el('label', { class: 'ds-check', for: id }, el('input', { type: 'checkbox', id, checked: !!v, 'aria-describedby': hintId, onchange: (e) => setOption(fm, model, o, e.target.checked) }), optLabel(o.name)), reset),
      hint);
  }
  return el('div', { class: `field pre-opt${isChanged ? ' is-changed' : ''}` },
    el('div', { class: 'pre-opt-head' }, el('label', { for: id }, optLabel(o.name)), reset),
    /* the browser counts steps from `min`: a min that is not a multiple of the step (0.001 with 0.01) would make
       the default and every value typed "invalid" for it, and the arrows would land on odd values (#663); the
       real limits are checked by optionError and the server */
    el('input', { type: 'number', id, min: String(Math.floor(o.min / o.step + 1e-9) * o.step), max: String(o.max), step: String(o.step), value: String(v), 'aria-describedby': hintId, 'aria-invalid': error ? 'true' : null,
      onchange: (e) => setOption(fm, model, o, e.target.value) }),
    hint);
}
/* --- the texts an open-vocabulary model looks for (#625): the class name, or what the person wrote; the server
   saves them with the model, so the next run starts from them; edits not sent yet are remembered here --- */
function promptOf(fm, model, name) {
  const edited = (settingsOf(fm, model).prompts || {})[name];
  if (edited != null) return edited;
  const saved = (model.prompts || {})[name];
  return saved && saved.length ? saved.join(', ') : name;
}
function promptEdited(fm, model, name) {
  return splitPrompts(promptOf(fm, model, name)).join(',') !== name;
}
function setPrompt(fm, model, name, text, redraw = true) {
  const s = settingsOf(fm, model);
  s.prompts = { ...(s.prompts || {}), [name]: text };
  remember(fm);
  if (redraw) draw(fm, true);
}
function promptField(fm, model, name, i) {
  const id = `pre-prompt-${i}`;
  const text = promptOf(fm, model, name);
  const problem = promptProblem(text);
  const hintId = `${id}-hint`;
  const edited = promptEdited(fm, model, name);
  return el('div', { class: `field pre-opt${edited ? ' is-changed' : ''}` },
    el('div', { class: 'pre-opt-head' }, el('label', { for: id }, name),
      edited ? el('button', { type: 'button', class: 'pre-reset', 'aria-label': t('pre.prompt_reset_one', { name }), onclick: () => setPrompt(fm, model, name, name) }, t('pre.prompt_reset')) : null),
    el('textarea', { id, rows: '2', 'aria-describedby': problem ? hintId : null, 'aria-invalid': problem ? 'true' : null,
      oninput: (e) => setPrompt(fm, model, name, e.target.value, false), onchange: (e) => setPrompt(fm, model, name, e.target.value) }, text),
    problem ? el('p', { class: 'hint pre-opt-error', id: hintId }, t(problem, { max: num(problem === 'pre.prompt_long' ? PROMPT_MAX : PROMPTS_PER_CLASS) })) : null);
}
function promptsBlock(fm, model) {
  const chosen = model.open_vocabulary ? chosenClasses(fm, model) : [];
  if (!chosen.length) return null;
  return el('div', { class: 'pre-set-block pre-prompts' },
    el('h4', null, t('pre.prompts_title')),
    el('p', { class: 'hint' }, t('pre.prompts_help')),
    el('div', { class: 'pre-opts' }, ...chosen.map((c, i) => promptField(fm, model, c, i))));
}
function classesBlock(fm, model) {
  const all = model.classes || [];
  const usable = usableClasses(model);
  if (!all.length) return null;
  const chosen = chosenClasses(fm, model);
  const outside = all.filter((c) => !c.in_project).map((c) => c.name);
  const toggle = (name) => setClasses(fm, model, chosen.includes(name) ? chosen.filter((c) => c !== name) : [...chosen, name]);
  let picker;
  if (usable.length <= MANY_CLASSES) {
    picker = el('div', { class: 'pre-chips', role: 'group', 'aria-labelledby': 'pre-classes-h' }, ...usable.map((c) =>
      el('button', { type: 'button', class: `chip-btn${chosen.includes(c) ? ' active' : ''}`, 'aria-pressed': chosen.includes(c) ? 'true' : 'false', onclick: () => toggle(c) }, c)));
  } else {
    const q = fm.form.query.trim().toLowerCase();
    const found = usable.filter((c) => !q || c.toLowerCase().includes(q));
    const ordered = [...found.filter((c) => chosen.includes(c)), ...found.filter((c) => !chosen.includes(c))];
    const shown = ordered.slice(0, LIST_LIMIT);
    picker = el('div', { class: 'pre-class-list' },
      el('input', { type: 'search', id: 'pre-class-search', class: 'pre-class-search', value: fm.form.query, placeholder: t('pre.classes_search'), 'aria-label': t('pre.classes_search'),
        oninput: (e) => { fm.form.query = e.target.value; draw(fm, true); } }),
      el('ul', { class: 'pre-class-items', 'aria-labelledby': 'pre-classes-h' }, ...shown.map((c, i) => {
        const id = `pre-class-${i}`;
        return el('li', null, el('label', { class: 'ds-check', for: id }, el('input', { type: 'checkbox', id, checked: chosen.includes(c), onchange: () => toggle(c) }), c));
      })),
      ordered.length > shown.length ? el('p', { class: 'hint' }, t('pre.classes_partial', { n: num(shown.length), total: num(ordered.length) })) : null,
      !ordered.length ? el('p', { class: 'hint' }, t('pre.classes_no_match')) : null);
  }
  return el('div', { class: 'pre-set-block' },
    el('h4', { id: 'pre-classes-h' }, t(tk(fm, 'pre.classes_title'))),
    el('div', { class: 'pre-set-tools' },
      el('span', { class: 'muted' }, t(tk(fm, 'pre.classes_count'), { n: num(chosen.length), total: num(usable.length) })),
      el('button', { type: 'button', class: 'btn small', onclick: () => setClasses(fm, model, usable) }, t('pre.classes_all')),
      el('button', { type: 'button', class: 'btn small', onclick: () => setClasses(fm, model, []) }, t('pre.classes_none_btn')),
      el('button', { type: 'button', class: 'btn small', onclick: () => setClasses(fm, model, usable.filter((c) => !chosen.includes(c))) }, t('pre.classes_invert'))),
    picker,
    !chosen.length && usable.length ? el('p', { class: 'pre-note warn', id: 'pre-set-problem' }, icon('warning', 16), t(tk(fm, 'pre.classes_none'))) : null,   // the Start button points here
    outside.length ? el('p', { class: 'hint' }, t('pre.classes_outside', { names: outside.slice(0, 10).join(', ') + (outside.length > 10 ? '…' : '') })) : null);
}
function settingsBlock(fm, model) {
  const s = settingsOf(fm, model);
  const schema = model.options || [];
  const usable = usableClasses(model);
  if (!schema.length && !usable.length) return null;
  const problem = settingsProblem(fm, model);
  const parts = summaryParts(fm, s.options, schema, chosenClasses(fm, model).length, usable.length);
  const prompts = model.open_vocabulary ? chosenClasses(fm, model).filter((c) => promptEdited(fm, model, c) && !promptProblem(promptOf(fm, model, c))).length : 0;
  if (prompts) parts.unshift(tn('pre.set_prompts', prompts));
  const basic = schema.filter((o) => o.level === 'basic');
  const more = schema.filter((o) => o.level !== 'basic');
  const moreChanged = more.some((o) => o.name in s.options);
  const anyChanged = Object.keys(s.options).length || s.classes;
  const open = fm.form.open || !!problem;
  return el('details', { class: 'pre-settings', open, ontoggle: (e) => { fm.form.open = e.currentTarget.open; } },
    el('summary', null,
      el('span', { class: 'pre-settings-title' }, t('pre.settings')),
      el('span', { class: 'muted' }, ` · ${parts.length ? parts.join(' · ') : t('pre.set_default')}`),
      parts.length ? el('span', { class: 'tr-badge pre-changed' }, t('pre.set_changed')) : null),
    el('div', { class: 'pre-settings-body' },
      classesBlock(fm, model),
      schema.length ? el('div', { class: 'pre-set-block' },
        el('h4', null, t('pre.params_title')),
        el('div', { class: 'pre-opts' }, ...basic.map((o) => optionField(fm, model, o))),
        more.length ? el('details', { class: 'pre-more', open: fm.form.more || moreChanged, ontoggle: (e) => { fm.form.more = e.currentTarget.open; } },
          el('summary', null, t('pre.params_more')),
          el('div', { class: 'pre-opts' }, ...more.map((o) => optionField(fm, model, o)))) : null) : null,
      promptsBlock(fm, model),   // a full row under the classes and the parameters (#625)
      problem && problem !== t(tk(fm, 'pre.classes_none')) ? el('p', { class: 'pre-note warn', id: 'pre-set-problem' }, icon('warning', 16), problem) : null,   // no classes: said once, under them (#663)
      anyChanged ? el('div', { class: 'pre-set-foot' }, el('button', { type: 'button', class: 'btn small', onclick: () => { fm.settings[model.number] = { options: {}, classes: null }; remember(fm); draw(fm, true); } }, t('pre.set_reset_all'))) : null));
}
/* the settings a run used, in one line, and a way to fill the form with them */
function runSettings(fm, r) {
  const model = (fm.data.models || []).find((m) => m.number === r.model);
  const schema = model ? model.options || [] : [];
  const options = r.options || { confidence: r.threshold };
  const confidence = options.confidence != null ? options.confidence : r.threshold;
  const conf = confidence != null ? `${t('pre.threshold')} ${nf3.format(confidence)}` : null;   // a regression model has none (#712)
  const rest = summaryParts(fm, options, schema.filter((o) => o.name !== 'confidence'), r.classes ? r.classes.length : null, model ? usableClasses(model).length : (r.classes || []).length);
  const prompts = Object.entries(r.prompts || {}).filter(([c, texts]) => texts.join(',') !== c).length;   // #625
  return [conf, prompts ? tn('pre.set_prompts', prompts) : null, ...rest].filter(Boolean).join(' · ') || t('pre.set_default');
}
function repeatRun(fm, r) {
  const model = (fm.data.models || []).find((m) => m.number === r.model && m.supported);
  if (!model) return;
  const options = {};
  for (const o of model.options || []) if (r.options && o.name in r.options && Number(r.options[o.name]) !== Number(o.default)) options[o.name] = r.options[o.name];
  if (!r.options && r.threshold != null && Number(r.threshold) !== Number((model.options || []).find((o) => o.name === 'confidence')?.default)) options.confidence = r.threshold;
  const usable = usableClasses(model);
  const classes = r.classes ? usable.filter((c) => r.classes.includes(c)) : null;
  fm.settings[model.number] = { options, classes: classes && classes.length < usable.length ? classes : null };
  if (r.prompts) fm.settings[model.number].prompts = Object.fromEntries(Object.entries(r.prompts).map(([c, texts]) => [c, texts.join(', ')]));
  remember(fm);
  Object.assign(fm.form, { model: model.number, task: r.task, scope: r.scope, open: true });
  draw(fm, true);
  fm.live.textContent = t('pre.repeat_done', { n: r.number });
  const target = document.getElementById('pre-h-form');
  if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' });
}
function lastOutcome(fm) {
  const r = (fm.data.runs || [])[0];
  if (!r || r.status !== 'done' || r.number <= fm.seenRun) return null;
  const c = r.counts || {};
  if (!c.images && c.empty && !regression(fm)) return el('p', { class: 'pre-note warn' }, icon('warning', 16), t('pre.result_none_long', { v: nf3.format(r.threshold || 0) }));
  return el('p', { class: 'pre-note ok' }, icon('check', 16), t(tk(fm, 'pre.result_done'), { images: num(c.images || 0), objects: num(c.objects || 0) }));
}
function liveLine(fm, run) {
  const pct = run.total ? Math.round(((run.done || 0) / run.total) * 100) : 0;
  const text = run.status === 'queued' ? t('pre.queued') : run.message && run.message.startsWith('train_env_install:') ? t('md.installing', { pkg: run.message.split(':')[1] }) : t('pre.running', { done: num(run.done || 0), total: num(run.total || 0) });
  return el('div', { class: 'pre-live' },
    el('span', { class: 'tr-dot', 'aria-hidden': 'true' }), el('span', null, text),
    run.status === 'running' ? el('progress', { class: 'tr-progress', max: '100', value: String(pct), 'aria-label': t('common.progress') }) : null,
    el('button', { type: 'button', class: 'btn small danger-outline', onclick: () => cancel(fm, run) }, t('jobs.stop')));
}
/* the buttons of a task waiting for review: the tools, or the Images screen for suggested values (#712) */
function reviewActions(fm, x) {
  if (regression(fm)) {
    return [
      el('button', { type: 'button', class: 'btn small', onclick: () => fm.hooks.reviewImages(x.id) }, icon('images', 14), t('pre.review_images')),
      el('button', { type: 'button', class: 'btn small', onclick: () => acceptTask(fm, x) }, icon('check', 14), t('pre.accept')),
      el('button', { type: 'button', class: 'btn small danger-outline', onclick: () => rejectTask(fm, x) }, icon('close', 14), t('pre.reject')),
    ];
  }
  return [
    el('button', { type: 'button', class: 'btn small', onclick: () => fm.hooks.reviewCvat(x.id) }, icon('cvat', 14), t('pre.review_cvat')),
    el('button', { type: 'button', class: 'btn small', onclick: () => fm.hooks.reviewFiftyone() }, icon('fiftyone', 14), t('pre.review_fiftyone')),
    el('button', { type: 'button', class: 'btn small', onclick: () => acceptTask(fm, x) }, icon('check', 14), t('pre.accept')),
  ];
}
function reviewBlock(fm) {
  const pending = (fm.data.tasks || []).filter((x) => x.unreviewed > 0);
  return el('section', { class: 'pre-section', 'aria-labelledby': 'pre-h-review' },
    el('h3', { id: 'pre-h-review' }, t('pre.review_title')),
    pending.length
      ? el('ul', { class: 'pre-review' }, ...pending.map((x) => el('li', { class: 'pre-row' },
        el('div', { class: 'pre-row-text' },
          el('strong', null, x.name),
          el('span', { class: 'muted' }, tn(tk(fm, 'pre.pending'), x.unreviewed, { models: (x.models || []).join(', ') }))),
        el('div', { class: 'pre-row-actions' }, ...reviewActions(fm, x)))))
      : el('p', { class: 'muted' }, t('pre.review_none')),
    pending.length ? el('p', { class: 'hint' }, t(tk(fm, 'pre.review_help'))) : null);
}
function historyBlock(fm) {
  const runs = fm.data.runs || [];
  if (!runs.length) return null;
  const status = (r) => {
    if (isActiveJob(r)) return t(r.status === 'queued' ? 'pre.queued' : 'pre.running', { done: num(r.done || 0), total: num(r.total || 0) });
    if (r.status === 'done') {
      const c = r.counts || {};
      if (!c.images && c.empty && r.threshold != null) return t('pre.result_none', { v: nf3.format(r.threshold) });   // the model was never that sure
      return t(tk(fm, 'pre.result'), { images: num(c.images || 0), objects: num(c.objects || 0) });
    }
    if (r.status === 'failed') return `${t('tr.st_failed')}: ${r.error === 'interrupted' ? t('md.interrupted') : r.error}`;
    return t('tr.st_cancelled');
  };
  return el('details', { class: 'pre-section pre-history' },
    el('summary', null, t('pre.history', { n: num(runs.length) })),
    dataTable({
      rows: runs, caption: t('pre.history', { n: num(runs.length) }), className: 'pre-table', rowKey: (r) => String(r.number), sort: { key: 'number', dir: 'descending' },
      columns: [
        { key: 'number', label: '#', numeric: true, value: (r) => r.number },
        { key: 'model', label: t('pre.model'), secondary: true, cell: (r) => `m${r.model} · ${r.model_label || ''}` },
        { key: 'task', label: t('pre.task'), secondary: true, cell: (r) => `${r.task_name || r.task} · ${t(r.scope === 'unlabeled' ? tk(fm, 'pre.scope_unlabeled') : 'pre.scope_unreviewed')}` },
        { key: 'settings', label: t('pre.settings_col'), secondary: true, cell: (r) => el('span', { class: 'pre-wrap' }, runSettings(fm, r)) },
        { key: 'outcome', label: t('pre.outcome'), cell: (r) => el('span', { class: `pre-wrap${r.status === 'failed' ? ' pre-fail' : ''}` }, status(r)) },
        { key: 'when', label: t('pre.when'), secondary: true, cell: (r) => dateCell(r.finished || r.created) },
        { key: 'menu', menu: true, label: el('span', { class: 'sr-only' }, t('pre.actions')),
          cell: (r) => ((fm.data.models || []).some((m) => m.number === r.model && m.supported)
            ? menuButton('more', t('pre.repeat_aria', { n: r.number }), () => [{ label: t('pre.repeat'), onclick: () => repeatRun(fm, r) }])
            : null) },
      ],
    }));
}
function draw(fm, force = false) {
  if (!fm.data) { fill(fm.node, el('p', { class: 'muted' }, t('common.loading'))); return; }
  const s2 = JSON.stringify([fm.data, fm.form]);
  if (!force && s2 === fm.sig) return;
  const typing = document.activeElement && fm.node.contains(document.activeElement) && document.activeElement.tagName === 'INPUT' && /** @type {HTMLInputElement} */ (document.activeElement).type === 'number';
  if (!force && typing) {   // a value being typed is not replaced: only the progress line changes
    const running = (fm.data.runs || []).find(isActiveJob);
    const line = fm.node.querySelector('.pre-live');
    if (line && running) line.replaceWith(liveLine(fm, running));
    return;
  }
  fm.sig = s2;
  if (!(fm.data.models || []).length) {
    loadPublic(fm);
    fill(fm.node, blockedState({ title: t('pre.tab'), level: 3, icon: 'star', text: t(fm.publicAvailable ? 'pre.no_models' : 'pre.no_models_train') },
      fm.publicAvailable ? el('a', { class: 'btn primary', href: '#models' }, t('pre.go_models')) : el('a', { class: 'btn primary', href: '#training' }, t('md.go_training'))));
    return;
  }
  if (!(fm.data.models || []).some((m) => m.supported)) {
    fill(fm.node, el('p', { class: 'report-line' }, icon('info'), t('pre.none_supported')));
    return;
  }
  pickDefaults(fm);
  const focused = document.activeElement && fm.node.contains(document.activeElement) ? document.activeElement.id : null;
  fill(fm.node, fm.live, formBlock(fm), reviewBlock(fm), historyBlock(fm));
  if (focused) { const f = document.getElementById(focused); if (f) f.focus(); }
}
/** Opens the form on this model (the step 6 button "pre-annotate with this one"). */
function choose(fm, number) { fm.form.model = number; fm.form.query = ''; }
