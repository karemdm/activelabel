import test from 'node:test';
import assert from 'node:assert/strict';

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { exclusionReason } = await import('../../../../src/activelabel/web/static/js/cv/images/exclusion_reason.js');

setMessages({
  'reason.manual': 'Excluded by hand', 'reason.map_any': 'Excluded by the map', 'reason.suggested': 'Excluded from the suggestions', 'reason.map': 'Excluded by the map: {name}',
  'reason.issue': 'Excluded as: {issue}', 'reason.fiftyone': 'Excluded by the exclude tag in FiftyOne', 'reason.tool': 'Deleted in {tool}',
  'reason.video_thin': 'Frame left out by the video thinning', 'issue.blurry': 'Blurry', 'reason.unusable': 'Excluded as unusable', 'reason.off_topic': 'Excluded as off topic',
}, 'en');

test('exclusionReason: nothing without a reason, a sentence for each code the server keeps, the code itself when unknown', () => {
  assert.equal(exclusionReason(''), '');
  assert.equal(exclusionReason(undefined), '');
  assert.equal(exclusionReason('manual'), 'Excluded by hand');
  assert.equal(exclusionReason('suggested'), 'Excluded from the suggestions');
  assert.equal(exclusionReason('map:Cluster 1'), 'Excluded by the map: Cluster 1');
  assert.equal(exclusionReason('map'), 'Excluded by the map');
  assert.equal(exclusionReason('blurry'), 'Excluded as: Blurry');
  assert.equal(exclusionReason('tagged in FiftyOne'), 'Excluded by the exclude tag in FiftyOne');
  assert.equal(exclusionReason('video_thin'), 'Frame left out by the video thinning');
  assert.equal(exclusionReason('deleted in CVAT'), 'Deleted in CVAT');
  assert.equal(exclusionReason('unusable'), 'Excluded as unusable', '#3977: the reasons of Exclude N in Curation');
  assert.equal(exclusionReason('off_topic'), 'Excluded as off topic');
  assert.equal(exclusionReason('something else'), 'something else');
});
