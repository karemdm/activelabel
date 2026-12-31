// @ts-check
/* Small shared widgets: chips input, class chips, progress bar, empty and blocked states, drop zone and the
 * next-step line. */
import { add, el, fill, icon } from './dom.js';
import { num, t, tr } from './i18n.js';
import { percent } from './numbers.js';

/**
 * An error message under a form field, marked on the field itself (`aria-invalid` and `aria-describedby`), so a
 * screen reader reads it and it stays until the field changes; the same pattern in every form.
 * @param {HTMLElement} field The input (or textarea) the message belongs to.
 * @param {string} id The id of the message node.
 * @param {Element} [anchor] The element the message goes after (the field itself by default; the box around it for
 *   a field that sits inside one, like the chips input).
 * @returns {{show: function(string): void, clear: function(): void}} `show` marks the field and focuses it;
 *   `clear` removes the mark and the message (it also runs when the field changes).
 */
export function fieldError(field, id, anchor = field) {
  const note = el('p', { class: 'field-error', id, role: 'alert', hidden: true });
  const described = field.getAttribute('aria-describedby');
  const clear = () => {
    field.removeAttribute('aria-invalid');
    if (described) field.setAttribute('aria-describedby', described);
    else field.removeAttribute('aria-describedby');
    note.hidden = true;
  };
  field.addEventListener('input', clear);
  return {
    show: (message) => {
      if (!note.parentNode) anchor.insertAdjacentElement('afterend', note);   // the field may not be in the page yet when this is built
      field.setAttribute('aria-invalid', 'true');
      field.setAttribute('aria-describedby', described ? `${described} ${id}` : id);
      note.textContent = message;
      note.hidden = false;
      field.focus();
      if (note.scrollIntoView) note.scrollIntoView({ block: 'nearest' });   // the message sits under the field: a bar stuck to the bottom of the page must not cover it
    },
    clear,
  };
}

/** Longest class name the server accepts (characters). */
const MAX_CLASS_NAME = 100;

/**
 * Chips input: type a name and press Enter (or comma); click x to remove.
 * @param {string} id The id of the text field.
 * @param {string[]} [initial] The names the field starts with.
 * @returns {{node: HTMLElement, setHelp: (text: string) => void, setPlaceholder: (text: string) => void, get: () => string[]}} The field (`node`) and its accessors.
 */
export function chipsInput(id, initial) {
  const items = [...(initial || [])];
  const list = el('ul', { class: 'chips' });
  const input = el('input', { type: 'text', id, autocomplete: 'off', placeholder: t('classes.placeholder'), 'aria-describedby': `${id}-help` });
  const wrap = el('div', { class: 'chips-box' }, list, input);
  const note = el('p', { class: 'hint', role: 'status' });  // what was left out, and why
  let hint = input.placeholder;   // the example text, shown only while there is no chip
  /* a name that is already in the list (any case) is not added twice: the note says which ones were left out (#637) */
  const add = (raw) => {
    const repeated = [];
    const tooLong = [];
    for (const part of String(raw).split(',')) {
      const name = part.trim();
      if (!name) continue;
      if (name.length > MAX_CLASS_NAME) tooLong.push(`${name.slice(0, 20)}…`);
      else if (items.some((i) => i.toLowerCase() === name.toLowerCase())) {
        if (!repeated.some((r) => r.toLowerCase() === name.toLowerCase())) repeated.push(name);
      } else items.push(name);
    }
    note.textContent = [
      tooLong.length ? t('classes.too_long', { names: tooLong.join(', '), max: MAX_CLASS_NAME }) : '',
      repeated.length ? t('classes.repeated', { names: repeated.join(', ') }) : '',
    ].filter(Boolean).join(' ');
    draw();
  };
  const draw = () => {
    input.placeholder = items.length ? '' : hint;
    fill(list,
      ...items.map((name, i) =>
        el(
          'li',
          { class: 'chip' },
          el('span', { translate: 'no' }, name),
          el('button', {
            type: 'button',
            class: 'chip-x',
            'aria-label': t('classes.remove', { name }),
            onclick: () => { items.splice(i, 1); note.textContent = ''; draw(); input.focus(); },
          }, icon('close', 12)),
        ),
      ),
    );
  };
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;   // an IME is choosing characters: its Enter and comma are not ours (#637)
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      if (input.value.trim()) { add(input.value); input.value = ''; }
    } else if (e.key === 'Backspace' && !input.value && items.length) {
      items.pop();
      draw();
    }
  });
  input.addEventListener('blur', () => { if (input.value.trim()) { add(input.value); input.value = ''; } });
  /* a pasted list (one per line, or separated by commas, semicolons or tabs) becomes one chip per name (#586) */
  input.addEventListener('paste', (e) => {
    const text = (e.clipboardData && e.clipboardData.getData('text')) || '';
    if (!/[,;\t\r\n]/.test(text)) return;
    e.preventDefault();
    add(`${input.value},${text.replace(/[;\t\r\n]+/g, ',')}`);
    input.value = '';
  });
  wrap.addEventListener('click', () => input.focus());
  draw();
  const help = el('p', { id: `${id}-help`, class: 'sr-only' }, t('classes.help'));
  const node = el('div', null, wrap, note, help);
  return {
    node,
    /** The help text read with the field (it says "class" or "target" as the label on screen does). */
    setHelp: (text) => { help.textContent = text; },
    /** The example text of the empty field (it hides while there are chips). */
    setPlaceholder: (text) => { hint = text; draw(); },
    get: () => {
      if (input.value.trim()) { add(input.value); input.value = ''; }
      return [...items];
    },
  };
}

