// @ts-check
/* The parts of the review screen (#1422) that the labeling screen does not have: the review bar under the top bar
 * (model, class, threshold, and "accept all above"), the answers in the strip over the image (accept, choose another
 * class, reject, #4073), the list of predictions in the side panel (each with its score and its origin: model, network and dataset
 * version, #1674) and how a box looks on the canvas (a prediction dashed, and
 * dimmed under the threshold; an accepted label in a full line). Each part is built once and updated with its own
 * `set...` functions; pages/annotator_review.js wires them. */
import { el, fill, icon } from '../../shell/dom.js';
import { setUnavailable, whenOn } from '../../shell/unavailable.js';
import { num, scoreNum, t, tn } from '../../shell/i18n.js';
import { classPicker } from '../../shell/class_picker.js';
import { classColour } from '../common/class_colors.js';
import { createPanelTabs } from './panel_tabs.js';
import { trackMark } from './box_tracks.js';
import { ACCEPTED_BATCH } from './review_batch.js';
import { isAbove } from './review_queue.js';
import { cutoffText, parseCutoff, stepBelow } from './score_cutoff.js';

/**
 * A score as people read it: 0,80, and 0,502 when the third decimal tells two predictions apart.
 * @param {number|null|undefined} score The score from 0 to 1.
 * @returns {string} The text ("—" without a score).
 */
const scoreText = (/** @type {number|null|undefined} */ score) => (score == null ? '—' : scoreNum(Math.round(score * 1000) / 1000));

/** The lowest score of each level of a suggestion, as words beside its number (#4071): Likely, Uncertain, else Don't know. */
export const LEVEL_FROM = { likely: 0.7, uncertain: 0.4 };
/** The icon of each level, as in Continuous Learning. */
const LEVEL_ICONS = { likely: 'check', uncertain: 'warning', dont_know: 'help' };

/**
 * The level of a suggestion by its score.
 * @param {number|null|undefined} score The score from 0 to 1 (none: the model did not say how sure it was).
 * @returns {'likely'|'uncertain'|'dont_know'} The level.
 */
export function levelOf(score) {
  if (score != null && score >= LEVEL_FROM.likely) return 'likely';
  return score != null && score >= LEVEL_FROM.uncertain ? 'uncertain' : 'dont_know';
}

/**
 * The level and the score as one text, "Likely · 0.82", for the names screen readers say.
 * @param {number|null|undefined} score The score from 0 to 1.
 * @returns {string} The text.
 */
export const levelText = (score) => `${t(`review.level_${levelOf(score)}`)} · ${scoreText(score)}`;

/**
 * The level of a suggestion as its icon and word beside its score ("Likely · 0.82", #4071): the number stays, in the
 * decimals of the language and never in percent, and its tooltip says it is the model's score, not a probability.
 * @param {number|null|undefined} score The score from 0 to 1.
 * @returns {HTMLElement} The chip.
 */
export function levelChip(score) {
  const level = levelOf(score);
  return el('span', { class: `review-level is-${level}`, title: t('review.score_tip') },
    el('span', { class: 'review-level-icon', 'aria-hidden': 'true' }, icon(LEVEL_ICONS[level], 14)),
    el('span', { class: 'review-level-word' }, t(`review.level_${level}`)), ' · ', el('span', { class: 'review-level-score' }, scoreText(score)));
}

/**
 * Where the predictions of a model come from, as the screen says it (#1674): its name, network and dataset version.
 * @param {Record<string, {arch?: string, version?: number|null}>|undefined} origins What the queue said of each model.
 * @param {string|null|undefined} model The name of the model on the label (`m3`).
 * @returns {string} "m3 · YOLO26n · version 2", only the parts known; "" without a model.
 */
export function originText(origins, model) {
  if (!model) return '';
  const o = origins?.[model];
  if (!o) return model;
  const parts = [model, o.arch, o.version != null ? t('review.origin_version', { version: num(o.version) }) : ''];
  return parts.filter(Boolean).join(' · ');   // " · " parts: the language switch swaps the version word in place
}

/**
 * The origin under a suggestion: it wraps between its parts, never inside one ("version 1" stays on a line).
 * @param {string} text The origin, parts joined by " · ".
 * @returns {HTMLElement} The line, with the whole origin as its tooltip.
 */
function originLine(text) {
  return el('span', { class: 'review-row-origin muted', title: text }, ...originParts(text));
}

/** The parts of an origin, each kept on one line.
 *  @param {string} text The origin, parts joined by " · ".
 *  @returns {Array<string|HTMLElement>} The parts and their separators. */
