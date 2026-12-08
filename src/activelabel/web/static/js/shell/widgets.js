// @ts-check
/* Small shared widgets: chips input, class chips, progress bar, empty and blocked states, drop zone and the
 * next-step line. */
import { openModal } from './dialogs.js';
import { add, el, fill, icon } from './dom.js';
import { num, t, tr } from './i18n.js';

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
    },
    clear,
  };
}

/** Longest class name the server accepts (characters). */
export const MAX_CLASS_NAME = 100;

/** Chips input: type a name and press Enter (or comma); click x to remove. */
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
          el('span', null, name),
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
  const node = el('div', null, wrap, note, el('p', { id: `${id}-help`, class: 'sr-only' }, t('classes.help')));
  return {
    node,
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
  const chip = (c) => el('span', { class: 'chip static' }, c);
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

/* The classes of the project on one line of the page header: the first ones that fit, and "see all" for the rest. */
/* a regression project calls its classes targets (#619) */
const classesTitle = (task) => t(task === 'regression' ? 'field.targets' : 'field.classes');

/**
 * The classes on one line of the page header: the first ones that fit, and "see all" for the rest.
 * @param {string[]} classes The class names.
 * @param {string} task The project task (a regression project calls them targets).
 * @returns {HTMLElement} The line.
 */
export function classLine(classes, task) {
  const title = classesTitle(task);
  const chip = (c) => el('span', { class: 'chip static' }, c);
  const open = (e) => {
    const list = el('ul', { class: 'chips' }, ...classes.map((c) => el('li', null, chip(c))));
    const search = el('input', { type: 'search', placeholder: t('ann.classes_search'), 'aria-label': t('ann.classes_search'),
      oninput: (ev) => {
        const q = ev.target.value.trim().toLowerCase();
        fill(list, ...classes.filter((c) => c.toLowerCase().includes(q)).map((c) => el('li', null, chip(c))));
      } });
    const dlg = el('dialog', { class: 'dialog', 'aria-label': `${title} (${num(classes.length)})` },
      el('div', { class: 'dialog-body' }, el('h2', null, `${title} (${num(classes.length)})`),
        classes.length > 12 ? el('div', { class: 'field' }, search) : null, list,
        el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.close')))));
    dlg.addEventListener('close', () => { dlg.remove(); e.target.focus(); });
    document.body.appendChild(dlg);
    openModal(dlg);
  };
  const chips = el('span', { class: 'class-line-chips' }, ...classes.map(chip));
  const btn = el('button', { type: 'button', class: 'btn small', onclick: open, hidden: true }, t('classes.see_all'));
  /* the button and the fade appear only when a class does not fit on the line */
  const measure = () => {
    const over = chips.scrollWidth > chips.clientWidth + 1;
    btn.hidden = !over;
    chips.classList.toggle('overflowing', over);
  };
  new ResizeObserver(measure).observe(chips);
  return el('div', { class: 'class-line' },
    el('span', { class: 'muted class-line-label' }, `${title} (${num(classes.length)})`),
    chips, btn);
}

/**
 * A progress bar for `done` of `total` (0% when the total is 0).
 * @param {number} done The part done.
 * @param {number} total The whole.
 * @param {string} [label] The accessible name (default: the generic progress text).
 * @returns {HTMLElement} The bar.
 */
export function progressBar(done, total, label) {
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const bar = el('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': label || t('common.progress') },
    el('div', { class: 'progress-fill', style: `width:${pct}%` }));
  return bar;
}

/* An empty list says what is missing and puts the action in the same place; the header button is hidden then.
 * `content` is the text, or { text, title, level, card, compact }: a heading (level 1-6, default 2), a card around
 * it, or the compact note (icon beside the text) for a small panel. */
export function emptyState(iconName, content, ...actions) {
  const o = typeof content === 'object' && content !== null ? content : { text: content };
  const heading = o.title ? el(`h${o.level || 2}`, { class: 'ds-empty-title' }, o.title) : null;
  return el('div', { class: `ds-empty${o.compact ? ' compact' : ''}${o.card ? ' card' : ''}` },
    icon(iconName, o.compact ? 20 : 28), heading, el('p', { class: 'muted' }, o.text),
    actions.length ? el('div', { class: 'ds-empty-actions' }, ...actions) : null);
}

/**
 * The one "do this first" state (#868): the title of the step, then a callout with an icon, the sentence that
 * says what is missing and the way there. The same in every step that cannot start yet (Training without a
 * dataset version, Pre-annotate without a model, CVAT without a connection, an annotations summary with nothing).
 * @param {{title: string, text: string, icon?: string, level?: number}} o The title of the step, the sentence,
 *   the icon (info by default) and the level of the title (2 by default).
 * @param {...(Node|null)} actions The way there first (the step's one primary button), then any other way.
 * @returns {HTMLElement} The state.
 */
export function blockedState(o, ...actions) {
  const ways = actions.filter(Boolean);
  return el('div', { class: 'blocked-state' },
    el(`h${o.level || 2}`, { class: 'blocked-title' }, o.title),
    el('div', { class: 'callout blocked-callout' }, icon(o.icon || 'info', 20),
      el('div', { class: 'blocked-body' }, el('p', null, o.text),
        ways.length ? el('div', { class: 'blocked-actions' }, ...ways) : null)));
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

/* A failure says what went wrong, in the danger colour, and may put the way out (retry, back) beside it. It is an
 * alert, so a screen reader reads it when it appears. `content` is the message, or { text, title, card }. */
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

/** A small pill with the state of something, in words (colour only reinforces it). `status` is a job status
 *  (done, failed, running, queued...) or a tone (ok, warn, bad); anything else is neutral. */
export function statusBadge(status, text) {
  return el('span', { class: `status-badge tone-${STATUS_TONE[status] || 'neutral'}`, 'data-status': status }, text);
}

/** The way on to another step (#336): "Next step" and an outlined button with the step's name. It is never a
 *  filled button, so it does not compete with the one primary action of the screen. `go` opens the step. */
export function nextStep(stepLabel, go) {
  return el('p', { class: 'next-step' },
    el('span', { class: 'muted' }, t('next.label')),
    el('button', { type: 'button', class: 'btn small', 'data-act': 'next-step', onclick: go }, t('next.go', { step: stepLabel }), icon('chevron', 14)));
}

/** One problem of an import or check report: its message, how many times, and up to five examples. */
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
