import test from 'node:test';
import assert from 'node:assert/strict';

const { setMessages, t } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const tracks = await import('../../../../src/activelabel/web/static/js/cv/annotator/box_tracks.js');
setMessages({
  'tracks.mark': 'ID {track}', 'tracks.named': 'track {track}', 'tracks.local': 'new {n}', 'tracks.option': '{track} · {name}', 'tracks.filled': 'filled between keyframes',
  'tracks.done_one': '{n} box filled between keyframes.', 'tracks.done_other': '{n} boxes filled between keyframes.',
  'tracks.nothing': 'Nothing to fill.', 'tracks.skipped_one': '{n} frame left out.', 'tracks.skipped_other': '{n} frames left out.',
  'tracks.followed_one': '{n} box followed.', 'tracks.followed_other': '{n} boxes followed.', 'tracks.follow_lost': 'Lost there.',
  'tracks.follow_lost_here': 'Not found on the next frame.', 'tracks.follow_nothing': 'Nothing to follow.',
}, 'en');

test('#4362: a box says its track in short and in words, a filled one says so too', () => {
  assert.equal(tracks.trackMark({ label: 'cat', track: 3 }), 'ID 3');
  assert.equal(tracks.trackMark({ label: 'cat' }), '');
  assert.equal(tracks.trackText({ label: 'cat', track: 3 }), 'track 3');
  assert.equal(tracks.trackText({ label: 'cat', track: 3, interpolated: true }), 'track 3, filled between keyframes');
  assert.equal(tracks.trackText({ label: 'cat' }), '');
  assert.equal(tracks.isFilled({ label: 'cat', track: 3, interpolated: true }), true);
  assert.equal(tracks.isFilled({ label: 'cat', track: 3, interpolated: false }), false);
});

test('#4362: a box gets or loses its track, and a confirmed box loses its mark (the other fields stay)', () => {
  const box = { label: 'cat', bbox: [0, 0, 1, 1], track: 2, interpolated: true, attributes: { a: 1 } };
  assert.deepEqual(tracks.withTrack(box, 5), { ...box, track: 5 });
  assert.deepEqual(tracks.withTrack(box, null), { label: 'cat', bbox: [0, 0, 1, 1], interpolated: true, attributes: { a: 1 } });
  assert.deepEqual(tracks.confirmed(box), { label: 'cat', bbox: [0, 0, 1, 1], track: 2, attributes: { a: 1 } });
  const labels = [box, { label: 'dog' }];
  assert.deepEqual(tracks.confirmedAt(labels, 0), [tracks.confirmed(box), { label: 'dog' }]);
  assert.deepEqual(tracks.trackedAt(labels, 1, 7), [box, { label: 'dog', track: 7 }]);
});

test('#4362: the tracks a box can take join those of the video and those on screen, and a new one takes the next number', () => {
  const known = [{ track: 4, label: 'dog', keyframes: [0], filled: 0 }, { track: 1, label: 'cat', keyframes: [0, 9], filled: 3 }];
  const labels = [{ label: 'bird', track: 9 }, { label: 'cat', track: 1 }, { label: 'cat' }];
  assert.deepEqual(tracks.trackChoices(known, labels, 1), [{ track: 1, label: 'cat' }], 'its own track');
  assert.deepEqual(tracks.trackChoices(known, [...labels, { label: 'dog', track: 11 }], 0), [{ track: 9, label: 'bird' }], 'a track on screen, not saved yet, of another class is left out');
  assert.equal(tracks.newTrack(5, labels), 10, 'after the tracks on screen, not saved yet');
  assert.equal(tracks.newTrack(12, labels), 12);
  assert.equal(tracks.newTrack(1, []), 1);
});

