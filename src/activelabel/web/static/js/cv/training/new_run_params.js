// @ts-check
/* The Training step, the new-run dialog: the hyperparameter fields (one value, a list for a grid, a list or a range
 * for a random search, #968), the augmentation block, and the reading and carrying over of the values. Each function receives the state of the
 * dialog (`fm`); `fm.onChange()` tells the dialog that something changed. */
import { drawPreview } from './new_run_aug_preview.js';
import { listExample, listWithoutSeparator } from './new_run_rules.js';
import { choiceName, paramName, plain } from './run_format.js';
import { el, fill } from '../../shell/dom.js';
import { decimalSign, listSeparator, parseNumber, splitNumbers, num, t, tr } from '../../shell/i18n.js';

/**
 * Reads the field of one hyperparameter: its one value, the list of a grid or of a random search, or the minimum and
 * maximum of a range of a random search, checked as the server checks them.
 * @param {object} fm The state of the dialog.
 * @param {object} spec The parameter, as the catalogue describes it.
 * @returns {{list?: Array<*>, range?: string, error?: string}} The values (`range`: `linear` or `log` when `list` is a
 *   minimum and a maximum), or the text of what is wrong.
 */
export function readParam(fm, spec) {
  const grid = fm.st.mode === 'grid' || fm.st.mode === 'random';   // the field takes several values
  const name = spec.name;
  if (spec.kind === 'bool') return { list: [!!fm.st.vals[name]] };
  if (spec.kind === 'choice') {
    const list = grid ? fm.st.sel[name] : fm.st.sel[name].slice(0, 1);
    return list.length ? { list } : { error: t('tr.err_required') };
  }
  const text = String(fm.st.vals[name] == null ? '' : fm.st.vals[name]);
  const tokens = grid ? splitNumbers(text, spec.kind === 'int') : [text.trim()].filter(Boolean);
  if (!tokens.length) return { error: t('tr.err_required') };
  const list = [];
  for (const tok of tokens) {
    const n = parseNumber(tok);
    /* "0,1,0,2" in Portuguese: several values without the list separator (#653) */
    if (!Number.isFinite(n)) return { error: listWithoutSeparator(tok) ? t('tr.err_list_sep', { v: tok, example: listExample(spec.kind === 'int') }) : t('tr.err_number', { v: tok }) };
    if (spec.kind === 'int' && !Number.isInteger(n)) return { error: t('tr.err_int', { v: tok }) };
    if ((spec.min != null && n < spec.min) || (spec.max != null && n > spec.max)) return { error: t('tr.err_range', { min: plain(spec.min), max: plain(spec.max) }) };
    if (spec.multiple && n % spec.multiple) return { error: t('tr.err_multiple', { v: tok, n: plain(spec.multiple) }) };   // the same rule as the server (#635)
    list.push(n);
  }
  const range = rangeOf(fm, spec);
  if (range) return readRange(list, range);
  if (new Set(list).size !== list.length) return { error: t('tr.err_dup') };
  return { list };
}

/* the scale of a number field of a random search read as a range ('linear' or 'log'), or null for a list */
function rangeOf(fm, spec) {
  const scale = fm.st.mode === 'random' && (spec.kind === 'int' || spec.kind === 'float') ? (fm.st.scale || {})[spec.name] : null;
  return scale === 'linear' || scale === 'log' ? scale : null;
}

/* a range is a minimum and a maximum, the minimum below it (above zero on a log scale), as the server checks it */
function readRange(list, range) {
  if (list.length !== 2) return { error: t('tr.err_range_two') };
  if (list[0] >= list[1]) return { error: t('tr.err_range_order') };
  if (range === 'log' && list[0] <= 0) return { error: t('tr.err_range_log') };
  return { list, range };
}

/* the list or range choice of a number field of a random search, and the hint it gives */
function scaleField(fm, spec, id, hint) {
  return el('select', { id: `${id}-scale`, class: 'tr-select tr-scale', 'aria-label': t('tr.search_scale', { p: paramName(spec.name) }),
    onchange: (e) => {
      fm.st.scale = { ...(fm.st.scale || {}), [spec.name]: e.target.value };
      hint.textContent = scaleHint(fm, spec);
      fm.onChange();
    } }, ...['list', 'linear', 'log'].map((v) => el('option', { value: v, selected: ((fm.st.scale || {})[spec.name] || 'list') === v }, t(`tr.search_${v}`))));
}

/* how the values of a field are written: a list of a grid or of a random search, or the limits of a range */
function scaleHint(fm, spec) {
  const key = fm.st.mode !== 'random' ? 'tr.grid_field_help' : rangeOf(fm, spec) ? 'tr.search_range_help' : 'tr.search_list_help';
  return t(key, { example: listExample(spec.kind === 'int') });
}

