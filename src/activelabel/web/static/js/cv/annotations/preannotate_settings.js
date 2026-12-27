// @ts-check
/* The settings of a pre-annotation run (#86): the classes, the parameters of the model's kind and, for an
 * open-vocabulary model (#625), the texts it looks for. Only what differs from the defaults is kept, in this browser,
 * per project and model. */
import { el, icon } from '../../shell/dom.js';
import { nf4, num, t, tn, tr } from '../../shell/i18n.js';
import { tk } from './preannotate_texts.js';
import { readJson, writeJson } from '../../shell/storage.js';

/** @typedef {import('./preannotate.js').PreannotateState} PreannotateState */

const SETTINGS_KEY = 'al-pre-settings';
const MANY_CLASSES = 12; // up to this many classes: chips; more: a search and a list
const LIST_LIMIT = 100; // classes listed at once in a long list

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

/** The settings remembered in this browser for a project.
 *  @param {number} projectId The project.
 *  @returns {Object<string, *>} The settings by model number; empty when none are kept or they cannot be read. */
export function loadSettings(projectId) {
  const all = readJson(SETTINGS_KEY, {});
  return (all && all[projectId]) || {};
}

/**
 * The label of an option of the model.
 * @param {string} name The option name.
 * @returns {string} The text.
 */
function optLabel(name) {
  return (name === 'confidence' ? t('pre.threshold') : tr(`pre.opt.${name}`, name.replace(/_/g, ' ')));
}
/**
 * The hint of an option of the model, per kind of task.
 * @param {any} model The model.
 * @param {string} name The option name.
 * @returns {string} The hint, or an empty text.
 */
function optHint(model, name) {
  if (name === 'tta' && model.task_kind === 'keypoints') return t('pre.opt_hint.tta_keypoints');   // the left/right pairs matter only there (#1811)
  return (name === 'confidence' ? t(model.task_kind === 'classification' ? 'pre.threshold_cls' : 'pre.threshold_det') : tr(`pre.opt_hint.${name}`, ''));
}
/**
 * An option value as text: yes or no for a switch, a number otherwise.
 * @param {any} o The option.
 * @param {any} v The value.
 * @returns {string} The text.
 */
function fmtValue(o, v) {
  return (o.type === 'bool' ? t(v ? 'pre.yes' : 'pre.no') : nf4.format(Number(v)));
}
/**
 * Where a default comes from: the training's validation (confidence), the training's tiles (#331) or the kind
 * @param {any} o The option.
 * @returns {string} The text key.
 */
function defaultKey(o) {
  return (o.trained ? 'pre.opt_trained' : o.suggested ? 'pre.opt_suggested' : 'pre.opt_default');
}
/**
 * The settings of a model in this project, created empty on the first use.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it (`number`, `options`, `classes`, ...).
 * @returns {PreannotateState['settings'][number]} Its options, classes and prompts.
 */
export function settingsOf(block, model) {
  if (!block.settings[model.number]) block.settings[model.number] = { options: {}, classes: null };
  return block.settings[model.number];
}
/** @param {PreannotateState} block */
export function remember(block) {
  const all = readJson(SETTINGS_KEY, {});
  const kept = all && typeof all === 'object' ? all : {};
  kept[block.projectId] = block.settings;
  writeJson(SETTINGS_KEY, kept);   // blocked storage: not remembered, the settings still apply to this visit
}
/**
 * The names of the classes of the model that also exist in the project.
 * @param {any} model The model.
 * @returns {string[]} The names.
 */
export function usableClasses(model) {
  return (model.classes || []).filter((c) => c.in_project).map((c) => c.name);
}
/** the classes chosen, in the model's order (null in the settings: all of them)
 *  @param {PreannotateState} block
 *  @param {*} model The model as the server lists it.
 *  @returns {string[]} The class names. */
export function chosenClasses(block, model) {
  const usable = usableClasses(model);
  const s = settingsOf(block, model);
  return s.classes ? usable.filter((c) => s.classes.includes(c)) : usable;
}
/**
 * Keeps the classes the person chose (all of them are kept as "no choice") and draws the tab again.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @param {string[]} names The classes chosen.
 * @returns {void}
 */
