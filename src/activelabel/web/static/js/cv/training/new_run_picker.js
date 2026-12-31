// @ts-check
/* The Training step, the new run: the model chosen in numbered steps (#4098), as the Continuous Learning picker does.
 * 1. Family: the architectures of the family as cards (name, Recommended, the range of their parameters, the license
 *    of the code and of the weights, and how tried the networks are: #4099), and
 * 2. Size: the sizes of the architecture as cards (name, Recommended, parameters), with the summary line on top
 * ("Detection › torchvision › SSDlite › 320 MobileNetV3") whose parts take the focus to their step. The family
 * itself (torchvision, timm, Ultralytics...) is chosen above the cards (`new_run_model.js`); the task comes from the
 * project type, so it is never a choice. */
import { archsOf, modelSummary, variantsOf } from '../models/model_picker.js';
import { el, fill } from '../../shell/dom.js';
import { nf1, num, t, tn, tr } from '../../shell/i18n.js';

/**
 * What one picker keeps.
 *
 * @typedef {object} PickerState
 * @property {any[]} models The catalogue's models for this project.
 * @property {string|null} recommended The id of the model the type recommends (its cards are marked).
 * @property {(f: string) => boolean} locked Whether the cards of a family cannot be chosen yet (its license waits).
 * @property {(model: any, sizeOnly: boolean) => void} onChange Called when the person picks another model.
 * @property {{family: string, model: string, suggested: string|null}} st The family and model shown, and the size suggested.
 * @property {HTMLElement} archField The cards of the architectures (step 1).
 * @property {HTMLElement} variantField The cards of the sizes (step 2).
 * @property {HTMLElement} summary The line that names the chosen model.
 */

/**
 * "2.5 M parameters", or '' when the catalog does not know the size.
 *
 * @param {Record<string, any>} m The catalog model (`params_m`).
 * @returns {string} The text.
 */
export const paramsText = (m) => (m.params_m == null ? '' : t('tr.pick_params', { params: nf1.format(m.params_m) }));
/**
 * The size of a model's weights in MB (#4104), the secondary line of its size card.
 * @param {Record<string, any>} m The catalog model (`file_mb`).
 * @returns {string} For example "99 MB of weights"; '' when the catalog does not know it.
 */
export const weightsText = (m) => (m.file_mb == null ? '' : t('tr.pick_mb', { mb: num(Math.round(m.file_mb)) }));

/**
 * The range of the parameters of some models: "0.9 to 5.5 M parameters", one number when they are alike, '' when
 * none is known.
 *
 * @param {Record<string, any>[]} list The models.
 * @returns {string} The text.
 */
export function paramsRange(list) {
  const sizes = list.map((m) => m.params_m).filter((v) => v != null);
  if (!sizes.length) return '';
  const low = Math.min(...sizes);
  const high = Math.max(...sizes);
  return low === high ? t('tr.pick_params', { params: nf1.format(low) }) : t('tr.pick_params_range', { low: nf1.format(low), high: nf1.format(high) });
}

/**
 * Writes a license as the screen says it: "other" (the Hugging Face Hub's word) in the interface language.
 *
 * @param {string} name The license (`BSD-3-Clause`, `other`...).
 * @returns {string} The text.
 */
const licenceName = (name) => tr(`tr.licence_name.${name}`, name);

/**
 * The license of a model as the facts line of its card says it (#4099): the code's, then the weights' when they
 * differ, as the catalog states them (nothing is said for a license the catalog does not know).
 *
 * @param {Record<string, any>} m The catalog model (`licence.code`, `licence.weights`).
 * @returns {string[]} For example `['Apache-2.0', 'weights other']`.
 */
export function licenceParts(m) {
  const { code = null, weights = null } = m.licence || {};
  return [code ? licenceName(code) : '', weights && weights !== code ? t('tr.licence_weights', { licence: licenceName(weights) }) : ''].filter(Boolean);
}

/**
 * How tried some networks are, in words: Experimental when all are, Tested otherwise (#4099).
 *
 * @param {Record<string, any>[]} list The models.
 * @returns {string} The text.
 */
export const maturityText = (list) => (list.length && list.every((m) => m.experimental) ? t('tr.pick_experimental') : t('tr.maturity_tested'));

/**
 * The "Recommended" badge of a card.
 *
 * @returns {HTMLElement} The badge.
 */
const recommendedBadge = () => el('span', { class: 'badge tr-pick-badge' }, t('tr.recommended'));

/**
 * The model chosen.
 *
 * @param {PickerState} picker The picker's state.
 * @returns {Record<string, any>} The model.
 */
function now(picker) {
  return picker.models.find((m) => m.id === picker.st.model);
}

/**
 * The architecture of a model, as the catalog groups it.
 *
 * @param {Record<string, any>} m The catalog model.
 * @returns {string} The architecture.
 */
const archOf = (m) => m.arch || m.label;

