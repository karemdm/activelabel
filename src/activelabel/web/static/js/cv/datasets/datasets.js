// @ts-check
/* Step 4, Data split: the frozen dataset versions (train / validation / test or k folds), making a new one
 * with its checks, and what changed in the labels since a version was made. */
import { downloadFinished } from './export.js';
import { api, errorParams } from '../../shell/api.js';
import { confirmDialog, once } from '../../shell/dialogs.js';
import { add, el, fill, icon } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';
import { emptyState, errorState } from '../../shell/widgets.js';
import { openNewVersion } from './new_version.js';
import { normSizes, trainBlockReason } from './version_card.js';
import { versionsTable } from './versions_table.js';

/**
 * The Data split step: the list of dataset versions and the dialog that makes a new one.
 * @param {object} page What the project page gives each step (`ctx`, `projectId`, `renderStepper`, `showTab`).
 * @returns {object} The panel: its `node` and the functions the page calls (`mount`, `refresh`, `count`, ...).
 */
export function datasetsPanel(page) {
  const fm = { page };

  stage1(fm);
  return fm.panel;
}

function stage1(fm) {
  fm.ctx = fm.page.ctx;
  fm.projectId = fm.page.projectId;
  fm.renderStepper = fm.page.renderStepper;
  fm.showTab = fm.page.showTab;
  fm.node = el('section', { class: 'panel', id: 'panel-datasets', 'aria-labelledby': 'h-datasets' });
  fm.panel = { node: fm.node, mounted: false };
  fm.listBox = el('div', { class: 'ds-list' }, el('p', { class: 'muted', role: 'status' }, t('common.loading')));
  fm.loaded = false; // until the list is read the box says so, instead of showing "no version" or nothing
  fm.versions = [];
  fm.open = new Set();   // the versions unfolded (the newest at first)
  fm.sort = { key: 'version', dir: 'descending' };
  fm.ctx.watchers.push(() => downloadFinished(fm.projectId, fm.ctx.jobs));
  /* warnings go into a few groups: one line says how many, the list opens on demand */
  fm.newBtn = el('button', { type: 'button', class: 'btn primary', id: 'ds-new', onclick: once(() => openNewVersion(fm, fm.newBtn)) }, icon('plus', 16), t('ds.new'));
  add(fm.node,
    el('div', { class: 'ds-head' },
      el('div', null, el('h2', { id: 'h-datasets' }, t('step.datasets')), el('p', { class: 'muted' }, t('ds.intro'))),
      fm.newBtn),
    fm.listBox);
  fm.panel.mount = () => load(fm);
  fm.panel.refresh = () => load(fm);
  fm.panel.show = () => draw(fm); // coming back after a run started: the primary moves from the newest version to "New version"
  /** Number of versions for the step's status line, before the panel is opened. */
  fm.panel.count = async () => {
    try {
      fm.ctx.versions = (await api('GET', `/projects/${fm.projectId}/datasets`)).versions || [];
      fm.ctx.datasetCount = fm.ctx.versions.length;
      fm.renderStepper();
    } catch (err) { /* the status stays "no versions" */ }
  };
  fm.openNew = (trigger, from) => openNewVersion(fm, trigger, from);
  fm.reload = () => load(fm);
  fm.remove = (v) => remove(fm, v);
}

function leadVersion(fm) {
  const v = fm.versions[0];
  return v && !fm.ctx.runCount && !v.incomplete && !trainBlockReason(normSizes(v)) ? v.version : null;
}

function draw(fm) {
  if (!fm.loaded) return;
  const lead = leadVersion(fm);
  fm.newBtn.hidden = !fm.versions.length;
  fm.newBtn.classList.toggle('primary', lead == null);
  fill(fm.listBox, fm.versions.length
    ? versionsTable(fm, fm.versions, {
      open: fm.open, sort: fm.sort, lead,
      toggle: (n) => { if (fm.open.has(n)) fm.open.delete(n); else fm.open.add(n); draw(fm); },
      onSort: (sort) => { fm.sort = sort; draw(fm); },
    })
    : emptyState('images', t('ds.empty'),
      el('button', { type: 'button', class: 'btn primary', onclick: once(() => openNewVersion(fm, fm.newBtn)) }, icon('plus', 16), t('ds.new'))));
}

async function load(fm) {
  try {
    const d = await api('GET', `/projects/${fm.projectId}/datasets`);
    fm.versions = (d.versions || []).slice().sort((a, b) => b.version - a.version);
    /* the primary depends on whether the project has a run: opened first, this step asks for the count itself */
    if (fm.ctx.runCount == null && fm.ctx.panels.training) await fm.ctx.panels.training.count();
  } catch (err) {
    toastError(err);
    if (!fm.loaded) fill(fm.listBox, errorState(err.message, el('button', { type: 'button', class: 'btn', onclick: once(() => load(fm)) }, t('ovc.retry'))));
    return;
  }
  fm.ctx.datasetCount = fm.versions.length;
  fm.ctx.versions = fm.versions;   // the overview lists the newest (#861)
  if (!fm.loaded && fm.versions.length) fm.open.add(fm.versions[0].version);   // the newest shows its details at first
  fm.loaded = true;
  draw(fm);
  fm.renderStepper();
}

async function remove(fm, v) {
  const ok = await confirmDialog({ title: t('ds.delete_title', { n: v.version }), text: t('ds.delete_text'), confirmLabel: t('ds.delete') });
  if (!ok) return;
  const send = (extra) => api('DELETE', `/projects/${fm.projectId}/datasets/${v.version}`, { json: { confirm: true, ...extra } });
  try {
    try {
      await send({});
    } catch (err) {
      /* finished runs used this version: say which, and delete only when the person accepts they cannot be repeated */
      if (err.code !== 'dataset_used_by_runs') throw err;
      const again = await confirmDialog({
        title: t('ds.delete_used_title', { n: v.version }),
        text: t('ds.delete_used_text', { runs: errorParams(err.params).runs }),
        confirmLabel: t('ds.delete_used_confirm'),
      });
      if (!again) return;
      await send({ confirm_runs: true });
    }
    toast(t('ds.deleted', { n: v.version }), 'success', 3000);
    fm.ctx.panels.images.forgetDataset(v.version);
  } catch (err) {
    toastError(err);
  }
  await load(fm);
}
