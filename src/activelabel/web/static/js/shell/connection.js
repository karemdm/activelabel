// @ts-check
/* The warning at the top of the page content while the server cannot be reached: it says so once, asks the server again
   every 5 s (or at once with its button) and goes away with a short message when the server answers. */
import { api } from './api.js';
import { el, icon } from './dom.js';
import { t } from './i18n.js';
import { onConnection } from './online.js';
import { poll } from './poll.js';
import { toast } from './toast.js';

const PING_EVERY = 5000;

/**
 * Adds the connection warning to the page.
 *
 * @returns {HTMLElement} The warning, hidden while the server answers.
 */
export function initConnection() {
  /* any answer counts: the API layer marks the page connected again, and the loops of the page read at once */
  const pinger = poll(async () => { await api('GET', '/queue'); return false; }, { every: PING_EVERY, tries: Infinity });
  const banner = el('div', { class: 'conn-banner', role: 'status', hidden: true },
    icon('warning', 18),
    el('span', { class: 'conn-text' }, t('conn.lost')),
    el('button', { type: 'button', class: 'btn small', onclick: () => pinger.start() }, t('conn.retry')));
  (document.getElementById('main') || document.body).prepend(banner);   // in the page, above its content: it covers no panel
  onConnection((up) => {
    banner.hidden = up;
    if (up) {
      pinger.stop();
      toast(t('conn.back'), 'success', 4000);
    } else if (!pinger.running) {
      pinger.start(PING_EVERY);
    }
  });
  return banner;
}