function setClasses(block, model, names) {
  const usable = usableClasses(model);
  const picked = usable.filter((c) => names.includes(c));
  settingsOf(block, model).classes = picked.length === usable.length ? null : picked;
  remember(block);
  block.redraw();
}
/**
 * The error of a value, or null; `v` is what the person typed (a string) or a boolean
 * @param {any} o The option.
 * @param {any} v The value.
 * @returns {string|null} The error, or null when the value is valid.
 */
function optionError(o, v) {
  if (o.type === 'bool') return null;
  const x = typeof v === 'number' ? v : (String(v).trim() === '' ? NaN : Number(String(v).replace(',', '.')));
  if (!Number.isFinite(x) || x < o.min || x > o.max) return t('pre.opt_range', { min: nf4.format(o.min), max: nf4.format(o.max) });
  if (o.type === 'int' && !Number.isInteger(x)) return t('pre.opt_whole');
  return null;
}
/**
 * The value of an option: the one set in the settings, else its default.
 * @param {any} o The option.
 * @param {any} s The settings of the model.
 * @returns {any} The value.
 */
function valueOf(o, s) {
  return (o.name in s.options ? s.options[o.name] : o.default);
}
/**
 * Whether the settings change an option from its default.
 * @param {any} o The option.
 * @param {any} s The settings of the model.
 * @returns {boolean} True when it differs.
 */
function changed(o, s) {
  return o.name in s.options && Number(s.options[o.name]) !== Number(o.default);
}
/** the options sent: only those changed, as numbers or booleans (the server fills the defaults)
 *  @param {PreannotateState} block
 *  @param {*} model The model as the server lists it, or null.
 *  @returns {object} The options that differ, by name (numbers or booleans). */
export function sentOptions(block, model) {
  const out = {};
  if (!model) return out;
  const s = settingsOf(block, model);
  for (const o of model.options || []) {
    if (!(o.name in s.options)) continue;
    const v = s.options[o.name];
    out[o.name] = o.type === 'bool' ? !!v : Number(String(v).replace(',', '.'));
  }
  return out;
}
/**
 * What keeps the settings from being used, in words.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @returns {string|null} The problem, or null when the settings can be used.
 */
export function settingsProblem(block, model) {
  const s = settingsOf(block, model);
  if (usableClasses(model).length && !chosenClasses(block, model).length) return t(tk(block, 'error.no_class_selected'));
  if (model.open_vocabulary && chosenClasses(block, model).some((c) => promptProblem(promptOf(block, model, c)))) return t('pre.opt_fix');
  return (model.options || []).some((o) => o.name in s.options && optionError(o, s.options[o.name])) ? t('pre.opt_fix') : null;
}
/** one line: what differs from the defaults (the first three, then "+n")
 *  @param {PreannotateState} block
 *  @param {Object<string, *>} options The values of the options (by name).
 *  @param {*[]} schema The options of the model that are described.
 *  @param {number|null} classes How many classes are chosen, or null when it is not known.
 *  @param {number} total How many classes the model can use.
 *  @returns {string[]} The parts of the line. */
export function summaryParts(block, options, schema, classes, total) {
  const parts = [];
  if (classes != null && classes < total) parts.push(t(tk(block, 'pre.set_classes'), { n: num(classes), total: num(total) }));
  const noTiles = 'tile_size' in options && Number(options.tile_size) === 0;   // tiles off: their overlap and whole-image pass mean nothing (#1809)
  for (const o of schema) {
    if (noTiles && (o.name === 'tile_overlap' || o.name === 'tile_full_image')) continue;
    if (o.name in options && Number(options[o.name]) !== Number(o.default) && !optionError(o, options[o.name])) parts.push(noTiles && o.name === 'tile_size' ? t('pre.set_no_tiles') : `${optLabel(o.name)} ${fmtValue(o, options[o.name])}`);
  }
  return parts.length > 4 ? [...parts.slice(0, 3), `+${parts.length - 3}`] : parts;
}
/**
 * Keeps the value of an option (or forgets it when it is the default) and draws the tab again.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @param {*} o The option (name, type, default).
 * @param {string|boolean|undefined} value The value typed or chosen; undefined resets the option.
 * @returns {void}
 */
