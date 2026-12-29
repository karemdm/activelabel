// @ts-check
/* The installed parts (#658, light install #218): FiftyOne is an extra of the Python package and the training
 * packages live in their own environment. GET /api/features says what is there; the settings page (#867) shows
 * both, with the command that adds FiftyOne and the removal of the training environment (DELETE
 * /api/training/environment), and the download of the diagnostics package (GET /api/diagnostics, #849).
 * The buttons that need FiftyOne ask `fiftyoneMissing()` and, when it is missing, say why and how to add it
 * instead of failing when pressed. */
import { api } from './api.js';
import { confirmDialog } from './dialogs.js';
import { el, fill, icon } from './dom.js';
import { fmtBytes, t, tn, tr } from './i18n.js';
import { toast } from './toast.js';
import { errorState } from './widgets.js';

let current = null;   // the last answer of GET /features (null until it came)
let pending = null;
const buttons = new Set();   // the FiftyOne buttons of the page (#675), marked when the answer comes

/**
 * Reads what is installed (once; `force` reads again). Resolves with the answer, or null when it failed.
 * @param {boolean} [force] Read again even if an answer is already known.
 * @returns {Promise<any|null>} The answer of `GET /features`, or null when it failed.
 */
export function loadFeatures(force = false) {
  if (!pending || force) pending = api('GET', '/features').then((f) => { current = f; markAll(); return f; }).catch(() => null);
  return pending;
}

/**
 * The last known answer (null before it came).
 * @returns {any|null} The answer of `GET /features`, or null before it came.
 */
export const features = () => current;

/**
 * Sets the known answer (tests, and after a removal that answered with the new state).
 * @param {any} f The new answer of `GET /features`.
 */
export const setFeatures = (f) => { current = f; pending = Promise.resolve(f); markAll(); };

/**
 * Whether FiftyOne is known not to be installed (unknown counts as installed: the server still says it).
 * @returns {boolean} True when FiftyOne is known not to be installed.
 */
export const fiftyoneMissing = () => !!current && !!current.fiftyone && current.fiftyone.installed === false;

/**
 * The command that installs FiftyOne.
 * @returns {string} The install command.
 */
export const fiftyoneInstall = () => (current && current.fiftyone && current.fiftyone.install) || 'pip install "activelabel[fiftyone] @ <URL of the wheel of the release>"';

/**
 * Copies a text to the clipboard (with the old fallback where the clipboard API is refused). Resolves true/false.
 * @param {string} text The text to copy.
 * @returns {Promise<boolean>} Whether it was copied.
 */
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* falls back below */ }
  const area = el('textarea', { class: 'sr-only', 'aria-hidden': 'true', tabindex: '-1' }, text);
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  area.remove();
  return ok;
}

/**
 * A command in a box with a Copy button.
 * @param {string} command The command to show and copy.
 * @returns {HTMLElement} The box.
 */
const commandBox = (command) => el('div', { class: 'cmd-box' },
  el('code', null, command),
  el('button', { type: 'button', class: 'btn small', onclick: async () => toast(t((await copyText(command)) ? 'features.copied' : 'features.copy_failed'), 'info', 2500) },
    icon('copy', 14), t('features.copy')));

/** Every how many ms the page asks again while the size of the training environment is being measured. */
const SIZE_POLL_MS = 1500;

/** Where the settings page shows the installed parts. */
const SETTINGS_PARTS = '/settings#parts';

/**
 * Why a FiftyOne button is not available, with the command and a way to the installed parts (#658).
 * @returns {HTMLElement} The note.
 */
export const fiftyoneMissingNote = () => el('div', { class: 'fo-missing', id: 'fo-missing' },
  el('p', { class: 'report-line' }, icon('info', 16), t('features.fo_missing')),
  commandBox(fiftyoneInstall()),
  el('a', { class: 'btn small link-btn', href: SETTINGS_PARTS }, t('features.see')));

/**
 * The toast a FiftyOne button gives when pressed without FiftyOne: it stays until closed, so the command can be
 *  read and copied (#675). Returns true when FiftyOne was missing.
 * @returns {boolean} True when FiftyOne is missing (the toast was shown).
 */
