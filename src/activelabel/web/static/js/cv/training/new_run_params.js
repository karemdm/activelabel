// @ts-check
/* The Training step, the new run: the hyperparameter fields (one value, a list for a grid, a list or a range
 * for a random search, #968), the augmentation block, and the reading and carrying over of the values. Each function receives the state of the
 * dialog (`state`); `state.onChange()` tells the dialog that something changed. */
import { drawPreview } from './new_run_aug_preview.js';
import { listExample, listWithoutSeparator } from './new_run_rules.js';
import { choiceName, paramName, plain } from './run_format.js';
import { el, fill } from '../../shell/dom.js';
import { LOCALE, decimalSign, listSeparator, parseNumber, splitNumbers, num, t, tr } from '../../shell/i18n.js';
import { renumber } from '../../shell/retranslate.js';
import { toast } from '../../shell/toast.js';

/** @typedef {import('./new_run_state.js').NewRunState} NewRunState */

/** The id of the line that says how a list of values is written. */
const LIST_HELP_ID = 'tr-list-help';

/** The settings that stay in view; the others are under "More options" (#4100), as the Continuous Learning panel keeps them. */
const BASIC = ['epochs', 'batch_size', 'lr', 'image_size', 'augmentation'];

/** A number as the single-value fields store it: plain, with a point, whatever the language. */
const RAW_NUMBER = /^[+-]?\d+(\.\d+)?(e[+-]?\d+)?$/i;

/**
 * Reads the field of one hyperparameter: its one value, the list of a grid or of a random search, or the minimum and
 * maximum of a range of a random search, checked as the server checks them.
 * @param {NewRunState} state The state of the dialog.
 * @param {object} spec The parameter, as the catalog describes it.
 * @returns {{list?: Array<*>, range?: string, error?: string}} The values (`range`: `linear` or `log` when `list` is a
 *   minimum and a maximum), or the text of what is wrong.
 */
export function readParam(state, spec) {
  const grid = state.st.mode === 'grid' || state.st.mode === 'random';   // the field takes several values
  const name = spec.name;
  if (spec.kind === 'bool') return { list: [!!state.st.vals[name]] };
  if (spec.kind === 'choice') {
    const list = grid ? state.st.sel[name] : state.st.sel[name].slice(0, 1);
    return list.length ? { list } : { error: t('tr.err_required') };
  }
  const text = String(state.st.vals[name] == null ? '' : state.st.vals[name]);
  const tokens = grid ? splitNumbers(text, spec.kind === 'int') : [text.trim()].filter(Boolean);
  if (!tokens.length) return { error: t('tr.err_required') };
  const list = [];
  for (const tok of tokens) {
    const n = !grid && RAW_NUMBER.test(tok) ? Number(tok) : parseNumber(tok);   // a stored single value is plain ("1.005"), a typed or grid one in the language
    /* "0,1,0,2" in Portuguese: several values without the list separator (#653) */
    if (!Number.isFinite(n)) return { error: listWithoutSeparator(tok) ? t('tr.err_list_sep', { v: tok, example: listExample(spec.kind === 'int') }) : t('tr.err_number', { v: tok }) };
    if (spec.kind === 'int' && !Number.isInteger(n)) return { error: t('tr.err_int', { v: tok }) };
    if ((spec.min != null && n < spec.min) || (spec.max != null && n > spec.max)) return { error: t('tr.err_range', { min: plain(spec.min), max: plain(spec.max) }) };
    if (spec.multiple && n % spec.multiple) return { error: t('tr.err_multiple', { v: tok, n: plain(spec.multiple) }) };   // the same rule as the server (#635)
    list.push(n);
  }
  const range = rangeOf(state, spec);
  if (range) return readRange(list, range);
  if (new Set(list).size !== list.length) return { error: t('tr.err_dup') };
  return { list };
}

/**
 * The scale of a number field of a random search read as a range ('linear' or 'log'), or null for a list.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} spec The setting.
 * @returns {'linear'|'log'|null} The scale, or null.
 */
function rangeOf(state, spec) {
  const scale = state.st.mode === 'random' && (spec.kind === 'int' || spec.kind === 'float') ? (state.st.scale || {})[spec.name] : null;
  return scale === 'linear' || scale === 'log' ? scale : null;
}

