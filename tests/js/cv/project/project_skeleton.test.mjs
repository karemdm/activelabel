import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { projectSkeleton, SKELETON_DELAY_MS, SKELETON_SLOW_MS } = await import('../../../../src/activelabel/web/static/js/cv/project/project_skeleton.js');
setMessages({ 'common.loading': 'Loading…', 'project.loading_slow': 'Still loading', 'project.retry': 'Try again' }, 'en');


test('the skeleton shows after the delay, the slow line after 8 s, and Try again reads again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const node = projectSkeleton(() => { calls += 1; });
  document.body.appendChild(node);
  const shape = node.querySelector('.proj-skeleton');
  const slow = node.querySelector('.proj-skeleton-slow');
  assert.equal(shape.hidden, true);
  assert.equal(node.querySelectorAll('.proj-skeleton-tab').length, 3);
  t.mock.timers.tick(SKELETON_DELAY_MS);
  assert.equal(shape.hidden, false);
  assert.equal(slow.hidden, true);
  t.mock.timers.tick(SKELETON_SLOW_MS);
  assert.equal(slow.hidden, false);
  slow.querySelector('button').click();
  assert.equal(calls, 1);
});

test('a node already removed shows nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const node = projectSkeleton(() => {});
  document.body.appendChild(node);
  node.remove();
  t.mock.timers.tick(SKELETON_SLOW_MS);
  assert.equal(node.querySelector('.proj-skeleton').hidden, true);
  assert.equal(node.querySelector('.proj-skeleton-slow').hidden, true);
});
