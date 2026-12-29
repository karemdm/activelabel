// @ts-check
/* The model of a new run in three fields (#632): family, then architecture (or generation), then its size or
 * variant. The catalog gives every model its `arch` and `variant`; the task comes from the project type, so
 * it is never a choice (it is said in the summary line). A family names the two fields in its own words:
 * Ultralytics "Generation" and "Size", torchvision and timm "Architecture" and "Variant", smp "Decoder" and
 * "Encoder", transformers "Model" and "Size". Short variant lists are a radio group (arrow keys move, a
 * 44 px target each); long ones a list. */
import { el, fill } from '../../shell/dom.js';
import { num, nf1, t, tr } from '../../shell/i18n.js';

/** Most options a radio group shows; a longer list (or a long name) is a select. */
const MAX_RADIOS = 8;
/** Longest variant name a radio group shows ("Ti/14 336" fits; longer names go in a select). */
const MAX_RADIO_TEXT = 9;

/**
 * The architectures of a family, in catalog order. `models` are the catalog's; returns their names.
 * @param {Record<string, any>[]} models The catalogue's models.
 * @param {string} family The family.
 * @returns {string[]} The names of the architectures.
 */
export const archsOf = (models, family) => [...new Set(models.filter((m) => m.family === family).map((m) => m.arch || m.label))];

/**
 * The models of one architecture of a family, in catalog order (smallest first in the catalog).
 * @param {Record<string, any>[]} models The catalogue's models.
 * @param {string} family The family.
 * @param {string} arch The architecture.
 * @returns {Record<string, any>[]} The models.
 */
export const variantsOf = (models, family, arch) => models.filter((m) => m.family === family && (m.arch || m.label) === arch);

/**
 * The name of a model inside its architecture: its variant, or nothing when the architecture has only it.
 * @param {Record<string, any>} m The catalog model.
 * @returns {string} The variant, or ''.
 */
const variantName = (m) => m.variant || '';

/**
 * Whether the variants of an architecture fit a radio group (few, with short names).
 * @param {Record<string, any>[]} list The models of one architecture.
 * @returns {boolean} Whether to show them as radios.
 */
export const asRadios = (list) => list.length > 1 && list.length <= MAX_RADIOS && list.every((m) => m.variant && m.variant.length <= MAX_RADIO_TEXT);

/** The sizes of Ultralytics and of the other families that name them so, smallest first. */
export const SIZES = ['n', 's', 'm', 'l', 'x'];

/**
 * Whether a list of variants goes from the smallest network to the largest (then "faster ... more accurate" is
 * true of it): at least three, named n/s/m/l/x in that order, or every one with a known size never smaller than
 * the one before.
 * @param {Record<string, any>[]} list The models of one architecture.
 * @returns {boolean} Whether the list is ordered by size.
 */
export const ordered = (list) => list.length >= 3 && (
  list.every((m, i) => i === 0 || SIZES.indexOf(m.variant) > SIZES.indexOf(list[i - 1].variant)) && SIZES.includes(list[0].variant)
  || list.every((m, i) => m.params_m != null && (i === 0 || m.params_m >= list[i - 1].params_m)));

/**
 * The model a family proposes first: its default architecture (`defaultArch`, from the catalog) or its first
 * one, in the size this computer suits (`size`, from /training/environment) when the architecture has it,
 * else its first variant. Returns the model, or null when the family has none.
 * @param {Record<string, any>[]} models The catalogue's models.
 * @param {string} family The family.
 * @param {Record<string, string>} [defaultArch] The default architecture of each family.
 * @param {string|number|null} [size] The size this computer suits.
 * @returns {Record<string, any>|null} The model, or null.
 */
export function defaultModel(models, family, defaultArch = {}, size = null) {
  const archs = archsOf(models, family);
  if (!archs.length) return null;
  const arch = archs.includes(defaultArch[family]) ? defaultArch[family] : archs[0];
  const list = variantsOf(models, family, arch);
  return list.find((m) => size && m.variant === size) || list[0];
}

/**
 * "25.9 M parameters Â· ~99 MB" (in the interface language), or '' when the catalog does not know the size.
 * @param {Record<string, any>} m The catalog model (`params_m`, `file_mb`).
 * @returns {string} The facts.
 */
export function sizeFacts(m) {
  if (m.params_m == null) return '';
  return t('tr.size_facts', { params: nf1.format(m.params_m), mb: num(Math.round(m.file_mb)) });
}

/**
 * The name of a catalog model on every screen, in one style whatever its family (#668): its architecture and
 * its variant with a space ("ResNet 18", "EfficientNet B5", "YOLO26 m"); the catalog label only when the model
 * has no architecture. torchvision and timm name the same networks differently ("ResNet-18", "ResNet 18").
 * @param {Record<string, any>} m The catalog model.
 * @returns {string} The name.
 */
export const modelName = (m) => (m.arch ? [m.arch, m.variant].filter(Boolean).join(' ') : m.label || m.id);

