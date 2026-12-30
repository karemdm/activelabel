// @ts-check
/* The settings page (#867): language and theme, the installed parts (FiftyOne and the training environment,
 * GET /api/features) and the workspace tools: the diagnostics package (GET /api/diagnostics, #849) and the
 * integrity check of every project, one after the other (GET /api/projects/<id>/integrity, #847). The check only
 * reads; the repairs are in the Integrity section of the settings of each project, which a row opens. */
import { api } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { diagnosticsCard, drawFeatures } from '../shell/features.js';
import { fmtDate, num, t, tn } from '../shell/i18n.js';
import { oneKeyEnabled, storeOneKey } from '../shell/hotkeys.js';
import { oneKeySwitch } from '../shell/hotkeys_switch.js';
import { LANGUAGE_EVENT, switchLanguage } from '../shell/language.js';
import { THEMES, THEME_EVENT, setTheme, themeChoice } from '../shell/theme.js';
import { toastError } from '../shell/toast.js';
import { holdSection, subnav } from '../shell/subnav.js';
import { statusBadge } from '../shell/widgets.js';
import { integrationsSection } from './settings_integrations.js';
import { drawTrash, trashSection } from './settings_trash.js';
import { autoResumeCard } from './auto_resume.js';
import { weightsCacheCard } from './weights_cache.js';

/** The languages of the interface, each named in itself. */
const LANGUAGES = [['pt', 'Português'], ['en', 'English']];

/**
 * A row of options in one box (radio buttons styled as a segmented control).
 * @param {string} name The name of the radio group.
 * @param {string} labelId The id of the element that names the group.
 * @param {Array<[string, string, Record<string, any>?]>} options The value, text and extra attributes of each option.
 * @param {string} current The value that is chosen.
 * @param {(value: string) => void} onPick Called with the value of the option picked.
 * @returns {HTMLElement} The group.
 */
function segmented(name, labelId, options, current, onPick) {
  return el('div', { class: 'seg', role: 'radiogroup', 'aria-labelledby': labelId },
    ...options.map(([value, text, attrs]) => {
      const input = el('input', { type: 'radio', name, id: `${name}-${value}`, value, class: 'sr-only', checked: value === current, onchange: () => onPick(value) });
      return el('label', { for: input.id, class: 'seg-opt', ...(attrs || {}) }, input, text);
    }));
}

/**
 * The language and theme section.
 * @returns {HTMLElement} The section.
 */
function lookSection() {
  const lang = document.documentElement.lang || 'en';
  const goLanguage = (code) => { switchLanguage(code); };
  const section = el('section', { class: 'settings-section', id: 'general', 'aria-labelledby': 'look-title' },
    el('h2', { id: 'look-title' }, t('settings.look_title')),
    el('div', { class: 'card settings-fields' },
      el('div', { class: 'field' },
        el('span', { class: 'settings-label', id: 'set-lang-label' }, t('settings.language')),
        segmented('set-lang', 'set-lang-label', LANGUAGES.map(([code, name]) => [code, name, { lang: code }]), lang, goLanguage)),
      el('div', { class: 'field' },
        el('span', { class: 'settings-label', id: 'set-theme-label' }, t('settings.theme')),
        segmented('set-theme', 'set-theme-label', THEMES.map((th) => [th, t(`settings.theme_${th}`)]), themeChoice(), setTheme),
        el('p', { class: 'hint' }, t('settings.theme_help'))),
      oneKeySwitch({ id: 'set-one-key', isOn: () => oneKeyEnabled(), setOn: (on) => storeOneKey(on) })));
  /* the header button changes the theme too: the radios follow it while the page is open */
  const follow = () => {
    if (!section.isConnected) { document.removeEventListener(THEME_EVENT, follow); return; }
    const radio = /** @type {HTMLInputElement|null} */ (section.querySelector(`input[name="set-theme"][value="${themeChoice()}"]`));
    if (radio) radio.checked = true;
  };
  document.addEventListener(THEME_EVENT, follow);
  /* the header switch changes the language too: the radios follow it while the page is open */
  const followLanguage = () => {
    if (!section.isConnected) { document.removeEventListener(LANGUAGE_EVENT, followLanguage); return; }
    const radio = /** @type {HTMLInputElement|null} */ (section.querySelector(`input[name="set-lang"][value="${document.documentElement.lang}"]`));
    if (radio) radio.checked = true;
  };
  document.addEventListener(LANGUAGE_EVENT, followLanguage);
  return section;
}

