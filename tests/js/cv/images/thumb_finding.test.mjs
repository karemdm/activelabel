import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { findingIcon } = await import('../../../../src/activelabel/web/static/js/cv/images/thumb_finding.js');

setMessages({ 'grid.finding_one': 'Finding: {names}', 'grid.finding_other': 'Findings: {names}', 'issue.dark': 'Dark', 'issue.duplicate': 'Duplicate' }, 'en');

test('an image without findings gets no icon', () => {
  assert.equal(findingIcon([]), null);
  assert.equal(findingIcon(undefined), null);
  assert.equal(findingIcon(null), null);
});

test('an image with findings gets one warning icon naming every finding', () => {
  const node = findingIcon(['dark', 'duplicate']);
  assert.equal(node.tagName, 'SPAN');
  assert.equal(node.className, 'thumb-flag');
  assert.equal(node.getAttribute('title'), 'Findings: Dark, Duplicate');
  assert.equal(node.querySelector('.sr-only').textContent, 'Findings: Dark, Duplicate');
  assert.ok(node.querySelector('.icon.icon-warning'));
});

test('#1365: one finding is said in the singular', () => {
  assert.equal(findingIcon(['dark']).getAttribute('title'), 'Finding: Dark');
});

test('a finding without a translation is shown by its raw name', () => {
  const node = findingIcon(['odd_aspect']);
  assert.equal(node.getAttribute('title'), 'Finding: odd_aspect');
});
