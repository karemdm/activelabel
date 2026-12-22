'use strict';
const { test, expect, makeProject, addImages, labelImages, addTask } = require('./flow');

// What the flows found and the app does not do yet (#1838). Each test says what is expected and is skipped with the
// issue that tracks it; take the skip off when the issue is fixed.

test.fixme('#1869: a shortcut that opens another tab puts it in the address (job images, so F5 and Back return to it)', async ({ page, request }) => {
  const { id } = await makeProject(request, 'Address');
  await addTask(request, id, 'Jobs task', 6, 2);
  await page.goto(`/projects/${id}#images/tasks`);
  await page.locator('#tab-images-tasks-pane tbody tr').filter({ hasText: 'Jobs task' }).first().locator('button[aria-expanded]').first().click();
  await page.locator('#tab-images-tasks-pane .task-jobs button[aria-label*="2"]').first().click();
  await expect(page.locator('#tab-images-gallery')).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/#images\/gallery$/);
});

test.fixme('#1870: the class filter and the page are in the address and survive F5', async ({ page, request }) => {
  const { id } = await makeProject(request, 'Filters');
  const ids = await addImages(request, id, 70, 'fl');
  await labelImages(request, id, ids);
  await page.goto(`/projects/${id}#images`);
  await page.locator('#gf-class-0').check();
  await page.reload();
  await expect(page.locator('#gf-class-0')).toBeChecked();
});

test.fixme('#1917: the language switch keeps the job opened from Tasks and jobs', async ({ page, request }) => {
  const { id } = await makeProject(request, 'Lang job');
  await addTask(request, id, 'Jobs task', 5, 2);
  await page.goto(`/projects/${id}#images/tasks`);
  await page.locator('#tab-images-tasks-pane tbody tr').filter({ hasText: 'Jobs task' }).first().locator('button[aria-expanded]').first().click();
  await page.locator('#tab-images-tasks-pane .task-jobs button[aria-label*="2"]').first().click();
  await expect(page).toHaveURL(/task=\d+&job=2/);
  await page.locator('.lang-switch a[data-lang="en"]').click();
  await expect(page).toHaveURL(/task=\d+&job=2/);
});
