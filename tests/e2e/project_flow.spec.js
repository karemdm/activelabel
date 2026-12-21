'use strict';
const { test, expect, LANGS, tr, makeProject } = require('./flow');

// The life of a project in the browser, in Portuguese and in English (#1838): create it from the "New project"
// menu, go back to the list and open it again, the browser's back and forward buttons and F5 on the way, switch
// the language in the middle, and delete it.

for (const { lang, locale, other } of LANGS) {
  test.describe(`project flow (${lang})`, () => {
    test.use({ locale });

    test('create from the menu, back to the list, reopen, back/forward/reload, switch language', async ({ page }) => {
      const name = `Flow ${lang} ${Date.now()}`;
      await page.goto('/');
      await expect(page.getByRole('heading', { level: 1, name: tr(lang, 'projects.title'), exact: true })).toBeVisible();
      await page.getByRole('button', { name: tr(lang, 'projects.new') }).click();
      await page.getByRole('menuitem', { name: tr(lang, 'projects.new_blank') }).click();
      await page.waitForURL('**/projects/new');
      await page.locator('#f-name').fill(name);
      await page.locator('label[for="task-classification"]').click();
      await page.locator('#create-btn').click();
      await page.waitForURL(/\/projects\/\d+/);
      const projectPath = new URL(page.url()).pathname;
      await expect(page.locator('#crumbs')).toContainText(name);

      // a step and a tab of it are in the address
      await page.locator('.step[data-step="explore"]').click();
      await expect(page.locator('.step[data-step="explore"]')).toHaveAttribute('aria-current', 'step');
      await page.locator('#tab-explore-search').click();
      await expect(page).toHaveURL(/#explore\/search$/);

      // F5 comes back to the same step and tab
      await page.reload();
      await expect(page.locator('.step[data-step="explore"]')).toHaveAttribute('aria-current', 'step');
      await expect(page.locator('#tab-explore-search')).toHaveAttribute('aria-selected', 'true');

      // the language switch in the middle of the flow keeps the project, the step and the tab
      await page.locator(`.lang-switch a[data-lang="${other}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('lang', other);
      await expect(page).toHaveURL(new RegExp(`${projectPath}.*#explore/search$`));
      await expect(page.locator('.step[data-step="explore"]')).toHaveAttribute('aria-current', 'step');
      await expect(page.locator('#crumbs')).toContainText(name);
      await expect(page.locator('#h-explore')).toHaveText(tr(other, 'step.explore'));

      // to the list and open it again from there
      await page.getByRole('link', { name: tr(other, 'projects.title'), exact: true }).first().click();
      await page.waitForURL((url) => url.pathname === '/');
      const link = page.getByRole('link', { name, exact: true });
      await expect(link).toBeVisible();
      await link.click();
      await page.waitForURL(/\/projects\/\d+/);
      expect(new URL(page.url()).pathname).toBe(projectPath);
      await expect(page.locator('#crumbs')).toContainText(name);

      // the back button returns to the list and then to the step the project was left on; forward again
      await page.goBack();
      await page.waitForURL((url) => url.pathname === '/');
      await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(/#explore\/search$/);
      await expect(page.locator('.step[data-step="explore"]')).toHaveAttribute('aria-current', 'step');
      await page.goForward();
      await page.waitForURL((url) => url.pathname === '/');
      await page.reload();
      await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
    });

    test('delete: the name is asked, a wrong one keeps the button off, the right one removes the project', async ({ page, request }) => {
      const { name } = await makeProject(request, `Del ${lang}`);
      await page.goto('/');
      await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
      await page.getByRole('button', { name: tr(lang, 'projects.actions', { name }) }).click();
      await page.getByRole('menuitem', { name: tr(lang, 'projects.delete'), exact: true }).click();
      const dialog = page.locator('dialog[open]');
      await expect(dialog).toContainText(tr(lang, 'delete.title'));
      const confirm = dialog.getByRole('button', { name: tr(lang, 'delete.confirm') });
      await dialog.locator('input[type="text"]').fill(`${name} x`);
      await expect(confirm).toBeDisabled();
      await expect(dialog.getByText(tr(lang, 'delete.mismatch'))).toBeVisible();
      await dialog.locator('input[type="text"]').fill(name);
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(page.locator('dialog[open]')).toHaveCount(0);
      await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole('link', { name, exact: true })).toHaveCount(0);
    });
  });
}
