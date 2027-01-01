import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const format = await import('../../../src/activelabel/web/static/js/shell/activity_format.js');

setMessages({ 'activity.type_map': 'Map', 'activity.project_deleted': 'Deleted project', 'activity.project_in_trash': '{name} (in the Trash)', 'activity.project_deleted_named': '{name} (deleted)', 'activity.result_added': 'added', 'error.sam_unavailable': 'SAM could not run.', 'activity.resumed_restart': 'Resumed after a restart' }, 'en');

test('#1624: every queued kind has a translated name and the screen of its work', () => {
  const row = { project_id: 3, project_name: 'Cats' };
  const kinds = { similarity: 'curation', clustering: 'curation', uniqueness: 'curation', mistakenness: 'curation', analyze: 'curation', evaluation: 'models', gradcam: 'models', batch_prediction: 'models', own_check: 'models', dataset_export: 'datasets', project_export: 'settings/package', rebuild_thumbnails: 'settings/integrity', box_masks: 'annotations' };
  for (const [kind, tab] of Object.entries(kinds)) {
    assert.equal(format.kindHref(kind, row), `/projects/3#${tab}`, kind);
    if (kind !== 'analyze' && kind !== 'rebuild_thumbnails') assert.notEqual(format.jobName(kind, 'other'), 'Other', kind);
  }
});

test('a moment is said relative to now', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  assert.equal(format.relativeTime('2026-12-14T10:00:00Z', now), '2 hours ago');
  assert.equal(format.relativeTime('2026-12-12T12:00:00Z', now), '2 days ago');
  assert.equal(format.relativeTime('not a date', now), '');
});

test('the result is the error of a failure, the number of a run or version, or the numbers of a job', () => {
  assert.equal(format.resultText({ type: 'map', status: 'failed', error: 'Out of memory', result: {} }), 'Out of memory');
  assert.equal(format.resultText({ type: 'other', status: 'failed', error: 'SAM stopped.', error_code: 'sam_unavailable', result: {} }), 'SAM could not run.', '#3523: a failure with a code is said in the language of the interface');
  assert.equal(format.resultText({ type: 'training', status: 'done', result: { number: 3 } }), '', 'the number is in the name of the line already');
  assert.equal(format.resultText({ type: 'training', status: 'done', result: { number: 3 }, params: { resumed: 'restart' } }), 'Resumed after a restart', '#3436');
  assert.equal(format.resultText({ type: 'version', status: 'done', result: { version: 2 } }), '');
  assert.equal(format.resultText({ type: 'import', status: 'done', result: { added: 120, note: 'x' } }), '120 added');
  assert.equal(format.resultText({ type: 'other', status: 'done', result: { files: 83 } }), '', '#1693: a number without a translated name is left out');
  assert.equal(format.resultText({ type: 'map', status: 'done', result: {} }), '');
});

test('a deleted project has no link and says so', () => {
  const link = format.projectCell({ project_id: 4, project_name: 'Cats', project_deleted: false });
  assert.equal(link.tagName, 'A');
  assert.equal(link.getAttribute('href'), '/projects/4');
  const gone = format.projectCell({ project_id: 4, project_name: '', project_deleted: true });
  assert.equal(gone.tagName, 'SPAN');
  assert.equal(gone.textContent, 'Deleted project', '#4430: never the bare id');
  assert.equal(format.projectCell({ project_id: 4, project_name: 'Cats', project_deleted: true, project_trashed: true }).textContent, 'Cats (in the Trash)', '#4430: the name the Trash keeps');
  assert.equal(format.projectCell({ project_id: 4, project_name: 'Cats', project_deleted: true }).textContent, 'Cats (deleted)', 'a name kept by the job stays');
  assert.equal(format.projectCell({ project_id: 0 }), '—');
  assert.equal(format.eventName({ type: 'map' }), 'Map');
  setMessages({ 'job.kind.similarity': 'Compute map', 'activity.type_map': 'Map' }, 'en');
  assert.equal(format.eventName({ type: 'map', kind: 'similarity' }), 'Compute map', '#1693: the job\'s own name, as the button says');
});

test('the status is a dot and a word', () => {
  const mark = format.statusDot('failed', 'Failed');
  assert.equal(mark.className, 'act-status st-failed');
  assert.equal(mark.textContent, 'Failed');
});

test('a job is named in the language of the interface, never by its internal kind', () => {
  setMessages({ 'job.kind.training': 'Training', 'job.kind.sync_plan_generic': 'Comparing with the remote project', 'activity.type_other': 'Other', 'activity.type_map': 'Map' }, 'en');
  assert.equal(format.jobName('training'), 'Training');
  assert.equal(format.jobName('sync_plan', 'sync'), 'Comparing with the remote project');
  assert.equal(format.jobName('curation_map', 'map'), 'Map');
  assert.equal(format.jobName('something_new'), 'Other');
});