/**
 * The installed parts section; its cards are read when the page opens.
 * @returns {HTMLElement} The section.
 */
function partsSection() {
  const body = el('div', { class: 'feature-cards', 'aria-live': 'polite' });
  drawFeatures(body).catch(toastError);
  return el('section', { class: 'settings-section', id: 'parts', 'aria-labelledby': 'parts-title' },
    el('h2', { id: 'parts-title' }, t('features.title')),
    el('p', { class: 'muted' }, t('features.intro')),
    body);
}

/**
 * The weights and cache section: keeping the pretrained weights the workers download.
 * @returns {HTMLElement} The section.
 */
function weightsSection() {
  return el('section', { class: 'settings-section', id: 'weights', 'aria-labelledby': 'weights-section-title' },
    el('h2', { id: 'weights-section-title' }, t('settings.weights_title')),
    el('div', { class: 'feature-cards' }, weightsCacheCard()));
}

/**
 * One license of the list: its name and package, the date it was accepted (or that it was not) and, when accepted,
 * the way to take the acceptance back.
 * @param {{id: string, name: string, package: string, url: string, accepted: boolean, accepted_at: string|null}} lic
 *   A license as GET /training/licences sends it.
 * @param {function(string): Promise<void>} onRevoke Called with the id when the person confirms the revoke.
 * @returns {HTMLElement} The row.
 */
export function licenceRow(lic, onRevoke) {
  const link = el('a', { href: lic.url, target: '_blank', rel: 'noopener' }, t('settings.licence_text', { name: lic.name }));
  const help = lic.accepted ? t('settings.licence_revoke_help', { package: lic.package }) : t('settings.licence_ask_help', { package: lic.package });
  const revoke = async () => {
    const ok = await confirmDialog({
      title: t('settings.licence_revoke_title', { name: lic.name }),
      text: t('settings.licence_revoke_text', { package: lic.package }),
      confirmLabel: t('settings.licence_revoke'),
    });
    if (ok) await onRevoke(lic.id);
  };
  return el('li', { class: 'settings-licence', 'data-licence': lic.id },
    el('div', null,
      el('strong', null, `${lic.name} · ${lic.package}`), ' ',
      lic.accepted
        ? statusBadge('ok', t('settings.licence_accepted', { date: fmtDate(lic.accepted_at || '') }))
        : statusBadge('neutral', t('settings.licence_not_accepted')),
      el('p', { class: 'hint' }, help, ' ', link)),
    lic.accepted
      ? el('button', { type: 'button', class: 'btn danger-outline small', 'data-act': 'revoke-licence', onclick: revoke }, t('settings.licence_revoke'))
      : null);
}

/**
 * The licenses section: each license that must be accepted before a package is used, and its state.
 * @returns {HTMLElement} The section.
 */
export function licencesSection() {
  const list = el('ul', { class: 'plain settings-licences' });
  loadLicences(list).catch(toastError);
  return el('section', { class: 'settings-section', id: 'licences', 'aria-labelledby': 'licences-title' },
    el('h2', { id: 'licences-title' }, t('settings.licences_title')),
    el('p', { class: 'muted' }, t('settings.licences_help')),
    el('div', { class: 'card' }, list));
}

/** Reads the licenses into the list; revoking one reads them again.
 *  @param {HTMLElement} list The list of the section. */
async function loadLicences(list) {
  const data = await api('GET', '/training/licences');
  fill(list, ...(data.licences || []).map((lic) => licenceRow(lic, async (id) => {
    try { await api('DELETE', `/training/licences/${encodeURIComponent(id)}`); } catch (err) { toastError(err); }
    await loadLicences(list);
  })));
}

/**
 * How many problems an integrity report counts (images without file, versions, annotations without image,
 *  poses whose number of points is not the project's, #992, files without a record and tasks with missing images, #1683).
 * @param {Record<string, any>} report The integrity report of one project.
 * @returns {number} The number of problems.
 */