/**
 * A range is a minimum and a maximum, the minimum below it (above zero on a log scale), as the server checks it
 * @param {number[]} list The two numbers read.
 * @param {string} range The kind of scale (`log` or linear).
 * @returns {any} The range, or `{error}` with the text of the problem.
 */
function readRange(list, range) {
  if (list.length !== 2) return { error: t('tr.err_range_two') };
  if (list[0] >= list[1]) return { error: t('tr.err_range_order') };
  if (range === 'log' && list[0] <= 0) return { error: t('tr.err_range_log') };
  return { list, range };
}

/**
 * The list or range choice of a number field of a random search.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} spec The setting.
 * @param {string} id The id of the field the select belongs to.
 * @returns {HTMLSelectElement} The select.
 */
function scaleField(state, spec, id) {
  return el('select', { id: `${id}-scale`, class: 'tr-select tr-scale', 'aria-label': t('tr.search_scale', { p: paramName(spec.name) }),
    onchange: (e) => {
      state.st.scale = { ...(state.st.scale || {}), [spec.name]: e.target.value };
      state.onChange();
    } }, ...['list', 'linear', 'log'].map((v) => el('option', { value: v, selected: ((state.st.scale || {})[spec.name] || 'list') === v }, t(`tr.search_${v}`))));
}

/**
 * The one line that says how the values of the fields are written, above the fields of a grid or of a random search
 * (said once, not under every field, #2521).
 * @param {NewRunState} state The state of the dialog.
 * @returns {HTMLElement|null} The hint, or null for a single run.
 */
function listHint(state) {
  if (state.st.mode !== 'grid' && state.st.mode !== 'random') return null;
  const key = state.st.mode === 'random' ? 'tr.search_list_help' : 'tr.grid_field_help';
  return el('p', { class: 'hint', id: LIST_HELP_ID }, t(key, { example: listExample(false) }));
}

/**
 * A stored value as the field shows it: a text field (a grid, or a decimal) writes a plain number with the
 * language's decimal sign
 * @param {any} value The value.
 * @param {boolean} grid Whether the field is a grid.
 * @returns {string} The text of the field.
 */
export function fieldText(value, grid) {
  const text = String(value == null ? '' : value);
  return grid && /^-?\d+\.\d+$/.test(text) ? text.replace('.', decimalSign()) : text;
}

/** The hyperparameters whose help has one more sentence that holds only for the Ultralytics models, by the key of the sentence. */
const ULTRALYTICS_NOTES = { accumulate: 'tr.ph.accumulate_ultralytics', deterministic: 'tr.ph.deterministic_ultralytics' };

/**
 * The help of a hyperparameter, with the note that only holds for some models (#2521).
 * @param {NewRunState} state The state of the dialog.
 * @param {{name: string, help?: string}} spec The parameter.
 * @returns {string} The help.
 */
function helpText(state, spec) {
  if (spec.name === 'augmentation' && isRegression(state)) return t('tr.ph.augmentation_regression');
  if (spec.name === 'scheduler' && state.modelNow().family === 'ultralytics') return t('tr.ph.scheduler_ultralytics');   // it offers only two (#3643)
  const base = tr(`tr.ph.${spec.name}`, spec.help || '');
  const note = ULTRALYTICS_NOTES[spec.name];
  return note && state.modelNow().family === 'ultralytics' ? `${base} ${t(note)}` : base;
}

/** Whether the project is a regression one, whose targets some techniques change (#2846).
 * @param {NewRunState} state The state of the dialog.
 * @returns {boolean} True for a regression project.
 */
function isRegression(state) {
  return state.env?.ctx?.project?.task === 'regression';
}

/** In a regression project, what each technique can change in a target, by the key of the words (#2846). */
const REGRESSION_EFFECTS = {
  hflip: 'tr.aug_reg.mirror', vflip: 'tr.aug_reg.mirror', rotation: 'tr.aug_reg.rotation',
  color_jitter: 'tr.aug_reg.colour', grayscale: 'tr.aug_reg.colour', blur: 'tr.aug_reg.blur',
};

/**
 * The warning of a regression project with techniques chosen: what each one changes in the targets (#2846).
 * @param {NewRunState} state The state of the dialog.
 * @returns {string} The warning, or an empty text when no chosen technique changes a target.
 */