function setOption(block, model, o, value) {
  const s = settingsOf(block, model);
  if (value === undefined || (o.type === 'bool' ? value === o.default : Number(value) === Number(o.default) && String(value).trim() !== '')) delete s.options[o.name];
  else s.options[o.name] = value;
  remember(block);
  block.redraw();
}
/**
 * The field of one option of the model.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @param {*} o The option (name, type, default, ...).
 * @returns {HTMLElement} The field.
 */
function optionField(block, model, o) {
  const s = settingsOf(block, model);
  const id = `pre-opt-${o.name}`;
  const v = valueOf(o, s);
  const isChanged = changed(o, s) || (o.name in s.options && optionError(o, s.options[o.name]));
  const error = o.name in s.options ? optionError(o, s.options[o.name]) : null;
  const hintId = `${id}-hint`;
  const reset = isChanged ? el('button', { type: 'button', class: 'pre-reset', 'aria-label': t('pre.opt_reset_named', { name: optLabel(o.name) }), onclick: () => setOption(block, model, o, undefined) }, t('pre.opt_reset')) : null;
  const hint = el('p', { class: `hint${error ? ' pre-opt-error' : ''}`, id: hintId }, error || `${optHint(model, o.name)} ${t(defaultKey(o), { v: fmtValue(o, o.default) })}`.trim());
  if (o.type === 'bool') {
    return el('div', { class: `field pre-opt${isChanged ? ' is-changed' : ''}` },
      el('div', { class: 'pre-opt-head' }, el('label', { class: 'ds-check', for: id }, el('input', { type: 'checkbox', id, checked: !!v, 'aria-describedby': hintId, onchange: (e) => setOption(block, model, o, e.target.checked) }), optLabel(o.name)), reset),
      hint);
  }
  return el('div', { class: `field pre-opt${isChanged ? ' is-changed' : ''}` },
    el('div', { class: 'pre-opt-head' }, el('label', { for: id }, optLabel(o.name)), reset),
    /* the browser counts steps from `min`: a min that is not a multiple of the step (0.001 with 0.01) would make
       the default and every value typed "invalid" for it, and the arrows would land on odd values (#663); the
       real limits are checked by optionError and the server */
    el('input', { type: 'number', id, min: String(Math.floor(o.min / o.step + 1e-9) * o.step), max: String(o.max), step: String(o.step), value: String(v), 'aria-describedby': hintId, 'aria-invalid': error ? 'true' : null,
      onchange: (e) => setOption(block, model, o, e.target.value) }),
    hint);
}
/** --- the texts an open-vocabulary model looks for (#625): the class name, or what the person wrote; the server
   saves them with the model, so the next run starts from them; edits not sent yet are remembered here ---
 *  @param {PreannotateState} block
 *  @param {*} model The model as the server lists it.
 *  @param {string} name The class.
 *  @returns {string} The text, comma separated. */
export function promptOf(block, model, name) {
  const edited = (settingsOf(block, model).prompts || {})[name];
  if (edited != null) return edited;
  const saved = (model.prompts || {})[name];
  return saved && saved.length ? saved.join(', ') : name;
}
/**
 * Whether the text of a class differs from its name.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @param {string} name The class.
 * @returns {boolean} True when it was changed.
 */
function promptEdited(block, model, name) {
  return splitPrompts(promptOf(block, model, name)).join(',') !== name;
}
/**
 * Keeps the text a model looks for with one class.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @param {string} name The class.
 * @param {string} text What to look for.
 * @param {boolean} [redraw] Draw the tab again.
 * @returns {void}
 */
function setPrompt(block, model, name, text, redraw = true) {
  const s = settingsOf(block, model);
  s.prompts = { ...(s.prompts || {}), [name]: text };
  remember(block);
  if (redraw) block.redraw();
}
/**
 * The field of the text of one class.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @param {string} name The class.
 * @param {number} i The position of the field (for its ids).
 * @returns {HTMLElement} The field.
 */