export const problemCount = (report) => ['missing_files', 'versions', 'orphan_annotations', 'point_count_mismatch', 'orphan_files', 'tasks_missing_images']
  .reduce((n, field) => n + (report[field] || []).length, 0);

/**
 * One row of the integrity table: the project, the images checked, the result and the way to its repairs.
 * @param {{id: number|string, name?: string}} project The project.
 * @param {any} report Its integrity report, or null when it could not be read.
 * @returns {HTMLElement} The table row.
 */
export function integrityRow(project, report) {
  const base = `/projects/${encodeURIComponent(project.id)}`;
  const href = `${base}#images`;
  const n = report ? problemCount(report) : 0;
  const result = !report
    ? statusBadge('failed', t('settings.integrity_failed'))
    : n ? statusBadge('warn', tn('settings.integrity_problems', n)) : statusBadge('ok', t('settings.integrity_ok'));
  const open = report && n
    ? el('a', { class: 'btn small', href: `${base}#settings/integrity` }, t('settings.integrity_open'))
    : null;
  return el('tr', { 'data-project': String(project.id) },
    el('th', { scope: 'row' }, el('a', { href }, project.name || `#${project.id}`)),
    el('td', { class: 'settings-num', 'data-label': t('settings.col_images') }, report ? num(report.images || 0) : '—'),
    el('td', { 'data-label': t('settings.col_result') }, result),
    el('td', { class: 'settings-act' }, open));
}

/**
 * The parts of the integrity card that a check updates.
 * @typedef {object} IntegrityCard
 * @property {HTMLElement} status The progress of the check.
 * @property {HTMLElement} result The table of the projects.
 * @property {HTMLButtonElement} button Check integrity.
 * @property {HTMLButtonElement} stop Stops the check after the project under way (shown while it runs, #1954).
 * @property {AbortController|null} reading The project being read, aborted by Stop.
 */

/**
 * The integrity card: "Check integrity" reads every project's report, one at a time, into a table.
 * @returns {{run: () => any, node: HTMLElement}} The card and the function that starts the check.
 */
export function integrityCard() {
  /** @type {IntegrityCard} */
  const card = {
    status: el('p', { class: 'muted small', 'aria-live': 'polite' }),
    result: el('div', { class: 'settings-integrity' }),
    button: el('button', { type: 'button', class: 'btn primary', id: 'set-integrity-check', onclick: () => run(card) }, icon('refresh', 16), t('settings.integrity_check')),
    stop: el('button', { type: 'button', class: 'btn', id: 'set-integrity-stop', hidden: true, onclick: () => stopCheck(card) }, t('settings.integrity_stop')),
    reading: null,
  };
  return {
    run: () => run(card),
    node: el('section', { class: 'card feature-card settings-wide', 'aria-labelledby': 'set-integrity' },
      el('div', { class: 'feature-head' }, el('h3', { id: 'set-integrity' }, icon('check', 20), t('settings.integrity_title'))),
      el('p', { class: 'muted' }, t('settings.integrity_help')),
      el('div', { class: 'form-actions' }, card.button, card.stop),
      card.status,
      card.result),
  };
}

/** Stop: the project being read is dropped and no other one is asked for.
 *  @param {IntegrityCard} card */
function stopCheck(card) {
  if (card.reading) card.reading.abort();
  card.reading = null;
}

