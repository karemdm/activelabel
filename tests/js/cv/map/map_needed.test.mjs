import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { mapNeededNote } = await import('../../../../src/activelabel/web/static/js/cv/map/map_needed.js');
setMessages({ 'sim.compute': 'Compute map' }, 'en');

test('#3537: the note says why the tab needs the map and has the one button that computes it', () => {
  const pressed = [];
  const note = mapNeededNote('Compute the map first.', (button) => pressed.push(button.dataset.act), { id: 'x-needs-map' });
  assert.equal(note.id, 'x-needs-map');
  assert.equal(note.querySelector('.sim-note-text').textContent, 'Compute the map first.');
  const button = note.querySelector('button.btn.small');
  assert.equal(button.textContent, 'Compute map');
  button.click();
  assert.deepEqual(pressed, ['compute-map']);
});

test('#3537: with nothing to call, the note has no button', () => {
  assert.equal(mapNeededNote('Compute the map first.', null).querySelector('button'), null);
});
