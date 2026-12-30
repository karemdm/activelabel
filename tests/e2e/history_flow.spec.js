'use strict';
const { test, expect, LANGS, tr, makeProject, addImages, labelImages } = require('./flow');

// The Activity history, in Portuguese and in English (#2727): a data version saved in a project shows up as a
// finished event, the project filter narrows the list to it, and the row opens the project at the version.

for (const { lang, locale } of LANGS) {
  test.describe(`activity history (${lang})`, () => {
    test.use({ locale });

    test('a saved version is listed in the history, survives F5 and opens its project', async ({ page, request }) => {
      const { id, name } = await makeProject(request, `History ${lang}`);
      const ids = await addImages(request, id, 12, 'hs');
      await labelImages(request, id, ids);
      const made = await request.post(`/api/projects/${id}/datasets`, { data: { split: { train: 50, val: 25, test: 25 } } });
      expect(made.ok()).toBeTruthy();

      const events = async () => (await (await request.get(`/api/activity/history?project=${id}&type=version`)).json());
      expect((await events()).total).toBe(1);

      await page.goto(`/activity?project=${id}`);
      await expect(page.getByRole('heading', { name: tr(lang, 'activity.title') }).first()).toBeVisible();
      const row = page.locator('main').getByText(name).first();
      await expect(row).toBeVisible();
      await page.reload();
      await expect(page.locator('main').getByText(name).first()).toBeVisible();

      await page.getByRole('link', { name: name }).first().click();
      await expect(page).toHaveURL(new RegExp(`/projects/${id}`));
      // the project is open (its title and its overview), not only its address: going back while the page still
      // loads its modules makes WebKit fail the import that was cut ('Importing a module script failed', #3898)
      await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
      await expect(page.locator('section.overview')).toBeVisible();
      await page.goBack();
      await expect(page).toHaveURL(/\/activity/);
      await expect(page.locator('main').getByText(name).first()).toBeVisible();   // back on the history, with the row
    });
  });
}
