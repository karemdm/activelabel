'use strict';
const { test, expect, LANGS, tr, makeProject, addImages, labelImages } = require('./flow');

// Exporting a version of the split, in Portuguese and in English (#1838): the export button of a version starts a job
// and the browser receives a .zip when it ends; the list of versions is the same after F5, after another step and
// after the language switch.

for (const { lang, locale, other } of LANGS) {
  test.describe(`export flow (${lang})`, () => {
    test.use({ locale });

    test('export a version as a zip, then F5, another step and the language switch keep the versions', async ({ page, request }) => {
      const { id } = await makeProject(request, `Export ${lang}`);
      const ids = await addImages(request, id, 12, 'ex');
      await labelImages(request, id, ids);
      const made = await request.post(`/api/projects/${id}/datasets`, { data: { split: { train: 50, val: 25, test: 25 } } });
      expect(made.ok()).toBeTruthy();

      await page.goto(`/projects/${id}#datasets`);
      await expect(page.locator('#panel-datasets')).toContainText('v1');
      const prefix = tr(lang, 'ds.export_aria', { n: 1, format: '' }).trim();
      const exportButtons = page.locator(`#panel-datasets button[aria-label^="${prefix}"]`);
      await expect(exportButtons.first()).toBeVisible();

      const [download] = await Promise.all([page.waitForEvent('download', { timeout: 90_000 }), exportButtons.first().click()]);
      expect(download.suggestedFilename()).toMatch(/\.zip$/);

      await page.reload();
      await expect(page.locator('#panel-datasets')).toContainText('v1');
      await page.locator('.step[data-step="training"]').click();
      await page.locator('.step[data-step="datasets"]').click();
      await expect(page.locator('#panel-datasets')).toContainText('v1');
      await expect(page).toHaveURL(/#datasets/);

      await page.locator(`.lang-switch a[data-lang="${other}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('lang', other);
      await expect(page.locator('.step[data-step="datasets"]')).toHaveAttribute('aria-current', 'step');
      await expect(page.locator('#panel-datasets')).toContainText('v1');
    });
  });
}
