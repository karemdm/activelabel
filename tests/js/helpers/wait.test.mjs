import test from 'node:test';
import assert from 'node:assert/strict';
import { settle, until } from './wait.mjs';

test('settle lets a chain of awaits and a zero-delay timer finish', async () => {
  const seen = [];
  setTimeout(() => seen.push('timer'), 0);
  Promise.resolve().then(() => Promise.resolve()).then(() => seen.push('chain'));
  await settle();
  assert.deepEqual(seen.sort(), ['chain', 'timer']);
});

test('until returns as soon as the condition holds, however long the wait before it', async () => {
  let ready = false;
  setTimeout(() => { ready = true; }, 30);
  await until(() => ready);
  assert.equal(ready, true);
});

test('until fails with its message when the condition never holds', async () => {
  await assert.rejects(() => until(() => false, { timeout: 20, message: 'never' }), /until: never/);
});
