// @ts-check
/* The parts of the full-screen annotator screen (#1419): the top bar (back, project, queue, progress, save state,
 * queue and help buttons), the queue list, the floating bar over the canvas, the side panel (Classes and Info), the
 * conflict notice and the bottom bar of a phone. Each part is built once and updated with its own `set...`
 * functions; the page (pages/annotator.js) wires them. */
import { menuButton } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { num, t, tn } from '../../shell/i18n.js';
import { languageSwitch } from '../../shell/language.js';
import { oneKeySwitch } from '../../shell/hotkeys_switch.js';
import { progressBar } from '../../shell/widgets.js';
import { FILTERS, isLabelled } from './annotator_queue.js';
import { scopeControl } from './annotator_scope.js';

/** A button with an icon or a text, and its name as aria-label and title. */
const tool = (cls, label, onclick, content) => el('button', { type: 'button', class: cls, 'aria-label': label, title: label, onclick }, content);

/**
 * The text of a save state.
 * @param {import('./annotator_session.js').SaveState} state The state.
 * @returns {string} "Saved", "Saving…", "Not saved"… ('' before the first save).
 */
export function saveText(state) {
  return state === 'idle' ? '' : t(`annotator.save_${state}`);
}

/**
 * The "⋯" control of the top bar: nothing without items, the one action itself when there is only one (a menu of one
 * item is a click more for the same thing), a menu otherwise.
 * @param {(() => {label: string, reason?: string, disabled?: boolean, onclick: () => void}[])|undefined} menu The items, read when it opens.
 * @returns {HTMLElement|null} The control, or null when there is nothing to offer.
 */
function moreControl(menu) {
  const items = menu?.() ?? [];
  if (items.length === 0) return null;
  if (items.length > 1) return menuButton('more', t('annotator.more'), menu, 'annot-more');
  const [only] = items;
  return el('button', { type: 'button', class: 'btn small annot-more', disabled: Boolean(only.disabled), title: only.reason || null, onclick: () => only.onclick() }, only.label);
}

/**
 * The top bar.
 * @param {{back: string, compare: string, project: string, projectId: number,
 *   scope: {task: number|null, job: number|null, round?: number|null}, scopeName: (scope: {task: number|null, job: number|null, round?: number|null}) => string,
 *   onScope: (scope: {task: number|null, job: number|null, round?: number|null}) => void, onQueue: () => void, onHelp: () => void,
 *   onRetry: () => void, progress?: string, done?: string, mode?: 'label'|'review', pending?: number,
 *   modeHref?: (review: boolean) => string, menu?: () => {label: string, reason?: string, disabled?: boolean, onclick: () => void}[]}} o Where back goes, where "Compare with CVAT" goes, the project name and id (the task
 *   and job pickers of the queue read its tasks a page at a time, #1701), the queue now, its name and what the selector and the buttons do (`progress` and `done`: the keys of the texts
 *   of the progress bar and of the count, the labelling ones by default; `mode`, `pending` and `modeHref`: the screen
 *   now, the images waiting for review and the address of each mode, for the control "Label | Review (N)"; `menu`: the
 *   items of the "⋯" menu, read when it opens (no menu when none is given or it gives none)).
 * @returns {{element: HTMLElement, setProgress: (at: number, total: number, done: number) => void,
 *   setSave: (state: import('./annotator_session.js').SaveState) => void, setQueueOpen: (open: boolean) => void,
 *   setUnsent: (count: number|null) => void, setScope: (scope: {task: number|null, job: number|null, round?: number|null}) => void,
 *   setPending: (count: number) => void}} The bar and its updates (`setUnsent`: images changed here and not sent
 *   to CVAT; null when the project is not linked).
 */