const originParts = (text) => text.split(' · ').flatMap((part, i) => [i ? ' · ' : '', el('span', { class: 'review-origin-part' }, part)]).filter(Boolean);

/**
 * The one model of the suggestions that wait, when they all come from it: its origin is then said once over the list,
 * not on every row, where it took a second line at 1280 px.
 * @param {import('./review_queue.js').ReviewLabel[]} labels The labels of the image.
 * @returns {string|null} The name of the model, or null (none waits, one has no model, or two models).
 */
export function sharedModel(labels) {
  const models = new Set(labels.filter((lb) => lb.score != null || lb.model != null).map((lb) => lb.model ?? ''));
  const [only] = models;
  return models.size === 1 && only ? only : null;
}

/** The options of a select: an "all" option first, then one per name (`text` names each).
 *  @param {string} allText The text of the first option.
 *  @param {string[]} names The values.
 *  @param {(name: string) => string} text The text of each value.
 *  @returns {HTMLOptionElement[]} The options. */
const choiceOptions = (allText, names, text) => [el('option', { value: '' }, allText), ...names.map((n) => el('option', { value: n }, text(n)))];

/**
 * A select with an "all" option first; `text` names each option.
 * @param {string} label Its name for screen readers.
 * @param {string} allText The text of the first option.
 * @param {string[]} names The values.
 * @param {(value: string) => void} onchange Told the value chosen ('' for all).
 * @param {(name: string) => string} [text] The text of each value (the value itself by default).
 * @returns {HTMLSelectElement} The select.
 */
function choice(label, allText, names, onchange, text = (/** @type {string} */ n) => n) {
  const select = el('select', { class: 'review-select', 'aria-label': label, onchange: () => { onchange(select.value); select.blur(); } },
    ...choiceOptions(allText, names, text));
  return select;
}

/**
 * The review controls, laid out as in Continuous Learning (#1669): the filters (model, class, minimum confidence) sit
 * on the line of the status chips; the strip over the image says what waits on it ("This image: 3 suggestions to
 * review"), then the answers to it (`answers`, #4073), "hide under" and the batch buttons, named as acting on the whole
 * queue (Reject under, Accept above).
 * @param {{projectId: number|string, models: string[], origins?: Record<string, {arch?: string, version?: number|null, metric?: string|null, value?: number|null}>, classes: string[], threshold: number, hideLow?: boolean,
 *   onModel: (model: string) => void, onClass: (name: string) => void, onThreshold: (value: number) => void,
 *   onAcceptAll: () => void, onRejectBelow?: () => void, onHideLow?: (hide: boolean) => void, answers?: HTMLElement}} o
 *   The models (named by their origin) and classes to choose from, the threshold now, whether the predictions under it are hidden, what each
 *   control does and the answers to the suggestion on view (`decisionBar`), set beside its chip.
 * @returns {{element: HTMLElement, strip: HTMLElement, setBatch: (count: number|null) => void, setImage: (pending: number, top?: {label: string, score?: number|null}|null, hidden?: number) => void, setCounts: (above: number, below?: number) => void, setThreshold: (value: number) => void,
 *   setBusy: (kind: 'accept'|'reject') => void, setSuggested: (on: boolean) => void, setWarning: (text: string) => void, setModels: (names: string[], origins?: Record<string, {arch?: string, version?: number|null}>) => string,
 *   setLoaded: (loaded: number, total: number) => void}} The filters (`element`), the strip over the image and their
 *   updates (`setBatch`: in the queue of the labels accepted in a batch, how many wait on the image now, null back to the
 *   suggestions, #4174; `setImage`: the suggestions still waiting on the image now and, in classification, the one with the highest
 *   confidence, named with it so Accept or Reject needs no other tab, #3421, and how many of them are hidden under the threshold: when all are, it says so, #3696);
 *   (`setCounts`: predictions at or above the threshold and under it, for the texts and the buttons, which also ends `setBusy`: the batch button that was pressed says "Working…" while the server counts and writes; `setSuggested`: says
 *   the threshold is where the pre-annotation started (#3202), and once said keeps its room when turned off; `setWarning`: the warning about a poor model, '' for none;
 *   `setModels`: the models of a new queue and their origins, keeping the one chosen when it is still there and returning the choice now; `setLoaded`: images of the queue read of all, said until
 *   they are all read).
 */