/* a stored value as the field shows it: a text field of a grid writes a plain number with the language's decimal sign */
export function fieldText(value, grid) {
  const text = String(value == null ? '' : value);
  return grid && /^-?\d+\.\d+$/.test(text) ? text.replace('.', decimalSign()) : text;
}

function paramField(fm, spec) {
  const grid = fm.st.mode === 'grid' || fm.st.mode === 'random';
  const name = spec.name;
  const id = `tr-p-${name}`;
  const err = el('p', { class: 'tr-err', id: `${id}-err` });
  fm.errEls[name] = err;
  const hint = spec.help ? el('p', { class: 'hint', id: `${id}-hint` }, tr(`tr.ph.${name}`, spec.help)) : null;
  const listHelp = grid && (spec.kind === 'int' || spec.kind === 'float')
    ? el('p', { class: 'hint', id: `${id}-list-help` }, scaleHint(fm, spec)) : null;   // the separator of the list (#1110)
  const scale = listHelp && fm.st.mode === 'random' ? scaleField(fm, spec, id, listHelp) : null;
  const describedby = `${hint ? `${id}-hint ` : ''}${listHelp ? `${id}-list-help ` : ''}${id}-err`;
  let control;
  if (spec.kind === 'bool') {
    control = el('label', { for: id, class: 'ds-check tr-switch' },
      el('input', { type: 'checkbox', id, role: 'switch', checked: !!fm.st.vals[name], 'aria-describedby': describedby, onchange: (e) => { fm.st.vals[name] = e.target.checked; fm.onChange(); } }),
      el('span', null, paramName(name)));
    return el('div', { class: 'field tr-param' }, control, hint, err);
  }
  if (spec.kind === 'choice') {
    if (grid) {
      control = el('fieldset', { class: 'field tr-param' }, el('legend', null, paramName(name)),
        el('div', { class: 'tr-checks' }, ...spec.choices.map((c, i) => el('label', { class: 'ds-check', for: `${id}-${i}` },
          el('input', { type: 'checkbox', id: `${id}-${i}`, value: c, checked: fm.st.sel[name].includes(c),
            onchange: (e) => { fm.st.sel[name] = spec.choices.filter((x) => (x === c ? e.target.checked : fm.st.sel[name].includes(x))); fm.onChange(); } }),
          el('span', null, choiceName(c))))), hint, err);
      return control;
    }
    const select = el('select', { id, class: 'tr-select', 'aria-describedby': describedby, onchange: (e) => { fm.st.sel[name] = [e.target.value]; fm.onChange(); } },
      ...spec.choices.map((c) => el('option', { value: c, selected: fm.st.sel[name][0] === c }, choiceName(c))));
    return el('div', { class: 'field tr-param' }, el('label', { for: id }, paramName(name)), select, hint, err);
  }
  const input = el('input', {
    id, type: grid ? 'text' : 'number', inputmode: spec.kind === 'int' ? 'numeric' : 'decimal', autocomplete: 'off', value: fieldText(fm.st.vals[name], grid),
    min: !grid && spec.min != null ? String(spec.min) : null, max: !grid && spec.max != null ? String(spec.max) : null, step: !grid ? (spec.kind === 'int' ? '1' : 'any') : null,
    placeholder: grid ? `${plain(spec.default)}${listSeparator()}…` : null, 'aria-describedby': describedby,
  });
  input.addEventListener('input', () => { fm.st.vals[name] = input.value; fm.onChange(); });
  const box = scale ? el('div', { class: 'tr-range' }, input, scale) : input;
  return el('div', { class: 'field tr-param' }, el('label', { for: id }, paramName(name)), box, hint, listHelp, err);
}

function loadPreset(fm, level) {
  fm.st.aug = {};
  fm.st.augBad.clear();
  for (const entry of fm.augKind().presets[level] || []) fm.st.aug[entry.name] = { ...entry.params };
}

/**
 * The techniques of the augmentation now chosen, with their settings.
 * @param {object} fm The state of the dialog.
 * @returns {{name: string, params: object}[]} One per technique, in the order of the catalogue.
 */
export function augEntries(fm) {
  return fm.augKind().techniques.filter((tq) => fm.st.aug[tq.name]).map((tq) => ({ name: tq.name, params: { ...fm.st.aug[tq.name] } }));
}

function dropStaleErrors(fm) {
  for (const key of [...fm.st.augBad]) if (!fm.st.aug[key.split('.')[0]]) fm.st.augBad.delete(key);
}

