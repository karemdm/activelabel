import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { dropEntries, emptyReport, filesFromDrop, mergeReport, reportCard } = await import('../../../../src/activelabel/web/static/js/cv/images/upload_report.js');

setMessages({
  'images.result': 'Result', 'images.none_added': 'No image was added', 'images.show_list': 'Show the list', 'images.hide_list': 'Hide the list',
  'images.added_one': '{n} image added', 'images.added_other': '{n} images added',
  'images.rejected_one': '{n} file rejected', 'images.rejected_other': '{n} files rejected',
  'images.duplicates_one': '{n} repeated', 'images.duplicates_other': '{n} repeated', 'images.duplicates_note_one': 'it repeats one', 'images.duplicates_note_other': 'they repeat others', 'images.copy_of': 'copy of {name}',
  'images.annotations_found': 'Annotation files found', 'images.annotations_found_n_other': '{n} files', 'images.annotations_found_n_one': '{n} file',
  'images.go_annotations': 'Go to annotations', 'images.incomplete': 'Stopped before the end',
  'images.unreadable_one': '{n} folder not read', 'images.unreadable_other': '{n} folders not read', 'images.unreadable_hint': 'no permission',
  'images.data_folders_note': 'App data left out ({path})',
  'reason.not_an_image': 'not an image', 'reason.invalid_name': 'no name, only an extension',
}, 'en');

test('mergeReport adds the chunks: counts, lists and the number of items it was not told about', () => {
  const acc = emptyReport();
  mergeReport(acc, { added: 2, duplicates: ['a.png'], duplicates_count: 1, rejected: [{ name: 'x.txt', reason: 'not_an_image' }] });
  mergeReport(acc, { added: '3', other_files: ['l.json'], other_files_count: 4 });
  assert.equal(acc.added, 5);
  assert.deepEqual(acc.duplicates, ['a.png']);
  assert.equal(acc.duplicates_count, 1);
  assert.equal(acc.rejected_count, 1);   // taken from the list when the count is missing
  assert.equal(acc.other_files_count, 4);
  assert.deepEqual(emptyReport().rejected, []);
});

test('reportCard says what was added, repeated and rejected (with the reason in words) and why it stopped', () => {
  const report = { ...emptyReport(), added: 2, duplicates: ['a.png'], duplicates_count: 1, rejected: [{ name: 'x.txt', reason: 'not_an_image' }], rejected_count: 1 };
  const card = reportCard(report, true, new Error('server down'), () => {});
  const text = card.textContent;
  assert.match(text, /2 images added/);
  assert.match(text, /1 repeated/);
  assert.match(text, /x\.txt/);
  assert.match(text, /not an image/);
  assert.match(text, /server down/);
  assert.match(text, /Stopped before the end/);
  assert.equal(card.querySelector('.report-line.bad[role="alert"]') !== null, true);
  assert.match(reportCard(emptyReport(), false, null, () => {}).textContent, /No image was added/);
});

test('reportCard offers the annotations step only when files that look like annotations came along', () => {
  let went = 0;
  const withLabels = { ...emptyReport(), added: 1, other_files: ['labels.json'], other_files_count: 1 };
  const card = reportCard(withLabels, false, null, () => { went += 1; });
  card.querySelector('button.primary').click();
  assert.equal(went, 1);
  const readme = { ...emptyReport(), added: 1, other_files: ['notes.md'], other_files_count: 1 };
  assert.equal(reportCard(readme, false, null, () => {}).querySelector('button.primary'), null);
});

test('filesFromDrop reads the plain file list when the browser has no folder entries, and dropEntries hands it on', async () => {
  const file = Object.assign(new Blob(['x']), { name: 'a.png' });
  const dt = { files: [file] };
  assert.deepEqual(await filesFromDrop(dt), [{ file, name: 'a.png' }]);
  let got = null;
  await dropEntries((entries) => { got = entries; })(dt);
  assert.equal(got.length, 1);
});

test('filesFromDrop walks a dropped folder and keeps the folder in the names', async () => {
  const file = Object.assign(new Blob(['x']), { name: 'b.png' });
  const leaf = { isFile: true, name: 'b.png', file: (ok) => ok(file) };
  let served = false;
  const folder = {
    isFile: false, isDirectory: true, name: 'cats',
    createReader: () => ({ readEntries: (ok) => { ok(served ? [] : [leaf]); served = true; } }),
  };
  const dt = { items: [{ webkitGetAsEntry: () => folder }], files: [] };
  assert.deepEqual(await filesFromDrop(dt), [{ file, name: 'cats/b.png' }]);
});

test('the list toggle says Hide the list while it is open', () => {
  const card = reportCard({ ...emptyReport(), duplicates: ['a.png'], duplicates_count: 1 }, false, null, () => {});
  const details = card.querySelector('details');
  const summary = details.querySelector('summary');
  assert.equal(summary.textContent, 'Show the list');
  details.open = true;
  details.dispatchEvent(new window.Event('toggle'));
  assert.equal(summary.textContent, 'Hide the list');
});

test('#1685: a repeated image says which image it repeats, in the singular or the plural', () => {
  const one = { ...emptyReport(), added: 1, duplicates: ['copy.png'], duplicate_of: ['a.png'], duplicates_count: 1 };
  assert.match(reportCard(one, false, null, () => {}).textContent, /1 repeated: it repeats one.*copy\.png — copy of a\.png/);
  const acc = emptyReport();
  mergeReport(acc, { added: 1, duplicates: ['x.png'], duplicates_count: 1 });   // an answer without the names it repeats
  mergeReport(acc, { duplicates: ['y.png'], duplicate_of: ['a.png'], duplicates_count: 1 });
  assert.deepEqual(acc.duplicate_of, ['', 'a.png']);
  assert.match(reportCard(acc, false, null, () => {}).textContent, /2 repeated: they repeat others/);
});

test('a reason is the code of the server: its text, or the code itself when the page does not know it', () => {
  const rejected = [{ name: '.png', reason: 'invalid_name' }, { name: 'z.bin', reason: 'brand_new_code' }];
  const text = reportCard({ ...emptyReport(), rejected, rejected_count: 2 }, false, null, () => {}).textContent;
  assert.match(text, /no name, only an extension/);
  assert.match(text, /brand_new_code/);
});

test('#4157: an import by path names the folders it could not read and the data folder of the app it left out', () => {
  const acc = emptyReport();
  mergeReport(acc, { added: 1, unreadable: ['locked', 'a/deep'], unreadable_count: 2, data_folders: ['al-data'] });
  assert.deepEqual([acc.unreadable, acc.unreadable_count, acc.data_folders], [['locked', 'a/deep'], 2, ['al-data']]);
  const card = reportCard(acc, false, null, () => {});
  assert.match(card.textContent, /2 folders not read: no permission/);
  assert.deepEqual([...card.querySelectorAll('.report-line.bad li')].map((li) => li.textContent), ['locked', 'a/deep']);
  assert.match(card.textContent, /App data left out \(al-data\)/);
  assert.doesNotMatch(reportCard(emptyReport(), false, null, () => {}).textContent, /not read|App data/);
});
