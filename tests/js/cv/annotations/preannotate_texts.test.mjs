import test from 'node:test';
import assert from 'node:assert/strict';

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { regression, textKey, tk, weightsNotes } = await import('../../../../src/activelabel/web/static/js/cv/annotations/preannotate_texts.js');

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

test('#1809: a public model says what it downloads and installs before its first run; a model trained here says nothing', () => {
  setMessages({
    'pre.weights_download': 'Downloads about {size} MB', 'pre.weights_kept': 'Weights kept', 'tr.packages_note': 'Needs: {list}',
  }, 'en');
  const model = { public: true, download_mb: 613, cached: false, packages: ['torch>=2.1', 'Transformers', 'pillow'] };
  const environment = { exists: true, packages: { torch: '2.5.1+cpu', Pillow: '11.0' } };
  assert.deepEqual(weightsNotes(model, environment), ['Downloads about 613 MB', 'Needs: transformers']);
  assert.deepEqual(weightsNotes(model, { exists: false, packages: {} }), ['Downloads about 613 MB', 'Needs: torch, transformers, pillow']);
  assert.deepEqual(weightsNotes({ ...model, cached: true }, environment), ['Weights kept', 'Needs: transformers']);
  assert.deepEqual(weightsNotes(model, null), ['Downloads about 613 MB']);   // the environment is not known yet: no claim about packages
  assert.deepEqual(weightsNotes({ public: false }, environment), []);
  assert.deepEqual(weightsNotes(undefined, environment), []);
});
