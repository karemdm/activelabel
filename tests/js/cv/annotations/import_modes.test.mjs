import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { modeChooser, modeSummary, replaceImpact } = await import('../../../../src/activelabel/web/static/js/cv/annotations/import_modes.js');

setMessages({
  'ann.mode_title': 'Mode', 'ann.mode_merge': 'Complete', 'ann.mode_add': 'Add', 'ann.mode_replace': 'Replace',
  'ann.completion_images_other': '{n} images kept', 'ann.completion_labels_other': '{n} labels out',
  'ann.addition_objects_one': '{n} added', 'ann.addition_objects_other': '{n} added', 'ann.addition_skipped_one': '{n} skipped', 'ann.addition_skipped_other': '{n} skipped',
  'ann.replace_backup': 'A copy is made.', 'ann.replace_impact_other': '{n} labels in {images} go',
  'ann.impact_images_other': '{n} images', 'ann.summary_merge_other': 'Completes {n}', 'ann.summary_add_other': 'Adds {n}',
  'ann.summary_replace_other': 'Replaces {n} with {entering}',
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
