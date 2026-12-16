import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { exploreCard, showsExploreCard } = await import('../../../../src/activelabel/web/static/js/cv/images/explore_card.js');

setMessages({ 'explore_card.title': 'Explore the clusters before annotating.', 'explore_card.open': 'Open the map', 'explore_card.close': 'Close the notice' }, 'en');

test('#1400: the notice shows with images, no annotation and no map', () => {
  assert.equal(showsExploreCard({ active: 3 }, 0, false), true);
  assert.equal(showsExploreCard({ active: 0 }, 0, false), false, 'no images');
  assert.equal(showsExploreCard({ active: 3, annotated: 1 }, 0, false), false, 'one annotation');
  assert.equal(showsExploreCard({ active: 3, empty: 1 }, 0, false), false, 'marked as having no objects');
  assert.equal(showsExploreCard({ active: 3 }, 12, false), false, 'a map exists');
  assert.equal(showsExploreCard({ active: 3 }, 0, true), false, 'closed');
});

test('#1400: the notice opens the map, goes away with an annotation and stays closed for the project', () => {
  window.localStorage.clear();
  const card = exploreCard({ projectId: 7 });
  card.update({ active: 3 }, 0);
  assert.equal(card.node.hidden, false);
  assert.equal(card.node.querySelector('a').getAttribute('href'), '#explore/map');
  card.update({ active: 3, annotated: 1 }, 0);
  assert.equal(card.node.hidden, true);
  card.update({ active: 3 }, 0);
  card.node.querySelector('button').click();
  assert.equal(card.node.hidden, true);
  const again = exploreCard({ projectId: 7 });
  again.update({ active: 3 }, 0);
  assert.equal(again.node.hidden, true, 'remembered');
  const other = exploreCard({ projectId: 8 });
  other.update({ active: 3 }, 0);
  assert.equal(other.node.hidden, false, 'per project');
});
