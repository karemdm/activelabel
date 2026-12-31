// @ts-check
/* The Training step, where the new run lives (#4098): a view of the page in place of the list of the runs, with its own
 * address (`#training/new?family=&network=&size=`), as the CL's Train is a tab of Models. Opening it adds a history
 * entry, so Back closes it; F5 and Forward open it again at the choice the address keeps. */
import { closeRunDetails, dropNewRun, openNewRun } from './new_run.js';
import { isNewAddress, newAddress, newChoiceOf } from './run_address.js';

/**
 * What the step keeps of the new run.
 *
 * @typedef {object} NewRunHost
 * @property {HTMLElement} node The step's panel: its list hides while the new run is shown.
 * @property {object} [newRunEnv] What the step gives the new run (`ensureCatalog`, `ctx`, `catalog`, `projectId`, `load`).
 * @property {import('./new_run_state.js').NewRunState|null} [newRun] The new run shown, null when none is.
 * @property {boolean} [newOpening] Whether a new run is being read (a second click or address waits for it).
 * @property {boolean} [newLinked] Whether the address was there when it opened (F5, a link, Forward): nothing to go back to.
 * @property {HTMLElement|null} [newTrigger] The button that opened it (the focus goes back to it).
 */

/**
 * Shows the new run: puts its address in the history (unless the address already names it) and builds the view.
 *
 * @param {NewRunHost} host The step.
 * @param {HTMLElement|null} trigger The button that opened it, null when the address did.
 * @param {number|null} [version] The dataset version proposed first.
 * @param {object|null} [preset] The configuration of a run to repeat.
 * @returns {Promise<void>} Resolves once the view is shown, or the reason it cannot open is.
 */
export async function showNewRun(host, trigger, version = null, preset = null) {
  if (host.newOpening) return;
  if (host.newRun) dropView(host);   // Repeat while a new run is open: the run repeated replaces it
  host.newLinked = isNewAddress(window.location.hash);
  if (!host.newLinked) window.history.pushState(null, '', newAddress());
  host.newOpening = true;
  host.newTrigger = trigger;
  closeRunDetails();
  /* the step's own object underneath: its `catalog` is read when the new run asks, after `ensureCatalog` */
  const env = Object.assign(Object.create(host.newRunEnv), { node: host.node, show: (view) => showView(host, view), close: () => leaveNewRun(host) });
  try {
    host.newRun = await openNewRun(/** @type {any} */ (env), trigger, version, preset, preset ? {} : newChoiceOf(window.location.hash));
  } finally { host.newOpening = false; }
  if (!host.newRun) leaveAddress(host);   // nothing to train: the address goes back to the list
}

/**
 * Puts the view in the panel, in place of the list.
 *
 * @param {NewRunHost} host The step.
 * @param {HTMLElement} view The view of the new run.
 */
function showView(host, view) {
  host.node.classList.add('tr-new-open');
  host.node.append(view);
}

/**
 * Takes the view away and puts the list back.
 *
 * @param {NewRunHost} host The step.
 */
function dropView(host) {
  if (host.newRun) dropNewRun(host.newRun);
  host.newRun = null;
  host.node.classList.remove('tr-new-open');
}

/**
 * Takes the address of the new run out of the history: back when the page added it, replaced by the list's otherwise.
 *
 * @param {NewRunHost} host The step.
 */
function leaveAddress(host) {
  if (!isNewAddress(window.location.hash)) return;
  if (host.newLinked) window.history.replaceState(null, '', '#training');
  else window.history.back();
}

/**
 * Closes the new run (Cancel, or the run was started): the list comes back with the focus on the button that opened it.
 *
 * @param {NewRunHost} host The step.
 */
export function leaveNewRun(host) {
  dropView(host);
  leaveAddress(host);
  const back = host.newTrigger && host.newTrigger.isConnected && !host.newTrigger.hidden ? host.newTrigger : host.node.querySelector('#tr-new:not([hidden]), .ds-empty-actions .btn');
  if (back) /** @type {HTMLElement} */ (back).focus();
}

/**
 * Follows the address: opens the new run when it names it (F5, Forward, a link) and closes it when it no longer does (Back).
 *
 * @param {NewRunHost} host The step.
 */
export function followNewAddress(host) {
  const wanted = isNewAddress(window.location.hash);
  if (wanted && !host.newRun && !host.newOpening) showNewRun(host, null);
  else if (!wanted && host.newRun) dropView(host);
}
