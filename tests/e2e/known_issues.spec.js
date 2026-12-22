'use strict';
const { test, expect, makeProject, addImages, labelImages } = require('./flow');

// What the flows found and the app does not do yet (#1838). Each test says what is expected and is skipped with the
// issue that tracks it; take the skip off when the issue is fixed.

test('#1870: the filters and the page are in the address and survive F5, Back and Forward', async ({ page, request }) => {
  const { id } = await makeProject(request, 'Filters');
  const ids = await addImages(request, id, 70, 'fl');
  await labelImages(request, id, ids);
  await page.goto(`/projects/${id}#images`);
  await expect(page.locator('#tab-images-gallery-pane .thumb')).toHaveCount(60);
  await page.locator('#tab-images-gallery-pane .pager-pages button', { hasText: '2' }).click();
  await expect(page).toHaveURL(/page=2/);
  await page.reload();
  await expect(page.locator('#tab-images-gallery-pane .pager-pages [aria-current="page"]')).toHaveText('2');
  await page.locator('#gf-class-0').check();
  await expect(page).toHaveURL(/class=a/);
  await expect(page).not.toHaveURL(/page=/);   // a new filter starts on the first page
  await page.reload();
  await expect(page.locator('#gf-class-0')).toBeChecked();
  await expect(page.locator('#tab-images-gallery-pane .grid-info')).toContainText('35');

  // Back to the list of projects and Forward again: the gallery is as it was left
  await page.goto('/');
  await page.goBack();
  await expect(page.locator('#gf-class-0')).toBeChecked();
  await expect(page).toHaveURL(/class=a/);

  // the language switch keeps the filter
  await page.locator('.lang-switch a[data-lang="en"]').click();
  await expect(page.locator('#gf-class-0')).toBeChecked();
});