/* Class chips; long lists show the first ones and a button for the rest. */
const CLASSES_SHOWN = 12;

/**
 * The classes of a project as chips; a long list shows the first ones and a button for the rest.
 * @param {string[]} classes The class names.
 * @returns {HTMLElement} The paragraph.
 */
export function classList(classes) {
  const chip = (c) => el('span', { class: 'chip static', translate: 'no' }, c);
  const box = el('p', { class: 'class-list' }, el('span', { class: 'muted' }, `${t('field.classes')} (${num(classes.length)}): `),
    ...classes.slice(0, CLASSES_SHOWN).map(chip));
  if (classes.length > CLASSES_SHOWN) {
    const rest = classes.slice(CLASSES_SHOWN).map(chip);
    const toggle = el('button', { type: 'button', class: 'btn small', 'aria-expanded': 'false' });
    const collapse = (open) => {
      rest.forEach((c) => { c.hidden = !open; });
      toggle.textContent = open ? t('classes.less') : `+${num(rest.length)}`;
      toggle.setAttribute('aria-expanded', String(open));
    };
    toggle.addEventListener('click', () => collapse(toggle.getAttribute('aria-expanded') !== 'true'));
    add(box, ...rest, toggle);
    collapse(false);
  }
  return box;
}

/**
 * A progress bar for `done` of `total` (0% when the total is 0).
 * @param {number} done The part done.
 * @param {number} total The whole.
 * @param {string} [label] The accessible name (default: the generic progress text).
 * @returns {HTMLElement} The bar.
 */
export function progressBar(done, total, label) {
  const pct = percent(done, total);
  const bar = el('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': label || t('common.progress') },
    el('div', { class: 'progress-fill', style: `width:${pct}%` }));
  return bar;
}

/**
 * An empty list says what is missing and puts the action in the same place; the header button is hidden then. The
 * one pattern of every screen (#2084): icon, title, one sentence, one primary action, a minimum height. `content`
 * is the text, or { text, title, level, card, compact }: a heading (level 1-6, default 2), a card around it, or
 * the compact note (icon beside the text) for a small panel.
 * @param {string} iconName The icon.
 * @param {string|object} content The text, or `{text, title, level, compact, card, start}` (`start`: aligned to the
 *   start, for an empty page, #4064).
 * @param {...any} actions The buttons or links under the text.
 * @returns {HTMLElement} The block.
 */
export function emptyState(iconName, content, ...actions) {
  const o = typeof content === 'object' && content !== null ? content : { text: content };
  const heading = o.title ? el(`h${o.level || 2}`, { class: 'ds-empty-title' }, o.title) : null;
  return el('div', { class: `ds-empty${o.compact ? ' compact' : ''}${o.card ? ' card' : ''}${o.start ? ' start' : ''}` },
    icon(iconName, o.compact ? 20 : 28), heading, el('p', { class: 'muted' }, o.text),
    actions.length ? el('div', { class: 'ds-empty-actions' }, ...actions) : null);
}

/**
 * The one "do this first" state (#868, #2084): the same empty state as an empty list (icon, title, one sentence, the
 * way there), used in every step that cannot start yet (Training without a dataset version, Pre-annotate without a
 * model, an annotations summary with nothing).
 * @param {{title: string, text: string, icon?: string, level?: number}} o The title of the step, the sentence,
 *   the icon (info by default) and the level of the title (2 by default).
 * @param {...(Node|null)} actions The way there first (the step's one primary button), then any other way.
 * @returns {HTMLElement} The state.
 */