function promptField(block, model, name, i) {
  const id = `pre-prompt-${i}`;
  const text = promptOf(block, model, name);
  const problem = promptProblem(text);
  const hintId = `${id}-hint`;
  const edited = promptEdited(block, model, name);
  return el('div', { class: `field pre-opt${edited ? ' is-changed' : ''}` },
    el('div', { class: 'pre-opt-head' }, el('label', { for: id }, name),
      edited ? el('button', { type: 'button', class: 'pre-reset', 'aria-label': t('pre.prompt_reset_named', { name }), onclick: () => setPrompt(block, model, name, name) }, t('pre.prompt_reset')) : null),
    el('textarea', { id, rows: '2', 'aria-describedby': problem ? hintId : null, 'aria-invalid': problem ? 'true' : null,
      oninput: (e) => setPrompt(block, model, name, e.target.value, false), onchange: (e) => setPrompt(block, model, name, e.target.value) }, text),
    problem ? el('p', { class: 'hint pre-opt-error', id: hintId }, t(problem, { max: num(problem === 'pre.prompt_long' ? PROMPT_MAX : PROMPTS_PER_CLASS) })) : null);
}
/**
 * The texts of the classes chosen, for an open-vocabulary model.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @returns {HTMLElement|null} The block, or null when there is nothing to edit.
 */
function promptsBlock(block, model) {
  const chosen = model.open_vocabulary ? chosenClasses(block, model) : [];
  if (!chosen.length) return null;
  return el('div', { class: 'pre-set-block pre-prompts' },
    el('h4', null, t('pre.prompts_title')),
    el('p', { class: 'hint' }, t('pre.prompts_help')),
    el('div', { class: 'pre-opts' }, ...chosen.map((c, i) => promptField(block, model, c, i))));
}
/**
 * The classes the model can find, to choose from.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @returns {HTMLElement|null} The block, or null when the model lists no class.
 */
function classesBlock(block, model) {
  const all = model.classes || [];
  const usable = usableClasses(model);
  if (!all.length) return null;
  const chosen = chosenClasses(block, model);
  const outside = all.filter((c) => !c.in_project).map((c) => c.name);
  const toggle = (name) => setClasses(block, model, chosen.includes(name) ? chosen.filter((c) => c !== name) : [...chosen, name]);
  let picker;
  if (usable.length <= MANY_CLASSES) {
    picker = el('div', { class: 'pre-chips', role: 'group', 'aria-labelledby': 'pre-classes-h' }, ...usable.map((c) =>
      el('button', { type: 'button', class: `chip-btn${chosen.includes(c) ? ' active' : ''}`, 'aria-pressed': chosen.includes(c) ? 'true' : 'false', onclick: () => toggle(c) }, c)));
  } else {
    const q = block.form.query.trim().toLowerCase();
    const found = usable.filter((c) => !q || c.toLowerCase().includes(q));
    const ordered = [...found.filter((c) => chosen.includes(c)), ...found.filter((c) => !chosen.includes(c))];
    const shown = ordered.slice(0, LIST_LIMIT);
    picker = el('div', { class: 'pre-class-list' },
      el('input', { type: 'search', id: 'pre-class-search', class: 'pre-class-search', value: block.form.query, placeholder: t('pre.classes_search'), 'aria-label': t('pre.classes_search'),
        oninput: (e) => { block.form.query = e.target.value; block.redraw(); } }),
      el('ul', { class: 'pre-class-items', 'aria-labelledby': 'pre-classes-h' }, ...shown.map((c, i) => {
        const id = `pre-class-${i}`;
        return el('li', null, el('label', { class: 'ds-check', for: id }, el('input', { type: 'checkbox', id, checked: chosen.includes(c), onchange: () => toggle(c) }), c));
      })),
      ordered.length > shown.length ? el('p', { class: 'hint' }, t('pre.classes_partial', { n: num(shown.length), total: num(ordered.length) })) : null,
      !ordered.length ? el('p', { class: 'hint' }, t('pre.classes_no_match')) : null);
  }
  return el('div', { class: 'pre-set-block' },
    el('h4', { id: 'pre-classes-h' }, t(tk(block, 'pre.classes_title'))),
    el('div', { class: 'pre-set-tools' },
      el('span', { class: 'muted' }, t(tk(block, 'pre.classes_count'), { n: num(chosen.length), total: num(usable.length) })),
      el('button', { type: 'button', class: 'btn small', onclick: () => setClasses(block, model, usable) }, t(tk(block, 'pre.classes_all'))),
      el('button', { type: 'button', class: 'btn small', onclick: () => setClasses(block, model, []) }, t(tk(block, 'pre.classes_none_btn'))),
      el('button', { type: 'button', class: 'btn small', onclick: () => setClasses(block, model, usable.filter((c) => !chosen.includes(c))) }, t('pre.classes_invert'))),
    picker,
    !chosen.length && usable.length ? el('p', { class: 'pre-note warn', id: 'pre-set-problem' }, icon('warning', 16), t(tk(block, 'error.no_class_selected'))) : null,   // the Start button points here
    outside.length ? el('p', { class: 'hint' }, t('pre.classes_outside', { names: outside.slice(0, 10).join(', ') + (outside.length > 10 ? '…' : '') })) : null);
}
/**
 * The settings of a model: the classes, the options and the texts, folded with a summary.
 * @param {PreannotateState} block
 * @param {*} model The model as the server lists it.
 * @returns {HTMLElement|null} The block, or null when the model has nothing to set.
 */
