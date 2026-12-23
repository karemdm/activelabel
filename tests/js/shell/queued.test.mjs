import test from 'node:test';
import assert from 'node:assert/strict';

const { queuedText } = await import('../../../src/activelabel/web/static/js/shell/queued.js');
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');

setMessages({ 'queue.waiting': 'Waiting', 'queue.position': 'Waiting · #{n}' }, 'en');

test('a waiting job says the same text everywhere, with its place when the server knows it', () => {
  assert.equal(queuedText({}), 'Waiting');
  assert.equal(queuedText(null), 'Waiting');
  assert.equal(queuedText({ queue_position: 2 }), 'Waiting · #2');
  assert.equal(queuedText({ position: 3 }), 'Waiting · #3', 'the Activity rows call the place `position`');
});
