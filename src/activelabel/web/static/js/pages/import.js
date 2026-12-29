// @ts-check
/* The page that imports a whole project from CVAT: choose the server and project, check, then import. */
import { DRAWER_QUERY } from '../shell/breakpoints.js';
import { taskBadge, taskPicker } from '../cv/common/names.js';
import { INTEGRATIONS_FROM_IMPORT_URL, jobMessage, statusText, toolName } from '../integrations/tools.js';
import { api, jobFailure } from '../shell/api.js';
import { fiftyoneMissing, fiftyoneMissingNote, loadFeatures, sayFiftyoneMissing } from '../shell/features.js';
import { el, fill, icon } from '../shell/dom.js';
import { fmtDate, num, t, tn, tr } from '../shell/i18n.js';
import { scrollToNode } from '../shell/motion.js';
import { poll } from '../shell/poll.js';
import { toastError } from '../shell/toast.js';
import { classList, emptyState, errorState, fieldError, problemRow, progressBar } from '../shell/widgets.js';

const SOURCES = ['cvat'];

/**
 * The state of the import page, shared by its helpers.
 * @typedef {object} ImportPage
 * @property {HTMLElement} root The element of the page.
 * @property {{tools: Record<string, *>, tool: string|null, items: any[]|null, error: *, search: string, selected: *, job: *, conn: Record<string, *>}} state
 *   The tools and their connections, the projects of the chosen one, the search, the project chosen and the job.
 * @property {HTMLElement} sourceBox The state of the connection to the server.
 * @property {HTMLElement} listBox The projects of the server.
 * @property {HTMLElement} jobBox The progress and the result of the import.
 * @property {*} poller Follows the import job.
 */

export function initImport() {
  const root = document.getElementById('import-root');
  /* the import from CVAT goes through FiftyOne: without it the page says so first, with the command (#658) */
  loadFeatures().then(() => {
    if (fiftyoneMissing() && root && !root.querySelector('#fo-missing')) root.prepend(fiftyoneMissingNote());
  });
  /** @type {ImportPage} */
  const page = {
    root,
    state: { tools: {}, tool: null, items: null, error: null, search: '', selected: null, job: null, conn: {} },
    sourceBox: el('section', { class: 'card import-source', 'aria-labelledby': 'h-source' }),
    listBox: el('section', { class: 'import-main', 'aria-live': 'polite' }),
    jobBox: el('section', { class: 'card import-job', 'aria-live': 'polite', hidden: true }),
    poller: null,
  };
  fill(page.root, page.sourceBox, page.listBox, page.jobBox);
  page.poller = poll(() => readJob(page), { every: 2000, retry: 4000, tries: Infinity, onError: (err) => readFailed(page, err) });
  drawSource(page);
  loadTools(page).then(() => { page.state.tool = 'cvat'; return loadItems(page); });
}

/**
 * Whether a tool has its login saved.
 * @param {ImportPage} page The page.
 * @param {string} tool The tool.
 * @returns {boolean} True when configured.
 */
function ready(page, tool) {
  return !!(page.state.tools[tool] && page.state.tools[tool].configured);
}
/**
 * "Ready" only once the server answered: saved settings alone may point to a server that is down (#634).
 * @param {ImportPage} page The page.
 * @param {string} tool The tool.
 * @returns {[string, string, string]} The state, the icon and the text of the badge.
 */
function badge(page, tool) {
  if (!page.state.tools[tool]) return ['todo', 'info', t('annotate.checking')];   // the list of tools has not answered: not "Set up needed" yet
  if (!ready(page, tool)) return ['todo', 'info', t('annotate.not_ready')];
  if (page.state.conn[tool] === 'ok') return ['ok', 'check', t('annotate.ready')];
  if (page.state.conn[tool] === 'failed') return ['bad', 'warning', t('annotate.not_connected')];
  return ['todo', 'info', t('annotate.checking')];
}
/** @param {ImportPage} page */
async function loadTools(page) {
  try {
    const list = await api('GET', '/annotation-tools');
    page.state.tools = {};
    (Array.isArray(list) ? list : []).forEach((x) => { page.state.tools[x.tool] = x; });
  } catch (err) { toastError(err); }
  drawSource(page);
}
/**
 * The state of the connection to the source: one line with its name, whether it is ready and the way to its settings
 * (CVAT is the only source, so there is nothing to choose).
 * @param {ImportPage} page The page.
 * @returns {void}
 */
