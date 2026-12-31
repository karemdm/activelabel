import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { gridJump, wantedPosition } = await import('../../../../src/activelabel/web/static/js/cv/images/grid_jump.js');
setMessages({ 'grid.jump': 'Go to image', 'grid.jump_of': 'of {total}', 'grid.jump_go': 'Go' }, 'en');

test('#4122: the position typed is kept between the first and the last image; an empty field goes nowhere', () => {
  assert.equal(wantedPosition('75', 92), 74);
  assert.equal(wantedPosition('0', 92), 0);
  assert.equal(wantedPosition('500', 92), 91);
  assert.equal(wantedPosition('2.6', 92), 2);
  assert.equal(wantedPosition('', 92), null);
  assert.equal(wantedPosition('  ', 92), null);
  assert.equal(wantedPosition('abc', 92), null);
  assert.equal(wantedPosition('3', 0), null);
});

test('#4122: "Go to image n of total" shows once the images take more than a page and sends the position asked', () => {
  const asked = [];
  const jump = gridJump((position) => asked.push(position));
  document.body.append(jump.node);
  jump.draw(40, 60);
  assert.equal(jump.node.hidden, true, 'one page needs no jump');
  jump.draw(92, 60);
  assert.equal(jump.node.hidden, false);
  assert.equal(jump.node.textContent, 'Go to imageof 92Go');
  const input = jump.node.querySelector('input');
  assert.equal(jump.node.querySelector('label').getAttribute('for'), input.id);
  assert.equal(input.max, '92');
  input.value = '75';
  jump.node.dispatchEvent(new window.Event('submit', { cancelable: true }));
  input.value = '';
  jump.node.dispatchEvent(new window.Event('submit', { cancelable: true }));
  assert.deepEqual(asked, [74]);
  jump.node.remove();
});
