// @ts-check
/* The project page follows its address (#step/tab) when it changes without a reload: a link, Back or Forward. */
import { OVERVIEW, SETTINGS, STEPS, hashParts } from '../cv/project/stepper.js';
import { runFromHash } from '../cv/training/run_address.js';
import { closeOpenDialogs } from '../shell/dialogs.js';

/**
 * Puts the address back on the step and tab shown (a window with changes was kept open, so the page did not move).
 * @param {{ctx: {tab: string, subtabs: Record<string, {current: () => string}>}}} view The project page.
 */
function restoreAddress(view) {
  const tabs = view.ctx.subtabs[view.ctx.tab];
  history.replaceState(null, '', `#${view.ctx.tab}${tabs ? `/${tabs.current()}` : ''}`);
}

/**
 * Moves the page to the step and tab of the address. A window left open (a question, a form) must not stay on top of
 * another step or tab, so it closes first; a form with changes asks, and "Keep editing" stays where it was (#852).
 * @param {{ctx: {tab: string, subtabs: Record<string, {current: () => string, select: (tab: string) => void}>, panels?: Record<string, any>}, showTab: (step: string, scrollToPanel?: boolean, fromAddress?: boolean) => void}} view The project page. The settings are one page of sections: an address inside them goes to the section through `panels.settings.follow`.
 * @returns {Promise<void>}
 */
export async function followHash(view) {
  const [step, tab] = hashParts();
  if (!(STEPS.includes(step) || step === OVERVIEW || step === SETTINGS)) return;
  const tabs = view.ctx.subtabs[step];
  /* the same step: only its tab may change (a link "#images/tasks", Back or Forward); an unknown tab is ignored */
  if (step === view.ctx.tab) {
    if (step === SETTINGS && view.ctx.panels?.settings?.follow) { view.ctx.panels.settings.follow(); return; }   // the sections of the settings are one page: the address moves to one of them
    if (!tabs || !tab || tab === tabs.current()) return;
    if (!(await closeOpenDialogs())) { restoreAddress(view); return; }
    tabs.select(tab);
    if (tabs.current() !== tab) restoreAddress(view);   // an unknown tab: the address says the tab shown (#3699)
    return;
  }
  /* #training/run/3 opens the detail of a run by itself (#2304): that dialog is the page's, not a leftover to close */
  if (!(await closeOpenDialogs(runFromHash(location.hash) ? 'dialog.tr-run-detail' : ''))) { restoreAddress(view); return; }
  if (tabs && tab) tabs.select(tab);
  view.showTab(step, false, true);   // the address already names the step: no new history entry (#2565)
}
