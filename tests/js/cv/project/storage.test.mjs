import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;   // jsdom may lack the modal methods of <dialog>: the smallest stand-ins
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { storageSection, usageRows, usageTable } = await import('../../../../src/activelabel/web/static/js/cv/project/storage.js');

setMessages({
  'storage.title': 'Storage', 'storage.total': 'Total', 'storage.cat.images': 'Images', 'storage.cat.checkpoints': 'Checkpoints',
  'storage.cat.runs': 'Runs', 'storage.cat.datasets': 'Datasets', 'storage.cat.models': 'Models', 'storage.cat.exports': 'Model exports', 'storage.cat.downloads': 'Export zips',
  'storage.zips_hint_one': '{n} zip ({size})', 'storage.zips_none': 'No zip', 'storage.zips_done_one': '{n} zip removed ({size})',
  'storage.cat.backups': 'Backups', 'storage.cat.analyses': 'Analyses', 'storage.cat.other': 'Other',
  'storage.checkpoints_hint_other': '{n} runs hold {size}', 'storage.checkpoints_hint_one': '{n} run holds {size}', 'storage.checkpoints_none': 'None',
  'storage.checkpoints_done_other': '{n} runs freed {size}', 'storage.cp_title': 'Remove?', 'storage.cp_text_other': '{n} runs lose {size}', 'storage.cp_text_one': '{n} run loses {size}',
  'storage.cp_resume_option': 'Also the resume points', 'storage.cp_resume_line_one': '{n} resume point {size}', 'storage.cp_resume_line_other': '{n} resume points {size}', 'storage.cp_confirm': 'Remove checkpoints',
  'storage.checkpoints_resume_hint_one': '{n} resume point stays ({size})', 'storage.checkpoints_resume_hint_other': '{n} resume points stay ({size})', 'storage.old_none': 'None older than {days}', 'storage.days_invalid': 'Invalid days',
  'storage.trash': 'Trash {size}', 'storage.old_text_one': '{n} run, {days} days, {size}', 'storage.old_title': 'Delete?', 'storage.old_done_one': '{n} run deleted ({size})',
}, 'en');

const usage = { total: 2048, categories: { images: 1024, checkpoints: 1024, runs: 0 }, checkpoints: { runs: 2, bytes: 1024 }, trash: 0 };

/** Runs `body` with a fetch that answers by address; returns the requests made. */
async function withApi(answers, body) {
  const calls = [];
  calls.bodies = [];   // what each request sent, in the same order
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push([options.method || 'GET', url]);
    calls.bodies.push(options.body ? JSON.parse(options.body) : null);
    const answer = answers[`${options.method || 'GET'} ${url}`];
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  try { await body(calls); } finally { globalThis.fetch = real; }
}

test('the usage table lists the categories that hold something and the total', () => {
  const rows = usageRows(usage);
  assert.deepEqual(rows.map((r) => r.cat), ['images', 'checkpoints', 'total']);
  const table = usageTable(usage);
  assert.equal(table.querySelector('tr[data-key="total"]').textContent, 'Total2.0 KB');
  assert.equal(table.querySelector('tr[data-key="total"] td.num').textContent, '2.0 KB');
  assert.equal(usageRows({ total: 0, categories: {} }).length, 11);   // an empty project still shows every row
});

test('the section shows the usage and enables the cleanup only when a checkpoint is there', async () => {
  await withApi({ 'GET /api/projects/4/storage': usage }, async () => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    assert.equal(section.querySelectorAll('tbody tr').length, 3);
    assert.equal(section.querySelector('#st-checkpoints-hint').textContent, '2 runs hold 1.0 KB');
    assert.equal(section.querySelector('[data-act="remove-checkpoints"]').disabled, false);
  });
  await withApi({ 'GET /api/projects/4/storage': { ...usage, checkpoints: { runs: 0, bytes: 0 }, trash: 5 } }, async () => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    assert.equal(section.querySelector('[data-act="remove-checkpoints"]').disabled, true);
    assert.match(section.textContent, /Trash 5 B/);
  });
});

test('refresh reads the usage again (the sizes change when a job ends)', async () => {
  await withApi({ 'GET /api/projects/4/storage': usage }, async (calls) => {
    const part = storageSection(4, 'settings/storage');
    await settle();
    part.refresh();
    await settle();
    assert.deepEqual(calls.map((c) => c.join(' ')), ['GET /api/projects/4/storage', 'GET /api/projects/4/storage']);
  });
});