test('#4493: a box is offered only the tracks of its class that no other box of the frame holds', () => {
  const known = [{ track: 1, label: 'car', keyframes: [0, 10], filled: 0 }, { track: 2, label: 'ball', keyframes: [0], filled: 0 },
    { track: 3, label: 'ball', keyframes: [5], filled: 0 }];
  const labels = [{ label: 'car', track: 1 }, { label: 'ball', track: 2 }, { label: 'ball' }];
  assert.deepEqual(tracks.trackChoices(known, labels, 2), [{ track: 3, label: 'ball' }], 'not the car track, not the ball track held here');
  assert.deepEqual(tracks.trackChoices(known, labels, 1), [{ track: 2, label: 'ball' }, { track: 3, label: 'ball' }], 'the box keeps its own track');
  assert.deepEqual(tracks.trackChoices(known, [{ label: 'dog', track: 1 }], 0), [{ track: 1, label: 'car' }], 'a box renamed keeps the track it holds');
  assert.deepEqual(tracks.trackChoices(known, [], 0), [], 'no box selected');
});

test('#4362: the keyframes of a track on the ruler follow the box on screen before it is saved', () => {
  const known = [{ track: 1, label: 'cat', keyframes: [0, 20, 40], filled: 3 }];
  assert.deepEqual(tracks.keyframesOn(known, 1, 20, [{ label: 'cat', bbox: [0, 0, 1, 1], track: 1, interpolated: true }]), [0, 40], 'the frame on screen is filled now');
  assert.deepEqual(tracks.keyframesOn(known, 1, 30, [{ label: 'cat', bbox: [0, 0, 1, 1], track: 1 }]), [0, 20, 30, 40], 'a box of the track drawn here');
  assert.deepEqual(tracks.keyframesOn(known, 1, 20, []), [0, 40], 'its box went');
  assert.deepEqual(tracks.keyframesOn(known, 2, 5, [{ label: 'cat', bbox: [0, 0, 1, 1], track: 2 }]), [5], 'a new track');
  assert.deepEqual(tracks.keyframesOn(known, null, 5, []), []);
});

test('#4362: what a fill did is said in one sentence', () => {
  assert.equal(tracks.fillReport({ filled: 3, frames: 3, skipped: 0 }), '3 boxes filled between keyframes.');
  assert.equal(tracks.fillReport({ filled: 1, frames: 2, skipped: 2 }), '1 box filled between keyframes. 2 frames left out.');
  assert.equal(tracks.fillReport({ filled: 0, frames: 0, skipped: 0 }), t('tracks.nothing'));
});

test('#4435: a track made here and not pushed yet is named "new 1", "new 2", not by its local number', () => {
  const base = 2 ** 31;
  assert.equal(tracks.trackRef(3), 'ID 3');
  assert.equal(tracks.trackRef(base - 1), `ID ${base - 1}`, 'the largest CVAT id is still an id');
  assert.equal(tracks.trackRef(base), 'new 1');
  assert.equal(tracks.trackRef(base + 1), 'new 2');
  assert.equal(tracks.trackMark({ label: 'cat', track: base }), 'new 1');
  assert.equal(tracks.trackText({ label: 'cat', track: base + 1, interpolated: true }), 'track new 2, filled between keyframes');
  assert.equal(tracks.trackOption({ track: base, label: 'cat' }), 'new 1 · cat');
  assert.equal(tracks.trackOption({ track: 4, label: 'cat' }), 'ID 4 · cat');
});

test('#4497: a follow says the boxes it put, where the object was lost and the frames left out', () => {
  assert.equal(tracks.followReport({ filled: 3, skipped: 0, lost: false }), '3 boxes followed.');
  assert.equal(tracks.followReport({ filled: 1, skipped: 2, lost: true }), '1 box followed. Lost there. 2 frames left out.');
  assert.equal(tracks.followReport({ filled: 0, skipped: 1, lost: false }), '0 boxes followed. 1 frame left out.');
  assert.equal(tracks.followReport({ filled: 0, skipped: 0, lost: true }), 'Not found on the next frame.');
  assert.equal(tracks.followReport({ filled: 0, skipped: 0, lost: false }), 'Nothing to follow.');
});