export function settingsBlock(block, model) {
  const s = settingsOf(block, model);
  const schema = model.options || [];
  const usable = usableClasses(model);
  if (!schema.length && !usable.length) return null;
  const problem = settingsProblem(block, model);
  const parts = summaryParts(block, s.options, schema, chosenClasses(block, model).length, usable.length);
  const prompts = model.open_vocabulary ? chosenClasses(block, model).filter((c) => promptEdited(block, model, c) && !promptProblem(promptOf(block, model, c))).length : 0;
  if (prompts) parts.unshift(tn('pre.set_prompts', prompts));
  const basic = schema.filter((o) => o.level === 'basic');
  const more = schema.filter((o) => o.level !== 'basic');
  const moreChanged = more.some((o) => o.name in s.options);
  const anyChanged = Object.keys(s.options).length || s.classes;
  const open = block.form.open || !!problem;
  return el('details', { class: 'pre-settings', open, ontoggle: (e) => { block.form.open = e.currentTarget.open; } },
    el('summary', null,
      el('span', { class: 'pre-settings-title' }, t('pre.settings')),
      el('span', { class: 'muted' }, ` · ${parts.length ? parts.join(' · ') : (problem || t('pre.set_default'))}`),
      parts.length || problem ? el('span', { class: 'tr-badge pre-changed' }, t('pre.set_changed')) : null),
    el('div', { class: 'pre-settings-body' },
      classesBlock(block, model),
      schema.length ? el('div', { class: 'pre-set-block' },
        el('h4', null, t('pre.params_title')),
        el('div', { class: 'pre-opts' }, ...basic.map((o) => optionField(block, model, o))),
        more.length ? el('details', { class: 'pre-more', open: block.form.more || moreChanged, ontoggle: (e) => { block.form.more = e.currentTarget.open; } },
          el('summary', null, t('pre.params_more')),
          el('div', { class: 'pre-opts' }, ...more.map((o) => optionField(block, model, o)))) : null) : null,
      promptsBlock(block, model),   // a full row under the classes and the parameters (#625)
      problem && problem !== t(tk(block, 'error.no_class_selected')) ? el('p', { class: 'pre-note warn', id: 'pre-set-problem' }, icon('warning', 16), problem) : null,   // no classes: said once, under them (#663)
      anyChanged ? el('div', { class: 'pre-set-foot' }, el('button', { type: 'button', class: 'btn small', onclick: () => { block.settings[model.number] = { options: {}, classes: null }; remember(block); block.redraw(); } }, t('pre.set_reset_all'))) : null));
}