test('removing the checkpoints asks first, and sends the confirmation, without the resume points', async () => {
  await withApi({
    'GET /api/projects/4/storage': usage,
    'POST /api/projects/4/storage/remove-checkpoints': { runs: 2, bytes: 1024 },
  }, async (calls) => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    section.querySelector('[data-act="remove-checkpoints"]').click();
    await settle();
    const dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /2 runs lose 1\.0 KB/);
    assert.equal(dlg.querySelector('input[type="checkbox"]'), null, 'no resume point: no box');
    dlg.close('cancel');
    await settle();
    assert.deepEqual(calls.map((c) => c.join(' ')), ['GET /api/projects/4/storage']);   // Cancel removes nothing
    section.querySelector('[data-act="remove-checkpoints"]').click();
    await settle();
    document.querySelector('dialog[open]').close('ok');
    await settle();
    assert.deepEqual(calls.map((c) => c.join(' ')), ['GET /api/projects/4/storage', 'POST /api/projects/4/storage/remove-checkpoints', 'GET /api/projects/4/storage']);
    assert.deepEqual(calls.bodies[1], { confirm: true, resume_points: false });
    assert.match(document.getElementById('toasts').textContent, /2 runs freed 1.0 KB/);
  });
});

test('#3113: the resume points of the failed and canceled runs stay unless the box of the question is ticked', async () => {
  const both = { ...usage, checkpoints: { runs: 1, bytes: 1024, resume_runs: 2, resume_bytes: 2048 } };
  await withApi({ 'GET /api/projects/4/storage': both, 'POST /api/projects/4/storage/remove-checkpoints': { runs: 3, bytes: 3072 } }, async (calls) => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    assert.equal(section.querySelector('#st-checkpoints-hint').textContent, '1 run holds 1.0 KB 2 resume points stay (2.0 KB)');
    section.querySelector('[data-act="remove-checkpoints"]').click();
    await settle();
    let dlg = document.querySelector('dialog[open]');
    assert.match(dlg.textContent, /2 resume points 2\.0 KB/);
    const box = dlg.querySelector('input[type="checkbox"]');
    assert.equal(box.checked, false, 'unticked by default');
    dlg.close('ok');   // the plain confirmation
    await settle();
    assert.deepEqual(calls.bodies[1], { confirm: true, resume_points: false });
    section.querySelector('[data-act="remove-checkpoints"]').click();
    await settle();
    dlg = document.querySelector('dialog[open]');
    dlg.querySelector('input[type="checkbox"]').click();
    dlg.close('ok');
    await settle();
    assert.deepEqual(calls.bodies[3], { confirm: true, resume_points: true });
  });
});

test('#3113: with only resume points left the button stays on and the box is what confirms', async () => {
  const onlyResume = { ...usage, checkpoints: { runs: 0, bytes: 0, resume_runs: 1, resume_bytes: 512 } };
  await withApi({ 'GET /api/projects/4/storage': onlyResume }, async () => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    const button = section.querySelector('[data-act="remove-checkpoints"]');
    assert.equal(button.disabled, false);
    assert.equal(section.querySelector('#st-checkpoints-hint').textContent, '1 resume point stays (512 B)');
    button.click();
    await settle();
    const dlg = document.querySelector('dialog[open]');
    const ok = dlg.querySelector('button[type="submit"]');
    assert.equal(ok.disabled, true);
    dlg.querySelector('input[type="checkbox"]').click();
    assert.equal(ok.disabled, false);
    dlg.close('cancel');
  });
});

test('deleting old runs checks the days and says when there is nothing to delete', async () => {
  await withApi({ 'GET /api/projects/4/storage': usage, 'GET /api/projects/4/storage/old-runs?days=30': { runs: [], bytes: 0 } }, async (calls) => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    const days = section.querySelector('#st-days');
    days.value = '0';
    section.querySelector('[data-act="delete-old-runs"]').click();
    await settle();
    assert.equal(days.getAttribute('aria-invalid'), 'true');
    assert.equal(calls.length, 1);   // nothing was asked of the server
    days.value = '30';
    section.querySelector('[data-act="delete-old-runs"]').click();
    await settle();
    assert.equal(section.querySelector('[role="status"]').textContent, 'None older than 30');
    assert.equal(calls.at(-1).join(' '), 'GET /api/projects/4/storage/old-runs?days=30');
  });
});