export function blockedState(o, ...actions) {
  const node = emptyState(o.icon || 'info', { title: o.title, text: o.text, level: o.level || 2 }, ...actions.filter(Boolean));
  node.classList.add('blocked-state');
  const heading = node.querySelector('.ds-empty-title');
  if (heading) heading.classList.add('blocked-title');
  return node;
}

/**
 * The one drop zone of the app: an icon, a title, an optional help line and the actions. Dragging files over it
 * marks it with `over`; a drop calls onDrop(dataTransfer).
 * @param {{ id?: string, iconName: string, title: string, help?: string, className?: string }} o The zone.
 * @param {(dt: DataTransfer) => void} onDrop Called with the dropped data.
 * @param {...Node} actions The buttons below the text.
 * @returns {HTMLElement} The zone.
 */
export function dropZone(o, onDrop, ...actions) {
  const zone = el('div', { class: `dropzone${o.className ? ` ${o.className}` : ''}`, id: o.id },
    icon(o.iconName, 36),
    el('p', { class: 'drop-title' }, o.title),
    o.help ? el('p', { class: 'muted' }, o.help) : null,
    actions.length ? el('div', { class: 'drop-actions' }, ...actions) : null);
  ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove('over'); }));
  zone.addEventListener('drop', (e) => onDrop(e.dataTransfer));
  return zone;
}

/**
 * A failure says what went wrong, in the danger color, and may put the way out (retry, back) beside it. It is an
 * alert, so a screen reader reads it when it appears. `content` is the message, or { text, title, card }.
 * @param {string|object} content The message, or `{text, title, card}`.
 * @param {...any} actions The buttons or links.
 * @returns {HTMLElement} The block.
 */
export function errorState(content, ...actions) {
  const o = typeof content === 'object' && content !== null ? content : { text: content };
  return el('div', { class: `error-state${o.card ? ' card' : ''}`, role: 'alert' },
    icon('error', 22),
    el('div', { class: 'error-state-body' },
      o.title ? el('h2', { class: 'error-state-title' }, o.title) : null,
      el('p', null, o.text),
      actions.length ? el('div', { class: 'ds-empty-actions' }, ...actions) : null));
}

const STATUS_TONE = { done: 'ok', ok: 'ok', failed: 'bad', bad: 'bad', warn: 'warn', warning: 'warn' };

/**
 * A small pill with the state of something, in words (color only reinforces it). `status` is a job status
 *  (done, failed, running, queued...) or a tone (ok, warn, bad); anything else is neutral.
 * @param {string} status A job status or a tone (ok, warn, bad).
 * @param {string|Node} text The words.
 * @returns {HTMLElement} The badge.
 */
export function statusBadge(status, text) {
  return el('span', { class: `status-badge tone-${STATUS_TONE[status] || 'neutral'}`, 'data-status': status }, text);
}

/**
 * The way on to another step (#336): "Next step" and an outlined button with the step's name. It is never a
 *  filled button, so it does not compete with the one primary action of the screen. `go` opens the step.
 * @param {string} stepLabel The name of the step.
 * @param {() => any} go Opens the step.
 * @returns {HTMLElement} The line.
 */
export function nextStep(stepLabel, go) {
  return el('p', { class: 'next-step' },
    el('span', { class: 'muted' }, t('next.label')),
    el('button', { type: 'button', class: 'btn small', 'data-act': 'next-step', onclick: go }, t('next.go', { step: stepLabel }), icon('chevron', 14)));
}

/**
 * One problem of an import or check report: its message, how many times, and up to five examples.
 * @param {{code: string, message?: string, level?: string, count?: number, examples?: string[]}} p The problem of the report.
 * @returns {HTMLElement} The list item.
 */
export function problemRow(p) {
  const message = tr(`problem.${p.code}`, p.message || p.code);
  const examples = (p.examples || []).slice(0, 5);
  const head = el('span', { class: `problem-head ${p.level === 'error' ? 'bad' : 'warn'}` },
    icon(p.level === 'error' ? 'error' : 'warning'),
    el('span', { class: 'problem-msg' }, message),
    p.count ? el('span', { class: 'count' }, `×${num(p.count)}`) : null);
  if (!examples.length) return el('li', { class: 'problem' }, head);
  return el('li', { class: 'problem' },
    el('details', null, el('summary', null, head),
      el('ul', { class: 'plain examples' }, ...examples.map((x) => el('li', null, el('code', null, x))))));
}