export function topBar(o) {
  const scope = scopeControl({ projectId: o.projectId, scope: o.scope, scopeName: o.scopeName, onScope: o.onScope });
  const position = el('span', { class: 'annot-position' });
  const bar = el('span', { class: 'annot-bar' });
  const done = el('span', { class: 'annot-done muted' });
  /* the visible state is not a live region: "Saving…" and "Saved" on every image tire a long session; only a failure is said (#2061) */
  const save = el('span', { class: 'annot-save' });
  const saveAlert = el('span', { class: 'sr-only', role: 'alert' });
  const unsent = el('a', { class: 'annot-unsent', href: o.compare, hidden: true, title: t('annotator.unsent_compare') });
  const retry = el('button', { type: 'button', class: 'btn small annot-retry', hidden: true, onclick: o.onRetry }, t('annotator.retry'));
  const queue = el('button', { type: 'button', class: 'btn small annot-queue-btn', 'aria-pressed': 'true', 'aria-controls': 'annot-queue', onclick: o.onQueue }, t('annotator.queue'));
  const mode = el('nav', { class: 'annot-mode', 'aria-label': t('annotator.mode') });
  const drawMode = (/** @type {number} */ pending) => {
    const review = o.mode === 'review';
    const part = (/** @type {boolean} */ isReview, /** @type {string} */ text) => {
      const on = isReview === review;
      const off = isReview && !on && !pending; // nothing to review: not a link
      return on || off
        ? el('span', { class: `annot-mode-opt${on ? ' is-on' : ''}`, 'aria-current': on ? 'page' : null, 'aria-disabled': off ? 'true' : null }, text)
        : el('a', { class: 'annot-mode-opt', href: o.modeHref?.(isReview) ?? '#' }, text);
    };
    fill(mode, part(false, t('annotator.mode_label')), part(true, t('annotator.mode_review', { n: num(pending) })));
  };
  drawMode(o.pending ?? 0);
  mode.hidden = !o.modeHref;
  const element = el('header', { class: 'annot-top' },
    el('h1', { class: 'sr-only' }, t('annotator.title'), ': ', el('span', { translate: 'no' }, o.project)),   // the screen has no visible title; one heading names it (#2064)
    el('a', { class: 'annot-back', href: o.back }, el('span', { 'aria-hidden': 'true' }, '← '), t('annotator.back')),
    el('span', { class: 'annot-crumb' }, el('span', { class: 'annot-project', translate: 'no' }, o.project), el('span', { 'aria-hidden': 'true' }, ' › '), scope.node),
    mode,
    el('div', { class: 'annot-progress' }, position, bar, done),
    el('div', { class: 'annot-top-end' }, save, saveAlert, unsent, retry, queue, languageSwitch(), tool('icon-btn small annot-help-btn', t('annotator.help'), o.onHelp, '?'), moreControl(o.menu)));
  let pendingNow = o.pending ?? 0;
  return {
    element,
    setScope: (/** @type {{task: number|null, job: number|null, round?: number|null}} */ now) => { scope.setScope(now); drawMode(pendingNow); },
    setPending(count) { pendingNow = count; drawMode(count); },
    setProgress(at, total, count) {
      drawMode(pendingNow); // the address carries the image now
      position.textContent = total ? `${num(at + 1)} / ${num(total)}` : '';
      fill(bar, progressBar(count, total, t(o.progress ?? 'annotator.progress')));
      done.textContent = tn(o.done ?? 'annotator.done', count);
    },
    setSave(state) {
      save.textContent = saveText(state);
      save.className = `annot-save is-${state}`;
      saveAlert.textContent = state === 'failed' || state === 'conflict' ? saveText(state) : '';
      retry.hidden = state !== 'failed';
    },
    setUnsent(count) {
      unsent.hidden = !count;
      unsent.textContent = count ? tn('annotator.unsent', count) : '';
    },
    setQueueOpen(open) { queue.setAttribute('aria-pressed', String(open)); },
  };
}

/**
 * The queue list with its filter.
 * @param {{thumb: (id: string) => string, onPick: (at: number) => void, onFilter: (filter: string) => void,
 *   filters?: string[], filterText?: (filter: string) => string, isDone?: (item: any) => boolean}} o The thumbnail address of an image, and what
 *   a row and the filter do (`filters` and `filterText`: the filters of the menu and their texts,
 *   `isDone`: which images get the done dot; the labelling ones by default).
 * @returns {{element: HTMLElement, render: (items: import('./annotator_queue.js').QueueItem[], rows: number[], at: number,
 *   failed: Set<string>) => void}} The list and its redraw (`rows`: the places the filter keeps).
 */