export function regressionWarning(state) {
  if (!isRegression(state)) return '';
  const list = augEntries(state).filter((e) => REGRESSION_EFFECTS[e.name])
    .map((e) => `${tr(`tr.aug.${e.name}`, e.name)} (${t(REGRESSION_EFFECTS[e.name])})`);
  return list.length ? t('tr.aug_reg_warn', { list: list.join(', ') }) : '';
}

/** The kinds of project whose annotations are boxes (the rotation of an image turns each one into its enclosing box). */
const BOX_TASKS = ['detection', 'keypoints'];

/**
 * The help of an augmentation technique, with the note that only holds for some kinds of project (#2521).
 * @param {NewRunState} state The state of the dialog.
 * @param {{name: string, help?: string}} tq The technique.
 * @returns {string} The help.
 */
function augHelpText(state, tq) {
  const base = tr(`tr.augh.${tq.name}`, tq.help || '');
  const effect = isRegression(state) && REGRESSION_EFFECTS[tq.name];
  if (effect) return `${base} ${t('tr.aug_reg_changes', { what: t(effect) })}`;
  return tq.name === 'rotation' && BOX_TASKS.includes(state.env.ctx.project.task) ? `${base} ${t('tr.augh.rotation_boxes')}` : base;
}

/**
 * The field of one setting: a switch, a list of choices or a select, or a number or text input, with its hint and its error line.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} spec The setting.
 * @returns {HTMLElement} The field.
 */
function paramField(state, spec) {
  const grid = state.st.mode === 'grid' || state.st.mode === 'random';
  const name = spec.name;
  const id = `tr-p-${name}`;
  const err = el('p', { class: 'tr-err', id: `${id}-err` });
  state.errEls[name] = err;
  const def = el('p', { class: 'hint tr-default', id: `${id}-default`, hidden: true });   // "Default: 8" once the value differs (#4100)
  state.defaultEls[name] = def;
  const hint = spec.help ? el('p', { class: 'hint', id: `${id}-hint` }, helpText(state, spec)) : null;
  const listed = grid && (spec.kind === 'int' || spec.kind === 'float');   // the separator of the list is said once above the fields (#1110, #2521)
  const scale = listed && state.st.mode === 'random' ? scaleField(state, spec, id) : null;
  const describedby = `${hint ? `${id}-hint ` : ''}${listed ? `${LIST_HELP_ID} ` : ''}${id}-err`;
  let control;
  if (spec.kind === 'bool') {
    control = el('label', { for: id, class: 'ds-check tr-switch' },
      el('input', { type: 'checkbox', id, role: 'switch', checked: !!state.st.vals[name], 'aria-describedby': describedby, onchange: (e) => { state.st.vals[name] = e.target.checked; state.onChange(); } }),
      el('span', null, paramName(name)));
    return el('div', { class: 'field tr-param' }, control, def, hint, err);
  }
  if (spec.kind === 'choice') {
    if (grid) {
      control = el('fieldset', { class: 'field tr-param' }, el('legend', null, paramName(name)),
        el('div', { class: 'tr-checks' }, ...spec.choices.map((c, i) => el('label', { class: 'ds-check', for: `${id}-${i}` },
          el('input', { type: 'checkbox', id: `${id}-${i}`, value: c, checked: state.st.sel[name].includes(c),
            onchange: (e) => { state.st.sel[name] = spec.choices.filter((x) => (x === c ? e.target.checked : state.st.sel[name].includes(x))); state.onChange(); } }),
          el('span', null, choiceName(c))))), def, hint, err);
      return control;
    }
    const select = el('select', { id, class: 'tr-select', 'aria-describedby': describedby, onchange: (e) => { state.st.sel[name] = [e.target.value]; state.onChange(); } },
      ...spec.choices.map((c) => el('option', { value: c, selected: state.st.sel[name][0] === c }, choiceName(c))));
    return el('div', { class: 'field tr-param' }, el('label', { for: id }, paramName(name)), select, def, hint, err);
  }
  /* a decimal is a text field: a number field writes its decimal sign by the language of the browser, not of the interface (#2160) */
  const typed = grid || spec.kind === 'float';
  const input = el('input', {
    id, type: typed ? 'text' : 'number', inputmode: spec.kind === 'int' ? 'numeric' : 'decimal', autocomplete: 'off', value: fieldText(state.st.vals[name], typed),
    min: !typed && spec.min != null ? String(spec.min) : null, max: !typed && spec.max != null ? String(spec.max) : null, step: !typed ? (spec.kind === 'int' ? '1' : 'any') : null,
    placeholder: grid ? `${plain(spec.default)}${listSeparator()}…` : null, 'aria-describedby': describedby,
  });
  input.addEventListener('input', () => { state.st.vals[name] = input.value; state.onChange(); });
  const box = scale ? el('div', { class: 'tr-range' }, input, scale) : input;
  return el('div', { class: 'field tr-param' }, el('label', { for: id }, paramName(name)), box, def, hint, err);
}

