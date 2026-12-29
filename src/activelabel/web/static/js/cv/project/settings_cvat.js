// @ts-check
/* The CVAT section of the project settings (#1392): which CVAT project this project is linked to, when it was last
 * compared, "Compare now" and, in the menu, "Unlink". The connection itself (address, user, password) is the one of the
 * workspace, set up in the settings of the app; without it the section only says so and leads there. */
import { INTEGRATIONS_URL, isHttp, toolName } from '../../integrations/tools.js';
import { api } from '../../shell/api.js';
import { confirmDialog } from '../../shell/dialogs.js';
import { el, fill, icon } from '../../shell/dom.js';
import { fmtDateTime, num, t, tn } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

export { INTEGRATIONS_URL };

/** Where the comparison with CVAT is reviewed and applied. */
export const COMPARE_ADDRESS = '#annotations/sync';

/**
 * The link of the project with CVAT, if it has one.
 * @param {{links?: Array<{tool: string}>}} ctx The page context.
 * @returns {any} The link record or undefined.
 */
export const cvatLink = (ctx) => (ctx.links || []).find((l) => l.tool === 'cvat');

/**
 * What the section shows for the state of the project and of the connection.
 * @param {boolean} configured Whether the workspace has a connection to CVAT.
 * @param {boolean} linked Whether the project is linked to a CVAT project.
 * @returns {'connect' | 'link' | 'linked'} `connect`: no connection (leads to the settings of the app); `link`: connected but not linked; `linked`: linked.
 */
export function cvatState(configured, linked) {
  if (linked) return 'linked';
  return configured ? 'link' : 'connect';
}

/**
 * Starts the comparison and opens the place where it is reviewed. `create` makes the CVAT project when there is none.
 * @param {any} page The project page (`startSync`).
 * @param {boolean} create True to make the CVAT project when there is none.
 * @returns {Promise<void>}
 */
async function compare(page, create) {
  try {
    await page.startSync('cvat', create ? { create: true } : {});
    location.hash = COMPARE_ADDRESS;
  } catch (err) { toastError(err); }
}

/**
 * Forgets the link after asking; the project in CVAT is not touched.
 * @param {any} page The project page (`projectId`, `refreshProject`).
 * @param {() => void} redraw Draws the section again.
 * @returns {Promise<void>}
 */
async function unlink(page, redraw) {
  const name = toolName('cvat');
  const ok = await confirmDialog({ title: t('sync.unlink_title', { tool: name }), text: t('sync.unlink_text', { tool: name }), confirmLabel: t('sync.unlink') });
  if (!ok) return;
  try {
    await api('DELETE', `/projects/${page.projectId}/links/cvat`);
    toast(t('sync.unlinked', { tool: name }), 'success', 4000);
    await page.refreshProject();
    redraw();
  } catch (err) { toastError(err); }
}

/**
 * The facts of a link: the CVAT project, the images linked, the last comparison and the images changed here and not sent.
 * @param {any} link The CVAT link of the project (`url`, `remote_name`, `images`, `last_sync`).
 * @param {number} unsent How many images were changed here and not sent.
 * @param {boolean} [gone] Whether the CVAT project was deleted there (no link to it).
 * @returns {HTMLElement} The list of facts.
 */
function linkFacts(link, unsent, gone = false) {
  const name = toolName('cvat');
  const target = gone ? el('span', { class: 'muted' }, t('sync.remote_deleted', { name: link.remote_name || name })) /* no link to a deleted project */
    : isHttp(link.url)
    ? el('a', { href: link.url, target: '_blank', rel: 'noopener' }, link.remote_name || name, ' ', icon('external', 14))
    : el('span', null, link.remote_name || name);
  return el('dl', { class: 'facts link-facts' },
    el('div', null, el('dt', null, t('sync.remote_project', { tool: name })), el('dd', null, target)),
    el('div', null, el('dt', null, t('sync.images_linked')), el('dd', null, num(link.images || 0))),
    el('div', null, el('dt', null, t('sync.last')), el('dd', null, link.last_sync ? fmtDateTime(link.last_sync) : t('sync.never'))),
    unsent ? el('div', null, el('dt', null, t('ps.cvat_unsent')), el('dd', null, tn('annotator.unsent', unsent))) : null);
}

/**
 * The CVAT section.
 * @param {{ctx: any, projectId: number, startSync: Function, refreshProject: () => Promise<boolean>}} page The page object.
 * @param {string} id The id of the section (the anchor of the subnavigation).
 * @returns {{node: HTMLElement, load: () => Promise<void>, draw: () => void, refresh: () => Promise<void>}} The section; `load` (also `refresh`, when the page is shown again) reads the connection and the images not sent, then draws; `draw` redraws.
 */
export function cvatSection(page, id) {
  const state = { configured: false, unsent: 0, loaded: false, gone: false };
  const body = el('div', { class: 'ps-cvat', 'aria-live': 'polite' }, el('p', { class: 'muted' }, t('common.loading')));
  const node = el('section', { class: 'settings-section ps-section', id, 'aria-labelledby': `${id}-title` },
    el('h2', { id: `${id}-title` }, t('ps.nav_cvat')), body);
  const draw = () => {
    if (!state.loaded) return;
    const name = toolName('cvat');
    const link = cvatLink(page.ctx);
    const kind = cvatState(state.configured, !!link);
    if (kind === 'connect') {
      fill(body, el('p', { class: 'muted' }, t('ps.cvat_connect', { tool: name })),
        el('div', { class: 'ps-actions' }, el('a', { class: 'btn', id: 'ps-cvat-connect', href: INTEGRATIONS_URL }, t('ps.cvat_connect_button'))));
    } else if (kind === 'link') {
      fill(body, el('p', { class: 'muted' }, t('ps.cvat_not_linked', { tool: name })),
        el('div', { class: 'ps-actions' }, el('button', { type: 'button', class: 'btn primary', id: 'ps-cvat-link', onclick: () => compare(page, true) }, t('ps.cvat_link', { tool: name }))));
    } else {
      fill(body, linkFacts(link, state.unsent, state.gone),
        state.gone ? el('p', { class: 'muted', id: 'ps-cvat-gone', role: 'status' }, t('error.remote_gone')) : null,
        el('div', { class: 'ps-actions' },
          state.gone ? null : el('button', { type: 'button', class: 'btn primary', id: 'ps-cvat-compare', onclick: () => compare(page, false) }, t('ps.cvat_compare')),
          el('button', { type: 'button', class: state.gone ? 'btn primary' : 'btn', id: 'ps-cvat-unlink', onclick: () => unlink(page, () => { state.unsent = 0; draw(); }) }, t('sync.unlink'))));
    }
  };
  const load = async () => {
    try {
      const tools = await api('GET', '/annotation-tools');
      state.configured = (Array.isArray(tools) ? tools : []).some((x) => x.tool === 'cvat' && x.configured);
      const unsent = cvatLink(page.ctx) ? await api('GET', `/projects/${page.projectId}/sync/cvat/unsent`) : null;
      state.unsent = unsent && unsent.linked ? unsent.count : 0;
      const first = cvatLink(page.ctx) && state.configured ? await api('GET', `/projects/${page.projectId}/tasks?jobs=false&limit=1`) : null;
      state.gone = !!first && (first.tasks || []).some((x) => x.cvat === 'remote_gone');   // CVAT answered the task list without the project (#3475)
    } catch (err) {
      toastError(err);
    }
    state.loaded = true;
    draw();
  };
  return { node, load, draw, refresh: load };
}