function toCustom(fm) {
  fm.st.sel.augmentation = ['custom'];
  fm.st.augLevel = 'custom';
  const select = /** @type {HTMLSelectElement|null} */ (document.getElementById('tr-p-augmentation'));
  if (select && select.tagName === 'SELECT') select.value = 'custom';
}

function toggleAug(fm, tq, on) {
  if (on) {
    fm.st.aug[tq.name] = Object.fromEntries(tq.params.map((p) => [p.name, p.default]));
    if (tq.needs_flip_pairs) fm.st.aug[tq.name].flip_pairs = (fm.projectPairs() || []).map((pair) => [...pair]);
    for (const other of tq.conflicts) delete fm.st.aug[other];
  } else {
    delete fm.st.aug[tq.name];
  }
  dropStaleErrors(fm);
  toCustom(fm);
  drawAug(fm);
  fm.onChange();
  const box = document.getElementById(`tr-aug-${tq.name}`);
  if (box) box.focus();   // the list was drawn again: keep the keyboard where it was
}

/* a number setting of a chosen technique; an invalid value blocks "Start" until fixed */
function augParam(fm, tq, spec) {
  const id = `tr-aug-${tq.name}-${spec.name}`;
  const key = `${tq.name}.${spec.name}`;
  fm.st.augRange[key] = `${num(spec.min)}–${num(spec.max)}`;
  const input = el('input', { id, type: 'number', inputmode: 'decimal', autocomplete: 'off', class: 'tr-aug-num', value: String(fm.st.aug[tq.name][spec.name]),
    min: String(spec.min), max: String(spec.max), step: spec.kind === 'int' ? '1' : 'any', title: tr(`tr.augph.${spec.name}`, spec.help), 'aria-invalid': fm.st.augBad.has(key) ? 'true' : null });
  input.addEventListener('input', () => {
    const n = Number(input.value);
    const ok = input.value.trim() !== '' && Number.isFinite(n) && n >= spec.min && n <= spec.max && (spec.kind !== 'int' || Number.isInteger(n));
    if (ok) { fm.st.aug[tq.name][spec.name] = n; fm.st.augBad.delete(key); input.removeAttribute('aria-invalid'); } else { fm.st.augBad.add(key); input.setAttribute('aria-invalid', 'true'); }
    toCustom(fm);
    fm.onChange();
  });
  return el('label', { for: id, class: 'tr-aug-set-item' }, el('span', null, tr(`tr.augp.${spec.name}`, spec.name)), input);
}
/* keypoints: the left/right pairs a horizontal flip swaps, written "0-1, 2-3" (points numbered from 0); they
   start as the project's pairs and can be changed for this training */

function augPairs(fm, tq) {
  const id = `tr-aug-${tq.name}-pairs`;
  const key = `${tq.name}.flip_pairs`;
  const input = el('input', { id, type: 'text', autocomplete: 'off', class: 'tr-aug-pairs', placeholder: '0-1, 2-3', 'aria-describedby': `${id}-hint`,
    value: (fm.st.aug[tq.name].flip_pairs || []).map((pair) => pair.join('-')).join(', '), 'aria-invalid': fm.st.augBad.has(key) ? 'true' : null });
  input.addEventListener('input', () => {
    const pairs = input.value.split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.split('-').map((x) => x.trim()));
    const flat = pairs.flat();
    const ok = pairs.every((pair) => pair.length === 2 && pair.every((x) => /^\d+$/.test(x)) && pair[0] !== pair[1]) && new Set(flat).size === flat.length;
    if (ok) { fm.st.aug[tq.name].flip_pairs = pairs.map((pair) => pair.map(Number)); fm.st.augBad.delete(key); input.removeAttribute('aria-invalid'); } else { fm.st.augBad.add(key); input.setAttribute('aria-invalid', 'true'); }
    toCustom(fm);
    fm.onChange();
  });
  return el('div', { class: 'tr-aug-set-item wide' }, el('label', { for: id }, t('tr.aug_pairs')), input, el('p', { class: 'hint', id: `${id}-hint` }, t(fm.projectPairs() === null ? 'tr.aug_pairs_help' : 'tr.aug_pairs_from_project')));
}