/**
 * Fills the augmentation list with the preset of a level.
 * @param {NewRunState} state The state of the dialog.
 * @param {string} level The level (a key of the presets of the kind).
 */
function loadPreset(state, level) {
  state.st.aug = {};
  state.st.augBad.clear();
  for (const entry of state.augKind().presets[level] || []) state.st.aug[entry.name] = { ...entry.params };
}

/**
 * The techniques of the augmentation now chosen, with their settings.
 * @param {NewRunState} state The state of the dialog.
 * @returns {{name: string, params: object}[]} One per technique, in the order of the catalog.
 */
export function augEntries(state) {
  return state.augKind().techniques.filter((tq) => state.st.aug[tq.name]).map((tq) => ({ name: tq.name, params: { ...state.st.aug[tq.name] } }));
}

/**
 * Forgets the invalid values of techniques that are no longer chosen.
 * @param {NewRunState} state The state of the dialog.
 */
function dropStaleErrors(state) {
  for (const key of [...state.st.augBad]) if (!state.st.aug[key.split('.')[0]]) state.st.augBad.delete(key);
}

/**
 * Switches the augmentation to the custom one, in the state and in its select.
 * @param {any} state The state of the form.
 */
function toCustom(state) {
  state.st.sel.augmentation = ['custom'];
  state.st.augLevel = 'custom';
  const select = /** @type {HTMLSelectElement|null} */ (document.getElementById('tr-p-augmentation'));
  if (select && select.tagName === 'SELECT') select.value = 'custom';
}

/**
 * Turns a technique on (with its defaults and without the ones it conflicts with) or off, then draws the list again.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} tq The technique.
 * @param {boolean} on Whether it is now on.
 */
function toggleAug(state, tq, on) {
  if (on) {
    state.st.aug[tq.name] = Object.fromEntries(tq.params.map((p) => [p.name, p.default]));
    if (tq.needs_flip_pairs) state.st.aug[tq.name].flip_pairs = (state.projectPairs() || []).map((pair) => [...pair]);
    for (const other of tq.conflicts) delete state.st.aug[other];
  } else {
    delete state.st.aug[tq.name];
  }
  dropStaleErrors(state);
  toCustom(state);
  drawAug(state);
  state.onChange();
  const box = document.getElementById(`tr-aug-${tq.name}`);
  if (box) box.focus();   // the list was drawn again: keep the keyboard where it was
}

/**
 * A number setting of a chosen technique; an invalid value blocks "Start" until fixed.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} tq The technique.
 * @param {any} spec The setting of the technique.
 * @returns {HTMLElement} The labeled input.
 */
function augParam(state, tq, spec) {
  const id = `tr-aug-${tq.name}-${spec.name}`;
  const key = `${tq.name}.${spec.name}`;
  state.st.augRange[key] = `${num(spec.min)}–${num(spec.max)}`;
  /* a decimal is a text field with the language's decimal sign, as the learning rate (#2295): a number field writes it by
     the language of the browser ("0.8" next to "0,001") */
  const int = spec.kind === 'int';
  const input = el('input', { id, type: int ? 'number' : 'text', inputmode: int ? 'numeric' : 'decimal', autocomplete: 'off', class: 'tr-aug-num',
    value: fieldText(state.st.aug[tq.name][spec.name], !int), min: int ? String(spec.min) : null, max: int ? String(spec.max) : null, step: int ? '1' : null,
    title: tr(`tr.augph.${spec.name}`, spec.help), 'aria-invalid': state.st.augBad.has(key) ? 'true' : null });
  input.addEventListener('input', () => {
    const n = parseNumber(input.value);
    const ok = input.value.trim() !== '' && Number.isFinite(n) && n >= spec.min && n <= spec.max && (spec.kind !== 'int' || Number.isInteger(n));
    if (ok) { state.st.aug[tq.name][spec.name] = n; state.st.augBad.delete(key); input.removeAttribute('aria-invalid'); } else { state.st.augBad.add(key); input.setAttribute('aria-invalid', 'true'); }
    toCustom(state);
    state.onChange();
  });
  return el('label', { for: id, class: 'tr-aug-set-item' }, el('span', null, tr(`tr.augp.${spec.name}`, spec.name)), input);
}
/* keypoints: the left/right pairs a horizontal flip swaps, written "0-1, 2-3" (points numbered from 0); they
   start as the project's pairs and can be changed for this training */

