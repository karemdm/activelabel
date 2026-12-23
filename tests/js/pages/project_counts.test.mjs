import test from 'node:test';
import assert from 'node:assert/strict';
import { goTo, openPage, project, shownStep } from '../helpers/project_page.mjs';

/* Coming back to a step reads the counts again (#424, #464); this file opens the page once and counts its reads. */

test('back on Images after another step changed the images, the counts are read again, once, and the step is not reopened', async () => {
  const asked = [];
  const { root, restore } = await openPage((url) => { asked.push(url); });
  try {
    const metric = () => root.querySelector('.step[data-step="images"] .step-metric').textContent;
    const reads = () => asked.filter((url) => url === '/api/projects/5').length;
    assert.equal(metric(), '3');
    await goTo('#curation');
    project.counts = { active: 7 };   // an import, a sync or a deletion in another tab
    const before = reads();
    await goTo('#images');
    assert.equal(metric(), '7', 'the step bar shows the new count');
    assert.equal(reads(), before + 1, 'read once: no loop of reopening the step');
    assert.equal(shownStep(root), 'images');
  } finally {
    project.counts = { active: 3 };
    restore();
  }
});
