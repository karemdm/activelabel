'use strict';
const { test, expect } = require('@playwright/test');

// The menu of a project in the List mode (#1571): it opens whole over the table, even on the last row, and Rename
// changes the row without loading the page again. Each test makes its own projects through the API.

/** Makes `count` projects with a name of their own and returns the names, the first one made first. */
async function makeProjects(request, count) {
  const stamp = Date.now();
  const names = [];
  for (let n = 1; n <= count; n += 1) {
    const name = `Menu ${stamp} ${n}`;
    const made = await request.post('/api/projects', { data: { name, task: 'classification', classes: ['a', 'b'] } });
    expect(made.ok()).toBeTruthy();
    names.push(name);
  }
  return names;
}

test('the menu of the first and of the last row opens whole and Rename updates the row in place', async ({ page, request }) => {
  const names = await makeProjects(request, 4);
  await page.addInitScript(() => localStorage.setItem('al-projects-view', 'list'));
  await page.goto('/');
  const rows = page.locator('.pt-table tbody tr');
  await expect(rows.first()).toBeVisible();
  const last = rows.last();
  for (const row of [rows.first(), last]) {
    const button = row.locator('.pt-menu');
    await button.click();
    const menu = row.locator('.menu');
    await expect(menu.getByRole('menuitem')).toHaveCount(6);
    await expect(menu.getByRole('menuitem').last()).toBeInViewport();
    await expect(button).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }
  const target = rows.filter({ hasText: names[0] });
  await target.locator('.pt-menu').click();
  await page.getByRole('menuitem', { name: 'Renomear' }).click();
  const renamed = `${names[0]} novo`;
  await page.locator('dialog[open]').getByLabel('Nome', { exact: true }).fill(renamed);
  await page.keyboard.press('Enter');
  await expect(page.locator('.pt-table .pt-link', { hasText: renamed })).toBeVisible();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});
