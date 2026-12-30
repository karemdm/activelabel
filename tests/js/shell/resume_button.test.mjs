import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { resumeButton } = await import('../../../src/activelabel/web/static/js/shell/resume_button.js');

test('#3970: Resume is a small primary button with the refresh icon, whatever screen it sits in', () => {
  let clicked = 0;
  const b = resumeButton('Resume (3 images left)', { id: 'x', 'data-act': 'resume', title: 'why', onclick: () => { clicked += 1; } });
  assert.equal(b.className, 'btn primary small');
  assert.equal(b.type, 'button');
  assert.equal(b.id, 'x');
  assert.equal(b.title, 'why');
  assert.ok(b.querySelector('.icon-refresh'));
  assert.equal(b.textContent, 'Resume (3 images left)');
  b.click();
  assert.equal(clicked, 1);
});
