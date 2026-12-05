import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/3' });
Object.defineProperty(globalThis, 'window', { value: window, configurable: true, writable: true });
const { MAX_REPORTS, errorReport, watchErrors } = await import('../../../src/activelabel/web/static/js/shell/client_errors.js');

const scriptError = (message, line = 1) => new window.ErrorEvent('error', {
  message, filename: 'http://localhost/static/js/cv/grid.js', lineno: line, colno: 7, error: new Error(message),
});

test('a script error becomes a report with its place, stack and page', () => {
  const body = errorReport(scriptError('x is undefined', 12), '/projects/3');
  assert.equal(body.kind, 'error');
  assert.equal(body.message, 'x is undefined');
  assert.equal(body.source, 'http://localhost/static/js/cv/grid.js');
  assert.deepEqual([body.line, body.column, body.page], [12, 7, '/projects/3']);
  assert.match(body.stack, /x is undefined/);
});

test('a rejected promise becomes a report with the reason', () => {
  assert.equal(errorReport({ type: 'unhandledrejection', reason: new Error('fetch failed') }).message, 'fetch failed');
  assert.equal(errorReport({ type: 'unhandledrejection', reason: 'plain' }).message, 'plain');
});

test('a resource that failed to load is not reported, and long texts are cut', () => {
  assert.equal(errorReport({ type: 'error' }), null);
  assert.equal(errorReport(scriptError('y'.repeat(5000))).message.length, 2000);
});

test('each different error is sent once and at most MAX_REPORTS per page', () => {
  const target = new window.EventTarget();
  target.location = { pathname: '/' };
  const sent = [];
  watchErrors(target, (body) => { sent.push(body); return Promise.resolve(); });
  target.dispatchEvent(scriptError('same'));
  target.dispatchEvent(scriptError('same'));
  assert.equal(sent.length, 1);
  for (let i = 0; i < MAX_REPORTS + 5; i += 1) target.dispatchEvent(scriptError(`error ${i}`, i));
  assert.equal(sent.length, MAX_REPORTS);
});

test('a report that cannot be sent is dropped without a new error', () => {
  const throwing = watchErrors(new window.EventTarget(), () => { throw new Error('offline'); });
  assert.doesNotThrow(() => throwing(scriptError('boom')));
  const rejecting = watchErrors(new window.EventTarget(), () => Promise.reject(new Error('offline')));
  assert.doesNotThrow(() => rejecting(scriptError('boom')));
});
