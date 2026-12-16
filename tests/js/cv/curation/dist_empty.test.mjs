import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { distributionPanel } = await import('../../../../src/activelabel/web/static/js/cv/curation/dist_empty.js');

setMessages({
  'dist.empty_no_images': 'Add images first.', 'dist.empty_no_annotations': 'Annotate some images first.',
  'step.annotations': 'Annotations', 'dist.title': 'Distribution', 'dist.summary_other': '{annotated} of {n}',
}, 'en');

test('#1378: with images but no annotations the tab names what is missing and offers the way there', () => {
  let opened = 0;
  const node = distributionPanel({ images: 4, annotated: 0 }, () => { opened += 1; });
  assert.match(node.textContent, /Annotate some images first/);
  node.querySelector('[data-act="dist-annotate"]').click();
  assert.equal(opened, 1);
});

test('#1378: without images, or when the read failed, the tab is still not blank', () => {
  assert.match(distributionPanel({ images: 0, annotated: 0 }, () => {}).textContent, /Add images first/);
  assert.match(distributionPanel(null, () => {}).textContent, /Add images first/);
});

test('#1378: with annotations the distribution itself is shown', () => {
  const node = distributionPanel({ images: 2, annotated: 2, without_annotations: 0, classes: [], task: 'detection' }, () => {});
  assert.equal(node.querySelector('[data-act="dist-annotate"]'), null);
  assert.ok(node.querySelector('h3'));
});
