import test from 'node:test';
import assert from 'node:assert/strict';
import { CAPABILITIES, TASKS, projectOf } from '../../helpers/capabilities.mjs';

const { can, capabilitiesOf, targetsOf } = await import('../../../../src/activelabel/web/static/js/cv/common/capabilities.js');

/* what each screen compared by task name before #1915 */
const BEFORE = {
  single_class: (task) => task === 'classification',
  numeric_targets: (task) => task === 'regression',
  cvat: (task) => task !== 'regression',
  fiftyone_edit: (task) => !['keypoints', 'regression'].includes(task),
  objects: (task) => ['detection', 'segmentation', 'keypoints'].includes(task),
  keypoint_schema: (task) => task === 'keypoints',
  segmentation_mode: (task) => task === 'segmentation',
};

test('#1915: for the 5 tasks, each capability says what the screens compared by name before', () => {
  assert.deepEqual(TASKS, ['classification', 'detection', 'segmentation', 'keypoints', 'regression']);
  for (const task of TASKS) {
    for (const [name, before] of Object.entries(BEFORE)) assert.equal(can(projectOf(task), name), before(task), `${task} ${name}`);
    assert.deepEqual(capabilitiesOf(projectOf(task)), CAPABILITIES[task]);
  }
});

test('#1915: without a project (or without capabilities) nothing is supported', () => {
  for (const project of [null, undefined, { task: 'detection' }]) {
    assert.equal(can(project, 'cvat'), false);
    assert.deepEqual(capabilitiesOf(project).export_formats, []);
    assert.equal(targetsOf(project), null);
  }
});

test('#1915: only a project whose classes are targets gives them as targets', () => {
  for (const task of TASKS) {
    const project = projectOf(task, { classes: ['age', 'height'] });
    assert.deepEqual(targetsOf(project), task === 'regression' ? ['age', 'height'] : null, task);
  }
  assert.equal(targetsOf(projectOf('regression')), null);
});
