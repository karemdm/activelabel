import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { clockText, durationText, fmtDuration } = await import('../../../src/activelabel/web/static/js/shell/duration.js');

setMessages(JSON.parse(readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8')), 'en');

test('clockText reads minutes and seconds, and hours from an hour on', () => {
  assert.equal(clockText(0), '0:00');
  assert.equal(clockText(65.9), '1:05');
  assert.equal(clockText(3729), '1:02:09');
  assert.equal(clockText(-3), '0:00');
});

test('fmtDuration: seconds, minutes with seconds, hours with minutes', () => {
  assert.equal(fmtDuration(-5), '0s');
  assert.equal(fmtDuration(42_000), '42s');
  assert.equal(fmtDuration(125_000), '2m 05s');
  assert.equal(fmtDuration(3_725_000), '1h 02m');
});

test('durationText rounds an estimate in words', () => {
  assert.equal(durationText(20), 'under 1 min');
  assert.equal(durationText(150), '3 min');
  assert.equal(durationText(5400), '1 h 30 min');
  assert.equal(durationText(7200), '2 h');
});
