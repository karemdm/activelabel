import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { tick } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { parseTags, runLabels } = await import('../../../../src/activelabel/web/static/js/cv/training/run_labels.js');
const { MAX_RUN_NAME } = await import('../../../../src/activelabel/web/static/js/cv/common/limits.js');

setMessages({ 'rl.title': 'Name, tags and note', 'rl.empty': 'Nothing yet', 'common.save': 'Save' }, 'en');
const submit = (node) => node.querySelector('form').dispatchEvent(new window.Event('submit', { cancelable: true }));

test('#866: tags are split by commas or semicolons, trimmed, and empty ones dropped', () => {
  assert.deepEqual(parseTags(' yolo,  small  run ;; lr '), ['yolo', 'small run', 'lr']);
  assert.deepEqual(parseTags(''), []);
});

test('#866: the name, tags and note are edited in place and shown as saved', async () => {
  const sent = [];
  const box = runLabels({ run: { number: 1, name: '', tags: [], note: '' }, save: async (f) => { sent.push(f); return { ...f, tags: ['yolo', 'small'] }; } });
  document.body.append(box.node);
  assert.equal(box.node.querySelector('.rl-empty').textContent, 'Nothing yet');
  box.node.querySelector('[data-act="edit-labels"]').click();
  assert.equal(box.node.querySelector('#rl-name').getAttribute('maxlength'), String(MAX_RUN_NAME));
  box.node.querySelector('#rl-name').value = '  Baseline ';
  box.node.querySelector('#rl-tags').value = 'yolo, small, ';
  box.node.querySelector('#rl-note').value = 'first try';
  box.update({ number: 1, name: 'other', tags: [], note: '' });   // a poll while the form is open
  assert.ok(box.node.querySelector('form'), 'the form stays open');
  submit(box.node);
  await tick();
  assert.deepEqual(sent, [{ name: 'Baseline', tags: ['yolo', 'small'], note: 'first try' }]);
  assert.equal(box.node.querySelector('[data-testid="rl-name"]').textContent, 'Baseline');
  assert.deepEqual([...box.node.querySelectorAll('[data-testid="rl-tags"] .chip')].map((c) => c.textContent), ['yolo', 'small']);
  assert.equal(document.activeElement, box.node.querySelector('[data-act="edit-labels"]'));
  box.node.remove();
});

test('#866: an error code from the server is shown under the form, which stays open', async () => {
  const box = runLabels({ run: { number: 2, name: 'a', tags: [], note: '' }, save: async () => { throw Object.assign(new Error('At most 10 tags.'), { code: 'run_tags_too_many' }); } });
  box.node.querySelector('[data-act="edit-labels"]').click();
  submit(box.node);
  await tick();
  const error = box.node.querySelector('.tr-form-error');
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /At most 10 tags/);
  assert.equal(box.node.querySelector('[data-act="save-labels"]').disabled, false);
  box.node.querySelector('[data-act="cancel-labels"]').click();
  assert.equal(box.node.querySelector('[data-testid="rl-name"]').textContent, 'a');
});

test('#2350: the block says it has unsaved text only while the form holds a change', () => {
  const box = runLabels({ run: { number: 3, name: 'a', tags: ['x'], note: '' }, save: async (f) => f });
  document.body.append(box.node);
  assert.equal(box.dirty(), false, 'closed form');
  box.node.querySelector('[data-act="edit-labels"]').click();
  assert.equal(box.dirty(), false, 'opened, nothing typed');
  box.node.querySelector('#rl-note').value = 'text';
  assert.equal(box.dirty(), true);
  box.node.querySelector('#rl-note').value = '';
  assert.equal(box.dirty(), false, 'back to the saved text');
  box.node.querySelector('[data-act="cancel-labels"]').click();
  assert.equal(box.dirty(), false);
  box.node.remove();
});