/**
 * Chooses a model of the same family: draws the picker and tells `onChange` (`sizeOnly` when the architecture is the same).
 *
 * @param {PickerState} picker The picker's state.
 * @param {string} id The id of the model.
 */
function pick(picker, id) {
  const before = now(picker);
  picker.st.model = id;
  const m = now(picker);
  draw(picker);
  picker.onChange(m, archOf(before) === archOf(m));
}

/**
 * Another architecture was chosen: the variant of the same name when it has one (YOLO11 m -> YOLO26 m), else the size
 * suggested, else its first.
 *
 * @param {PickerState} picker The picker's state.
 * @param {string} arch The architecture.
 */
function archChosen(picker, arch) {
  const list = variantsOf(picker.models, picker.st.family, arch);
  const same = list.find((v) => v.variant && v.variant === now(picker).variant);
  pick(picker, (same || list.find((v) => v.variant === picker.st.suggested) || list[0]).id);
}

/**
 * One card of step 1: the architecture, Recommended when it holds the recommended model, and the range of its parameters.
 *
 * @param {PickerState} picker The picker's state.
 * @param {string} arch The architecture.
 * @param {number} index Its place (the id of its radio).
 * @param {boolean} kinds Whether the family has two kinds of model here (the card then names its kind).
 * @returns {HTMLElement} The card.
 */
function archCard(picker, arch, index, kinds) {
  const list = variantsOf(picker.models, picker.st.family, arch);
  const input = el('input', { type: 'radio', name: 'tr-arch', id: `tr-arch-${index}`, value: arch, disabled: picker.locked(picker.st.family),
    'aria-describedby': `tr-arch-${index}-meta`, onchange: () => archChosen(picker, arch) });
  input.checked = archOf(now(picker)) === arch;
  const meta = [paramsRange(list), list.length > 1 ? tn('tr.pick_sizes', list.length) : '', kinds ? tr(`tr.kind.${list[0].task_kind}`, list[0].task_kind) : '',
    ...licenceParts(list[0]), maturityText(list)].filter(Boolean).join(' · ');
  return el('label', { class: 'tr-pick', for: input.id }, input,
    el('span', { class: 'tr-pick-body' },
      el('span', { class: 'tr-pick-title' }, el('span', { class: 'tr-pick-name' }, arch), list.some((m) => m.id === picker.recommended) ? recommendedBadge() : null),
      meta ? el('span', { class: 'tr-pick-meta', id: `tr-arch-${index}-meta` }, meta) : null));
}

/**
 * Draws step 1: one card per architecture of the family, those of one kind together when the family has two kinds of model here.
 *
 * @param {PickerState} picker The picker's state.
 */
function drawArchs(picker) {
  const mine = picker.models.filter((m) => m.family === picker.st.family);
  const kinds = [...new Set(mine.map((m) => m.task_kind))];
  const archs = kinds.flatMap((k) => archsOf(mine.filter((m) => m.task_kind === k), picker.st.family));
  fill(picker.archField, ...[...new Set(archs)].map((a, i) => archCard(picker, a, i, kinds.length > 1)));
}

/**
 * One card of step 2: the size, Recommended (the type's model) or suggested (the size the computer suits), and its parameters.
 *
 * @param {PickerState} picker The picker's state.
 * @param {Record<string, any>} v The model of that size.
 * @param {string} chosen The id of the model chosen.
 * @returns {HTMLElement} The card.
 */
function sizeCard(picker, v, chosen) {
  const input = el('input', { type: 'radio', name: 'tr-size', id: `tr-size-${v.id}`, value: v.id, disabled: picker.locked(picker.st.family), onchange: () => pick(picker, v.id) });
  input.checked = v.id === chosen;
  const mark = v.id === picker.recommended ? recommendedBadge() : v.variant && v.variant === picker.st.suggested ? el('span', { class: 'badge' }, t('tr.size_suggested')) : null;
  const meta = paramsText(v);
  const weights = weightsText(v);
  return el('label', { class: 'tr-pick tr-pick-small', for: input.id, title: v.id }, input,
    el('span', { class: 'tr-pick-body' }, el('span', { class: 'tr-pick-title' }, el('span', { class: 'tr-pick-name' }, v.variant), mark),
      meta ? el('span', { class: 'tr-pick-meta' }, meta) : null,
      weights ? el('span', { class: 'tr-pick-meta tr-pick-mb' }, weights) : null));
}

/**
 * Draws step 2: the sizes of the architecture as cards with the hint above them; the only size is said, not offered.
 *
 * @param {PickerState} picker The picker's state.
 */
