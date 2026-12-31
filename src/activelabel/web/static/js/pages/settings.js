// @ts-check
/* App settings (#867, #4056): one section at a time beside the list of sections (settings_sections.js): General
 * (theme and language), Shortcuts, the installed parts (FiftyOne and the training environment,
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
import { statusBadge } from '../shell/widgets.js';
import { integrationsSection } from './settings_integrations.js';
import { keymapBlock } from './settings_keymap.js';
import { SHOWN_EVENT, settingsSections } from './settings_sections.js';
import { drawTrash, trashSection } from './settings_trash.js';
import { autoResumeCard } from './auto_resume.js';
import { weightsCacheCard } from './weights_cache.js';

/** The languages of the interface, each named in itself. */
const LANGUAGES = [['pt', 'Português'], ['en', 'English']];

/** The themes in the order Continuous Learning shows them: the system first. */
const THEMES_SHOWN = ['system', ...THEMES.filter((th) => th !== 'system')];

/**
 * A row of choices as buttons, the chosen one pressed with a check, as in Continuous Learning (#4056).
 * @param {string} labelId The id of the element that names the group.
 * @param {string} kind What the buttons choose (`theme`, `lang`): their `data-<kind>-choice`.
 * @param {Array<[string, string, Record<string, any>?]>} options The value, text and extra attributes of each choice.
 * @param {string} current The value that is chosen.
 * @param {(value: string) => void} onPick Called with the value of the choice picked.
 * @returns {HTMLElement} The group.
 */
export function choiceButtons(labelId, kind, options, current, onPick) {
  return el('div', { class: 'set-choices', role: 'group', 'aria-labelledby': labelId },
    ...options.map(([value, text, attrs]) => el('button', {
      type: 'button', class: 'btn set-choice', [`data-${kind}-choice`]: value, 'aria-pressed': String(value === current),
      onclick: () => onPick(value), ...(attrs || {}),
    }, text)));
}

/**
 * Presses the button of the value chosen now and releases the others.
 * @param {HTMLElement} group The group of choices.
 * @param {string} kind What the buttons choose (`theme`, `lang`).
 * @param {string} value The value chosen now.
 */
export function pressChoice(group, kind, value) {
  for (const b of group.querySelectorAll(`[data-${kind}-choice]`)) {
    b.setAttribute('aria-pressed', String(b.getAttribute(`data-${kind}-choice`) === value));
  }
}

/**
 * The General section: the Appearance card, with the theme and the language as buttons (#4056).
 * @returns {HTMLElement} The section.
 */
function generalSection() {
  const lang = document.documentElement.lang || 'en';
  const card = el('section', { class: 'card feature-card', 'aria-labelledby': 'set-appearance' },
    el('div', { class: 'feature-head' }, el('h2', { id: 'set-appearance' }, t('settings.appearance'))),
    el('p', { class: 'settings-label', id: 'set-theme-label' }, t('settings.theme')),
    choiceButtons('set-theme-label', 'theme', THEMES_SHOWN.map((th) => [th, t(`settings.theme_${th}`)]), themeChoice(), (v) => { setTheme(v); pressChoice(card, 'theme', v); }),
    el('p', { class: 'settings-label', id: 'set-lang-label' }, t('settings.language')),
    choiceButtons('set-lang-label', 'lang', LANGUAGES.map(([code, name]) => [code, name, { lang: code }]), lang, (code) => { switchLanguage(code); }));
  const section = el('section', { class: 'settings-section', id: 'general', 'aria-label': t('settings.nav_general') },
    el('div', { class: 'feature-cards' }, card));
  /* the header button changes the theme and the language too: the buttons follow them while the page is open */
  const follow = () => {
    if (!section.isConnected) { document.removeEventListener(THEME_EVENT, follow); return; }
    pressChoice(card, 'theme', themeChoice());
  };
  document.addEventListener(THEME_EVENT, follow);
  const followLanguage = () => {
    if (!section.isConnected) { document.removeEventListener(LANGUAGE_EVENT, followLanguage); return; }
    pressChoice(card, 'lang', document.documentElement.lang);
  };
  document.addEventListener(LANGUAGE_EVENT, followLanguage);
  return section;
}

/**
 * The Shortcuts section: the switch of the one-key shortcuts and Change keys (#4055).
 * @returns {HTMLElement} The section.
 */
function shortcutsSection() {
  return el('section', { class: 'settings-section', id: 'shortcuts', 'aria-label': t('settings.nav_shortcuts') },
    el('div', { class: 'feature-cards' },
      el('section', { class: 'card feature-card settings-wide', 'aria-labelledby': 'set-shortcuts' },
        el('div', { class: 'feature-head' }, el('h2', { id: 'set-shortcuts' }, t('settings.shortcuts_title'))),
        oneKeySwitch({ id: 'set-one-key', isOn: () => oneKeyEnabled(), setOn: (on) => storeOneKey(on) }),
        keymapBlock())));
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

/**
 * The sections of the page, in order (General first): the id of each, the key of its name in the list and how it is
 * built.
 * @type {Array<[string, string, () => HTMLElement]>}
 */
const SECTIONS = [
  ['general', 'settings.nav_general', generalSection], ['shortcuts', 'settings.nav_shortcuts', shortcutsSection],
  ['parts', 'settings.nav_parts', partsSection], ['weights', 'settings.nav_weights', weightsSection],
  ['licences', 'settings.nav_licences', licencesSection], ['integrations', 'settings.nav_integrations', integrationsSection],
  ['workspace', 'settings.nav_workspace', workspaceSection], ['trash', 'settings.nav_trash', trashSection],
];

/**
 * Draws App settings (#4056): the list of sections on the left and the section the address names beside it, one at a
 * time. Does nothing without `#settings-root`.
 */
export function initSettings() {
  const root = document.getElementById('settings-root');
  if (!root) return;
  const sections = SECTIONS.map(([id, key, build]) => ({ id, label: () => t(key), node: build() }));
  const trash = sections.find((x) => x.id === 'trash');
  /* the Trash shown again is read again, as the lists of the other pages are when the person comes back to them */
  if (trash) trash.node.addEventListener(SHOWN_EVENT, () => redrawTrash(trash.node));
  const body = el('div', { class: 'settings-body' }, ...sections.map((x) => x.node));
  fill(root, settingsSections(sections), body);
  root.classList.add('settings-layout');
}

/**
 * Reads the Trash again into its section.
 * @param {HTMLElement} section The Trash section.
 */
export function redrawTrash(section) {
  const list = section.querySelector('.trash-body');
  if (list) drawTrash(/** @type {HTMLElement} */ (list));
}