function drawSource(page) {
  fill(page.sourceBox,
    el('h2', { id: 'h-source' }, t('import.step_source')),
    ...SOURCES.map((tool) => {
      const [kind, mark, label] = badge(page, tool);
      return el('div', { class: 'import-source-line', 'data-tool': tool },
        icon(tool, 22), el('strong', null, toolName(tool)),
        el('span', { class: `ready-badge ${kind}` }, icon(mark, 14), label),
        page.state.tools[tool]
          ? el('a', { class: 'btn small', href: INTEGRATIONS_FROM_IMPORT_URL, 'aria-label': t('annotate.setup_for', { tool: toolName(tool) }) },
            ready(page, tool) ? t('annotate.settings') : t('annotate.setup'))
          : null);
    }));
}
/** @param {ImportPage} page */
async function loadItems(page) {
  const tool = page.state.tool;
  page.state.items = null;
  page.state.error = null;
  page.state.selected = null;
  page.state.search = '';
  if (!ready(page, tool)) {
    page.state.error = { status: 400 };
    drawMain(page);
    return;
  }
  page.state.conn[tool] = 'checking';
  drawSource(page);
  drawMain(page);
  try {
    const data = await api('GET', `/import/${encodeURIComponent(tool)}/projects`);
    page.state.conn[tool] = 'ok';
    if (tool !== page.state.tool) return;
    page.state.items = (data && data.items) || [];
  } catch (err) {
    page.state.conn[tool] = 'failed';
    if (tool !== page.state.tool) return;
    page.state.error = err;
  } finally {
    if (tool === page.state.tool) drawSource(page);
  }
  drawMain(page);
}
// ---- list + side panel
/**
 * The items of the list that match the search.
 * @param {ImportPage} page The page.
 * @returns {any[]} The items.
 */
function visible(page) {
  const q = page.state.search.trim().toLowerCase();
  return (page.state.items || []).filter((i) => !q || String(i.name).toLowerCase().includes(q));
}
/**
 * The key that tells one listed item from another (kind and id).
 * @param {any} i The item.
 * @returns {string} The key.
 */
function itemKey(i) {
  return `${i.kind || 'project'}:${i.id}`;
}
/**
 * The cell with the classes of an item, or a dash when it has none.
 * @param {string[]|null|undefined} classes The class names.
 * @returns {HTMLElement} The cell.
 */
function classCell(classes) {
  const list = classes || [];
  if (!list.length) return el('span', { class: 'muted' }, '—');
  return el('span', { class: 'class-cell' },
    ...list.slice(0, 3).map((c) => el('span', { class: 'chip static', translate: 'no' }, c)),
    list.length > 3 ? el('span', { class: 'muted' }, t('import.more_classes', { n: num(list.length - 3) })) : null);
}
/**
 * @param {ImportPage} page
 * @returns {void}
 */
