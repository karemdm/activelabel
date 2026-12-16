// @ts-check
/* The Integrations section of the settings (#1432): the one connection to CVAT of the workspace. The address, the user
 * and (in the system keychain) the password or token are set here, once; the projects, Import and Sync use it. The
 * secret is never shown: the server only says whether one is saved. */
import { openToolSetup, serverName, toolName } from '../integrations/tools.js';
import { api, errorParams } from '../shell/api.js';
import { confirmDialog } from '../shell/dialogs.js';
import { el, fill, icon } from '../shell/dom.js';
import { I18N, t } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { statusBadge } from '../shell/widgets.js';

/**
 * The text of the answer of the connection test, in the interface language (by its code), else the server's words.
 * @param {{ok?: boolean, code?: string, message?: string, params?: object}} r The answer of POST /annotation-tools/cvat/test.
 * @returns {string} The text.
 */
export function testText(r) {
  const key = r && r.code === 'test_connected' ? 'annotate.test_connected' : r && r.code ? `error.${r.code}` : '';
  if (key && key in I18N) return t(key, errorParams(r.params));
  return (r && r.message) || (r && r.ok ? t('annotate.test_ok') : t('annotate.test_failed'));
}

/**
 * The facts of a saved connection: the server, the user and where the secret is kept.
 * @param {{url?: string, username?: string}} entry The CVAT entry of GET /annotation-tools (no secret).
 * @returns {HTMLElement} The list.
 */
function connectionFacts(entry) {
  return el('dl', { class: 'facts link-facts' },
    el('div', null, el('dt', null, t('annotate.field_url')), el('dd', null, serverName(entry.url || ''))),
    el('div', null, el('dt', null, t('annotate.field_username')), el('dd', null, entry.username || '—')),
    el('div', null, el('dt', null, t('annotate.field_password')), el('dd', null, t('settings.cvat_secret'))));
}

/**
 * The CVAT card: its state, the way to set up, edit, test and remove the connection.
 * @returns {{node: HTMLElement, load: () => Promise<void>}} The card; `load` reads the connection and draws it.
 */
export function cvatConnectionCard() {
  const name = toolName('cvat');
  const state = { entry: /** @type {any} */ (null) };
  const body = el('div', { class: 'cvat-connection', 'aria-live': 'polite' }, el('p', { class: 'muted' }, t('common.loading')));
  const result = el('p', { class: 'test-result', id: 'set-cvat-result', role: 'status', 'aria-live': 'polite' });
  const node = el('section', { class: 'card feature-card', id: 'set-cvat', 'aria-labelledby': 'set-cvat-title' },
    el('div', { class: 'feature-head' }, el('h3', { id: 'set-cvat-title' }, icon('cvat', 20), name)),
    body, result);
  const say = (kind, text) => { result.className = `test-result${kind ? ` ${kind}` : ''}`; fill(result, ...(kind ? [icon(kind === 'ok' ? 'check' : 'error')] : []), text); };
  const draw = () => {
    const entry = state.entry || {};
    const saved = !!entry.configured;
    const setup = () => openToolSetup('cvat', entry, load);
    const test = async () => {
      say('', t('settings.cvat_testing'));
      try {
        const r = await api('POST', '/annotation-tools/cvat/test');
        say(r && r.ok ? 'ok' : 'bad', testText(r));
      } catch (err) { say('bad', err.message); }
    };
    const remove = async () => {
      const ok = await confirmDialog({ title: t('annotate.forget_title', { tool: name }), text: t('annotate.forget_text'), confirmLabel: t('settings.cvat_remove') });
      if (!ok) return;
      try {
        await api('DELETE', '/annotation-tools/cvat');
        toast(t('annotate.forgotten', { tool: name }), 'success', 3000);
        say('', '');
        await load();
      } catch (err) { toastError(err); }
    };
    fill(body,
      el('p', { class: 'muted' }, saved ? t('settings.cvat_help') : t('settings.cvat_none')),
      saved ? el('p', null, statusBadge('ok', t('settings.cvat_saved'))) : null,
      saved ? connectionFacts(entry) : null,
      el('div', { class: 'form-actions' },
        saved ? el('button', { type: 'button', class: 'btn danger-outline', id: 'set-cvat-remove', onclick: remove }, t('settings.cvat_remove')) : null,
        saved ? el('button', { type: 'button', class: 'btn', id: 'set-cvat-test', onclick: test }, t('settings.cvat_test')) : null,
        el('button', { type: 'button', class: saved ? 'btn' : 'btn primary', id: 'set-cvat-edit', onclick: setup }, saved ? t('settings.cvat_edit') : t('sync.cta', { tool: name }))));
  };
  const load = async () => {
    try {
      const list = await api('GET', '/annotation-tools');
      state.entry = (Array.isArray(list) ? list : []).find((x) => x.tool === 'cvat') || null;
    } catch (err) { toastError(err); }
    draw();
  };
  return { node, load };
}

/**
 * The Integrations section of the settings page.
 * @returns {HTMLElement} The section.
 */
export function integrationsSection() {
  const card = cvatConnectionCard();
  card.load();
  return el('section', { class: 'settings-section', id: 'integrations', 'aria-labelledby': 'integrations-title' },
    el('h2', { id: 'integrations-title' }, t('settings.integrations_title')),
    el('p', { class: 'muted' }, t('settings.integrations_help')),
    el('div', { class: 'feature-cards' }, card.node));
}