export function queueList(o) {
  const select = el('select', { class: 'annot-filter', 'aria-label': t('annotator.filter'), onchange: () => { o.onFilter(select.value); select.blur(); } },
    ...(o.filters ?? FILTERS).map((f) => el('option', { value: f }, (o.filterText ?? ((x) => t(`annotator.filter_${x}`)))(f))));
  const list = el('ol', { class: 'annot-rows' });
  const element = el('aside', { class: 'annot-queue', id: 'annot-queue', 'aria-label': t('annotator.queue') }, select, list);
  return {
    element,
    render(items, rows, at, failed) {
      fill(list, ...rows.map((i) => {
        const item = items[i];
        const dot = failed.has(item.id) ? 'is-failed' : (o.isDone ?? isLabelled)(item) ? 'is-done' : '';
        return el('li', {}, el('button', {
          type: 'button', class: `annot-row${i === at ? ' is-current' : ''}`, 'aria-current': i === at ? 'true' : null, title: item.name, onclick: () => o.onPick(i),
        },
        el('img', { src: o.thumb(item.id), alt: '', loading: 'lazy', width: '56', height: '42' }),
        el('span', { class: 'annot-row-n' }, num(i + 1)),
        el('span', { class: `annot-dot ${dot}`, 'aria-label': t(dot === 'is-failed' ? 'annotator.row_failed' : dot ? 'annotator.row_done' : 'annotator.row_todo') })));
      }));
      list.querySelector('.is-current')?.scrollIntoView?.({ block: 'nearest' });
    },
  };
}

/**
 * The floating bar over the canvas: first, previous, position, next, last; zoom out, zoom, zoom in, fit; undo and redo.
 * @param {{go: (where: 'first'|'prev'|'next'|'last') => void, zoom: (direction: number) => void, fit: () => void,
 *   undo: () => void, redo: () => void}} o What the buttons do.
 * @returns {{element: HTMLElement, setPosition: (at: number, total: number) => void, setZoom: (zoom: number) => void,
 *   setUndo: (canUndo: boolean, canRedo: boolean) => void}} The bar and its updates.
 */
export function floatBar(o) {
  const position = el('span', { class: 'annot-float-pos' });
  const zoom = el('span', { class: 'annot-float-zoom' });
  const undo = tool('btn small annot-undo', t('annotator.undo'), o.undo, t('annotator.undo'));
  const redo = tool('btn small annot-redo', t('annotator.redo'), o.redo, t('annotator.redo'));
  undo.disabled = true;   // nothing to undo or redo before the first change
  redo.disabled = true;
  const element = el('div', { class: 'annot-float', role: 'toolbar', 'aria-label': t('annotator.toolbar') },
    tool('icon-btn small', t('annotator.first'), () => o.go('first'), '|‹'),
    tool('icon-btn small', t('annotator.prev'), () => o.go('prev'), '‹'),
    position,
    tool('icon-btn small', t('annotator.next'), () => o.go('next'), '›'),
    tool('icon-btn small', t('annotator.last'), () => o.go('last'), '›|'),
    el('span', { class: 'annot-float-sep', 'aria-hidden': 'true' }),
    tool('icon-btn small', t('annotator.zoom_out'), () => o.zoom(-1), '−'),
    zoom,
    tool('icon-btn small', t('annotator.zoom_in'), () => o.zoom(1), '+'),
    tool('btn small', t('annotator.fit'), o.fit, t('annotator.fit')),
    el('span', { class: 'annot-float-sep', 'aria-hidden': 'true' }),
    undo,
    redo);
  return {
    element,
    setPosition(at, total) { position.textContent = total ? `${num(at + 1)}/${num(total)}` : ''; },
    setZoom(value) { zoom.textContent = `${Math.round(value * 100)}%`; },
    setUndo(canUndo, canRedo) { undo.disabled = !canUndo; redo.disabled = !canRedo; },
  };
}