export function reviewBar(o) {
  const slider = el('input', { type: 'range', class: 'review-slider', min: '0', max: '1', step: '0.01', value: String(stepBelow(o.threshold)), 'aria-label': t('review.threshold'),
    oninput: () => o.onThreshold(stepBelow(Number(slider.value))) });
  const value = cutoffField(() => now, o.onThreshold);
  slider.id = 'review-slider';
  const above = el('span', { class: 'review-above sr-only', 'aria-live': 'polite' });
  const suggested = el('span', { class: 'review-suggested muted', hidden: true }, t('review.threshold_suggested'));
  const all = el('button', { type: 'button', class: 'btn review-all', onclick: o.onAcceptAll });
  const below = el('button', { type: 'button', class: 'btn danger-outline review-below', onclick: () => o.onRejectBelow?.() });
  const hide = el('input', { type: 'checkbox', id: 'review-hide-low', checked: !!o.hideLow, onchange: () => o.onHideLow?.(hide.checked) });
  const loaded = el('span', { class: 'review-loaded muted', role: 'status', hidden: true });
  const warningText = el('span');
  const warning = el('span', { class: 'review-warning', role: 'status', hidden: true }, icon('warning', 14), warningText);   // a model with a poor or missing validation result (#2489), as a warning banner
  let origins = o.origins;
  const modelText = (/** @type {string} */ m) => originText(origins, m);
  const models = choice(t('review.model'), t('review.model_all'), o.models, o.onModel, modelText);
  models.hidden = o.models.length < 2;   // one model: "All models" and its one name are the same choice
  let now = o.threshold;
  /* the two batch buttons stay side by side; the warning takes the room left before them, so the bar wraps once at most on a wide screen */
  const element = el('div', { class: 'review-bar', role: 'group', 'aria-label': t('review.bar') },
    models,
    classPicker({ id: 'review-class', projectId: o.projectId, label: t('review.class'), allText: t('review.class_all'), classes: () => o.classes, onPick: (name) => o.onClass(name || '') }).node,
    el('label', { class: 'review-threshold', for: 'review-slider', title: t('review.threshold_help') }, t('review.threshold'), slider, value), suggested, above, loaded, warning);
  const waiting = el('strong', { class: 'review-waiting' });
  /* the count is of this image, the batch buttons of the whole queue: each side says its scope */
  const hideLabel = el('label', { class: 'review-hide', for: 'review-hide-low', title: t('review.hide_low_title') }, hide, t('review.hide_low'));
  const actions = el('span', { class: 'review-actions', role: 'group', 'aria-label': t('review.scope_queue') }, el('span', { class: 'review-scope' }, t('review.scope_queue')), below, all);
  const strip = el('div', { class: 'annot-state review-strip' }, el('span', { class: 'review-scope' }, t('review.scope_image')), waiting, o.answers ?? null, hideLabel, actions);
  const setThreshold = (/** @type {number} */ next) => {
    now = next;
    slider.value = String(stepBelow(next));   // the step at or below a typed score (#4283)
    if (document.activeElement !== value) value.value = cutoffText(next);
  };
  setThreshold(o.threshold);
  return {
    element,
    strip,
    setBatch(count) {
      const on = count !== null;
      element.hidden = on;   // the model, class and threshold choose suggestions: none in this queue
      actions.hidden = on;
      hideLabel.hidden = on;
      if (!on) return;
      strip.dataset.state = count ? 'review' : 'done';
      waiting.textContent = count ? tn('review.batch_waiting', count) : t('review.batch_clear');
    },
    setImage(pending, top = null, hidden = 0) {
      strip.dataset.state = pending ? 'review' : 'done';
      const unseen = hidden >= pending ? tn('review.hidden_low', hidden) : '';   // every one waiting is hidden: the image shows none (#3696)
      if (pending && top) fill(waiting, t('review.suggested_class', { name: top.label }), ' ', levelChip(top.score));   // "Suggestion: tulip Likely · 0.82" (#4071)
      else waiting.textContent = pending ? (unseen || tn('annotator.state_review', pending)) : t('review.image_clear');
    },
    setThreshold,
    /* once said, the note keeps its room when the person moves the threshold: the bar does not wrap again under the pointer */
    setSuggested(on) { if (on) suggested.hidden = false; suggested.style.visibility = on ? '' : 'hidden'; },
    setWarning(text) { warningText.textContent = text; warning.hidden = !text; },
    setModels(names, known) {
      origins = known;
      const keep = names.includes(models.value) ? models.value : '';
      fill(models, ...choiceOptions(t('review.model_all'), names, modelText));
      models.value = keep;
      models.hidden = names.length < 2;
      return keep;
    },
    /* the server counts and then writes: the button that asked says it is working and both stay off, until the counts are set again (#3174) */
    setBusy(kind) {
      const busy = kind === 'accept' ? all : below;
      busy.textContent = t('common.working');
      busy.setAttribute('aria-busy', 'true');
      all.disabled = true;
      below.disabled = true;
    },
    setCounts(count, under = 0) {
      all.removeAttribute('aria-busy');
      below.removeAttribute('aria-busy');
      above.textContent = tn('review.above', count);
      all.textContent = t('review.accept_all', { score: cutoffText(now), n: num(count) });   // the very cutoff sent (#4283)
      all.disabled = count === 0;
      below.textContent = t('review.reject_below', { score: cutoffText(now), n: num(under) });
      below.disabled = under === 0;
    },
    setLoaded(n, total) {
      loaded.hidden = n >= total;
      loaded.textContent = n >= total ? '' : t('review.loaded', { n: num(n), total: num(total) });
    },
  };
}

