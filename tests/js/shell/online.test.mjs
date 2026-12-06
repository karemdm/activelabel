import test from 'node:test';
import assert from 'node:assert/strict';
import { isConnected, onConnection, setConnected } from '../../../src/activelabel/web/static/js/shell/online.js';

test('#868: the listeners hear only a change of the connection, until they stop listening', () => {
  setConnected(true);
  const heard = [];
  const stop = onConnection((up) => heard.push(up));
  setConnected(true);
  setConnected(false);
  setConnected(false);
  assert.equal(isConnected(), false);
  setConnected(true);
  assert.deepEqual(heard, [false, true]);
  stop();
  setConnected(false);
  assert.deepEqual(heard, [false, true]);
  setConnected(true);
});