function drawVariants(picker) {
  const m = now(picker);
  const list = variantsOf(picker.models, picker.st.family, archOf(m));
  if (list.length > 1) {
    fill(picker.variantField, el('p', { class: 'hint tr-pick-hint' }, t('tr.size_hint')),
      el('div', { class: 'tr-pick-list', role: 'radiogroup', 'aria-labelledby': 'tr-step-size' }, ...list.map((v) => sizeCard(picker, v, m.id))));
  } else {
    fill(picker.variantField, el('p', { class: 'tr-variant-only' }, [t('tr.size_only', { name: m.variant || archOf(m) }), paramsText(m), weightsText(m)].filter(Boolean).join(' · ')));
  }
}

/**
 * Takes the focus to the checked card of a step, the way back to change that part of the choice.
 *
 * @param {HTMLElement} field The cards of the step.
 */
function focusStep(field) {
  /** @type {HTMLElement|null} */
  const target = field.querySelector('input:checked') || field.querySelector('input');
  if (target) { target.focus(); target.scrollIntoView({ block: 'nearest' }); }
}

/**
 * Draws the summary on top: the kind, then the family, the architecture and the size, each part a button to its step;
 * the recommended model says why it is the one to start with.
 *
 * @param {PickerState} picker The picker's state.
 */
function drawSummary(picker) {
  const m = now(picker);
  const crumb = (text, field) => el('button', { type: 'button', class: 'link-btn tr-crumb', onclick: () => focusStep(field) }, text);
  const parts = [el('span', null, tr(`tr.kind.${m.task_kind}`, m.task_kind)), crumb(tr(`tr.family.${m.family}`, m.family), picker.archField),
    crumb(archOf(m), picker.archField), m.variant ? crumb(m.variant, picker.variantField) : null].filter(Boolean);
  fill(picker.summary, ...parts.flatMap((p, i) => (i ? [el('span', { class: 'tr-crumb-sep', 'aria-hidden': 'true' }, '›'), p] : [p])));
  picker.summary.title = `${modelSummary(m)} (${m.id})`;
  if (m.id === picker.recommended) picker.summary.append(el('span', { class: 'muted tr-crumb-why' }, t('tr.recommended_why')));   // why it is the one to start with (#3554)
}

/**
 * Shows the model chosen in the cards and the summary line.
 *
 * @param {PickerState} picker The picker's state.
 */
function draw(picker) {
  drawArchs(picker);
  drawVariants(picker);
  drawSummary(picker);
}

/**
 * The cards of the architecture and of the size of a new run. `models` are the catalog's for this project, `family`
 * and `model` the starting choice; `onChange(model, sizeOnly)` is called when the person picks another model
 * (`sizeOnly` when only the size changed, inside the same architecture).
 *
 * @param {object} options What the picker starts from.
 * @param {any[]} options.models The catalogue's models for this project.
 * @param {string} options.family The family it starts with.
 * @param {string} options.model The id of the model it starts with.
 * @param {string|null} [options.recommended] The id of the model the project type recommends: its cards are marked "Recommended" (#3554).
 * @param {(f: string) => boolean} [options.locked] Whether the cards of a family cannot be chosen yet (its license waits).
 * @param {(model: any, sizeOnly: boolean) => void} options.onChange Called when the person picks another model.
 * @returns {{archField: HTMLElement, variantField: HTMLElement, summary: HTMLElement, setFamily: (f: string, m: Record<string, any>) => void, setSuggested: (size: *, untouched?: boolean) => void, get: () => any}}
 *   The cards of steps 1 and 2, the summary line, and how to change or read the choice.
 */
export function modelPicker({ models, family, model, onChange, recommended = null, locked = () => false }) {
  /** @type {PickerState} */
  const picker = {
    models, recommended, locked, onChange, st: { family, model, suggested: null },
    archField: el('div', { class: 'tr-pick-list tr-pick-archs', role: 'radiogroup', 'aria-labelledby': 'tr-step-family' }),
    variantField: el('div', { class: 'tr-pick-sizes' }),
    summary: el('p', { class: 'tr-model-summary', id: 'tr-model-summary' }),
  };
  draw(picker);
  return {
    archField: picker.archField,
    variantField: picker.variantField,
    summary: picker.summary,
    /**
     * Shows another family, at `model` (its default), or the same one again (its license was just accepted).
     * @param {string} f The family.
     * @param {Record<string, any>} m The model to show.
     */
    setFamily(f, m) { picker.st.family = f; picker.st.model = m.id; draw(picker); },
    /**
     * The size this computer suits (n, s or m); proposes it when the person has not changed the model yet.
     * @param {*} size The size suggested (n, s, m...), or null.
     * @param {boolean} [untouched] Whether the person has not changed the model yet.
     */
    setSuggested(size, untouched) {
      picker.st.suggested = size;
      const m = now(picker);
      const there = variantsOf(picker.models, picker.st.family, archOf(m)).find((v) => v.variant === size);
      if (untouched && there && there.id !== m.id) { picker.st.model = there.id; draw(picker); picker.onChange(there, true); return; }
      draw(picker);
    },
    get: () => now(picker),
  };
}