/**
 * The flip pairs of a technique that swaps left and right points: a text field that blocks "Start" while it is invalid.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} tq The technique.
 * @returns {HTMLElement} The field.
 */
function augPairs(state, tq) {
  const id = `tr-aug-${tq.name}-pairs`;
  const key = `${tq.name}.flip_pairs`;
  const input = el('input', { id, type: 'text', autocomplete: 'off', class: 'tr-aug-pairs', placeholder: '0-1, 2-3', 'aria-describedby': `${id}-hint`,
    value: (/** @type {Array<Array<number|string>>} */ (state.st.aug[tq.name].flip_pairs) || []).map((pair) => pair.join('-')).join(', '), 'aria-invalid': state.st.augBad.has(key) ? 'true' : null });
  input.addEventListener('input', () => {
    const pairs = input.value.split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.split('-').map((x) => x.trim()));
    const flat = pairs.flat();
    const ok = pairs.every((pair) => pair.length === 2 && pair.every((x) => /^\d+$/.test(x)) && pair[0] !== pair[1]) && new Set(flat).size === flat.length;
    if (ok) { state.st.aug[tq.name].flip_pairs = pairs.map((pair) => pair.map(Number)); state.st.augBad.delete(key); input.removeAttribute('aria-invalid'); } else { state.st.augBad.add(key); input.setAttribute('aria-invalid', 'true'); }
    toCustom(state);
    state.onChange();
  });
  return el('div', { class: 'tr-aug-set-item wide' }, el('label', { for: id }, t('tr.aug_pairs')), input, el('p', { class: 'hint', id: `${id}-hint` }, t(state.projectPairs() === null ? 'tr.aug_pairs_help' : 'tr.aug_pairs_from_project')));
}

/**
 * One technique of the augmentation list: its checkbox, help and, when chosen, its settings.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} tq The technique.
 * @returns {HTMLElement} The item.
 */
function augItem(state, tq) {
  const on = !!state.st.aug[tq.name];
  const id = `tr-aug-${tq.name}`;
  const settings = on ? tq.params.map((spec) => augParam(state, tq, spec)) : [];
  if (on && tq.needs_flip_pairs) settings.push(augPairs(state, tq));
  return el('div', { class: `tr-aug-item${on ? ' on' : ''}` },
    el('label', { for: id, class: 'ds-check' },
      el('input', { type: 'checkbox', id, checked: on, 'aria-describedby': `${id}-hint`, onchange: (e) => toggleAug(state, tq, e.target.checked) }),
      el('span', null, tr(`tr.aug.${tq.name}`, tq.name))),
    el('p', { class: 'hint', id: `${id}-hint` }, augHelpText(state, tq)),
    /* said before the flip is turned on: without pairs it would not swap the left and right points (#315) */
    tq.needs_flip_pairs && state.projectPairs() === null ? el('p', { class: 'hint tr-aug-warn', id: `${id}-nopairs` }, t('tr.aug_pairs_missing')) : null,
    settings.length ? el('div', { class: 'tr-aug-set' }, ...settings) : null);
}

/**
 * Draws the augmentation box: its techniques and the preview (hidden when the kind has none or several levels are chosen).
 * @param {NewRunState} state The state of the dialog.
 */