test('#4035: a job is named in the form of its state: going on while it waits or runs, done once done, the noun otherwise', () => {
  setMessages({ 'job.kind.project_export': 'Project export', 'job.kind.project_export.running': 'Exporting the project', 'job.kind.project_export.ended': 'Project exported', 'job.kind.training': 'Training', 'job.kind.training.running': 'Training', 'job.kind.training.ended': 'Training done', 'job.kind.sync_plan_generic': 'Comparison with the remote project', 'job.kind.sync_plan_generic.ended': 'Compared with the remote project', 'job.kind.fiftyone': 'Opening in FiftyOne', 'activity.type_other': 'Other' }, 'en');
  assert.equal(format.jobName('project_export', 'other', 'queued'), 'Exporting the project');
  assert.equal(format.jobName('project_export', 'other', 'running'), 'Exporting the project');
  assert.equal(format.jobName('project_export', 'other', 'done'), 'Project exported');
  for (const status of ['failed', 'cancelled', 'interrupted', '']) assert.equal(format.jobName('project_export', 'other', status), 'Project export', status);
  assert.equal(format.jobName('sync_plan', 'sync', 'done'), 'Compared with the remote project');
  assert.equal(format.jobName('fiftyone', 'other', 'done'), 'Opening in FiftyOne', 'a kind without the form keeps its noun');
  assert.equal(format.jobName('something_new', 'other', 'done'), 'Other');
  assert.equal(format.jobLabel('training', 'other', { number: 3, status: 'done' }), 'Training done #3');
  assert.equal(format.eventName({ type: 'other', kind: 'project_export', status: 'done' }), 'Project exported');
  assert.equal(format.jobNameForm('running'), '.running');
  assert.equal(format.jobNameForm('failed'), '');
});

test('a job leads to the tab of its project that shows its work, unless it has none or the project is gone', () => {
  assert.equal(format.kindHref('training', { project_id: 3, project_name: 'Cats' }), '/projects/3#training');
  assert.equal(format.kindHref('analyze', { project_id: 3, project_name: 'Cats' }), '/projects/3#curation');
  assert.equal(format.kindHref('fiftyone', { project_id: 3, project_name: 'Cats' }), '');
  assert.equal(format.kindHref('training', { project_id: 3, project_deleted: true }), '');
  assert.equal(format.kindHref('import_project', { project_id: 0 }), '');
});

test('#1958: a training says its number and data version, so hundreds of waiting runs are told apart', () => {
  setMessages({ 'job.kind.training': 'Training', 'job.kind.analyze': 'Analysis', 'job.kind.export': 'Export model', 'activity.type_other': 'Other' }, 'en');
  assert.equal(format.jobLabel('training', 'other', { number: 101, version: 2 }), 'Training #101 · v2');
  assert.equal(format.jobLabel('training', 'other', { number: 101 }), 'Training #101');
  assert.equal(format.jobLabel('training', 'other', {}), 'Training');   // no number known: the plain name
  assert.equal(format.jobLabel('export', 'other', { params: { format: 'onnx' } }), 'Export model · ONNX');   // the format it makes (#2364)
  assert.equal(format.jobLabel('export', 'other', {}), 'Export model');
  assert.equal(format.jobLabel('analyze', 'other', { number: 5, version: 1 }), 'Analysis');   // only trainings and pre-annotations are numbered
});

test('#2110: a split version job says which version, so two versions of a project are told apart', () => {
  setMessages({ 'job.kind.version': 'Version', 'activity.type_other': 'Other' }, 'en');
  assert.equal(format.jobLabel('version', 'other', { version: 2 }), 'Version v2');
  assert.equal(format.jobLabel('version', 'other', { number: 4 }), 'Version');   // no version known: the plain name
});

test('#2201: the name of the project in the activity is marked as the person\'s', async () => {
  const { projectCell } = await import('../../../src/activelabel/web/static/js/shell/activity_format.js');
  const link = projectCell({ project_id: 3, project_name: 'Explore' });
  assert.equal(link.getAttribute('translate'), 'no');
  assert.equal(projectCell({ project_id: 3, project_deleted: true }).hasAttribute('translate'), false);
});

test('#3574: a job that failed only because the app was closed is shown as interrupted, any other failure as failed', () => {
  assert.equal(format.shownStatus({ status: 'failed', error_code: 'server_restarted' }), 'interrupted');
  assert.equal(format.shownStatus({ status: 'failed', error_code: 'boom' }), 'failed');
  assert.equal(format.shownStatus({ status: 'done' }), 'done');
  assert.equal(format.shownStatus({ status: 'cancelled', params: { paused: true } }), 'paused', '#3435');
  assert.equal(format.shownStatus({ status: 'cancelled', params: {} }), 'cancelled');
});
