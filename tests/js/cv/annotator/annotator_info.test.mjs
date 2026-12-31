import test from 'node:test';
import assert from 'node:assert/strict';

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { infoRows } = await import('../../../../src/activelabel/web/static/js/cv/annotator/annotator_info.js');
setMessages({
  'annotator.info_name': 'File', 'annotator.info_size': 'Size', 'annotator.info_position': 'Position', 'annotator.place_of': '{at} of {total}',
  'annotator.info_class': 'Class', 'annotator.info_how': 'Origin', 'annotator.class_source_corrected': 'corrected by you',
  'annotator.info_boxes': 'Boxes', 'annotator.info_shapes': 'Shapes', 'annotator.info_suggestions': 'Suggestions',
  'annotator.state_review_one': '{n} suggestion to review', 'annotator.state_review_other': '{n} suggestions to review',
  'annotator.info_tags': 'Tags', 'annotator.info_issues': 'Problems', 'annotator.info_issues_count_one': '{n} found by the curation', 'annotator.info_issues_count_other': '{n} found by the curation',
}, 'en');

test('#4086: before the labels are read, Info says the file, the size and the place only', () => {
  assert.deepEqual(infoRows({ item: { name: 'a.jpg', width: 640, height: 480 }, place: { at: 1, total: 40, list: 'Complete' }, now: null, task: 'detection' }),
    [['File', 'a.jpg'], ['Size', '640 × 480 px'], ['Position', '2 of 40 · Complete']]);
  assert.deepEqual(infoRows({ item: null, task: 'detection' }), [], 'no image: nothing');
  assert.deepEqual(infoRows({ item: { name: 'b.jpg' }, place: { at: 0, total: 0, list: 'All' }, task: 'detection' }), [['File', 'b.jpg']], 'no size and no total yet: no rows for them');
});

test('#4086: in detection Info counts the boxes kept and the suggestions apart, then the tags and the problems', () => {
  const rows = infoRows({ item: { name: 'a.jpg', issues: ['dup', 'tiny'] }, now: { state: 'review', suggestions: 1, shapes: 8 }, task: 'detection', tags: ['night', 'rain'] });
  assert.deepEqual(rows, [['File', 'a.jpg'], ['Boxes', '7'], ['Suggestions', '1 suggestion to review'], ['Tags', 'night, rain'], ['Problems', '2 found by the curation']]);
  assert.deepEqual(infoRows({ item: { name: 'a.jpg' }, now: { state: 'todo', suggestions: 0, shapes: 0 }, task: 'segmentation' }), [['File', 'a.jpg'], ['Shapes', '0']]);
});

test('#4086: in classification Info says the class and how it was set, and no class row before one is set', () => {
  assert.deepEqual(infoRows({ item: { name: 'a.jpg' }, now: { state: 'done', suggestions: 0, shapes: 0, cls: 'pug', source: 'corrected' }, task: 'classification' }),
    [['File', 'a.jpg'], ['Class', 'pug'], ['Origin', 'corrected by you']]);
  assert.deepEqual(infoRows({ item: { name: 'a.jpg' }, now: { state: 'review', suggestions: 1, shapes: 0, cls: null, source: null }, task: 'classification' }),
    [['File', 'a.jpg'], ['Suggestions', '1 suggestion to review']]);
});
