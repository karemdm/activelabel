// @ts-check
/* The page that imports a whole project from CVAT: choose the server and project, check, then import. */
import { taskBadge, taskPicker } from '../cv/names.js';
import { jobMessage, openToolSetup, statusText, toolName } from '../integrations/tools.js';
import { api, jobFailure } from '../shell/api.js';
import { fiftyoneMissing, fiftyoneMissingNote, loadFeatures, sayFiftyoneMissing } from '../shell/features.js';
import { el, fill, icon } from '../shell/dom.js';
import { fmtDate, num, t, tn, tr } from '../shell/i18n.js';
import { poll } from '../shell/poll.js';
import { toastError } from '../shell/toast.js';
import { classList, emptyState, errorState, problemRow, progressBar } from '../shell/widgets.js';

const SOURCES = ['cvat'];

export function initImport() {
  const fm = {  };

  stage1(fm);
}

function stage1(fm) {
  fm.root = document.getElementById('import-root');
  /* the import from CVAT goes through FiftyOne: without it the page says so first, with the command (#658) */
  loadFeatures().then(() => {
    if (fiftyoneMissing() && fm.root && !fm.root.querySelector('#fo-missing')) fm.root.prepend(fiftyoneMissingNote());
  });
  fm.state = { tools: {}, tool: null, items: null, error: null, search: '', selected: null, job: null, conn: {} };
  fm.sourceBox = el('section', { class: 'card import-source', 'aria-labelledby': 'h-source' });
  fm.listBox = el('section', { class: 'import-main', 'aria-live': 'polite' });
  fm.jobBox = el('section', { class: 'card import-job', 'aria-live': 'polite', hidden: true });
  fill(fm.root, fm.sourceBox, fm.listBox, fm.jobBox);
  fm.poller = poll(() => readJob(fm), { every: 2000, retry: 4000, tries: Infinity, onError: (err) => readFailed(fm, err) });
  drawSource(fm);
  loadTools(fm).then(() => choose(fm, 'cvat'));
}