export function sayFiftyoneMissing() {
  if (!fiftyoneMissing()) return false;
  toast(t('features.fo_missing_short', { install: fiftyoneInstall() }), 'info', 0);
  return true;
}

/**
 * Marks one button: dimmed and aria-disabled (not disabled, so a tap still says why) while FiftyOne is missing.
 * @param {HTMLElement} button The FiftyOne button.
 */
function mark(button) {
  const off = fiftyoneMissing();
  button.classList.toggle('is-unavailable', off);
  if (off) {
    button.setAttribute('aria-disabled', 'true');
    button.title = t('features.fo_missing_short', { install: fiftyoneInstall() });
  } else if (button.dataset.foMarked) {
    button.removeAttribute('aria-disabled');
    button.removeAttribute('title');
  }
  if (off) button.dataset.foMarked = '1';
}
/** Marks every registered button. A button made before its panel is in the page is kept; one that was in the page
 *  and left it (a redraw) is forgotten. */
function markAll() {
  for (const b of [...buttons]) {
    if (b.isConnected) b.dataset.foAttached = '1';
    else if (b.dataset.foAttached) { buttons.delete(b); continue; }
    mark(b);
  }
}

/**
 * Registers a button that needs FiftyOne (#675): it is marked now and whenever what is installed is known again.
 *  Returns the button.
 * @template {HTMLElement} T
 * @param {T} button The button.
 * @returns {T} The same button.
 */
export function fiftyoneButton(button) {
  buttons.add(button);
  mark(button);
  return button;
}

/**
 * A folder path that may break only after a separator ("\\" or "/", a `<wbr>` there), never in the middle of a name.
 * @param {string} path The path.
 * @returns {(string|HTMLElement)[]} Text pieces and `<wbr>` elements, to put inside one element.
 */
export function breakablePath(path) {
  const pieces = String(path || '').split(/(?<=[\\/])/);
  return pieces.flatMap((piece, k) => (k < pieces.length - 1 ? [piece, el('wbr')] : [piece]));
}

/**
 * A 501 fiftyone_not_installed from the server (the page did not know yet): remember it, mark the buttons and say
 *  how to install, in a toast that stays. Returns true when it was that error.
 * @param {any} err The error of the request.
 * @returns {boolean} Whether it was that error.
 */
export function fiftyoneError(err) {
  if (!err || err.code !== 'fiftyone_not_installed') return false;
  const install = (err.params && err.params.install) || fiftyoneInstall();
  current = { ...(current || {}), fiftyone: { ...((current && current.fiftyone) || {}), installed: false, install } };
  markAll();
  toast(t('features.fo_missing_short', { install }), 'info', 0);
  return true;
}

/**
 * The card of FiftyOne: whether it is installed and, if not, how to install it.
 * @param {any} fo What the server tells of FiftyOne (`installed`, `version`, `provides`, `install`).
 * @returns {HTMLElement} The card.
 */
function fiftyoneCard(fo) {
  const installed = !!fo.installed;
  return el('section', { class: 'card feature-card', 'aria-labelledby': 'feat-fo' },
    el('div', { class: 'feature-head' },
      el('h3', { id: 'feat-fo' }, icon('fiftyone', 20), 'FiftyOne'),
      el('span', { class: `sbadge${installed ? ' sbadge-applied' : ''}` }, icon(installed ? 'check' : 'info', 14),
        installed ? t('features.installed_version', { version: fo.version || '?' }) : t('features.not_installed'))),
    el('p', { class: 'muted' }, t('features.fo_help')),
    el('h4', null, t('features.fo_provides')),
    el('ul', { class: 'plain feature-list' }, ...(fo.provides || []).map((p) => el('li', null, icon(installed ? 'check' : 'close', 14), tr(`features.provides.${p}`, p)))),
    installed ? null : el('h4', null, t('features.fo_how')),
    installed ? null : commandBox(fo.install || fiftyoneInstall()),
    installed ? null : el('p', { class: 'hint' }, t('features.fo_restart')));
}

/**
 * The card of the training environment: its packages and size, and the button that removes it.
 * @param {any} env What the server tells of the environment.
 * @param {Function} redraw Draws the page again after the environment changed.
 * @returns {HTMLElement} The card.
 */