/**
 * The field of the minimum confidence, as in Continuous Learning (#4283): the person can type a score, between two
 * steps of the slider too, with a comma or a point; Enter or leaving the field takes it, Escape puts the one in use
 * back, and a text that is not a score puts it back too. The keys of the screen never act from the field.
 * @param {() => number} current The threshold in use.
 * @param {(value: number) => void} take What takes a typed score (up to four decimals, cut).
 * @returns {HTMLInputElement} The field.
 */
function cutoffField(current, take) {
  const field = /** @type {HTMLInputElement} */ (el('input', { type: 'text', inputmode: 'decimal', class: 'input review-value', autocomplete: 'off', spellcheck: 'false',
    'aria-label': t('review.threshold'), title: t('review.threshold_type', { example: cutoffText(0.25) }) }));
  const typed = () => {
    const value = parseCutoff(field.value);
    if (value !== null && value !== current()) take(value);
    field.value = cutoffText(current());
  };
  field.addEventListener('change', typed);
  field.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Enter') { event.preventDefault(); typed(); }
    else if (event.key === 'Escape') field.value = cutoffText(current());
  });
  return field;
}

/**
 * The answers to the suggestion on view, as in Continuous Learning (#4073): Accept (Enter or A), Choose another class
 * (a digit or the picker) and Reject (X), in the strip over the image beside the chip of the suggestion. A classification
 * suggestion of the level Don't know offers only Choose a class: it has no class to accept or reject.
 * @param {{onReject: () => void, onChange: () => void, onAccept: () => void}} o What the buttons do (Segment by click is a
 *   tool of the column, S, not a button here: one control per action).
 * @returns {{element: HTMLElement, setEnabled: (on: boolean, why?: string) => void, setGuessed: (guessed: boolean) => void, setConfirm: (on: boolean) => void}} The
 *   group and its updates (`setEnabled`: off when the image has nothing waiting in view, `why` being the hint of the
 *   disabled buttons, #3717; `setGuessed`: false for a Don't know, which leaves only Choose a class; `setConfirm`: on in
 *   the queue of the labels accepted in a batch, which leaves only Confirm, #4174).
 */
export function decisionBar(o) {
  // the button keeps the focus after a click (it went to the page): Enter on it presses it, not the shortcut too (#1807)
  const button = (/** @type {string} */ cls, /** @type {string} */ text, /** @type {string} */ hint, /** @type {() => void} */ onclick) =>
    el('button', { type: 'button', class: cls, title: t(hint), onclick: whenOn(onclick) }, t(text));
  const accept = button('btn primary review-accept', 'review.accept', 'review.accept_hint', o.onAccept);
  const change = button('btn review-change', 'review.change', 'review.change_hint', o.onChange);
  const reject = button('btn review-reject', 'review.reject', 'review.reject_hint', o.onReject);
  const buttons = [accept, change, reject];
  return {
    element: el('span', { class: 'review-decide', role: 'group', 'aria-label': t('review.decide') }, ...buttons),
    setEnabled(on, why = '') { for (const b of buttons) setUnavailable(b, !on, why); },
    setGuessed(guessed) {
      accept.hidden = !guessed;
      reject.hidden = !guessed;
      change.textContent = t(guessed ? 'review.change' : 'review.pick_class');
      const hint = t(guessed ? 'review.change_hint' : 'review.dont_know_keys');
      change.dataset.baseTitle = hint;   // the title setEnabled gives back once the buttons are on again
      change.title = hint;
    },
    setConfirm(on) {
      accept.textContent = t(on ? 'review.confirm_label' : 'review.accept');
      const hint = t(on ? 'review.confirm_label_hint' : 'review.accept_hint');
      accept.dataset.baseTitle = hint;
      accept.title = hint;
      change.hidden = on;   // a label accepted in a batch is moved or given another class in place: one control per action
      reject.hidden = on;
    },
  };
}

