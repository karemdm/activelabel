import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { importCount, modeChooser, modeSummary, replaceImpact } = await import('../../../../src/activelabel/web/static/js/cv/annotations/import_modes.js');

setMessages({
  'ann.mode_title': 'Mode', 'ann.mode_merge': 'Complete', 'ann.mode_add': 'Add', 'ann.mode_replace': 'Replace',
  'ann.completion_images_other': '{n} images kept', 'ann.completion_labels_other': '{n} labels out',
  'ann.addition_objects_one': '{n} added', 'ann.addition_objects_other': '{n} added', 'ann.addition_skipped_one': '{n} skipped', 'ann.addition_skipped_other': '{n} skipped', 'ann.addition_repeated_other': '{n} repeated',
  'ann.replace_backup': 'A copy is made.', 'ann.replace_impact_other': '{n} labels in {images} go',
  'ann.impact_images_other': '{n} images', 'ann.summary_merge_other': 'Completes {n}', 'ann.summary_add_other': 'Adds {n}',
  'ann.summary_replace_other': 'Replaces {n} with {entering}',
  'ann.mode_title_values': 'Values mode', 'ann.mode_merge_values': 'Complete', 'ann.mode_merge_values.help': 'only empty images',
  'ann.mode_add_values': 'Add missing', 'ann.mode_add_values.help': 'new targets', 'ann.mode_update_values': 'Update values',
  'ann.mode_update_values.help': 'the file wins', 'ann.mode_replace_values': 'Replace', 'ann.mode_replace_values.help': 'remove all',
  'ann.completion_images_values_other': '{n} images with values kept', 'ann.completion_labels_values_other': '{n} values out',
  'ann.addition_objects_values_other': '{n} values added', 'ann.addition_skipped_values_other': '{n} values skipped',
  'ann.update_changed_one': '{n} value replaced', 'ann.update_changed_other': '{n} values replaced',
  'ann.update_added_other': '{n} values added to new', 'ann.update_added_one': '{n} value added to new',
  'ann.update_same_other': '{n} values the same', 'ann.update_same_one': '{n} value the same',
  'ann.replace_impact_values_other': '{n} values in {images} go', 'ann.summary_update_values_other': 'Updates {n} values',
  'ann.summary_update_values_one': 'Updates {n} value', 'ann.summary_merge_values_other': 'Imports {n} values',
}, 'en');

const radio = (box, mode) => box.querySelector(`input[value=${mode}]`);
const pick = (box, mode) => { radio(box, mode).checked = true; radio(box, mode).dispatchEvent(new window.Event('change')); };

test('the chooser shows the notes of the chosen mode only, and starts on Complete', () => {
  const chooser = modeChooser({ completion: { images_skipped: 2, labels_skipped: 5 }, addition: { objects_added: 3, objects_skipped: 1 } });
  const note = (role) => chooser.node.querySelector(`[data-role=${role}]`);
  assert.equal(chooser.mode(), 'merge');
  assert.equal(note('completion-skipped').hidden, false);
  assert.equal(note('addition-counts').hidden, true);
  pick(chooser.node, 'add');
  assert.equal(chooser.mode(), 'add');
  assert.deepEqual([note('completion-skipped').hidden, note('addition-counts').hidden, note('replacement-impact').hidden], [true, false, true]);
  pick(chooser.node, 'replace');
  assert.equal(note('replacement-impact').hidden, false);
});

test('update redraws the counts from the report after it changed', () => {
  const report = { addition: { objects_added: 2, objects_skipped: 0 } };
  const chooser = modeChooser(report);
  const counts = chooser.node.querySelector('[data-role=addition-counts]');
  assert.ok(counts.textContent.includes('2 added'));
  report.addition = { objects_added: 1, objects_skipped: 1 };
  chooser.update();
  assert.ok(counts.textContent.includes('1 added') && counts.textContent.includes('1 skipped'));
});

test('onChange hears the mode picked', () => {
  const seen = [];
  const chooser = modeChooser({}, (m) => seen.push(m));
  pick(chooser.node, 'add');
  pick(chooser.node, 'merge');
  assert.deepEqual(seen, ['add', 'merge']);
});

test('modeSummary and replaceImpact read the report', () => {
  const report = { counts: { labels_total: 9 }, completion: { labels_skipped: 4 }, addition: { objects_added: 3 }, replacement: { labels_removed: 6, images_removed: 2, labels_entering: 9 } };
  assert.equal(modeSummary(report, 'merge'), 'Completes 5');
  assert.equal(modeSummary(report, 'add'), 'Adds 3');
  assert.equal(modeSummary(report, 'replace'), 'Replaces 6 with 9');
  assert.equal(replaceImpact(report), '6 labels in 2 images go');
});

test('#2356: regression offers "Update values" and says values', () => {
  const report = { update: { values_updated: 1, values_added: 2, values_unchanged: 4 }, counts: { labels_total: 7 }, completion: { labels_skipped: 7 } };
  const chooser = modeChooser(report, () => {}, true);
  assert.deepEqual([...chooser.node.querySelectorAll('input')].map((i) => i.value), ['merge', 'add', 'update', 'replace']);
  assert.equal(chooser.node.querySelector('legend').textContent, 'Values mode');
  pick(chooser.node, 'update');
  const note = chooser.node.querySelector('[data-role=update-counts]');
  assert.equal(note.hidden, false);
  assert.deepEqual([...note.querySelectorAll('p')].map((p) => p.textContent), ['1 value replaced', '2 values added to new', '4 values the same']);
  assert.equal(modeSummary(report, 'update', true), 'Updates 3 values');
  assert.equal(modeSummary(report, 'merge', true), 'Imports 0 values');
  assert.equal(replaceImpact({ replacement: { labels_removed: 5, images_removed: 2 } }, true), '5 values in 2 images go');
});

test('#2356: the other tasks do not offer "Update values"', () => {
  const chooser = modeChooser({});
  assert.deepEqual([...chooser.node.querySelectorAll('input')].map((i) => i.value), ['merge', 'add', 'replace']);
});

test('#2356: importCount is what Import would write in each mode', () => {
  const report = { counts: { labels_total: 9 }, completion: { labels_skipped: 9 }, addition: { objects_added: 3 }, update: { values_updated: 1, values_added: 1 }, replacement: { labels_entering: 8 } };
  assert.deepEqual(['merge', 'add', 'update', 'replace'].map((m) => importCount(report, m)), [0, 3, 2, 8]);
  assert.equal(importCount({}, 'merge'), 0);
});

test('#2517: Add objects says how many objects the file repeats for one image, and nothing when none', () => {
  const report = { addition: { objects_added: 3, objects_skipped: 1, objects_repeated: 2 } };
  const chooser = modeChooser(report);
  const line = () => chooser.node.querySelector('[data-role=addition-counts]').lastElementChild;
  assert.equal(line().hidden, false);
  assert.match(line().textContent, /2/);
  report.addition.objects_repeated = 0;
  chooser.update();
  assert.equal(line().hidden, true);
});