function ready(fm, tool) {
  return !!(fm.state.tools[tool] && fm.state.tools[tool].configured);
}
/* "Ready" only once the server answered: saved settings alone may point to a server that is down (#634) */
function badge(fm, tool) {
  if (!ready(fm, tool)) return ['todo', 'info', t('annotate.not_ready')];
  if (fm.state.conn[tool] === 'ok') return ['ok', 'check', t('annotate.ready')];
  if (fm.state.conn[tool] === 'failed') return ['bad', 'warning', t('annotate.not_connected')];
  return ['todo', 'info', t('annotate.checking')];
}
async function loadTools(fm) {
  try {
    const list = await api('GET', '/annotation-tools');
    fm.state.tools = {};
    (Array.isArray(list) ? list : []).forEach((x) => { fm.state.tools[x.tool] = x; });
  } catch (err) { toastError(err); }
  drawSource(fm);
}
function drawSource(fm) {
  const focused = document.activeElement && /** @type {HTMLInputElement} */ (document.activeElement).name === 'import-tool' ? /** @type {HTMLInputElement} */ (document.activeElement).value : null;
  fill(fm.sourceBox,
    el('h2', { id: 'h-source' }, t('import.step_source')),
    el('div', { class: 'task-cards tool-cards', role: 'radiogroup', 'aria-labelledby': 'h-source' }, ...SOURCES.map((tool) => {
      const id = `import-tool-${tool}`;
      const ok = ready(fm, tool);
      const [kind, mark, label] = badge(fm, tool);
      const input = el('input', { type: 'radio', name: 'import-tool', id, value: tool, class: 'sr-only' });
      input.checked = tool === fm.state.tool;
      input.addEventListener('change', () => choose(fm, tool));
      return el('div', { class: `tool-card${tool === fm.state.tool ? ' selected' : ''}`, 'data-tool': tool },
        el('label', { for: id, class: 'tool-card-main' },
          input, icon(tool, 28),
          el('span', { class: 'task-card-title' }, toolName(tool)),
          el('span', { class: 'task-card-help' }, t(`import.tool.${tool}.help`))),
        el('div', { class: 'tool-card-foot' },
          el('span', { class: `ready-badge ${kind}` }, icon(mark, 14), label),
          el('button', { type: 'button', class: 'btn small', 'aria-label': t('annotate.setup_for', { tool: toolName(tool) }), onclick: () => setup(fm, tool) },
            ok ? t('annotate.settings') : t('annotate.setup'))));
    })));
  if (focused) { const f = fm.sourceBox.querySelector(`input[value="${focused}"]`); if (f) f.focus(); }
}
function setup(fm, tool) {
  openToolSetup(tool, fm.state.tools[tool], async () => {
    await loadTools(fm);
    if (fm.state.tool === tool) await choose(fm, tool);
  });
}
async function choose(fm, tool) {
  fm.state.tool = tool;
  drawSource(fm);
  await loadItems(fm);
}
async function loadItems(fm) {
  const tool = fm.state.tool;
  fm.state.items = null;
  fm.state.error = null;
  fm.state.selected = null;
  fm.state.search = '';
  if (!ready(fm, tool)) {
    fm.state.error = { status: 400 };
    drawMain(fm);
    return;
  }
  fm.state.conn[tool] = 'checking';
  drawSource(fm);
  drawMain(fm);
  try {
    const data = await api('GET', `/import/${encodeURIComponent(tool)}/projects`);
    fm.state.conn[tool] = 'ok';
    if (tool !== fm.state.tool) return;
    fm.state.items = (data && data.items) || [];
  } catch (err) {
    fm.state.conn[tool] = 'failed';
    if (tool !== fm.state.tool) return;
    fm.state.error = err;
  } finally {
    if (tool === fm.state.tool) drawSource(fm);
  }
  drawMain(fm);
}
// ---- list + side panel
function visible(fm) {
  const q = fm.state.search.trim().toLowerCase();
  return (fm.state.items || []).filter((i) => !q || String(i.name).toLowerCase().includes(q));
}
function itemKey(i) {
  return `${i.kind || 'project'}:${i.id}`;
}
function classCell(classes) {
  const list = classes || [];
  if (!list.length) return el('span', { class: 'muted' }, '—');
  return el('span', { class: 'class-cell' },
    ...list.slice(0, 3).map((c) => el('span', { class: 'chip static' }, c)),
    list.length > 3 ? el('span', { class: 'muted' }, t('import.more_classes', { n: num(list.length - 3) })) : null);
}
function drawMain(fm) {
  if (!fm.state.tool) { fill(fm.listBox); return; }
  const name = toolName(fm.state.tool);
  if (fm.state.error) {
    const notSet = fm.state.error.status === 400;
    if (notSet && !ready(fm, fm.state.tool)) {   // nothing failed: the setup is only pending, and the card above has the button
      fill(fm.listBox, el('div', { class: 'callout', role: 'status' }, icon('info'), el('p', null, t('import.not_configured', { tool: name }))));
      return;
    }
    fill(fm.listBox, errorState({ text: notSet ? t('import.not_configured', { tool: name }) : fm.state.error.message, card: true },
      ...(notSet && ready(fm, fm.state.tool) && fm.state.error.message ? [el('span', { class: 'muted' }, fm.state.error.message)] : []),
      ...(ready(fm, fm.state.tool) ? [el('button', { type: 'button', class: 'btn', onclick: () => loadItems(fm) }, t('import.retry'))] : [])));   // the card above has the one Configurar
    return;
  }
  if (fm.state.items === null) {
    fill(fm.listBox, el('div', { class: 'card' }, el('p', { class: 'muted', role: 'status' }, t('import.loading', { tool: name }))));
    return;
  }
  const search = el('input', { type: 'search', id: 'import-search', autocomplete: 'off', value: fm.state.search, 'aria-label': t('import.search_label'), placeholder: t('import.search_label') });
  const tableBox = el('div', { class: 'import-table-wrap' });
  const hasKind = fm.state.tool === 'cvat' && fm.state.items.some((i) => i.kind);
  const table = (rows) => {
    const sel = fm.state.selected && itemKey(fm.state.selected);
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
        input.addEventListener('change', () => select(fm, i));
        const note = nothing ? el('small', { class: 'row-note' }, t('import.row_empty', { tool: name }))
          : i.linked_to ? el('small', { class: 'row-note' }, t('import.row_linked', { name: i.linked_to.name })) : null;
        return el('tr', { class: `${itemKey(i) === sel ? 'selected' : ''}${nothing ? ' is-disabled' : ''}`.trim(), onclick: (e) => { if (!nothing && e.target !== input) { input.checked = true; select(fm, i); } } },
          el('td', { class: 'name', 'data-label': t('field.name') }, el('label', { for: id }, input, el('span', null, i.name, note ? el('br') : null, note))),
          hasKind ? el('td', { 'data-label': t('import.col_kind') }, i.kind ? el('span', { class: 'badge' }, tr(`import.kind.${i.kind}`, i.kind)) : null) : null,
          el('td', { class: 'num', 'data-label': t('project.images') }, num(i.images)),
          el('td', { 'data-label': t('field.classes') }, classCell(i.classes)),
          el('td', { 'data-label': t('project.created') }, i.created ? fmtDate(i.created) : '—'));
      })));
  };
  const draw = () => {
    const rows = visible(fm);
    fill(tableBox, rows.length ? table(rows) : emptyState('info', { text: fm.state.items.length ? t('import.empty_search') : t('import.empty', { tool: name }), compact: true }));
  };
  search.addEventListener('input', () => { fm.state.search = search.value; draw(); });
  draw();
  const listCard = el('div', { class: 'card import-list' },
    el('div', { class: 'import-list-head' }, el('h2', null, t('import.step_project')), search), tableBox);
  const side = el('aside', { class: 'card import-side', id: 'import-side', 'aria-label': t('import.panel_title') });
  fill(fm.listBox, el('div', { class: 'import-grid' }, listCard, side));
  drawSide(fm, side);
}
function select(fm, item) {
  fm.state.selected = item;
  fm.listBox.querySelectorAll('.import-table tbody tr').forEach((r) => {
    const input = r.querySelector('input');
    r.classList.toggle('selected', !!input && input.value === itemKey(item));
  });
  const side = fm.listBox.querySelector('#import-side');
  drawSide(fm, side);
  if (window.matchMedia('(max-width: 1000px)').matches && side) side.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function drawSide(fm, side) {
  const item = fm.state.selected;
  if (!item) {
    fill(side, el('h2', null, t('import.panel_title')), emptyState('info', { text: t('import.select_hint'), compact: true }));
    return;
  }
  const tool = toolName(fm.state.tool);
  const nameInput = el('input', { id: 'import-name', type: 'text', maxlength: '100', autocomplete: 'off', value: item.name });
  const descInput = el('textarea', { id: 'import-desc', rows: '2', maxlength: '2000', placeholder: t('import.description_ph', { tool, name: item.name }) });
  if (item.linked_to) {   // already linked to a project here: open it, never a second link to the same project (#684)
    fill(side, el('h2', null, t('import.panel_title')), el('p', { class: 'import-picked' }, icon(fm.state.tool, 20), el('strong', null, item.name)),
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
    if (!name) { toastError(new Error(t('new.name_required'))); nameInput.focus(); return; }
    go.disabled = true;
    const json = { tool: fm.state.tool, remote_id: item.id, kind: item.kind || 'project', name };
    /* an empty description becomes the (translated) example shown in the field */
    json.description = descInput.value.trim() || descInput.placeholder;
    if (picker) json.task = picker.get();
    try {
      const job = await api('POST', '/import', { json });
      startJob(fm, job, name);
    } catch (err) {
      go.disabled = false;
      toastError(err);
    }
  });
  fill(side, el('h2', null, t('import.panel_title')), el('p', { class: 'import-picked' }, icon(fm.state.tool, 20), el('strong', null, item.name)), form);
}
// ---- job

function showJobView(fm, on) {
  fm.sourceBox.hidden = on;
  fm.listBox.hidden = on;
  fm.jobBox.hidden = !on;
}
function startJob(fm, job, name) {
  fm.state.job = { id: job.id, name };
  showJobView(fm, true);
  drawJob(fm, job);
  fm.poller.start(2000);
}
async function readJob(fm) {
  const job = await api('GET', `/jobs/${encodeURIComponent(fm.state.job.id)}`);
  drawJob(fm, job);
  return job.status === 'queued' || job.status === 'running';
}
/* a 404 means the job is gone; any other failure is shown and tried again after 4 s */
function readFailed(fm, err) {
  if (err.status === 404) { drawFailed(fm, err.message); return false; }
  toastError(err);
  return undefined;
}
async function cancel(fm, button) {
  button.disabled = true;
  button.textContent = t('import.cancelling');
  try {
    await api('POST', `/jobs/${encodeURIComponent(fm.state.job.id)}/cancel`);
  } catch (err) {
    toastError(err);
    button.disabled = false;
    button.textContent = t('jobs.stop');
  }
}
function backToList(fm) {
  fm.poller.stop();
  fm.state.job = null;
  showJobView(fm, false);
  loadItems(fm);
}
function drawFailed(fm, message) {
  fill(fm.jobBox,
    errorState({ title: t('import.failed_title'), text: message || '', card: true },
      el('button', { type: 'button', class: 'btn primary', onclick: () => backToList(fm) }, t('import.back'))));
}
function drawJob(fm, job) {
  const name = fm.state.job ? fm.state.job.name : '';
  if (job.status === 'queued' || job.status === 'running') {
    const cancelBtn = el('button', { type: 'button', class: 'btn danger-outline' }, t('jobs.stop'));
    cancelBtn.addEventListener('click', () => cancel(fm, cancelBtn));
    fill(fm.jobBox,
      el('h2', null, t('import.progress_title', { name })),
      el('p', { class: 'muted' }, t('import.progress_help')),
      el('div', { class: 'job-progress' }, progressBar(job.done, job.total, t('import.progress_title', { name })),
        el('span', { class: 'muted' }, job.total ? `${num(job.done)} / ${num(job.total)}` : '')),
      el('p', { class: 'job-msg', role: 'status' }, job.message ? jobMessage(job) : statusText(job.status)),
      el('div', { class: 'form-actions' }, cancelBtn));
    return;
  }
  if (job.status === 'done') { drawResult(fm, job.result || {}); return; }
  if (job.status === 'cancelled') {
    fill(fm.jobBox, emptyState('info', { text: t('import.cancelled'), compact: true }),
      el('div', { class: 'form-actions' }, el('button', { type: 'button', class: 'btn primary', onclick: () => backToList(fm) }, t('import.back'))));
    return;
  }
  drawFailed(fm, jobFailure(job) || statusText('failed'));
}
function drawResult(fm, r) {
  const classes = Array.isArray(r.classes) ? r.classes.length : Number(r.classes) || 0;
  const fact = (label, value) => el('div', null, el('dt', null, label), el('dd', null, value));
  const problems = r.problems || [];
  fill(fm.jobBox, ...[
    el('h2', { class: 'ok-title' }, icon('check', 22), t('import.done_title')),
    el('p', null, el('strong', null, r.name || (fm.state.job && fm.state.job.name) || '')),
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
      el('button', { type: 'button', class: 'btn', onclick: () => backToList(fm) }, t('import.another'))),
  ].filter(Boolean));
}