/**
 * The panel of the screen, with the tabs of the annotate screen as in Continuous Learning (#1669): Classes (the
 * picker: a class picked gives it to the suggestion, as Change class), Shapes (the suggestions of the image, with
 * their count; named Suggestions in a classification project, whose suggestions are classes, not shapes) and Info.
 * Change class (C) opens the Classes tab.
 * @param {{picker: HTMLElement, onSelect: (place: number|null) => void, onAccept: (place: number) => void,
 *   onReject: (place: number) => void, classification?: boolean, boxes?: boolean}} o The picker element, what a row and its buttons do
 *   (a place is the place of the label in the image), whether the project gives one class per image and whether its
 *   shapes are boxes (the tab is then named Boxes, as on the annotate screen, #4085).
 * @returns {{element: HTMLElement, render: (labels: import('./review_queue.js').ReviewLabel[], classes: string[],
 *   threshold: number, selected: number|null, colors?: Record<string, string>, origins?: Record<string, {arch?: string, version?: number|null}>) => void, clear: () => void, setChanging: (on: boolean) => void,
 *   setInfo: (rows: Array<[string, string]>) => void}} The panel and its updates (`clear` shows "Loading…" until the next `render`).
 */
/**
 * The button of the list that has the focus, by its row and its kind, to give the focus back after the list is redrawn.
 * @param {HTMLElement} list The list.
 * @returns {{place: number, kind: string}|null} Its row and class, or null when the focus is elsewhere.
 */
function heldIn(list) {
  const active = list.ownerDocument.activeElement;
  if (!(active instanceof HTMLElement) || !list.contains(active)) return null;
  const kind = ['review-row-accept', 'review-row-reject', 'review-row-main'].find((k) => active.classList.contains(k));
  return kind ? { place: Number(active.closest('li')?.dataset.place), kind } : null;
}

