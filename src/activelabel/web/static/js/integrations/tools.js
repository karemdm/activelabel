// @ts-check
/* The annotation tools (CVAT, FiftyOne): names, statuses, job progress messages, badges, the login setup
 * dialog and the CVAT audit. */
import { api, errorParams } from '../shell/api.js';
import { confirmDialog, openModal } from '../shell/dialogs.js';
import { el, fill, icon, safeHref } from '../shell/dom.js';
import { I18N, t, tn, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';

/**
 * "Imported from CVAT"; the remote name is the tooltip.
 * @param {any} origin Where the project was imported from (`tool`, `remote_name`).
 * @returns {HTMLElement|null} The badge, or null for a project not imported.
 */
export const originBadge = (origin) => {
  if (!origin || !origin.tool) return null;
  const known = TOOLS.includes(origin.tool);
  const label = known ? t('project.imported_from', { tool: toolName(origin.tool) }) : t('project.origin_removed');
  return el('span', { class: 'badge origin-badge', title: origin.name ? String(origin.name) : label, tabindex: '0', 'aria-label': origin.name ? `${label}: ${origin.name}` : label },
    icon(known ? origin.tool : 'info', 14), label);
};

/**
 * "Linked to CVAT"; the remote project name is the tooltip.
 * @param {any} link The link to the tool (`tool`, `remote_name`).
 * @returns {HTMLElement} The badge.
 */
export const linkBadge = (link) => {
  const known = TOOLS.includes(link.tool);
  const label = known ? t('project.linked_to', { tool: toolName(link.tool) }) : t('project.link_removed');
  return el('span', { class: 'badge origin-badge link-badge', title: link.remote_name ? String(link.remote_name) : label, tabindex: '0', 'aria-label': link.remote_name ? `${label}: ${link.remote_name}` : label },
    icon(known ? link.tool : 'info', 14), label);
};

/** The tools a project can be linked to. */
export const TOOLS = ['fiftyone', 'cvat'];

/* tools that run edit sessions; a session of another one (an old workspace may hold one) can only be closed */
export const SESSION_TOOLS = ['fiftyone'];

/** Where the connection to CVAT is set up (the only place with its form). */
export const INTEGRATIONS_URL = '/settings#integrations';

/** The same, opened from the Import page: the section then offers the way back to it (#3465). */
export const INTEGRATIONS_FROM_IMPORT_URL = '/settings?from=import#integrations';

/** The address the form of a tool proposes (by tool); a tool without one asks for it. */
export const DEFAULT_URLS = { cvat: 'https://app.cvat.ai' };

/**
 * A tool this version no longer has (an old workspace may still mention one) is named generically
 * @param {string} tool The tool.
 * @returns {string} The text.
 */
export const toolName = (tool) => (TOOLS.includes(tool) ? tr(`annotate.tool.${tool}`, tool) : t('annotate.tool_removed'));

/**
 * The text of the state of a job.
 * @param {string} status The state the server reports.
 * @returns {string} The text (the state itself when unknown).
 */
export const statusText = (status) => tr(`job.status.${status}`, status);

/* progress messages the server writes in English; the ones that carry a tool name are matched by shape */
/** @type {Array<[RegExp, string]>} */
const JOB_MESSAGE_SHAPES = [
  [/^Listing (.+) data$/, 'jobmsg.listing'],
  [/^Reading annotations from (\w+)$/, 'jobmsg.reading_annotations_from'],
  [/^Reading (\w+)$/, 'jobmsg.reading'],
  [/^Writing to (\w+)$/, 'jobmsg.writing'],
  [/^Sending to (\w+)$/, 'jobmsg.sending'],
];

/**
 * A job's progress message in the interface language (the text itself when it is not a known one). The steps of
 *  the training environment come as codes: `train_env_create`, and `train_env_install:<package>,<package>`.
 * @param {{message?: string}|null} job The job.
 * @returns {string} The message.
 */
export const jobMessage = (job) => {
  const m = String((job && job.message) || '');
  const port = /^Starting the FiftyOne App on port (\d+)$/.exec(m);   // the port being tried (#3223)
  if (port) return t('jobmsg.fiftyone_port', { port: port[1] });
  const install = /^train_env_install:(.+)$/.exec(m);
  if (install) return t('md.installing', { pkg: install[1].split(',').join(', ') });
  for (const [shape, key] of JOB_MESSAGE_SHAPES) {
    const found = shape.exec(m);
    /* only a known tool fits: "Reading annotations" is a message of its own, not "Reading <tool>" (#3450) */
    if (found && TOOLS.includes(found[1].toLowerCase())) return t(key, { tool: toolName(found[1].toLowerCase()) });
  }
  return tr(`jobmsg.${m}`, m);
};

/**
 * The text of the state of an edit session.
 * @param {string} st The state the server reports.
 * @returns {string} The text (`?` when none).
 */
export const statusLabel = (st) => tr(`annotate.status.${st}`, st || '?');

/**
 * Whether an address is an http or https one that can be linked.
 * @param {string} u The address.
 * @returns {boolean} True when it is safe to link.
 */
export const isHttp = (u) => safeHref(u) !== null;

/**
 * The host of a server address (the address itself when it cannot be read).
 * @param {string} url The address of the server.
 * @returns {string} The host.
 */
export const serverName = (url) => {
  try { return new URL(url).host; } catch (e) { return String(url); }
};

/**
 * The number of images of a session or a task.
 * @param {{images?: *}} s What lists them (an array, or their count).
 * @returns {number} The count.
 */
export const imagesOf = (s) => (Array.isArray(s.images) ? s.images.length : Number(s.images) || 0);

/** Read-only dialog with the tasks of the CVAT server, per project and the loose ones grouped by name. */
export function openCvatAudit() {
  const body = el('div', { class: 'audit-body', 'aria-live': 'polite' }, el('p', { class: 'muted' }, t('audit.loading')));
  const dlg = el('dialog', { class: 'dialog wide', 'aria-label': t('audit.title') },
    el('div', { class: 'dialog-body' },
      el('h2', null, t('audit.title')),
      el('p', { class: 'muted' }, t('audit.intro')),
      body,
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn', onclick: () => dlg.close() }, t('common.close')))));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg);
  api('GET', '/cvat/audit').then((data) => show(body, data), (err) => fill(body, el('p', { class: 'test-result bad' }, icon('error'), err.message)));
}

/**
 * The list of tasks of a group of the audit, each a link when it has an address.
 * @param {any[]} tasks The tasks.
 * @returns {HTMLElement} The list.
 */
function taskList(tasks) {
  return el('ul', { class: 'plain audit-tasks' }, ...tasks.map((x) => el('li', null,
  isHttp(x.url) ? el('a', { href: x.url, target: '_blank', rel: 'noopener' }, x.name || `#${x.id}`) : el('span', null, x.name),
  el('span', { class: 'muted small' }, tn('annotate.images_n', x.size)))));
}
/**
 * One group of the audit: its summary and the tasks in it.
 * @param {any[]} summary The nodes of the summary line.
 * @param {any[]} tasks The tasks of the group.
 * @returns {HTMLElement} The details element.
 */
function group(summary, tasks) {
  return el('details', { class: 'audit-group' },
  el('summary', null, ...summary, el('span', { class: 'count' }, tn('audit.tasks_n', tasks.length))),
  tasks.length ? taskList(tasks) : el('p', { class: 'muted small' }, t('audit.no_tasks')));
}
/**
 * Fills the audit dialog with what the CVAT server holds: its projects, with their tasks, and the loose tasks.
 *
 * @param {HTMLElement} body The body of the dialog.
 * @param {{projects: any[], loose: any[], missing?: string[]}} data The answer of the audit.
 */
function show(body, data) {
  const inProjects = data.projects.reduce((a, p) => a + p.tasks.length, 0);
  const loose = data.loose.reduce((a, g) => a + g.tasks.length, 0);
  fill(body,
    ...(data.missing || []).map((what) => el('p', { class: 'report-line warn' }, icon('warning'), t('audit.missing', { what: tr(`audit.missing_${what}`, what) }))),   // an old CVAT lacks one of the lists
    el('p', { class: 'audit-summary' }, [
      tn('audit.summary_projects', data.projects.length),
      tn('audit.summary_inprojects', inProjects),
      tn('audit.summary_loose', loose),
    ].join(' · ')),
    el('h3', null, t('audit.projects')),
    data.projects.length
      ? el('div', { class: 'audit-groups' }, ...data.projects.map((p) => group([
          el('span', { class: 'audit-name' }, p.name || `#${p.id}`),
          p.linked_to ? el('span', { class: 'badge' }, icon('check', 14), t('audit.linked', { name: p.linked_to.name })) : null,
        ], p.tasks)))
      : el('p', { class: 'muted' }, t('audit.no_projects')),
    el('h3', null, t('audit.loose')),
    el('p', { class: 'muted small' }, t('audit.loose_help')),
    data.loose.length
      ? el('div', { class: 'audit-groups' }, ...data.loose.map((g) => group([el('code', null, g.pattern)], g.tasks)))
      : el('p', { class: 'report-line ok' }, icon('check'), t('audit.no_loose')));
}

/**
 * Whether an error is about the address typed (it is then shown under the field, not in a toast, #634).
 * @param {any} err The error.
 * @returns {boolean} True when it is about the address.
 */
export const isUrlError = (err) => !!err && (err.urlField === true || ['url_invalid', 'url_has_credentials', 'url_required', 'cvat_url_invalid'].includes(err.code));

/**
 * The controls of the setup dialog of a tool.
 *
 * @typedef {object} SetupControls
 * @property {HTMLInputElement} urlInput The address.
 * @property {HTMLInputElement|null} userInput The user name (CVAT only).
 * @property {HTMLInputElement} secretInput The password or token.
 * @property {HTMLElement} urlError What is wrong with the address, under its field.
 * @property {HTMLElement} message The result of the last save or test.
 * @property {HTMLButtonElement} closeBtn The button that closes the dialog.
 * @property {HTMLElement} secretHelp The help under the password or token.
 * @property {HTMLButtonElement} saveBtn The submit button: it saves, then tests what it saved.
 * @property {HTMLButtonElement} testBtn The link that tests the saved connection, saving nothing.
 * @property {HTMLButtonElement} forgetBtn The button that removes the connection.
 */

/**
 * Makes the controls of the setup dialog of a tool.
 *
 * @param {string} tool The tool (`cvat` or `fiftyone`).
 * @param {{url?: string, username?: string, configured?: boolean}} entry What is saved for the tool now.
 * @returns {SetupControls} The controls.
 */
function setupControls(tool, entry) {
  const urlInput = el('input', { id: 'tool-url', type: 'text', inputmode: 'url', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', value: entry.url || '', placeholder: DEFAULT_URLS[tool] || '', 'aria-describedby': 'tool-url-help' });
  const userInput = tool === 'cvat' ? el('input', { id: 'tool-user', type: 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', value: entry.username || '' }) : null;
  const secretInput = el('input', { id: 'tool-secret', type: 'password', autocomplete: 'off', placeholder: entry.configured ? '••••••••' : null, 'aria-describedby': 'tool-secret-help' });
  const urlError = el('p', { class: 'field-error', id: 'tool-url-error', role: 'alert', hidden: true });
  const message = el('p', { class: 'test-result', role: 'status', 'aria-live': 'polite' });
  const closeBtn = el('button', { type: 'button', class: 'btn' }, t('common.cancel'));
  const secretHelp = el('p', { id: 'tool-secret-help', class: 'hint' }, entry.configured ? t('annotate.secret_saved') : t('annotate.secret_help'));
  const saveBtn = el('button', { type: 'submit', class: 'btn primary' }, t('annotate.test'));
  const testBtn = el('button', { type: 'button', class: 'link-btn', id: 'tool-retest' }, t('settings.cvat_test'));
  const forgetBtn = el('button', { type: 'button', class: 'btn danger-outline' }, t('annotate.forget'));
  forgetBtn.hidden = !entry.configured;
  testBtn.hidden = !entry.configured;   // only a saved connection can be tested without saving
  return { urlInput, userInput, secretInput, urlError, message, closeBtn, secretHelp, saveBtn, testBtn, forgetBtn };
}

/**
 * The title of the setup dialog: the words of the button that opens it (#4046).
 *
 * @param {string} tool The tool (`cvat` or `fiftyone`).
 * @param {{configured?: boolean}} entry What is saved for the tool now.
 * @returns {string} The title.
 */
export const setupTitle = (tool, entry) => t(entry && entry.configured ? 'settings.cvat_edit' : 'sync.cta', { tool: toolName(tool) });

/**
 * The dialog around the controls of the setup of a tool.
 *
 * @param {string} tool The tool (`cvat` or `fiftyone`).
 * @param {SetupControls} controls The controls.
 * @param {string} title The title of the dialog.
 * @returns {HTMLDialogElement} The dialog.
 */
function setupDialog(tool, controls, title) {
  const { urlInput, userInput, secretInput, urlError, message, closeBtn, secretHelp, saveBtn, testBtn, forgetBtn } = controls;
  const secretLabel = tool === 'cvat' ? t('annotate.field_password') : t('annotate.field_token');
  return el('dialog', { class: 'dialog tool-setup', 'aria-label': title },
    el('form', { class: 'dialog-body form', method: 'dialog' },
      el('h2', null, title),
      el('p', { class: 'muted' }, t(`annotate.setup_help.${tool}`)),
      el('div', { class: 'field' }, el('label', { for: 'tool-url' }, t('annotate.field_url')), urlInput,
        el('p', { id: 'tool-url-help', class: 'hint' }, t('annotate.url_help')), urlError),
      userInput ? el('div', { class: 'field' }, el('label', { for: 'tool-user' }, t('annotate.field_username')), userInput) : null,
      el('div', { class: 'field' }, el('label', { for: 'tool-secret' }, secretLabel), secretInput, secretHelp),
      el('div', { class: 'tool-result-row' }, message, testBtn),
      el('div', { class: 'form-actions' }, forgetBtn, closeBtn, saveBtn)));
}

/**
 * The connection test's answer in the interface language (by its code), else the server's own words.
 *
 * @param {{ok?: boolean, code?: string, params?: object, message?: string}} r The answer of the test.
 * @returns {string} The text to show.
 */
export function testText(r) {
  const key = r && r.code === 'test_connected' ? 'annotate.test_connected' : r && r.code ? `error.${r.code}` : '';
  if (key && key in I18N) return t(key, errorParams(r.params));
  return (r && r.message) || (r && r.ok ? t('annotate.test_ok') : t('annotate.test_failed'));
}

/**
 * Shows the result of a connection test at the foot of the setup dialog.
 *
 * @param {HTMLElement} message The line of the result.
 * @param {boolean} ok Whether the connection works.
 * @param {string} text What to say.
 * @returns {void}
 */
function showTestResult(message, ok, text) {
  message.className = `test-result ${ok ? 'ok' : 'bad'}`;
  fill(message, icon(ok ? 'check' : 'error'), text);
}

/**
 * Opens the dialog that saves the address and the credentials of a tool.
 * @param {string} tool The tool (`cvat` or `fiftyone`).
 * @param {object|undefined} entry What is saved for the tool now.
 * @param {() => void} onChange Called after the setup was saved or removed.
 * @returns {void}
 */
export function openToolSetup(tool, entry, onChange) {
  entry = entry || {};
  const controls = setupControls(tool, entry);
  const { urlInput, userInput, secretInput, urlError, message, closeBtn, secretHelp, saveBtn, testBtn, forgetBtn } = controls;
  const dlg = setupDialog(tool, controls, setupTitle(tool, entry));
  closeBtn.addEventListener('click', () => dlg.close());

  const values = () => {
    const body = { url: urlInput.value.trim() };
    if (userInput) body.username = userInput.value.trim();
    if (secretInput.value) body.secret = secretInput.value;
    return body;
  };
  const store = async () => {
    const body = values();
    if (!body.url) { const err = /** @type {Error & {urlField?: boolean}} */ (new Error(t('error.url_required'))); err.urlField = true; throw err; }
    const saved = await api('PUT', `/annotation-tools/${tool}`, { json: body });
    /* the secret is in the keyring now: the empty field says so instead of looking lost */
    secretInput.value = '';
    secretInput.placeholder = '••••••••';
    secretHelp.textContent = t('annotate.secret_saved');
    return saved;
  };
  /* a problem of the dialog stays in the dialog: under the address when it is about the address */
  const showError = (err) => {
    if (isUrlError(err)) {
      message.className = 'test-result';
      message.textContent = '';   // the "Testing…" of a test the address stopped is gone
      urlError.textContent = err.message;
      urlError.hidden = false;
      urlInput.setAttribute('aria-invalid', 'true');
      urlInput.setAttribute('aria-describedby', 'tool-url-help tool-url-error');
      urlInput.focus();
      return;
    }
    message.className = 'test-result bad';
    fill(message, icon('error'), err.message);
    if (err.code === 'secret_required') secretInput.focus();
  };
  message.id = 'tool-result';
  const clearMessage = () => { message.className = 'test-result'; message.textContent = ''; urlInput.removeAttribute('aria-invalid'); urlInput.setAttribute('aria-describedby', 'tool-url-help'); urlError.hidden = true; };
  for (const input of [urlInput, userInput, secretInput]) if (input) input.addEventListener('input', clearMessage);   // a message about the old value must not stay
  const busy = (on) => { [saveBtn, testBtn, forgetBtn].forEach((b) => { b.disabled = on; }); };
  /* one test of what is saved; after a save, a failure still says the connection was saved (#634, #4046) */
  const runTest = async (afterSave) => {
    message.className = 'test-result';
    message.textContent = t(afterSave ? 'annotate.testing' : 'settings.cvat_testing');
    let ok = false;
    let text = '';
    try {
      const r = await api('POST', `/annotation-tools/${tool}/test`);
      ok = !!(r && r.ok);
      text = testText(r);
    } catch (err) { text = err.message; }
    showTestResult(message, ok, ok || !afterSave ? text : t('annotate.saved_test_failed', { reason: text }));
  };
  dlg.querySelector('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!urlInput.value.trim()) { showError(Object.assign(new Error(t('error.url_required')), { urlField: true })); return; }   // nothing is sent: no "Testing…"
    busy(true);
    message.className = 'test-result';
    message.textContent = t('annotate.testing');
    try { await store(); } catch (err) { showError(err); busy(false); return; }
    /* saved: a CVAT that is down or a wrong password only makes the test fail, the connection stays saved */
    forgetBtn.hidden = false;
    testBtn.hidden = false;
    closeBtn.textContent = t('common.close');   // saved already: nothing to cancel
    try {
      await runTest(true);
      if (onChange) await onChange();   // the page shows the new address even when the test failed
    } catch (err) { /* the dialog already says what was saved and tested */ } finally { busy(false); }
  });
  testBtn.addEventListener('click', async () => {
    busy(true);
    try { await runTest(false); } finally { busy(false); }
  });
  forgetBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({ title: t('annotate.forget_title', { tool: toolName(tool) }), text: t('annotate.forget_text'), confirmLabel: t('annotate.forget') });
    if (!ok) return;
    busy(true);
    try {
      await api('DELETE', `/annotation-tools/${tool}`);
      if (onChange) await onChange();
      dlg.close();
      toast(t('annotate.forgotten', { tool: toolName(tool) }), 'success', 3000);
    } catch (err) { toastError(err); } finally { busy(false); }
  });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  openModal(dlg, { dirty: true });   // an address or a password typed is not lost by Esc, X or Back (#852)
  urlInput.focus();
}