function drawMain(page) {
  if (!page.state.tool) { fill(page.listBox); return; }
  const name = toolName(page.state.tool);
  if (page.state.error) {
    const { code } = /** @type {{code?: string}} */ (page.state.error);
    const notSet = page.state.error.status === 400 && (!code || code === 'tool_not_configured');   // a login CVAT refused (also a 400) is not "not set up"
    if (notSet && !ready(page, page.state.tool)) {   // nothing failed: the setup is only pending, and the card above says so and has the button
      fill(page.listBox, el('section', { class: 'card import-list is-waiting', 'aria-labelledby': 'h-project' },   // the next step stays in sight (#3699)
        el('h2', { id: 'h-project' }, t('import.step_project')), el('p', { class: 'muted' }, t('import.waiting', { tool: name }))));
      return;
    }
    fill(page.listBox, errorState({ text: notSet ? t('import.not_configured', { tool: name }) : page.state.error.message, card: true },
      ...(notSet && ready(page, page.state.tool) && page.state.error.message ? [el('span', { class: 'muted' }, page.state.error.message)] : []),
      ...(ready(page, page.state.tool) ? [el('button', { type: 'button', class: 'btn', onclick: () => loadItems(page) }, t('import.retry'))] : [])));   // the card above has the one Configurar
    return;
  }
  if (page.state.items === null) {
    fill(page.listBox, el('div', { class: 'card' }, el('p', { class: 'muted', role: 'status' }, t('import.loading', { tool: name }))));
    return;
  }
  const search = el('input', { type: 'search', id: 'import-search', autocomplete: 'off', value: page.state.search, 'aria-label': t('import.search_label'), placeholder: t('import.search_label') });
  const tableBox = el('div', { class: 'import-table-wrap' });
  const hasKind = page.state.tool === 'cvat' && page.state.items.some((i) => i.kind);
  const table = (rows) => {
    const sel = page.state.selected && itemKey(page.state.selected);
    return el('table', { class: 'import-table' },
      el('caption', { class: 'sr-only' }, t('import.list_label', { tool: name })),
      el('thead', null, el('tr', null,
        el('th', { scope: 'col' }, t('field.name')),
        hasKind ? el('th', { scope: 'col' }, t('import.col_kind')) : null,
        el('th', { scope: 'col', class: 'num' }, t('project.images')),
        el('th', { scope: 'col' }, t('field.classes')),
        el('th', { scope: 'col' }, t('project.created')))),
      el('tbody', null, ...rows.map((i) => {
        const id = `import-row-${itemKey(i).replace(/\W/g, '_')}`;
        const nothing = i.images === 0;   // empty: marked and off, with the reason, instead of failing later (#634)
        const input = el('input', { type: 'radio', name: 'import-item', id, value: itemKey(i), disabled: nothing });
        input.checked = itemKey(i) === sel;
        input.addEventListener('change', () => select(page, i));
        const note = nothing ? el('small', { class: 'row-note' }, t('import.row_empty', { tool: name }))
          : i.linked_to ? el('small', { class: 'row-note' }, t('import.row_linked', { name: i.linked_to.name })) : null;
        return el('tr', { class: `${itemKey(i) === sel ? 'selected' : ''}${nothing ? ' is-disabled' : ''}`.trim(), onclick: (e) => { if (!nothing && e.target !== input) { input.checked = true; select(page, i); } } },
          el('td', { class: 'name', 'data-label': t('field.name') }, el('label', { for: id }, input, el('span', null, i.name, note ? el('br') : null, note))),
          hasKind ? el('td', { 'data-label': t('import.col_kind') }, i.kind ? el('span', { class: 'badge' }, tr(`import.kind.${i.kind}`, i.kind)) : null) : null,
          el('td', { class: 'num', 'data-label': t('project.images') }, num(i.images)),
          el('td', { 'data-label': t('field.classes') }, classCell(i.classes)),
          el('td', { 'data-label': t('project.created') }, i.created ? fmtDate(i.created) : '—'));
      })));
  };
  const draw = () => {
    const rows = visible(page);
    fill(tableBox, rows.length ? table(rows) : emptyState('info', { text: page.state.items.length ? t('projects.none_found') : t('import.empty', { tool: name }), compact: true }));
  };
  search.addEventListener('input', () => { page.state.search = search.value; draw(); });
  draw();
  const listCard = el('div', { class: 'card import-list' },
    el('div', { class: 'import-list-head' }, el('h2', null, t('import.step_project')), search), tableBox);
  const side = el('aside', { class: 'card import-side', id: 'import-side', 'aria-label': t('import.panel_title') });
  fill(page.listBox, el('div', { class: 'import-grid' }, listCard, side));
  drawSide(page, side);
}
/**
 * Selects an item of the list and draws its side panel.
 * @param {ImportPage} page The page.
 * @param {any} item The item.
 */
function select(page, item) {
  page.state.selected = item;
  page.listBox.querySelectorAll('.import-table tbody tr').forEach((r) => {
    const input = r.querySelector('input');
    r.classList.toggle('selected', !!input && input.value === itemKey(item));
  });
  const side = page.listBox.querySelector('#import-side');
  drawSide(page, side);
  if (window.matchMedia(DRAWER_QUERY).matches && side) scrollToNode(side, 'nearest');
}
/**
 * Draws the side panel: the form that imports the item selected, or the hint to select one.
 * @param {ImportPage} page The page.
 * @param {any} side The panel (an element).
 */