export function predictionsPanel(o) {
  const list = el('ul', { class: 'review-list' });
  const empty = el('p', { class: 'muted review-empty', hidden: true }, t('review.none'));
  const source = el('p', { class: 'muted review-source', hidden: true });
  const loading = el('p', { class: 'muted review-loading', role: 'status', hidden: true }, t('common.loading'));
  const hiddenLow = el('p', { class: 'muted review-hidden-note', hidden: true });   // shown only while the weak ones are hidden (#3339)
  const info = el('dl', { class: 'annot-info' });
  const picker = el('div', { class: 'review-picker' }, el('p', { class: 'review-picker-title' }, t('review.change_title')), o.picker);
  const classes = el('div', { class: 'annot-tabpanel' }, picker);
  const shapes = el('div', { class: 'annot-tabpanel review-shapes' }, el('h2', { class: 'sr-only' }, t('review.predictions')), loading, source, list, hiddenLow, empty);
  /** @type {number|null} */
  let refocus = null;   // the row whose ✓ or ✕ was clicked: the render that follows puts the focus on the next one that waits
  const facts = el('div', { class: 'annot-tabpanel' }, info);
  let count = 0;
  const tabs = createPanelTabs({ start: 'shapes', tabs: [
    { id: 'classes', text: 'annotator.tab_classes', panel: classes },
    { id: 'shapes', text: o.classification ? 'review.predictions' : o.boxes ? 'annotator.tab_boxes' : 'annotator.tab_shapes', panel: shapes, count: () => count },
    { id: 'info', text: 'annotator.tab_info', panel: facts },
  ] });
  const element = el('aside', { class: 'annot-panel review-panel', 'aria-label': t('review.panel') }, tabs.element, classes, shapes, facts);
  return {
    element,
    render(labels, classes, threshold, selected, colors = {}, origins = {}) {
      count = o.classification ? labels.filter((lb) => lb.score != null || lb.model != null).length : labels.length;   // classification: only the suggestions that wait, not the class just confirmed (#3575)
      tabs.refresh();
      empty.hidden = labels.length > 0;
      loading.hidden = true;
      const shared = sharedModel(labels);
      const origin = shared ? originText(origins, shared) : '';
      source.hidden = !origin;
      fill(source, ...(origin ? [t('review.origin_all'), ' ', el('span', { title: origin }, ...originParts(origin))] : []));
      const lows = labels.filter((lb) => (lb.score != null || lb.model != null) && !isAbove({ score: lb.score ?? null }, threshold)).length;
      hiddenLow.hidden = lows === 0;
      hiddenLow.textContent = lows ? tn('review.hidden_low', lows) : '';
      const held = heldIn(list);
      fill(list, ...labels.map((lb, i) => {
        const waiting = lb.score != null || lb.model != null;
        const { color } = classColour({ classes, class_colors: colors }, lb.label, true);
        const low = waiting && !isAbove({ score: lb.score ?? null }, threshold);
        const named = { label: lb.label, score: levelText(lb.score), n: num(i + 1), total: num(labels.length) };   // what a screen reader says about the button
        return el('li', { 'data-place': String(i), class: `review-row${i === selected ? ' is-selected' : ''}${low ? ' is-low' : ''}${waiting ? '' : ' is-accepted'}` },
          el('button', { type: 'button', class: 'review-row-main', 'aria-pressed': String(i === selected), onclick: () => o.onSelect(i === selected ? null : i) },
            el('span', { class: 'picker-chip', style: `--c: ${color}`, 'aria-hidden': 'true' }), el('span', { class: 'review-row-name' }, lb.label, trackMark(lb) ? el('span', { class: 'review-row-track muted' }, ` · ${trackMark(lb)}`) : null),   // the track, as the name on the image says it (#4499)
            waiting ? levelChip(lb.score) : el('span', { class: 'review-row-score' }, t(lb.source === ACCEPTED_BATCH ? 'review.batch_tag' : 'review.accepted')),
            waiting && lb.model && !shared ? originLine(originText(origins, lb.model)) : null),
          waiting ? el('span', { class: 'review-row-act' },
            el('button', { type: 'button', class: 'icon-btn small review-row-reject', 'aria-label': t('review.reject_row', named), title: t('review.reject'), onclick: () => { refocus = i; o.onReject(i); } }, '✕'),
            el('button', { type: 'button', class: 'icon-btn small review-row-accept', 'aria-label': t('review.accept_row', named), title: t('review.accept'), onclick: () => { refocus = i; o.onAccept(i); } }, '✓')) : null);
      }));
      // a click on ✓ or ✕, or a save, redraws the list and the focused button goes away: the focus goes to the same
      // button of the row, else to the next suggestion that waits, never to the page
      const at = refocus ?? held?.place;
      if (at != null && !list.contains(document.activeElement)) {
        const same = refocus === null && held ? list.querySelector(`li[data-place="${held.place}"] .${held.kind}`) : null;
        const accepts = [...list.querySelectorAll('.review-row-accept')];
        const next = same ?? accepts.find((b) => Number(b.closest('li')?.dataset.place) >= at) ?? accepts[0];
        if (next) { /** @type {HTMLElement} */ (next).focus({ preventScroll: true }); refocus = null; }
        else if (refocus !== null) refocus = 0;   // nothing waits here any more: the first suggestion of the next image gets it
      }
    },
    /** Empties the list while the labels of another image are read: "Loading…", not "none" (they are not known yet). */
    clear() { empty.hidden = true; source.hidden = true; hiddenLow.hidden = true; loading.hidden = false; fill(list); },
    setChanging(on) { picker.classList.toggle('is-changing', on); if (on) tabs.select('classes'); },
    setInfo(rows) { fill(info, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])); },
  };
}

/**
 * How a label looks on the canvas of the review (the shape editor draws it, cv/annotator/shapes/shape_editor.js): a prediction
 * shows its class and score and is dimmed under the threshold; a label a person confirmed shows its class, and one accepted
 * in a batch and not checked yet says so (#4174).
 * @param {import('./review_queue.js').ReviewLabel} label The label.
 * @param {number} threshold The lowest score that is not dimmed.
 * @returns {{tag: string, dim: boolean}} Its tag and whether it is dimmed.
 */
export function reviewLook(label, threshold) {
  if (label.source === ACCEPTED_BATCH) return { tag: `${label.label} · ${t('review.batch_tag')}`, dim: false };
  const waiting = label.score != null || label.model != null;
  return { tag: waiting ? `${label.label} ${scoreText(label.score)}` : label.label, dim: waiting && !isAbove({ score: label.score ?? null }, threshold) };
}
