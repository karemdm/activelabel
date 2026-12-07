// @ts-check
/* Step 1, Images: the gallery and the tasks and jobs of the project. The New task dialog (files and videos) is in
 * new_task.js, and what opens in CVAT or FiftyOne in task_open.js. */
import { galleryFilters } from './gallery_filters.js';
import { imageGrid, openLightbox } from './grid.js';
import { THUMB_SIZE, thumbLabels } from './thumb_labels.js';
import { integrityCard } from './integrity.js';
import { nextTaskNumber, partName } from './names.js';
import { newTaskDialog } from './new_task.js';
import { taskOpening } from './task_open.js';
import { dropEntries } from './upload_report.js';
import { toolName } from '../integrations/tools.js';
import { api, errorParams } from '../shell/api.js';
import { confirmDialog, menuButton, once } from '../shell/dialogs.js';
import { add, el, fill, icon } from '../shell/dom.js';
import { fmtDateTime, nf1, num, t, tn, tr } from '../shell/i18n.js';
import { toast, toastError } from '../shell/toast.js';
import { dropZone, progressBar } from '../shell/widgets.js';

export function imagesPanel(page) {
  const { ctx, hasImages, jobStarted, projectId, refreshCounts, refreshProject, showTab, tabsView } = page;
  const node = el('section', { class: 'panel', id: 'panel-images', 'aria-labelledby': 'h-images' });
  const panel = { node, mounted: false };
  /* the dialog that makes a task from files or a video; after a task was made the page redraws itself here */
  const newTask = newTaskDialog(page, {
    onTasksChanged: async () => {
      await refreshProject();
      await loadTasks();
      grid.reload();
      if (ctx.panels.curation.mounted) ctx.panels.curation.refresh();
    },
    onClassesApplied: async () => { await refreshProject(); grid.reload(); refreshCounts(); },
  });
  const openNewTask = newTask.open;
  const { openItems, canEditInApp, canEditPoints, editImage, editImages } = taskOpening(page);

  // ---- tasks (cards), and the filter of the grid
  let tasks = [];
  /** @type {{task: *, job: *, dataset: *, ids?: *}} */
  let filter = { task: null, job: null, dataset: null, ids: null }; // dataset: {n, part|fold} set from step 4; ids: {list, model, text} the worst images of a model (step 6), or a list named by `text` (next images, #149)
  let renaming = null; // id of the task being renamed
  let renameDraft = null; // text typed so far (kept if the cards are redrawn)
  const expanded = new Set();
  let focusAfter = null; // selector to focus once the cards are drawn

  /* every image of the project is excluded: the gallery says so and sends the person to the Excluded tab */
  const excludedCount = () => ((ctx.project || {}).counts || {}).excluded || 0;
  const allExcluded = () => excludedCount() > 0 && !((ctx.project || {}).counts || {}).active;
  const excludedNote = el('div', { class: 'callout', role: 'status', hidden: true });
  function drawExcludedNote() {
    excludedNote.hidden = !allExcluded();
    if (excludedNote.hidden) return;
    fill(excludedNote, icon('info'), el('div', null,
      el('p', null, tn('images.all_excluded', excludedCount())),
      el('button', { type: 'button', class: 'btn primary', id: 'gallery-view-excluded', onclick: () => { showTab('curation', true); if (ctx.panels.curation) ctx.panels.curation.showExcluded(); } }, t('images.view_excluded'))));
  }

  let versions = [];   // the dataset versions, newest first: their parts filter the gallery (#863)
  /** Reads the dataset versions again (one may have been made or deleted in step 4). */
  async function loadVersions() {
    try {
      versions = (await api('GET', `/projects/${projectId}/datasets`)).versions || [];
    } catch (err) {
      versions = [];   // the gallery works without the parts; step 4 says what is wrong
    }
    side.redraw();
  }

  const tasksBox = el('div', { class: 'tasks-wrap' });
  const filterBox = el('div', { class: 'task-filter' });
  const taskTabs = el('nav', { class: 'task-tabs', 'aria-label': t('tasks.filter_task'), hidden: true });   // one tab per task, with its images (#863)
  const taskById = (id) => tasks.find((x) => x.id === id);
  /* the view of the gallery (#863): labels over the thumbnails, their size and the order */
  const thumbs = thumbLabels({ projectId });
  let sort = '';
  let thumbSize = THUMB_SIZE.start;
  try { thumbSize = Number(localStorage.getItem('al-gallery-thumb')) || THUMB_SIZE.start; } catch (err) { /* no storage */ }
  const labelsButton = el('button', { type: 'button', class: thumbs.on() ? 'chip-btn active' : 'chip-btn', id: 'gallery-labels', 'aria-pressed': String(thumbs.on()) }, t('gal.labels'));
  const sizeRange = el('input', { type: 'range', id: 'gallery-size', min: String(THUMB_SIZE.min), max: String(THUMB_SIZE.max), step: String(THUMB_SIZE.step), value: String(thumbSize), 'aria-label': t('gal.thumb_size') });
  const sortSelect = el('select', { id: 'gallery-sort' },
    ...[['', 'gal.sort_default'], ['added', 'gal.sort_added'], ['name', 'gal.sort_name'], ['objects', 'gal.sort_objects']]
      .map(([value, key]) => el('option', { value }, t(key))));
  const tools = el('div', { class: 'gf-tools' }, labelsButton,
    el('span', { class: 'gf-size' }, icon('grid', 16), sizeRange),
    el('label', { class: 'sr-only', for: 'gallery-sort' }, t('gal.sort')), sortSelect);
  /* the side filters (#863): status, classes, size and objects per image, with the counts of the server */
  const side = galleryFilters({
    task: () => (ctx.project ? ctx.project.task : ''),
    classes: () => (ctx.project ? ctx.project.classes : []),
    onChange: () => grid.reload(),
    tools,
    /* the parts of the newest dataset version (or of the one step 4 sent), as one more group (#863) */
    split: {
      version: () => (filter.dataset && versions.find((v) => v.version === filter.dataset.n)) || versions[0] || null,
      current: () => filter.dataset,
      choose: (part) => { filter = { ...filter, dataset: part }; drawFilter(); grid.reload(); },
    },
  });

  const grid = imageGrid({
    projectId,
    selectable: true,
    onSelect: () => drawSelection(),
    query: () => ({
      status: 'active',
      task: filter.task,
      job: filter.job,
      dataset: filter.dataset,
      ids: filter.ids ? filter.ids.list : null,
      ...side.query(),
      sort,
      facets: true,
      emptyText: side.active() ? t('gal.empty') : filter.task != null || filter.dataset || filter.ids ? t('tasks.filter_empty') : allExcluded() ? t('images.none_active') : t('grid.no_images'),
    }),
    onOpen: (items, i, where) => openLightbox(projectId, items, i, lightboxOptions(where)),
    targets: () => (ctx.project && ctx.project.task === 'regression' ? ctx.project.classes : null),
    onValue: () => refreshCounts(),
    onLoad: (total, facets) => { drawExcludedNote(); side.setFacets(facets, total); galleryTotal = total; drawSelection(); },
    decorate: thumbs.decorate,
    classes: () => (ctx.project ? ctx.project.classes : []),
  });
  const sizeGrid = () => {
    const list = grid.node.querySelector('.thumb-grid');
    if (list) list.style.setProperty('--thumb-min', `${thumbSize}px`);
  };
  sizeGrid();
  grid.node.classList.add('gallery-grid');   // whole images, so the labels near an edge show
  grid.node.classList.toggle('no-labels', !thumbs.on());
  labelsButton.addEventListener('click', () => {
    const on = !thumbs.on();
    thumbs.setOn(on);
    labelsButton.setAttribute('aria-pressed', String(on));
    labelsButton.classList.toggle('active', on);
    grid.node.classList.toggle('no-labels', !on);
  });
  sizeRange.addEventListener('input', () => {
    thumbSize = Number(sizeRange.value);
    try { localStorage.setItem('al-gallery-thumb', String(thumbSize)); } catch (err) { /* not remembered */ }
    sizeGrid();
  });
  sortSelect.addEventListener('change', () => { sort = sortSelect.value; grid.reload(); });
  const gridTitle = el('h3', { class: 'section-title', id: 'h-images-grid', tabindex: '-1' }, t('images.grid_title'));

  /* the images selected in the gallery and what can be done with them (#863): the bar shows once one is selected and
     stays at the bottom of the view while the grid scrolls */
  let galleryTotal = 0;
  const selCount = el('span', { class: 'sel-count', 'aria-live': 'polite' });
  const selActions = el('span', { class: 'sel-actions' });
  const selBar = el('div', { class: 'sel-bar', id: 'gallery-selection', role: 'region', 'aria-label': t('gal.selection'), hidden: true },
    selCount, selActions);
  function drawSelection() {
    const n = grid.selected.size;
    selBar.hidden = !n;
    selCount.textContent = n ? tn('cur.selected', n) : '';
    if (!n) { fill(selActions); return; }
    fill(selActions,
      n < galleryTotal
        ? el('button', { type: 'button', class: 'btn small', id: 'gallery-select-all', onclick: once(selectAllImages) }, t('cur.select_all_n', { n: num(galleryTotal) }))
        : null,
      canEditInApp()
        ? el('button', { type: 'button', class: 'btn small primary', id: 'gallery-edit', onclick: once(() => editImages([...grid.selected])) }, t('tasks.menu_edit_fo'))
        : null,
      el('button', { type: 'button', class: 'btn small', id: 'gallery-exclude', onclick: once(excludeSelected) }, t('cur.exclude')),
      el('button', { type: 'button', class: 'icon-btn small', id: 'gallery-clear-selection', 'aria-label': t('cur.clear'), title: t('cur.clear'), onclick: clearSelection }, icon('close', 16)));
  }
  /** Selects every image of the gallery filter, on every page (one request for the ids, #855). */
  async function selectAllImages() {
    try {
      const ids = await grid.allIds();
      if (ids) grid.setSelected(ids);
    } catch (err) { toastError(err); }
  }
  /** Excludes the images selected (the Excluded tab of Curation can restore them). */
  async function excludeSelected() {
    const ids = [...grid.selected];
    try {
      const r = await api('POST', `/projects/${projectId}/images/exclude`, { json: { ids, reason: 'manual' } });
      toast(tn('cur.excluded_n', (r && r.changed) ?? ids.length), 'success', 8000);
    } catch (err) {
      toastError(err);
      return;
    }
    grid.reload();
    refreshCounts();
    if (ctx.panels.curation && ctx.panels.curation.mounted) ctx.panels.curation.refresh();
  }
  /** Clears the selection; the bar goes away, so the focus goes to the title of the grid. */
  function clearSelection() {
    grid.setSelected([]);
    gridTitle.focus();
  }

  /** Reads the tasks; `refresh` makes the server ask CVAT for the job states again instead of reusing a read of the last minute. */
  async function loadTasks(refresh = false) {
    try {
      tasks = (await api('GET', `/projects/${projectId}/tasks${refresh ? '?refresh=true' : ''}`)).tasks || [];
    } catch (err) {
      toastError(err);
      return;
    }
    const current = taskById(filter.task);
    if (!current) filter = { task: null, job: null, dataset: filter.dataset, ids: filter.ids };
    else if (filter.job != null && !current.jobs.some((j) => j.n === filter.job)) filter.job = null;
    if (!tasks.some((x) => x.id === renaming)) renaming = null;
    newTask.setNamePlaceholder(t('tasks.name_placeholder', { id: nextTaskNumber(tasks) }));
    drawTasks();
    drawFilter();
    imageTabs.setCount('tasks', tasks.length);
  }

  /** After a chip went away: the focus goes to the tab of every task, or to the title of the grid. */
  function focusTasks() {
    const all = document.getElementById('filter-task-all');
    if (all && !taskTabs.hidden) all.focus(); else gridTitle.focus();
  }

  function setFilter(task, job, { reveal = false, dataset = null } = {}) {
    filter = { task, job, dataset };
    drawFilter();
    grid.reload();
    if (reveal) {
      imageTabs.select('gallery');
      gridTitle.scrollIntoView({ behavior: 'smooth', block: 'start' });
      gridTitle.focus({ preventScroll: true });
    }
  }

  function drawFilter() {
    const task = taskById(filter.task);
    const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest('.task-filter') ? document.activeElement.id : null;
    const tabFocused = document.activeElement && taskTabs.contains(document.activeElement) ? document.activeElement.id : null;
    const everyTask = { id: null, name: t('tasks.filter_all_tasks'), images: tasks.reduce((n, x) => n + (x.images || 0), 0) };
    fill(taskTabs, ...[everyTask, ...tasks].map((x) => el('button', {
      type: 'button', class: 'task-tab', id: x.id == null ? 'filter-task-all' : `filter-task-${x.id}`,
      'aria-pressed': String(filter.task === x.id), onclick: () => setFilter(x.id, null, { dataset: filter.dataset }),
    }, el('span', { class: 'task-tab-name' }, x.name), el('span', { class: 'count' }, num(x.images || 0)))));
    taskTabs.hidden = tasks.length < 2;   // one task: the tab would say the same as "every task"
    if (tabFocused) { const again = document.getElementById(tabFocused); if (again) again.focus(); }
    const jobSelect = task && task.jobs.length > 1
      ? el('select', {
        id: 'filter-job',
        onchange: (e) => setFilter(filter.task, e.target.value === '' ? null : Number(e.target.value), { dataset: filter.dataset }),
      },
      el('option', { value: '' }, t('tasks.filter_all_jobs')),
      ...task.jobs.map((j) => el('option', { value: String(j.n), selected: j.n === filter.job }, t('tasks.job_option', { n: j.n, first: num(j.first), last: num(j.last) }))))
      : null;
    const chipText = task && (filter.job != null || taskTabs.hidden)
      ? (filter.job != null ? t('tasks.filter_chip_job', { name: task.name, n: filter.job }) : t('tasks.filter_chip', { name: task.name }))
      : null;
    fill(filterBox,
      el('div', { class: 'task-filter-row' },
        jobSelect ? el('div', { class: 'field inline' }, el('label', { for: 'filter-job', class: 'sr-only' }, t('tasks.filter_job')), jobSelect) : null,
        chipText
          ? el('span', { class: 'chip filter-chip', role: 'status' }, chipText,
            el('button', { type: 'button', class: 'chip-x', id: 'filter-clear', 'aria-label': t('tasks.filter_clear'), title: t('tasks.filter_clear'), onclick: () => { setFilter(null, null, { dataset: filter.dataset }); focusTasks(); } }, icon('close', 14)))
          : null,
        filter.dataset
          ? el('span', { class: 'chip filter-chip', role: 'status', id: 'filter-dataset-chip' },
            t('ds.filter_chip', { n: filter.dataset.n, part: filter.dataset.fold != null ? t('ds.fold', { n: filter.dataset.fold + 1 }) : partName(filter.dataset.part) }),
            el('button', { type: 'button', class: 'chip-x', id: 'filter-dataset-clear', 'aria-label': t('ds.filter_clear'), title: t('ds.filter_clear'), onclick: () => { setFilter(filter.task, filter.job); focusTasks(); } }, icon('close', 14)))
          : null,
        filter.ids
          ? el('span', { class: 'chip filter-chip', role: 'status', id: 'filter-ids-chip' },
            filter.ids.text || t('md.eval_worst_chip', { n: filter.ids.model, count: filter.ids.list.length }),
            el('button', { type: 'button', class: 'chip-x', id: 'filter-ids-clear', 'aria-label': t('md.eval_worst_clear'), title: t('md.eval_worst_clear'), onclick: () => { setFilter(filter.task, filter.job, { dataset: filter.dataset }); focusTasks(); } }, icon('close', 14)))
          : null));
    if (focused) { const f = document.getElementById(focused); if (f) f.focus(); }
  }

  function taskCard(task) {
    const cid = `task-${task.id}`;
    const src = task.source && task.source.video ? task.source : null;
    const isRenaming = renaming === task.id;
    const filtered = filter.task === task.id;
    const manyJobs = task.jobs.length > 1;
    const open = manyJobs && expanded.has(task.id);
    const thinBar = (done, total, label) => { const b = progressBar(done, total, label); b.classList.add('thin'); return b; };

    let title;
    if (isRenaming) {
      const input = el('input', { type: 'text', id: `${cid}-name`, value: renameDraft == null ? task.name : renameDraft, 'aria-label': t('tasks.rename_label', { name: task.name }), autocomplete: 'off', maxlength: '100' });
      input.addEventListener('input', () => { renameDraft = input.value; });
      const cancel = () => { renaming = null; renameDraft = null; focusAfter = `#${cid}-rename`; drawTasks(); };
      const form = el('form', { class: 'task-rename', novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          const name = input.value.trim();
          if (!name) { toastError(new Error(t('error.task_name_empty'))); input.focus(); return; }
          if (name === task.name) { cancel(); return; }
          try {
            await api('PATCH', `/projects/${projectId}/tasks/${task.id}`, { json: { name } });
            toast(t('tasks.renamed'), 'success', 3000);
            renaming = null;
            renameDraft = null;
            focusAfter = `#${cid}-rename`;
            await loadTasks();
          } catch (err) { toastError(err); if (!(await reloadIfChanged(err))) input.focus(); }
        } },
      input,
      el('button', { type: 'submit', class: 'btn small primary' }, t('common.save')),
      el('button', { type: 'button', class: 'btn small', onclick: cancel }, t('common.cancel')));
      input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); cancel(); } });
      title = form;
      focusAfter = `#${cid}-name`;
    } else {
      title = el('h4', { class: 'task-name' },
        el('button', { type: 'button', class: 'task-title', title: t('tasks.see_images_task', { name: task.name }), 'aria-pressed': filtered ? 'true' : 'false', onclick: () => taskSelectSync(task.id, null) },
          src ? el('span', { class: 'task-video-icon', title: t('video.mode_video') }, icon('video', 16)) : null, task.name));
    }

    /* the open icon of a task or of one of its jobs: a menu with the tools it can be opened in */
    const openMenu = (job) => menuButton('external',
      job ? t('tasks.open_menu_job', { n: job, name: task.name }) : t('tasks.open_menu', { name: task.name }),
      () => openItems(task, job));
    const iconButton = (name, label, extra, onclick, id) => el('button', { type: 'button', class: `icon-btn small${extra ? ` ${extra}` : ''}`, id, 'aria-label': label, title: label, onclick }, icon(name, 16));
    let everyText = null;
    if (src && src.step) {
      everyText = src.fps
        ? t('video.meta_every_seconds', { s: nf1.format(Math.round((src.step / src.fps) * 100) / 100) })
        : tn('video.meta_every_frames', src.step);
    } else if (src && src.every_seconds) {
      everyText = t('video.meta_every_seconds', { s: nf1.format(src.every_seconds) });
    }
    const meta = [
      tn('tasks.meta_images', task.active),
      task.images > task.active ? tn('tasks.meta_excluded', task.images - task.active) : null,
      everyText,
      task.job_size ? t('tasks.meta_job_size', { n: num(task.job_size) }) : null,
      tn('tasks.meta_jobs', task.jobs.length),
    ].filter(Boolean).join(' · ');
    const progressText = t('tasks.progress', { done: num(task.annotated), total: num(task.active) });

    const jobsList = manyJobs
      ? el('ul', { class: 'plain task-jobs', id: `${cid}-jobs`, hidden: !open },
        ...task.jobs.map((j) => {
          const on = filtered && filter.job === j.n;
          /* state of the job in the linked CVAT project (new, in progress, completed, rejected) */
          const rj = task.remote && (task.remote.jobs || []).find((x) => x.n === j.n);
          const state = rj && rj.state ? String(rj.state).replace(/\s+/g, '_') : '';
          const badge = state
            ? el('span', { class: `job-state state-${state}` }, tr(`tasks.job_state.${state}`, rj.state))
            : null;
          /* who works on it and at which stage, as text under the row */
          const who = [rj && rj.stage ? tr(`tasks.job_stage.${rj.stage}`, rj.stage) : null,
            rj && rj.assignee ? t('tasks.job_assignee', { name: rj.assignee }) : null].filter(Boolean).join(' · ');
          return el('li', { class: 'job-li' },
            el('button', { type: 'button', class: `job-row${on ? ' is-filtered' : ''}${badge ? ' has-state' : ''}`, 'aria-pressed': on ? 'true' : 'false',
              'aria-label': t('tasks.see_images_job', { n: j.n, name: task.name }), onclick: () => taskSelectSync(task.id, j.n) },
            el('span', { class: 'job-name' }, t('tasks.job_name', { n: j.n })),
            el('span', { class: 'job-range muted' }, `${num(j.first)}–${num(j.last)}`),
            thinBar(j.annotated, j.active, t('tasks.progress', { done: num(j.annotated), total: num(j.active) })),
            el('span', { class: 'job-count' }, `${num(j.annotated)}/${num(j.active)}`),
            badge,
            j.images > j.active ? el('span', { class: 'job-excluded muted' }, tn('tasks.job_excluded', j.images - j.active)) : null,
            who ? el('span', { class: 'job-who muted small' }, who) : null),
            openMenu(j.n));
        }))
      : null;

    return el('li', { class: `task-item card${filtered ? ' is-filtered' : ''}`, id: cid, 'aria-label': task.name },
      el('div', { class: 'task-head' },
        title,
        isRenaming ? null : el('div', { class: 'task-actions' },
          openMenu(null),
          iconButton('edit', `${t('tasks.rename')}: ${task.name}`, '', () => { renaming = task.id; renameDraft = null; drawTasks(); }, `${cid}-rename`),
          iconButton('trash', `${t('tasks.delete')}: ${task.name}`, 'danger', () => deleteTask(task)),
          manyJobs
            ? el('button', { type: 'button', class: 'icon-btn small task-toggle', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': `${cid}-jobs`,
              'aria-label': `${open ? t('tasks.hide_jobs') : t('tasks.show_jobs')}: ${task.name}`, title: open ? t('tasks.hide_jobs') : t('tasks.show_jobs'),
              onclick: () => {
                if (expanded.has(task.id)) expanded.delete(task.id); else expanded.add(task.id);
                focusAfter = `#${cid} .task-toggle`;
                drawTasks();
              } }, icon('chevron', 16))
            : null)),
      el('p', { class: 'task-meta muted' }, meta),
      /* the last edit session of the task: tool, when, and how it ended (#526) */
      task.last_session ? el('p', { class: 'task-last-session muted small' }, t('tasks.last_session', {
        tool: toolName(task.last_session.tool), when: fmtDateTime(task.last_session.at),
        status: tr(`annotate.status.${task.last_session.status}`, task.last_session.status).toLowerCase() })) : null,
      /* an upload cut off midway: the app closed the task, some images may be missing (#434) */
      task.incomplete ? el('p', { class: 'task-incomplete', title: t('tasks.incomplete_help') }, icon('error', 14), t('tasks.incomplete')) : null,
      el('div', { class: 'task-progress' },
        thinBar(task.annotated, task.active, progressText),
        el('span', { class: 'task-progress-text' }, progressText)),
      jobsList);
  }

  const taskSelectSync = (task, job) => setFilter(task, job, { reveal: true });

  /** The Update button: reads the tasks again, CVAT job states included, and keeps the focus on it. */
  async function refreshTasks() {
    focusAfter = '#tasks-refresh';
    await loadTasks(true);
    toast(t('tasks.refreshed'), 'success', 2500);   // a visible answer even when nothing changed
  }

  function drawTasks() {
    const head = el('div', { class: 'tasks-head' },
      el('h3', { class: 'tasks-title sr-only' }, t('tasks.title'), tasks.length ? el('span', { class: 'count-badge' }, num(tasks.length)) : null),   // the tab already names and counts them
      tasks.length ? el('div', { class: 'tasks-head-actions' },
        tasks.some((x) => x.remote)   // only tasks linked to CVAT have job states to read again
          ? el('button', { type: 'button', class: 'btn', id: 'tasks-refresh', title: t('tasks.refresh_help'), onclick: refreshTasks }, icon('refresh', 16), t('tasks.refresh'))
          : null,
        el('button', { type: 'button', class: 'btn primary', id: 'new-task-btn', onclick: () => openNewTask() }, icon('plus', 16), t('tasks.new_title'))) : null);
    let body;
    if (tasks.length) {
      body = el('ul', { class: 'plain task-list' }, ...tasks.map(taskCard));
    } else {
      body = dropZone({ iconName: 'images', title: t('tasks.none'), className: 'empty-tasks' },
        dropEntries((entries) => openNewTask(entries)),
        el('button', { type: 'button', class: 'btn primary', id: 'new-task-btn', onclick: () => openNewTask() }, icon('plus', 16), t('tasks.new_title')));
    }
    fill(tasksBox, head, body);
    if (focusAfter) {
      const f = tasksBox.querySelector(focusAfter);
      focusAfter = null;
      if (f) f.focus();
    }
  }


  /** What the lightbox of this step offers: edit in FiftyOne, or the point editor (`editing`: open with it on). */
  function lightboxOptions(where, editing = false) {
    return { ...where, edit: canEditInApp() ? editImage : null, points: canEditPoints(), editing,
      changed: () => { refreshCounts(); grid.reload(); } };
  }

  /** The link of "Editar no ActiveLabel" in the FiftyOne App (#807): `?image=<id>&edit=points` opens that image with
   *  its point editor on. The two parameters are then taken out of the address, so a reload does not open it again. */
  async function openFromLink() {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('image');
    if (!id) return;
    const editing = params.get('edit') === 'points';
    params.delete('image');
    params.delete('edit');
    const query = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
    try {
      const found = await api('GET', `/projects/${projectId}/images?status=all&limit=1&ids=${encodeURIComponent(id)}`);
      const items = (found && found.items) || [];
      if (items.length) openLightbox(projectId, items, 0, lightboxOptions({}, editing));
      else toast(t('kpedit.not_found'), 'error', 8000);
    } catch (err) { toastError(err); }
  }


  /** A 404/409 means the task changed elsewhere (another tab): show the real state instead of a dead card. */
  async function reloadIfChanged(err) {
    if (err.status !== 404 && err.status !== 409) return false;
    renaming = null;
    renameDraft = null;
    await refreshProject();
    await loadTasks();
    grid.reload();
    return true;
  }

  async function deleteTask(task) {
    const ok = await confirmDialog({
      title: t('tasks.delete_title', { name: task.name }),
      /* a task that is also in CVAT stays there unless the comparison with CVAT is told to delete it too (#684) */
      text: [tn('tasks.delete_text', task.images), task.remote || task.cvat === 'ready' ? t('tasks.delete_text_cvat') : null].filter(Boolean).join(' '),
      confirmLabel: t('tasks.delete_confirm'),
    });
    if (!ok) return;
    try {
      const send = (extra) => api('DELETE', `/projects/${projectId}/tasks/${task.id}`, { json: { confirm: true, ...extra } });
      let r;
      try {
        r = await send({});
      } catch (err) {
        /* frozen data split versions hold images of the task: name them and delete the task only if the person also deletes them (#875) */
        if (err.code !== 'task_used_by_versions') throw err;
        const p = err.params || {};
        const text = [
          tn('tasks.delete_versions_text', p.images, errorParams({ versions: p.versions })),
          p.runs && p.runs.length ? t('tasks.delete_versions_runs', errorParams({ runs: p.runs })) : null,
          p.models && p.models.length ? t('tasks.delete_versions_models', errorParams({ models: p.models })) : null,
        ].filter(Boolean).join(' ');
        const again = await confirmDialog({ title: t('tasks.delete_versions_title', { name: task.name }), text, confirmLabel: t('tasks.delete_versions_confirm') });
        if (!again) return;
        r = await send({ delete_versions: true });
        if (ctx.panels.datasets.mounted) ctx.panels.datasets.refresh(); else ctx.panels.datasets.count();
      }
      toast(tn('tasks.deleted', Number(r && r.deleted) || 0), 'success', 5000);
    } catch (err) { toastError(err); await reloadIfChanged(err); return; }
    expanded.delete(task.id);
    await refreshProject();
    await loadTasks();
    grid.reload();
    if (ctx.panels.curation.mounted) ctx.panels.curation.refresh();
  }

  /* check of files, versions and annotations, with its two repairs (#847) */
  const integrity = integrityCard(page, () => {
    refreshProject();
    loadTasks();
    grid.reload();
    if (ctx.panels.datasets.mounted) ctx.panels.datasets.refresh(); else ctx.panels.datasets.count();
  });
  const imageTabs = tabsView('images', t('step.images'), [
    /* the gallery's one primary action (#336): adding images opens the New task dialog, as in Tasks and jobs */
    { id: 'gallery', label: t('images.tab_gallery'), nodes: [el('div', { class: 'grid-head' }, gridTitle,
      el('div', { class: 'grid-head-actions' }, filterBox,
        el('button', { type: 'button', class: 'btn primary', id: 'gallery-add', onclick: () => openNewTask() }, icon('plus', 16), t('images.add')))), excludedNote,
      taskTabs, el('div', { class: 'gf-layout' }, side.panel, el('div', { class: 'gf-main' }, side.bar, grid.node, selBar))] },
    { id: 'tasks', label: t('images.tab_tasks'), nodes: [tasksBox] },
    { id: 'integrity', label: t('images.tab_integrity'), nodes: [integrity.node], onShow: () => integrity.showOnce() },
  ], 'gallery');
  add(node,
    el('h2', { id: 'h-images' }, t('step.images')),
    imageTabs.node,
    ...newTask.nodes);

  const reload = () => { loadTasks(); loadVersions(); grid.reload(); };
  /* a project without images opens on its tasks, where images are added (unless the person chose a tab before) */
  panel.mount = () => {
    const linked = new URLSearchParams(window.location.search).has('image');
    if (!linked && !imageTabs.remembered && !hasImages()) imageTabs.select('tasks');
    const reading = Promise.allSettled([loadTasks(), grid.reload()]);   // the step shows a skeleton until both answered (#1103)
    openFromLink();
    return reading;
  };
  panel.refresh = reload;
  panel.show = async () => { await refreshCounts(); drawExcludedNote(); loadTasks(); loadVersions(); };  // coming back from another step (an import, an apply, a sync changed the counts)
  /** Step 4 sends the person here to see one part of a dataset version. */
  panel.showDataset = (n, part, fold = null) => {
    filter = { task: null, job: null, dataset: { n, part, fold } };
    side.clear();   // the list another step sends is shown whole
    imageTabs.select('gallery');
    drawFilter();
    grid.reload();
  };
  /** The pre-annotation tab sends the person here to review the values a model suggested for a task (#712). */
  panel.showTask = (taskId) => {
    filter = { task: taskId, job: null, dataset: null, ids: null };
    side.clear();   // the list another step sends is shown whole
    imageTabs.select('gallery');
    drawFilter();
    grid.reload();
  };
  /** Step 6 sends the person here to see the worst images of a model's evaluation (#611); the Next images tab
   *  (#149) sends a round or the review order, named by `text` (the images keep the order given). */
  panel.showIds = (ids, model, text = '') => {
    filter = { task: null, job: null, dataset: null, ids: { list: ids, model, text } };
    side.clear();   // the list another step sends is shown whole
    imageTabs.select('gallery');
    drawFilter();
    grid.reload();
  };
  /** A deleted dataset version can no longer filter the gallery (every load would answer 404). */
  panel.forgetDataset = (n) => {
    versions = versions.filter((v) => v.version !== n);
    side.redraw();
    if (!filter.dataset || filter.dataset.n !== n) return;
    filter = { ...filter, dataset: null };
    drawFilter();
    if (panel.mounted) grid.reload();
  };
  return panel;
}