function drawSide(page, side) {
  const item = page.state.selected;
  if (!item) {
    fill(side, el('h2', null, t('import.panel_title')), emptyState('info', { text: t('import.select_hint'), compact: true }));
    return;
  }
  const tool = toolName(page.state.tool);
  const nameInput = el('input', { id: 'import-name', type: 'text', maxlength: '100', autocomplete: 'off', value: item.name });
  const nameError = fieldError(nameInput, 'import-name-error');   // marked on the field until the name changes
  const descInput = el('textarea', { id: 'import-desc', rows: '2', maxlength: '2000', placeholder: t('import.description_ph', { tool, name: item.name }) });
  if (item.linked_to) {   // already linked to a project here: open it, never a second link to the same project (#684)
    fill(side, el('h2', null, t('import.panel_title')), el('p', { class: 'import-picked' }, icon(page.state.tool, 20), el('strong', null, item.name)),
      el('p', { class: 'callout-line', role: 'status' }, icon('info'), el('span', null, t('import.already', { name: item.linked_to.name }))),
      el('div', { class: 'form-actions' }, el('a', { class: 'btn primary big', href: `/projects/${encodeURIComponent(item.linked_to.id)}` }, t('import.open_existing'))));
    return;
  }
  const needTask = !(item.classes || []).length;
  const picker = needTask ? taskPicker('import-task', 'detection') : null;
  const empty = item.images === 0;   // nothing to import: say it before the import fails (#634)
  const go = el('button', { type: 'submit', class: 'btn primary big', disabled: empty }, t('import.start'));
  const form = el('form', { class: 'form', novalidate: true },
    el('div', { class: 'field' }, el('label', { for: 'import-name' }, t('field.name')), nameInput),
    el('div', { class: 'field' }, el('label', { for: 'import-desc' }, t('field.description')), descInput),
    el('p', { class: 'callout-line' }, icon('info'), el('span', null, t('import.summary', { tool }))),
    picker ? el('fieldset', { class: 'field' }, el('legend', null, t('import.task_title')), el('p', { class: 'hint' }, t('import.task_help')), picker.node) : null,
    empty ? el('p', { class: 'callout-line', role: 'status' }, icon('warning'), el('span', null, t(`import.no_images.${item.kind || 'project'}`, { tool }))) : null,
    el('div', { class: 'form-actions' }, go));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (sayFiftyoneMissing()) return;
    const name = nameInput.value.trim();
    if (!name) { nameError.show(t('error.project_name_empty')); return; }
    go.disabled = true;
    const json = { tool: page.state.tool, remote_id: item.id, kind: item.kind || 'project', name };
    /* an empty description becomes the (translated) example shown in the field */
    json.description = descInput.value.trim() || descInput.placeholder;
    if (picker) json.task = picker.get();
    try {
      const job = await api('POST', '/import', { json });
      startJob(page, job, name);
    } catch (err) {
      go.disabled = false;
      toastError(err);
    }
  });
  fill(side, el('h2', null, t('import.panel_title')), el('p', { class: 'import-picked' }, icon(page.state.tool, 20), el('strong', null, item.name)), form);
}
// ---- job

/**
 * Shows the progress of the job, or the list again.
 * @param {ImportPage} page The page.
 * @param {boolean} on True for the job's view.
 */
function showJobView(page, on) {
  page.sourceBox.hidden = on;
  page.listBox.hidden = on;
  page.jobBox.hidden = !on;
}
/**
 * Shows a job just started and follows it.
 * @param {ImportPage} page The page.
 * @param {any} job The job.
 * @param {string} name The name of what is imported.
 */
function startJob(page, job, name) {
  page.state.job = { id: job.id, name };
  showJobView(page, true);
  drawJob(page, job);
  page.poller.start(2000);
}
/**
 * Reads the job once and draws it.
 * @param {ImportPage} page The page.
 * @returns {Promise<boolean>} True while the job is queued or running.
 */
async function readJob(page) {
  const job = await api('GET', `/jobs/${encodeURIComponent(page.state.job.id)}`);
  drawJob(page, job);
  return job.status === 'queued' || job.status === 'running';
}
/**
 * A 404 means the job is gone; any other failure is shown and tried again after 4 s.
 * @param {ImportPage} page The page.
 * @param {any} err The error of the read.
 * @returns {boolean|undefined} False to stop reading (the job is gone), undefined to try again.
 */
function readFailed(page, err) {
  if (err.status === 404) { drawFailed(page, err.message); return false; }
  toastError(err);
  return undefined;
}
/**
 * Asks to stop the job.
 * @param {ImportPage} page The page.
 * @param {HTMLButtonElement} button The Stop button (disabled while it asks).
 * @returns {Promise<void>} Resolves when asked (or failed).
 */