/** @param {IntegrityCard} card */
async function run(card) {
  card.button.disabled = true;
  card.stop.hidden = false;
  card.reading = new AbortController();
  fill(card.result);
  try {
    const list = await api('GET', '/projects');
    const projects = Array.isArray(list) ? list : (list && list.items) || [];
    if (!projects.length) { card.status.textContent = t('settings.integrity_none'); return; }
    const body = el('tbody');
    fill(card.result, el('table', { class: 'settings-table' },
      el('thead', null, el('tr', null,
        el('th', { scope: 'col' }, t('settings.col_project')),
        el('th', { scope: 'col' }, t('settings.col_images')),
        el('th', { scope: 'col' }, t('settings.col_result')),
        el('th', { scope: 'col' }, el('span', { class: 'sr-only' }, t('settings.col_actions'))))),
      body));
    for (const [i, project] of projects.entries()) {
      card.status.textContent = t('settings.integrity_checking', { done: num(i + 1), total: num(projects.length) });
      const signal = card.reading ? card.reading.signal : null;
      if (!signal || signal.aborted) {
        card.status.textContent = t('settings.integrity_stopped', { done: num(i), total: num(projects.length) });
        return;
      }
      let report = null;
      try { report = await api('GET', `/projects/${encodeURIComponent(project.id)}/integrity`, { signal }); } catch (err) { report = null; }
      if (signal.aborted) {
        card.status.textContent = t('settings.integrity_stopped', { done: num(i), total: num(projects.length) });
        return;
      }
      body.appendChild(integrityRow(project, report));
    }
    card.status.textContent = tn('settings.integrity_done', projects.length);
  } catch (err) {
    card.status.textContent = '';
    toastError(err);
  } finally {
    card.button.disabled = false;
    card.stop.hidden = true;
    card.reading = null;
  }
}

/**
 * The workspace section: the automatic resume after a restart, the diagnostics package and the integrity check of
 * every project.
 * @returns {HTMLElement} The section.
 */
function workspaceSection() {
  return el('section', { class: 'settings-section', id: 'workspace', 'aria-labelledby': 'workspace-title' },
    el('h2', { id: 'workspace-title' }, t('settings.workspace_title')),
    el('p', { class: 'muted' }, t('settings.workspace_help')),
    el('div', { class: 'feature-cards' }, autoResumeCard(), diagnosticsCard({ wide: true }), integrityCard().node));   // both full width: a half-width card left its text broken beside empty space (#2636)
}

/** The sections of the page, in order, with the text of their links in the subnavigation. */
const SECTIONS = [
  ['general', 'settings.nav_general'], ['parts', 'settings.nav_parts'], ['weights', 'settings.nav_weights'],
  ['licences', 'settings.nav_licences'], ['integrations', 'settings.nav_integrations'], ['workspace', 'settings.nav_workspace'],
  ['trash', 'settings.nav_trash'],
];

/**
 * Draws the settings page: one section after another with a navigation that follows the scroll. Does nothing
 * without `#settings-root`.
 */
export function initSettings() {
  const root = document.getElementById('settings-root');
  if (!root) return;
  const spy = subnav(SECTIONS.map(([id, key]) => ({ id, label: t(key) })), { label: t('settings.nav_label') });
  fill(root, spy.nav, el('div', { class: 'settings-body' }, lookSection(), partsSection(), weightsSection(), licencesSection(), integrationsSection(), workspaceSection(), trashSection()));
  root.classList.add('settings-layout');
  /* an address with #parts or #workspace (the FiftyOne note links to the parts) opens on that section; #look, the old
     name of the first one, still reaches it */
  const hash = location.hash ? location.hash.slice(1) : '';
  const target = hash && (document.getElementById(hash === 'look' ? 'general' : hash));
  if (target) target.scrollIntoView({ block: 'start' });
  if (target) holdSection(document.body, target, spy);
  if (target) spy.pick(target.id);   // a short section (Licenses) opened by the address keeps the mark though the next title is above the line (#2105)
  else spy.update();
  window.addEventListener('hashchange', () => openAddress(spy));   // the address changes on this page (back, forward, a link): the same
}

/**
 * Takes the page to the section the address now names and marks its link, as when the page opens on it (#2277). The
 * Trash is read again, as the lists of the other pages are when the address brings the person back to them.
 * @param {{pick: (id: string) => void}} spy The subnavigation.
 */
export function openAddress(spy) {
  const hash = location.hash ? location.hash.slice(1) : '';
  const target = hash && document.getElementById(hash === 'look' ? 'general' : hash);
  if (!target) return;
  target.scrollIntoView({ block: 'start' });
  spy.pick(target.id);
  const trash = target.id === 'trash' ? target.querySelector('.trash-body') : null;
  if (trash) drawTrash(/** @type {HTMLElement} */ (trash));
}