/** The name of a catalog model with its family, where runs and models of several families sit together: the
 *  family tells apart names alike, torchvision's and timm's ResNet 18 (#1766).
 *  @param {{arch?: string, variant?: string, label?: string, id: string, family?: string}} m The catalog model.
 *  @returns {string} "ResNet 18 (timm)"; the name alone for a model without a family. */
export const modelFullName = (m) => (m.family ? `${modelName(m)} (${tr(`tr.family.${m.family}`, m.family)})` : modelName(m));

/** Parameters (in millions) from which a model is "very large" for a computer without a GPU (#668): ViT-L, the
 *  largest RegNets and EfficientNets. */
const LARGE_ON_CPU_M = 100;

/**
 * Whether `m` is very large for training on the CPU.
 * @param {Record<string, any>} m The catalog model (`params_m`).
 * @returns {boolean} Whether it is.
 */
export const largeForCpu = (m) => m.params_m != null && m.params_m >= LARGE_ON_CPU_M;

/**
 * One line that names the chosen model: "Ultralytics YOLO26 m Â· Instance".
 * @param {Record<string, any>} m The catalog model.
 * @returns {string} The line.
 */
export function modelSummary(m) {
  const name = [tr(`tr.family.${m.family}`, m.family), m.arch || m.label, variantName(m)].filter(Boolean).join(' ');
  return `${name} · ${tr(`tr.kind.${m.task_kind}`, m.task_kind)}`;
}

/**
 * What one picker keeps.
 *
 * @typedef {object} PickerState
 * @property {any[]} models The catalogue's models for this project.
 * @property {string} family The family it starts with.
 * @property {string} model The model it starts with.
 * @property {string|null} recommended The id of the model the type recommends (its architecture is marked).
 * @property {(model: any, sizeOnly: boolean) => void} onChange Called when the person picks another model.
 * @property {{family: string, model: string, suggested: string|null}} st The family and model shown, and the size suggested.
 * @property {HTMLSelectElement} archSel The architecture list.
 * @property {HTMLElement} archLabel The label of the architecture list.
 * @property {HTMLElement} archField The architecture field.
 * @property {HTMLElement} variantBox Holds the variants.
 * @property {HTMLElement} facts The facts of the variant chosen.
 * @property {HTMLElement} variantField The variant field.
 * @property {HTMLElement} summary The line that names the chosen model.
 * @property {(() => any)|null} nowFn The model chosen (set once the picker exists).
 */

/**
 * The architecture and variant fields of the new-run dialog. `models` are the catalog's for this project,
 * `family` and `model` the starting choice; `onChange(model, sizeOnly)` is called when the person picks another
 * model (`sizeOnly` when only the variant changed, inside the same architecture). Returns
 * `{archField, variantField, summary, setFamily(family, model), setSuggested(size), get()}`.
 * @param {object} options What the picker starts from.
 * @param {any[]} options.models The catalogue's models for this project.
 * @param {string} options.family The family it starts with.
 * @param {string} options.model The id of the model it starts with.
 * @param {string|null} [options.recommended] The id of the model the project type recommends: its architecture is marked "Recommended" (#3554).
 * @param {(model: any, sizeOnly: boolean) => void} options.onChange Called when the person picks another model.
 * @returns {{archField: HTMLElement, variantField: HTMLElement, summary: HTMLElement, setFamily: (f: string, m: Record<string, any>) => void, setSuggested: (size: *, untouched?: boolean) => void, get: () => any}}
 *   The fields to put in the dialog and how to change or read the choice.
 */
export function modelPicker({ models, family, model, onChange, recommended = null }) {
  const archSel = el('select', { id: 'tr-arch', class: 'tr-select', 'aria-describedby': 'tr-model-summary' });
  const archLabel = el('label', { for: 'tr-arch' });
  /** @type {PickerState} */
  const picker = {
    models, family, model, onChange, recommended, st: { family, model, suggested: null }, archSel, archLabel,
    archField: el('div', { class: 'field' }, archLabel, archSel), variantBox: el('div'),
    facts: el('p', { class: 'hint tr-size-facts', id: 'tr-size-facts' }), variantField: el('fieldset', { class: 'field tr-variant' }),
    summary: el('p', { class: 'tr-model-summary', id: 'tr-model-summary' }), nowFn: null,
  };
  picker.nowFn = () => now(picker);
  archSel.addEventListener('change', () => archChosen(picker));
  drawArchs(picker);
  draw(picker);
  return {
    archField: picker.archField,
    variantField: picker.variantField,
    summary: picker.summary,
    /**
     * Shows another family, at `model` (its default).
     * @param {string} f The family.
     * @param {Record<string, any>} m The model to show.
     */
    setFamily(f, m) { picker.st.family = f; picker.st.model = m.id; drawArchs(picker); draw(picker); },
    /**
     * The size this computer suits (n, s or m); proposes it when the person has not changed the model yet.
     * @param {*} size The size suggested (n, s, m...), or null.
     * @param {boolean} [untouched] Whether the person has not changed the model yet.
     */
    setSuggested(size, untouched) {
      picker.st.suggested = size;
      const m = now(picker);
      const there = variantsOf(picker.models, picker.st.family, m.arch || m.label).find((v) => v.variant === size);
      if (untouched && there && there.id !== m.id) { picker.st.model = there.id; draw(picker); picker.onChange(there, true); return; }
      draw(picker);
    },
    get: picker.nowFn,
  };
}