function drawAug(state) {
  const kind = state.augKind();
  state.augBox.hidden = !kind.techniques.length || state.augLevels().length !== 1;
  if (state.augBox.hidden) { fill(state.augBox); return; }
  const warning = regressionWarning(state);
  fill(state.augBox, el('legend', null, t('tr.aug_title')),
    el('p', { class: 'hint' }, augEntries(state).length ? t('tr.aug_help') : t('tr.aug_none')),
    warning ? el('p', { class: 'hint tr-aug-warn', id: 'tr-aug-reg-warn', role: 'status' }, warning) : null,
    el('div', { class: 'tr-aug-list' }, ...kind.techniques.map((tq) => augItem(state, tq))),
    drawPreview(state, () => augEntries(state)));
}

/**
 * A preset level (re)fills the list for the model now shown; a custom list keeps what this model offers.
 * @param {NewRunState} state The state of the dialog.
 */
export function syncAug(state) {
  const level = state.augLevels().length === 1 ? state.augLevels()[0] : null;
  if (level && level !== 'custom') loadPreset(state, level);
  if (level === 'custom') {
    const offered = new Set(state.augKind().techniques.map((tq) => tq.name));
    for (const name of Object.keys(state.st.aug)) if (!offered.has(name)) delete state.st.aug[name];
    dropStaleErrors(state);
  }
  state.st.augLevel = level;
  drawAug(state);
}

/**
 * Puts the default of a setting in the state.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} spec The setting.
 */
function setDefault(state, spec) {
  if (spec.kind === 'choice') state.st.sel[spec.name] = [spec.default];
  else state.st.vals[spec.name] = spec.kind === 'bool' ? !!spec.default : String(spec.default);
}

/**
 * A valid value that is not the default of `spec`: the person chose it.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} spec The setting.
 * @returns {boolean} True when the person edited it.
 */
function edited(state, spec) {
  const r = readParam(state, spec);
  return !r.error && r.list.join() !== String([spec.default]);
}
/* Values for the model now shown, coming from `prev` (null on opening): a value the person chose is
   kept when the new model has the parameter and accepts it; the rest takes the new model's default.
   Returns the lines that say what changed. */

/**
 * Values for the model now shown, coming from `prev` (null on opening): a value the person chose is
 * kept when the new model has the parameter and accepts it; the rest takes the new model's default.
 * @param {NewRunState} state The state of the dialog.
 * @param {any} prev The model shown before, or null on opening.
 * @returns {string[] & {resets?: number}} The lines that say what changed; `resets` counts the chosen values the new model does not take.
 */
export function carryValues(state, prev) {
  const m = state.modelNow();
  /** @type {string[] & {resets?: number}} */
  const notes = [];
  notes.resets = 0;   // values the person chose that the new model does not take
  const kept = [];
  for (const spec of m.params) {
    if (spec.name === 'start') continue;
    const old = prev && prev.params.find((p) => p.name === spec.name);
    const name = paramName(spec.name);
    if (!old) {
      setDefault(state, spec);
      if (prev) notes.push(t('tr.chg_new', { p: name }));
      continue;
    }
    if (edited(state, old)) {
      const before = readParam(state, old).list;
      if (spec.kind === 'choice') state.st.sel[spec.name] = state.st.sel[spec.name].filter((c) => spec.choices.includes(c));
      if (!readParam(state, spec).error) { kept.push(name); continue; }
      setDefault(state, spec);
      notes.resets += 1;
      notes.push(t('tr.chg_reset', { p: name, v: valueText(spec, spec.default), old: before.map((v) => valueText(spec, v)).join(listSeparator()) }));
      continue;
    }
    setDefault(state, spec);
    if (String(old.default) !== String(spec.default)) notes.push(t('tr.chg_default', { p: name, v: valueText(spec, spec.default) }));
  }
  if (prev) {
    for (const old of prev.params) {
      if (old.name !== 'start' && !m.params.some((p) => p.name === old.name)) notes.push(t('tr.chg_gone', { p: paramName(old.name) }));
    }
  }
  if (kept.length) notes.push(t('tr.chg_kept', { list: kept.join(', ') }));
  return notes;
}

/**
 * After the language changed: the lists typed in the fields of a grid or of a random search, and a decimal typed in a
 * single field, take the decimal sign and the separator of the new language ("0,01; 0,001" becomes "0.01, 0.001"),
 * so they are still read as the same values.
 * @param {NewRunState} state The state of the dialog.
 * @param {string} from The locale the values were typed in (`pt-BR` or `en`).
 * @returns {void}
 */
