import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtClock, parseFrame } from '../../../../src/activelabel/web/static/js/cv/images/video_time.js';

test('fmtClock: minutes and seconds, hours from one hour on, and nothing negative or odd', () => {
  assert.equal(fmtClock(0), '00:00');
  assert.equal(fmtClock(125), '02:05');
  assert.equal(fmtClock(3725), '1:02:05');
  assert.equal(fmtClock(-4), '00:00');
  assert.equal(fmtClock('abc'), '00:00');
  assert.equal(fmtClock(59.6), '01:00');
});

test('parseFrame: a whole number is a frame, a clock is the frame at that time, anything else is null', () => {
  assert.equal(parseFrame('120', 25), 120);
  assert.equal(parseFrame(' 7 ', 25), 7);
  assert.equal(parseFrame('1:30', 25), 2250);
  assert.equal(parseFrame('01:02:03', 10), 37230);
  assert.equal(parseFrame('0:01.5', 10), 15);
  assert.equal(parseFrame('1:2:3:4', 25), null);
  assert.equal(parseFrame('abc', 25), null);
  assert.equal(parseFrame('', 25), null);
});