/**
 * The side panel: the tabs Classes and Info, the class picker with the "go to the next one" choice, and the facts of
 * the image.
 * @param {{picker: HTMLElement, advance: boolean, onAdvance: (on: boolean) => void}} o The picker element and the choice.
 * @returns {{element: HTMLElement, setInfo: (rows: Array<[string, string]>) => void}} The panel and its Info update.
 */
export function sidePanel(o) {
  const box = el('input', { type: 'checkbox', id: 'annot-advance', checked: o.advance, onchange: () => { o.onAdvance(box.checked); box.blur(); } });
  const info = el('dl', { class: 'annot-info' });
  const classes = el('div', { class: 'annot-tabpanel', id: 'annot-tab-classes', role: 'tabpanel', 'aria-labelledby': 'annot-tabbtn-classes' },
    o.picker, el('label', { class: 'annot-advance', for: 'annot-advance' }, box, t('annotator.advance')));
  const facts = el('div', { class: 'annot-tabpanel', id: 'annot-tab-info', role: 'tabpanel', 'aria-labelledby': 'annot-tabbtn-info', hidden: true }, info);
  const tabs = ['classes', 'info'].map((name) => el('button', {
    type: 'button', role: 'tab', class: 'annot-tab', id: `annot-tabbtn-${name}`, 'aria-controls': `annot-tab-${name}`, 'aria-selected': String(name === 'classes'),
    onclick: () => {
      for (const b of tabs) b.setAttribute('aria-selected', String(b === tabsBy[name]));
      classes.hidden = name !== 'classes';
      facts.hidden = name !== 'info';
    },
  }, t(`annotator.tab_${name}`)));
  const tabsBy = { classes: tabs[0], info: tabs[1] };
  const element = el('aside', { class: 'annot-panel', 'aria-label': t('annotator.panel') }, el('div', { class: 'annot-tabs', role: 'tablist' }, ...tabs), classes, facts);
  return {
    element,
    setInfo(rows) { fill(info, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])); },
  };
}

/**
 * The notice of a conflict: the image changed somewhere else, nothing was overwritten.
 * @param {() => void} onReload What "Reload the image" does.
 * @returns {HTMLElement} The notice (hidden until a conflict).
 */
export function conflictNotice(onReload) {
  return el('div', { class: 'annot-notice', role: 'alert', hidden: true },
    icon('warning', 16), el('span', { class: 'annot-notice-text' }, t('annotator.conflict')),
    el('button', { type: 'button', class: 'btn small annot-reload', onclick: onReload }, t('annotator.reload')));
}

/**
 * The bottom bar of a phone: previous and next as big buttons.
 * @param {(where: 'prev'|'next') => void} go What the buttons do.
 * @returns {HTMLElement} The bar.
 */
export function bottomBar(go) {
  return el('nav', { class: 'annot-bottom', 'aria-label': t('annotator.toolbar') },
    tool('btn annot-big', t('annotator.prev'), () => go('prev'), '‹'),
    tool('btn annot-big', t('annotator.next'), () => go('next'), '›'));
}

/**
 * The help: every shortcut that works now and what it does.
 * @param {Array<{label: string, description: string}>} rows The shortcuts (hotkeys `list()`).
 * @param {{isEnabled: () => boolean, setEnabled: (on: boolean) => void}} keys The shortcuts of the page: the switch of the
 *   one-key shortcuts at the top of the list turns them on or off (#2058).
 * @returns {HTMLDialogElement} The dialog, not yet open (`openModal` adds its X); it leaves the page when it closes.
 */
export function helpDialog(rows, keys) {
  const dialog = /** @type {HTMLDialogElement} */ (el('dialog', { class: 'dialog annot-help', 'aria-label': t('annotator.help') },
    el('div', { class: 'dialog-body' }, el('h2', {}, t('annotator.help')),
      oneKeySwitch({ id: 'help-one-key', isOn: () => keys.isEnabled(), setOn: (on) => keys.setEnabled(on) }),
      el('dl', { class: 'annot-keys' }, ...rows.flatMap((r) => [el('dt', {}, el('kbd', {}, r.label)), el('dd', {}, r.description)])))));
  dialog.addEventListener('close', () => dialog.remove());
  return dialog;
}