test('the export zips are their own row, not "Model exports", and the button removes them', async () => {
  const withZip = { ...usage, total: 3072, categories: { images: 1024, checkpoints: 1024, downloads: 1024 }, export_zips: { files: 1, bytes: 1024 } };
  const rows = usageRows(withZip);
  assert.deepEqual(rows.map((r) => r.cat), ['images', 'checkpoints', 'downloads', 'total']);
  await withApi({
    'GET /api/projects/4/storage': withZip,
    'POST /api/projects/4/storage/remove-export-zips': { files: 1, bytes: 1024 },
  }, async (calls) => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    assert.match(section.textContent, /Export zips1\.0 KB/);
    assert.doesNotMatch(section.textContent, /Model exports/);
    const button = section.querySelector('[data-act="remove-export-zips"]');
    assert.equal(button.disabled, false);
    assert.equal(section.querySelector('#st-zips-hint').textContent, '1 zip (1.0 KB)');
    button.click();
    await settle();
    assert.ok(calls.some(([method, url]) => method === 'POST' && url.endsWith('/storage/remove-export-zips')));
  });
  await withApi({ 'GET /api/projects/4/storage': usage }, async () => {
    const { node: section } = storageSection(4, 'settings/storage');
    await settle();
    assert.equal(section.querySelector('[data-act="remove-export-zips"]').disabled, true);
    assert.equal(section.querySelector('#st-zips-hint').textContent, 'No zip');
  });
});

test('#3112: deleting old runs tells the page, so the Training count of the menu follows; no run deleted, no call', async () => {
  let told = 0;
  await withApi({
    'GET /api/projects/4/storage': usage,
    'GET /api/projects/4/storage/old-runs?days=30': { runs: [{ number: 6, bytes: 2048 }], bytes: 2048 },
    'POST /api/projects/4/storage/delete-old-runs': { deleted: [6], bytes: 2048 },
  }, async (calls) => {
    const { node: section } = storageSection(4, 'settings/storage', () => { told += 1; });
    await settle();
    section.querySelector('[data-act="delete-old-runs"]').click();
    await settle();
    document.querySelector('dialog[open]').close('cancel');   // asked first: Cancel deletes nothing and tells nobody
    await settle();
    assert.equal(told, 0);
    assert.ok(!calls.some(([method]) => method === 'POST'));
    section.querySelector('[data-act="delete-old-runs"]').click();
    await settle();
    document.querySelector('dialog[open]').close('ok');
    await settle();
    assert.equal(told, 1);
    assert.equal(calls.at(-1).join(' '), 'GET /api/projects/4/storage');   // and the numbers were read again
  });
});

test('#3115: the focus does not fall to the page when a button switches itself off after its action', async () => {
  const done = { ...usage, checkpoints: { runs: 0, bytes: 0 } };
  const answers = { 'GET /api/projects/4/storage': usage, 'POST /api/projects/4/storage/remove-checkpoints': { runs: 2, bytes: 1024 } };
  await withApi(answers, async () => {
    const { node: section } = storageSection(4, 'settings/storage');
    document.body.append(section);
    await settle();
    const button = section.querySelector('[data-act="remove-checkpoints"]');
    button.focus();
    answers['GET /api/projects/4/storage'] = done;   // nothing left to remove after the action
    button.click();
    await settle();
    document.querySelector('dialog[open]').close('ok');
    await settle();
    assert.equal(button.disabled, true);
    assert.equal(document.activeElement, section.querySelector('#st-checkpoints-hint'), 'the text of the result has the focus');
    assert.equal(section.querySelector('#st-checkpoints-hint').getAttribute('tabindex'), '-1');
    section.remove();
  });
  await withApi({ 'GET /api/projects/4/storage': usage, 'GET /api/projects/4/storage/old-runs?days=30': { runs: [], bytes: 0 } }, async () => {
    const { node: section } = storageSection(4, 'settings/storage');
    document.body.append(section);
    await settle();
    const button = section.querySelector('[data-act="delete-old-runs"]');
    const days = section.querySelector('#st-days');
    button.focus();
    days.value = '0';
    button.click();
    await settle();
    assert.equal(document.activeElement, days, 'a wrong number sends the focus to the field, as before');
    days.value = '30';
    button.focus();
    button.click();
    await settle();
    assert.equal(document.activeElement, button, 'nothing to delete: the button is on again with the focus');
    section.remove();
  });
});