async function cancel(page, button) {
  button.disabled = true;
  button.textContent = t('import.cancelling');
  try {
    await api('POST', `/jobs/${encodeURIComponent(page.state.job.id)}/cancel`);
  } catch (err) {
    toastError(err);
    button.disabled = false;
    button.textContent = t('jobs.stop');
  }
}
/** @param {ImportPage} page */
function backToList(page) {
  page.poller.stop();
  page.state.job = null;
  showJobView(page, false);
  loadItems(page);
}
/**
 * Draws the failure of the import.
 * @param {ImportPage} page The page.
 * @param {string} message Why it failed.
 */
function drawFailed(page, message) {
  fill(page.jobBox,
    errorState({ title: t('import.failed_title'), text: message || '', card: true },
      el('button', { type: 'button', class: 'btn primary', onclick: () => backToList(page) }, t('import.back'))));
}
/**
 * Draws the job: its progress, its result, or why it stopped.
 * @param {ImportPage} page The page.
 * @param {any} job The job.
 */
function drawJob(page, job) {
  const name = page.state.job ? page.state.job.name : '';
  if (job.status === 'queued' || job.status === 'running') {
    const cancelBtn = el('button', { type: 'button', class: 'btn danger-outline' }, t('jobs.stop'));
    cancelBtn.addEventListener('click', () => cancel(page, cancelBtn));
    fill(page.jobBox,
      el('h2', null, t('import.progress_title', { name })),
      el('p', { class: 'muted' }, t('import.progress_help')),
      el('div', { class: 'job-progress' }, progressBar(job.done, job.total, t('import.progress_title', { name })),
        el('span', { class: 'muted' }, job.total ? `${num(job.done)} / ${num(job.total)}` : '')),
      el('p', { class: 'job-msg', role: 'status' }, job.message ? jobMessage(job) : statusText(job.status)),
      el('div', { class: 'form-actions' }, cancelBtn));
    return;
  }
  if (job.status === 'done') { drawResult(page, job.result || {}); return; }
  if (job.status === 'cancelled') {
    fill(page.jobBox, emptyState('info', { text: t('import.cancelled'), compact: true }),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn primary', onclick: () => backToList(page) }, t('import.back'))));
    return;
  }
  drawFailed(page, jobFailure(job) || statusText('failed'));
}
/**
 * Draws what the import made: the project, its counts and its problems.
 * @param {ImportPage} page The page.
 * @param {any} r The result of the job.
 */
function drawResult(page, r) {
  const classes = Array.isArray(r.classes) ? r.classes.length : Number(r.classes) || 0;
  const fact = (label, value) => el('div', null, el('dt', null, label), el('dd', null, value));
  const problems = r.problems || [];
  fill(page.jobBox, ...[
    el('h2', { class: 'ok-title' }, icon('check', 22), t('import.done_title')),
    el('p', null, el('strong', null, r.name || (page.state.job && page.state.job.name) || '')),
    el('dl', { class: 'facts result-facts' },
      fact(t('import.detected_task'), r.task ? taskBadge(r.task) : '—'),
      fact(t('project.images'), [tn('images.added', r.images_added || 0), r.images_rejected ? ` · ${tn('images.rejected', r.images_rejected)}` : '']),
      fact(t('project.annotations'), tn('import.labels', r.labels || 0)),
      classes ? fact(t('field.classes'), tn('import.classes', classes)) : null),
    Array.isArray(r.classes) && r.classes.length ? classList(r.classes) : null,
    r.linked === undefined ? null : el('p', { class: `report-line ${r.linked ? 'ok' : 'warn'}` }, icon(r.linked ? 'check' : 'warning'), t(r.linked ? 'import.linked' : 'import.not_linked')),   // what the link allows right away (docs/SYNC.md)
    problems.length ? el('div', { class: 'problems-box' }, el('h3', null, t('import.problems')), el('ul', { class: 'problems plain' }, ...problems.map(problemRow))) : null,
    el('div', { class: 'form-actions' },
      r.project_id ? el('a', { class: 'btn primary big', href: `/projects/${encodeURIComponent(r.project_id)}` }, t('import.open')) : null,
      el('button', { type: 'button', class: 'btn', onclick: () => backToList(page) }, t('import.another'))),
  ].filter(Boolean));
}