export function relocalize(state, from) {
  const grid = state.st.mode === 'grid' || state.st.mode === 'random';
  const separators = from === 'en' ? /[,;]/ : /;|,\s+/;
  for (const [name, value] of Object.entries(state.st.vals)) {
    if (!grid && (typeof value !== 'string' || RAW_NUMBER.test(value))) continue;   // a plain single value is written by the language when drawn
    const tokens = typeof value === 'string' ? value.split(separators).map((s) => s.trim()).filter(Boolean) : [];
    if (tokens.length && tokens.every((tok) => /^\d[\d.,]*$/.test(tok))) state.st.vals[name] = tokens.map((tok) => renumber(tok, from, LOCALE)).join(listSeparator());
  }
}

/**
 * Draws the hyperparameter fields: the basic ones in view, the rest (the model's own last) under "More options" (#4100).
 * @param {NewRunState} state The state of the dialog.
 * @returns {void}
 */
export function drawParams(state) {
  const m = state.modelNow();
  state.active = m.params.filter((p) => p.name !== 'start' && (p.name !== 'backbone_lr_factor' || state.st.start === 'finetune'));
  for (const k of Object.keys(state.errEls)) delete state.errEls[k];
  for (const k of Object.keys(state.defaultEls)) delete state.defaultEls[k];
  const basic = state.active.filter((p) => BASIC.includes(p.name));
  const more = [...state.active.filter((p) => !BASIC.includes(p.name) && p.group !== 'model'), ...state.active.filter((p) => !BASIC.includes(p.name) && p.group === 'model')];
  fill(state.paramsBox, listHint(state), ...basic.flatMap((p) => (p.name === 'augmentation' ? [paramField(state, p), state.augBox] : [paramField(state, p)])));
  fill(state.moreInner, ...more.map((spec) => paramField(state, spec)));
  state.moreInner.hidden = !more.length;   // the box stays: it holds the device too (#4104)
  syncAug(state);
  state.onChange();
}

/**
 * Whether a setting differs from its default: another value, or one that cannot be read (restoring fixes it).
 * @param {NewRunState} state The state of the dialog.
 * @param {any} spec The setting.
 * @returns {boolean} True when it differs.
 */
function differs(state, spec) {
  const r = readParam(state, spec);
  return !!r.error || r.list.join() !== String([spec.default]);
}

/**
 * Says "Default: 8" under each setting that differs from its default, and shows "Restore defaults" only when one
 * does (#4100); a setting under "More options" that differs keeps that section open.
 * @param {NewRunState} state The state of the dialog.
 * @returns {void}
 */
export function drawDefaults(state) {
  let any = false;
  let hidden = false;
  for (const spec of state.active) {
    const note = state.defaultEls[spec.name];
    const off = differs(state, spec);
    any = any || off;
    if (!note) continue;
    note.hidden = !off;
    note.textContent = off ? t('tr.param_default', { v: valueText(spec, spec.default) }) : '';
    hidden = hidden || (off && !BASIC.includes(spec.name));
  }
  if (state.restoreBtn) state.restoreBtn.hidden = !any;
  if (hidden && state.moreBox) state.moreBox.open = true;
}

/**
 * "Restore defaults" (#4100): every setting of the model shown takes its default again, the fields are drawn again,
 * a toast says so and the focus goes to the first field (the button itself is hidden now).
 * @param {NewRunState} state The state of the dialog.
 * @returns {void}
 */
export function restoreDefaults(state) {
  for (const spec of state.active) setDefault(state, spec);
  drawParams(state);
  toast(t('tr.defaults_restored'), 'success');
  const first = /** @type {HTMLElement|null} */ (state.paramsBox.querySelector('input, select'));
  if (first) first.focus();
}

/**
 * A value of a hyperparameter as the notes of the form show it: a choice by its name, a switch as a tick, a number exactly.
 * @param {object} spec The parameter.
 * @param {*} v The value.
 * @returns {string} The text.
 */
export function valueText(spec, v) {
  if (spec.kind === 'choice') return choiceName(v);
  if (typeof v === 'boolean') return v ? '✓' : '✗';
  return plain(v);
}
