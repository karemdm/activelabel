// @ts-check
/* The subnavigation of a long page (#1431): a list of anchors to its sections, the one in view marked by a
 * scrollspy (aria-current), arrow keys moving between the links. A strip of tabs at the top that sticks under the
 * top bar (CSS), never a second menu column (#2242). The settings of the app use it; the project settings reuse it. */
import { el } from './dom.js';

/** @typedef {{ id: string, label: string, danger?: boolean }} SubnavItem */

/**
 * The section in view: the last one whose top has passed the line, or the first when none has.
 * @param {Array<{ id: string, top: number }>} tops The sections in page order with the top of each on screen.
 * @param {number} line How far from the top of the screen a section counts as reached.
 * @returns {string} The id of the section, empty when there are none.
 */
export function activeSection(tops, line) {
  let current = tops.length ? tops[0].id : '';
  for (const s of tops) if (s.top <= line) current = s.id;
  return current;
}

/**
 * Moves the focus along the links with the arrow keys, Home and End.
 * @param {KeyboardEvent} ev The key pressed inside the list.
 * @param {HTMLElement[]} links The links in order.
 */
function moveFocus(ev, links) {
  const at = links.indexOf(/** @type {HTMLElement} */ (document.activeElement));
  if (at < 0) return;
  const last = links.length - 1;
  const next = { ArrowDown: Math.min(at + 1, last), ArrowRight: Math.min(at + 1, last), ArrowUp: Math.max(at - 1, 0), ArrowLeft: Math.max(at - 1, 0), Home: 0, End: last }[ev.key];
  if (next === undefined) return;
  ev.preventDefault();
  links[next].focus();
}

/**
 * Builds the subnavigation and starts its scrollspy.
 * @param {SubnavItem[]} items The sections: the id of each element on the page and the text of its link.
 * @param {{ label: string, line?: number }} o The accessible name of the nav and how far from the top (px) a
 *   section counts as reached (at least 120, under the top bar, and 45% of the window: a title that is in the
 *   upper half of the screen already counts as the section being read).
 * @returns {{ nav: HTMLElement, update: () => void, pick: (id: string) => void, destroy: () => void }} The nav to insert, `update` to read the
 *   scroll now, `pick` to mark the section an address opened on and `destroy` to stop listening.
 */
export function subnav(items, o) {
  const minLine = o.line == null ? 120 : o.line;
  const links = items.map((it) => el('a', { href: `#${it.id}`, class: `subnav-link${it.danger ? ' danger' : ''}`, 'data-section': it.id }, it.label));
  const nav = el('nav', { class: 'subnav', 'aria-label': o.label }, el('ul', { class: 'plain' }, ...links.map((a) => el('li', null, a))));
  let picked = '';   // the section of the link followed last, used only at the end of the page
  const mark = (id) => links.forEach((a) => {
    if (a.dataset.section === id) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current');
  });
  const update = () => {
    if (nav.closest('[hidden]')) return;   // a hidden page has no places: every section would read as reached
    const tops = items.flatMap((it) => {
      const sec = document.getElementById(it.id);
      return sec ? [{ id: it.id, top: sec.getBoundingClientRect().top }] : [];
    });
    const line = Math.max(minLine, Math.round(window.innerHeight * 0.45));
    const atEnd = window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
    const chosen = tops.find((s) => s.id === picked);
    if (atEnd && chosen && chosen.top >= 0 && chosen.top < window.innerHeight) { mark(chosen.id); return; }   // at the end the page cannot bring a link followed to the top: it stays marked while its title is on screen
    if (!atEnd && chosen && chosen.top >= -8 && chosen.top <= minLine + 40) { mark(chosen.id); return; }   // a short section followed by a link or an address sits at the top, with the next title already above the line (#2105)
    if (!picked && tops.length && tops[0].top >= 0 && window.scrollY <= 0) { mark(tops[0].id); return; }   // at the very top the first section is the one being read, even in a tall window where the next titles are already in the upper half
    if (!atEnd) picked = '';
    mark(atEnd && tops.length ? tops[tops.length - 1].id : activeSection(tops, line));   // a short last section never reaches the line
  };
  links.forEach((a) => a.addEventListener('click', (ev) => {
    const sec = document.getElementById(a.dataset.section || '');
    if (!sec) return;
    ev.preventDefault();
    history.replaceState(null, '', `#${sec.id}`);
    sec.scrollIntoView({ block: 'start' });
    if (!sec.hasAttribute('tabindex')) sec.setAttribute('tabindex', '-1');
    sec.focus({ preventScroll: true });
    picked = sec.id;
    mark(sec.id);
  }));
  nav.addEventListener('keydown', (ev) => moveFocus(ev, links));
  /* read at each scroll event, not on the next frame: a frame that comes late (a page in the background, a busy
     page) left the mark on the section the page had before it was scrolled to the one the address opened (#2277) */
  const onScroll = () => update();
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  update();
  /**
   * Marks a section that was opened by the address (it is scrolled to the top, as after a click on its link).
   * @param {string} id The id of the section.
   * @returns {void}
   */
  const pick = (id) => { picked = id; update(); };
  return { nav, update, pick, destroy: () => { window.removeEventListener('scroll', onScroll); window.removeEventListener('resize', onScroll); } };
}

/** What the person does to take the page into their own hands: the section opened by the address stops being held. */
const TAKE_OVER = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

/**
 * Keeps a section an address opened on at the top while the page above it grows (the sections read their data after
 * the first draw, so a section far down is pushed away from the top, or the page grows at the end and the mark is
 * stale); the scrollspy is read again at each change. It lets go when the person scrolls, clicks or presses a key, or
 * after `ms`.
 * @param {HTMLElement} host The element whose size changes as the page fills (the body).
 * @param {HTMLElement} section The section the address opened on.
 * @param {{ update: () => void, pick: (id: string) => void }} spy The subnav, as `subnav` returns it.
 * @param {number} [ms] How long the section is held at most.
 * @returns {() => void} Lets go at once.
 */
export function holdSection(host, section, spy, ms = 4000) {
  if (typeof ResizeObserver === 'undefined') return () => {};
  let timer = 0;
  const watcher = new ResizeObserver(() => {
    section.scrollIntoView({ block: 'start' });
    spy.pick(section.id);
  });
  const release = () => {
    spy.update();   // the page is now where the person left it: the mark follows what is on screen
    watcher.disconnect();
    clearTimeout(timer);
    TAKE_OVER.forEach((name) => window.removeEventListener(name, release));
  };
  TAKE_OVER.forEach((name) => window.addEventListener(name, release, { passive: true }));
  timer = window.setTimeout(release, ms);
  watcher.observe(host);
  return release;
}