/**
 * Another architecture was chosen: the variant of the same name when it has one (YOLO11 m -> YOLO26 m), else the size
 * this computer suits, else its first.
 *
 * @param {PickerState} picker The picker's state.
 */
function archChosen(picker) {
  const list = variantsOf(picker.models, picker.st.family, picker.archSel.value);
  const same = list.find((v) => v.variant && v.variant === now(picker).variant);
  pick(picker, (same || list.find((v) => v.variant === picker.st.suggested) || list[0]).id);
}

/**
 * The model chosen.
 *
 * @param {PickerState} picker The picker's state.
 * @returns {Record<string, any>|undefined} The model.
 */
function now(picker) {
  return picker.models.find((m) => m.id === picker.st.model);
}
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
  picker.onChange(m, (before.arch || before.label) === (m.arch || m.label));
}
/**
 * Lists the architectures of the family; a family with two kinds of model for this project (masks of instances and semantic masks) groups them by kind.
 *
 * @param {PickerState} picker The picker's state.
 */
function drawArchs(picker) {
  const mine = picker.models.filter((m) => m.family === picker.st.family);
  const kinds = [...new Set(mine.map((m) => m.task_kind))];
  const recommendedArch = (() => { const r = picker.recommended && picker.models.find((m) => m.id === picker.recommended); return r ? r.arch || r.label : null; })();
  const option = (a) => el('option', { value: a }, a === recommendedArch && picker.models.some((m) => m.id === picker.recommended && m.family === picker.st.family) ? `${a} · ${t('tr.recommended')}` : a);   // the model to start with (#3554)
  /* a family with two kinds of model for this project (masks of instances and semantic masks) groups by kind */
  fill(picker.archSel, ...(kinds.length > 1
    ? kinds.map((k) => el('optgroup', { label: tr(`tr.kind.${k}`, k) }, ...[...new Set(mine.filter((m) => m.task_kind === k).map((m) => m.arch || m.label))].map(option)))
    : archsOf(picker.models, picker.st.family).map(option)));
  picker.archLabel.textContent = tr(`tr.arch.${picker.st.family}`, t('tr.arch'));
}
/**
 * Draws the variants of the architecture as buttons, a list or one line, with the facts of the chosen one.
 *
 * @param {PickerState} picker The picker's state.
 */
function drawVariants(picker) {
  const m = now(picker);
  const list = variantsOf(picker.models, picker.st.family, m.arch || m.label);
  const legend = el('legend', null, tr(`tr.variant.${picker.st.family}`, t('tr.variant')));
  picker.variantField.hidden = !variantName(m);
  if (asRadios(list)) {
    const cols = list.length <= 5 ? list.length : Math.ceil(list.length / 2);   // a phone shows two rows of up to 4
    fill(picker.variantBox, el('div', { class: 'tr-sizes', role: 'radiogroup', 'aria-describedby': 'tr-size-facts', style: `--n: ${list.length}; --n-phone: ${cols}` },
      ...list.map((v) => {
        const input = el('input', { type: 'radio', name: 'tr-size', id: `tr-size-${v.id}`, value: v.id, class: 'sr-only', onchange: () => pick(picker, v.id) });
        input.checked = v.id === m.id;
        return el('label', { class: 'tr-size', for: input.id, title: [v.label, sizeFacts(v)].filter(Boolean).join(' · ') }, input, v.variant);
      })),
    ordered(list) ? el('p', { class: 'tr-size-scale' }, el('span', null, t('tr.size_faster')), el('span', null, t('tr.size_accurate'))) : null);
  } else if (list.length > 1) {
    const select = el('select', { id: 'tr-variant', class: 'tr-select', 'aria-describedby': 'tr-size-facts' }, ...list.map((v) => el('option', { value: v.id }, v.variant)));
    select.value = m.id;
    select.addEventListener('change', () => pick(picker, select.value));
    fill(picker.variantBox, select);
  } else {
    fill(picker.variantBox, el('p', { class: 'tr-variant-only' }, variantName(m)));   // the only one: said, not chosen
  }
  fill(picker.variantField, legend, picker.variantBox, picker.facts);
  fill(picker.facts, [sizeFacts(m), m.variant && m.variant === picker.st.suggested ? t('tr.size_suggested') : ''].filter(Boolean).join(' · '));
}
/**
 * Shows the model chosen in the lists and the summary line.
 *
 * @param {PickerState} picker The picker's state.
 */
function draw(picker) {
  const m = now(picker);
  picker.archSel.value = m.arch || m.label;
  drawVariants(picker);
  picker.summary.textContent = modelSummary(m);
  picker.summary.title = m.id;
  if (m.id === picker.recommended) picker.summary.append(' · ', el('span', { class: 'muted' }, t('tr.recommended_why')));   // why it is the one to start with (#3554)
}