function environmentCard(env, redraw) {
  const error = el('p', { class: 'tr-form-error', role: 'alert', hidden: true });
  const packages = Object.entries(env.packages || {});
  const size = env.size_pending ? null : fmtBytes(env.bytes || 0);   // null while the server still measures the folder
  const remove = el('button', { type: 'button', class: 'btn danger-outline', id: 'feat-env-remove', onclick: async () => {
    error.hidden = true;
    remove.disabled = true;
    try {
      /* the dialog stays open, "Working…", until the folder is gone (it can take tens of seconds) */
      const done = await confirmDialog({
        title: t('features.env_remove_title'),
        text: size ? t('features.env_remove_text', { size }) : t('features.env_remove_text_pending'),
        confirmLabel: t('features.env_remove'),
        work: async () => setFeatures(await api('DELETE', '/training/environment', { json: { confirm: true } })),
      });
      if (!done) { remove.disabled = false; return; }
      toast(size ? t('features.env_removed', { size }) : t('features.env_removed_plain'), 'success', 5000);
      redraw();
    } catch (err) {
      remove.disabled = false;
      error.textContent = err.message || String(err);
      error.hidden = false;
    }
  } }, icon('trash', 16), t('features.env_remove'));
  return el('section', { class: 'card feature-card', 'aria-labelledby': 'feat-env' },
    el('div', { class: 'feature-head' },
      el('h3', { id: 'feat-env' }, icon('chart', 20), t('features.env_title')),
      el('span', { class: `sbadge${env.exists ? ' sbadge-applied' : ''}` }, icon(env.exists ? 'check' : 'info', 14),
        env.exists ? (size ? t('features.env_size', { size }) : t('features.env_size_pending')) : t('features.not_installed'))),
    el('p', { class: 'muted' }, t(env.exists ? 'features.env_help' : 'features.env_none')),
    env.exists ? el('dl', { class: 'facts' },
      el('div', null, el('dt', null, t('features.env_path')), el('dd', null, el('code', null, ...breakablePath(env.path || ''))))) : null,
    env.exists && packages.length ? el('details', { class: 'feature-packages' },
      el('summary', null, tn('features.env_packages_n', packages.length)),
      el('ul', { class: 'plain feature-list mono-list' }, ...packages.sort(([a], [b]) => a.localeCompare(b)).map(([name, version]) => el('li', null, `${name} ${version}`)))) : null,
    env.exists ? el('div', { class: 'form-actions' }, remove) : null,
    error);
}

/** The diagnostics card: the zip with the server log, versions, queue, jobs, integrity check and training
 *  environment, without secrets (#849).
 *  @param {object} [o] The options.
 *  @param {boolean} [o.wide] Whether the card takes a whole row of the cards (the settings page, #2636).
 *  @returns {HTMLElement} The card. */
export function diagnosticsCard({ wide = false } = {}) {
  return el('section', { class: `card feature-card${wide ? ' settings-wide' : ''}`, 'aria-labelledby': 'feat-diag' },
    el('div', { class: 'feature-head' }, el('h3', { id: 'feat-diag' }, icon('download', 20), t('features.diag_title'))),
    el('p', { class: 'muted' }, t('features.diag_help')),
    el('div', { class: 'form-actions' },
      el('a', { class: 'btn', id: 'feat-diag-download', href: '/api/diagnostics', download: '' }, icon('download', 16), t('features.diag_download'))));
}

/**
 * Draws the installed parts (FiftyOne and the training environment) in `body`, after reading them again.
 * @param {HTMLElement} body Where to draw the cards.
 */
export async function drawFeatures(body) {
  fill(body, el('p', { class: 'muted' }, t('common.loading')));
  const draw = (f) => {
    if (!f) { fill(body, errorState(t('common.load_failed'))); return; }
    fill(body, fiftyoneCard(f.fiftyone || {}), environmentCard(f.training_environment || {}, () => draw(features())));
    /* the size of the environment is measured in the background: ask again until it is known */
    if (f.training_environment && f.training_environment.size_pending) {
      setTimeout(async () => { if (body.isConnected) draw(await loadFeatures(true)); }, SIZE_POLL_MS);
    }
  };
  draw(await loadFeatures(true));
}