function augItem(fm, tq) {
  const on = !!fm.st.aug[tq.name];
  const id = `tr-aug-${tq.name}`;
  const settings = on ? tq.params.map((spec) => augParam(fm, tq, spec)) : [];
  if (on && tq.needs_flip_pairs) settings.push(augPairs(fm, tq));
  return el('div', { class: `tr-aug-item${on ? ' on' : ''}` },
    el('label', { for: id, class: 'ds-check' },
      el('input', { type: 'checkbox', id, checked: on, 'aria-describedby': `${id}-hint`, onchange: (e) => toggleAug(fm, tq, e.target.checked) }),
      el('span', null, tr(`tr.aug.${tq.name}`, tq.name))),
    el('p', { class: 'hint', id: `${id}-hint` }, tr(`tr.augh.${tq.name}`, tq.help)),
    /* said before the flip is turned on: without pairs it would not swap the left and right points (#315) */
    tq.needs_flip_pairs && fm.projectPairs() === null ? el('p', { class: 'hint tr-aug-warn', id: `${id}-nopairs` }, t('tr.aug_pairs_missing')) : null,
    settings.length ? el('div', { class: 'tr-aug-set' }, ...settings) : null);
}

function drawAug(fm) {
  const kind = fm.augKind();
  fm.augBox.hidden = !kind.techniques.length || fm.augLevels().length !== 1;
  if (fm.augBox.hidden) { fill(fm.augBox); return; }
  fill(fm.augBox, el('legend', null, t('tr.aug_title')),
    el('p', { class: 'hint' }, augEntries(fm).length ? t('tr.aug_help') : t('tr.aug_none')),
    el('div', { class: 'tr-aug-list' }, ...kind.techniques.map((...args) => augItem(fm, ...args))),
    drawPreview(fm, () => augEntries(fm)));
}

/* a preset level (re)fills the list for the model now shown; a custom list keeps what this model offers */
export function syncAug(fm) {
  const level = fm.augLevels().length === 1 ? fm.augLevels()[0] : null;
  if (level && level !== 'custom') loadPreset(fm, level);
  if (level === 'custom') {
    const offered = new Set(fm.augKind().techniques.map((tq) => tq.name));
    for (const name of Object.keys(fm.st.aug)) if (!offered.has(name)) delete fm.st.aug[name];
    dropStaleErrors(fm);
  }
  fm.st.augLevel = level;
  drawAug(fm);
}

function setDefault(fm, spec) {
  if (spec.kind === 'choice') fm.st.sel[spec.name] = [spec.default];
  else fm.st.vals[spec.name] = spec.kind === 'bool' ? !!spec.default : String(spec.default);
}

/* a valid value that is not the default of `spec`: the person chose it */
function edited(fm, spec) {
  const r = readParam(fm, spec);
  return !r.error && r.list.join() !== String([spec.default]);
}
/* Values for the model now shown, coming from `prev` (null on opening): a value the person chose is
   kept when the new model has the parameter and accepts it; the rest takes the new model's default.
   Returns the lines that say what changed. */

export function carryValues(fm, prev) {
  const m = fm.modelNow();
  /** @type {string[] & {resets?: number}} */
  const notes = [];
  notes.resets = 0;   // values the person chose that the new model does not take
  const kept = [];
  for (const spec of m.params) {
    if (spec.name === 'start') continue;
    const old = prev && prev.params.find((p) => p.name === spec.name);
    const name = paramName(spec.name);
    if (!old) {
      setDefault(fm, spec);
      if (prev) notes.push(t('tr.chg_new', { p: name }));
      continue;
    }
    if (edited(fm, old)) {
      const before = readParam(fm, old).list;
      if (spec.kind === 'choice') fm.st.sel[spec.name] = fm.st.sel[spec.name].filter((c) => spec.choices.includes(c));
      if (!readParam(fm, spec).error) { kept.push(name); continue; }
      setDefault(fm, spec);
      notes.resets += 1;
      notes.push(t('tr.chg_reset', { p: name, v: valueText(spec, spec.default), old: before.map((v) => valueText(spec, v)).join(listSeparator()) }));
      continue;
    }
    setDefault(fm, spec);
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
 * Draws the hyperparameter fields (the ones a model always has, and the rest under "more") and the line that says what differs from the defaults.
 * @param {object} fm The state of the dialog.
 * @returns {void}
 */
export function drawParams(fm) {
  const m = fm.modelNow();
  fm.active = m.params.filter((p) => p.name !== 'start' && (p.name !== 'backbone_lr_factor' || fm.st.start === 'finetune'));
  for (const k of Object.keys(fm.errEls)) delete fm.errEls[k];
  const common = fm.active.filter((p) => p.group !== 'model');
  const own = fm.active.filter((p) => p.group === 'model');
  fill(fm.paramsBox, ...common.flatMap((p) => (p.name === 'augmentation' ? [paramField(fm, p), fm.augBox] : [paramField(fm, p)])));
  fill(fm.moreInner, ...own.map((...args) => paramField(fm, ...args)));
  fm.moreBox.hidden = !own.length;
  syncAug(fm);
  fm.onChange();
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
