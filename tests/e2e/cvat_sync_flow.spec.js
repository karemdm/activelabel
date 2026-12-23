'use strict';
const { test, expect, LANGS, tr, makeProject, addImages } = require('./flow');

// Synchronisation with CVAT end to end (#2095), against the in-memory CVAT the test server runs with
// (tests/helpers/e2e_cli.py: no network, no keyring): connect in Settings, compare and create the project in CVAT,
// annotate one image, compare again and send the change, then unlink. Both languages, F5 in the middle.

const CVAT = 'CVAT';
const SYNC = (id) => `/projects/${id}#annotations/sync`;

/** The row of a result card (`#sync-result`) with this text; its number is in the `strong`. */
const resultRow = (page, text) => page.locator('#sync-result .dir-row', { hasText: text });

/** Compares with CVAT from the Annotate > Import and sync step and waits for the review of the comparison. */
async function compare(page, lang) {
  await page.waitForLoadState('networkidle');   // the page has read its jobs and links: a click before is lost
  await page.locator('#cvat-compare').click();
  await expect(page.locator('.sync-plan')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: tr(lang, 'sync.apply'), exact: true })).toBeVisible();
}

for (const { lang, locale } of LANGS) {
  test.describe(`CVAT sync (${lang})`, () => {
    test.use({ locale });

    test('connect, create the project in CVAT, send an annotation and unlink', async ({ page, request }) => {
      const { id, name } = await makeProject(request, `Sync ${lang}`, 'detection', ['cat']);
      const [first] = await addImages(request, id, 2, 'cat');

      // connect: the secret goes to the test keyring in memory
      await page.goto('/settings#integrations');
      await page.locator('#set-cvat-edit').click();
      await page.locator('#tool-url').fill('https://cvat.test');
      await page.locator('#tool-user').fill('e2e-user');
      await page.locator('#tool-secret').fill('e2e-test-only');
      await page.getByRole('button', { name: tr(lang, 'annotate.test'), exact: true }).click();
      await expect(page.getByText(tr(lang, 'annotate.connected_as', { server: 'https://cvat.test', user: 'e2e-user' }))).toBeVisible();

      // the project is not in CVAT yet: the first comparison creates it there
      await page.goto(SYNC(id));
      await expect(page.getByText(tr(lang, 'open.cvat_not_synced'))).toBeVisible();
      await compare(page, lang);
      await page.getByRole('button', { name: tr(lang, 'sync.apply'), exact: true }).click();
      await expect(page.locator('#sync-result')).toContainText(tr(lang, 'sync.result_title'));
      await expect(resultRow(page, tr(lang, 'sync.res_images_new', { tool: CVAT })).locator('strong')).toHaveText('2');
      await expect(resultRow(page, tr(lang, 'sync.res_tasks_created', { tool: CVAT })).locator('strong')).toHaveText('1');

      // F5: the link is still there, with its two images
      await page.reload();
      const linked = page.locator('.link-facts div', { hasText: tr(lang, 'sync.images_linked') });
      await expect(linked.locator('dd')).toHaveText('2');
      await expect(page.locator('.link-facts')).toContainText(`ActiveLabel ${id} - ${name}`);

      // an annotation made here goes to CVAT with the next comparison
      const read = await (await request.get(`/api/projects/${id}/images/${first}/labels`)).json();
      const body = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.4, 0.4] }], revision: read.revision };
      expect((await request.put(`/api/projects/${id}/images/${first}/labels`, { data: body })).ok()).toBeTruthy();
      await compare(page, lang);
      await expect(page.locator('.sync-plan')).toContainText('cat1.png');
      await page.getByRole('button', { name: tr(lang, 'sync.apply'), exact: true }).click();
      await expect(resultRow(page, tr(lang, 'sync.res_pushed', { tool: CVAT })).locator('strong')).toHaveText('1');

      // a comparison with nothing changed has nothing to apply
      await page.locator('#sync-result').getByRole('button', { name: tr(lang, 'common.close'), exact: true }).click();
      await page.locator('#cvat-compare').click();
      await expect(page.locator('.sync-plan')).toContainText(tr(lang, 'sync.in_sync'), { timeout: 30_000 });   // the comparison is a job
      await expect(page.getByRole('button', { name: tr(lang, 'sync.apply'), exact: true })).toHaveCount(0);

      // unlink: the project is not in CVAT any more
      await page.locator('.cvat-head-actions').getByRole('button', { name: tr(lang, 'sync.unlink'), exact: true }).click();
      await page.locator('dialog[open]').getByRole('button', { name: tr(lang, 'sync.unlink'), exact: true }).click();
      await expect(page.getByText(tr(lang, 'open.cvat_not_synced'))).toBeVisible();
    });
  });
}
