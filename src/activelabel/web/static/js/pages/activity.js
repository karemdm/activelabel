// @ts-check
/* The Activity page (#1387), /activity: the tabs "Running" (with how many jobs run or wait) and "History". The
 * tab is kept in the address (#history) so a link opens it; both panels stay on the page, so the count of the
 * first tab keeps following the queue while the second is open. */
import { el, fill } from '../shell/dom.js';
import { num, t } from '../shell/i18n.js';
import { historyPanel } from './activity_history.js';
import { runningPanel } from './activity_running.js';

const TABS = ['running', 'history'];

/** Marks one tab as the current one and shows its panel only. */
function select(tabs, panels, name) {
  TABS.forEach((key) => {
    const on = key === name;
    tabs[key].setAttribute('aria-selected', String(on));
    tabs[key].tabIndex = on ? 0 : -1;
    tabs[key].classList.toggle('active', on);
    panels[key].hidden = !on;
  });
  history.replaceState(null, '', name === 'history' ? '#history' : location.pathname + location.search);
}

/**
 * Draws the page in #activity-root.
 * @returns {void}
 */
export function initActivity() {
  const root = document.getElementById('activity-root');
  if (!root) return;
  const label = (key, count) => (key === 'running' ? `${t('activity.tab_running')}${count == null ? '' : ` (${num(count)})`}` : t('activity.tab_history'));
  const tabs = Object.fromEntries(TABS.map((key) => [key, el('button', { type: 'button', class: 'tab', role: 'tab', id: `act-tab-${key}`, 'aria-controls': `act-panel-${key}` }, label(key, null))]));
  const running = runningPanel((rows) => { tabs.running.textContent = label('running', rows.length); });
  const panels = { running, history: el('div', { id: 'act-panel-history', role: 'tabpanel', 'aria-labelledby': 'act-tab-history' }) };
  running.id = 'act-panel-running';
  running.setAttribute('role', 'tabpanel');
  running.setAttribute('aria-labelledby', 'act-tab-running');
  let loaded = false;
  const open = (key) => {
    if (key === 'history' && !loaded) { loaded = true; panels.history.append(historyPanel()); }
    select(tabs, panels, key);
  };
  Object.entries(tabs).forEach(([key, tab]) => { tab.onclick = () => open(key); });
  const list = el('div', { class: 'tabs act-tabs', role: 'tablist', 'aria-label': t('activity.tabs') }, tabs.running, tabs.history);
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const next = TABS[(TABS.indexOf(document.activeElement === tabs.history ? 'history' : 'running') + 1) % TABS.length];
    open(next);
    tabs[next].focus();
  });
  fill(root, list, running, panels.history);
  open(location.hash === '#history' ? 'history' : 'running');
}
