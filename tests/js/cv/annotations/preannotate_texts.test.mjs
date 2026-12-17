import test from 'node:test';
import assert from 'node:assert/strict';

const { regression, textKey, tk } = await import('../../../../src/activelabel/web/static/js/cv/annotations/preannotate_texts.js');

const tab = (task) => /** @type {*} */ ({ page: { ctx: { project: task ? { task } : null } } });

test('a regression project says values: its texts have their own keys, the others keep theirs', () => {
  assert.equal(textKey('pre.result', true), 'pre.result_values');
  assert.equal(textKey('pre.result', false), 'pre.result');
  assert.equal(textKey('pre.model', true), 'pre.model');
});

test('the tab reads the project type from the page; no project yet counts as not regression', () => {
  assert.equal(regression(tab('regression')), true);
  assert.equal(regression(tab('detection')), false);
  assert.equal(regression(tab(null)), false);
  assert.equal(tk(tab('regression'), 'pre.pending'), 'pre.pending_values');
  assert.equal(tk(tab('classification'), 'pre.pending'), 'pre.pending');
});
