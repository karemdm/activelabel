import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { baseBody, baseFields, baseVersion, inheritBadge, inheritRows, inheritText, syncBase } = await import('../../../../src/activelabel/web/static/js/cv/datasets/inherit_ui.js');
setMessages(JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

const VERSIONS = [{ version: 3, options: {} }, { version: 1, options: {} }];

test('baseFields starts from no version, the help and the lock showing only once one is chosen', () => {
  const state = { step: { versions: VERSIONS }, from: null };
  baseFields(state);
  assert.equal(state.baseSel.value, '');
  assert.deepEqual([...state.baseSel.options].map((o) => o.value), ['', '3', '1']);
  assert.deepEqual([...state.baseSel.options].map((o) => o.textContent).slice(1), ['v3', 'v1']);
  assert.equal(state.lockRow.hidden, true);
  assert.equal(state.baseHelp.hidden, true);
  state.baseSel.value = '3';
  syncBase(state);
  assert.equal(state.lockBox.checked, true);
  assert.equal(state.lockRow.hidden, false);
  assert.equal(state.baseHelp.hidden, false);
  const body = {};
  baseBody(state, body);
  assert.deepEqual(body, { base_version: 3, lock_test: true });
});

test('baseFields starts from the version the dialog was opened from; None sends nothing and hides the lock', () => {
  const state = { step: { versions: VERSIONS }, from: { version: 1 } };
  baseFields(state);
  assert.equal(baseVersion(state).version, 1);
  state.baseSel.value = '';
  syncBase(state);
  assert.equal(state.lockRow.hidden, true);
  const body = {};
  baseBody(state, body);
  assert.deepEqual(body, {});
});

test('baseFields has no row without a version', () => {
  const state = { step: { versions: [] }, from: null };
  baseFields(state);
  assert.equal(state.baseRow, null);
  assert.equal(baseVersion(state), null);
});

test('inheritRows counts, per part, the images kept from the version and the new ones', () => {
  const inherit = { version: 2, slots: { train: { kept: 5, new: 2 }, test: { kept: 3, new: 0 } } };
  const rows = inheritRows(inherit, [{ key: 'train' }, { key: 'val' }, { key: 'test' }]);
  assert.deepEqual(rows, [{ label: 'from version 2', cells: [5, 0, 3] }, { label: 'new', cells: [2, 0, 0] }]);
  assert.deepEqual(inheritRows(null, [{ key: 'train' }]), []);
});

test('inheritText and inheritBadge say where the version came from and whether its test is the same', () => {
  assert.equal(inheritText({ version: 2, same_test: true }), 'Made from version 2: its images kept their parts. The test part is the same as in version 2.');
  assert.equal(inheritText({ version: 2, same_test: false }), 'Made from version 2: its images kept their parts.');
  assert.equal(inheritText(null), '');
  assert.equal(inheritBadge({ version: 2, same_test: true }), 'test of version 2');
  assert.equal(inheritBadge({ version: 2, same_test: false }), 'from version 2');
  assert.equal(inheritBadge(null), '');
});
