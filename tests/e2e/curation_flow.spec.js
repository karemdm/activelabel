'use strict';
const { test, expect, LANGS, tr, makeProject, addImages, addDarkImage, labelImages } = require('./flow');

// Explore and Curation in the browser, in Portuguese and in English (#1838): the map is computed from the screen with
// the stand-in embeddings worker (three clear clusters), a cluster is picked, the pick stays when the person leaves the
// step and comes back, the tool keys and Esc work, the cluster is excluded from the version and the toast brings it back.

const MAP = '#tab-explore-map-pane';

for (const { lang, locale, other } of LANGS) {
  test.describe(`curation flow (${lang})`, () => {
    test.use({ locale });

    test('compute the map, pick a cluster, leave and come back, keys, exclude and undo, F5 and language', async ({ page, request }) => {
      const { id } = await makeProject(request, `Map ${lang}`);
      const ids = await addImages(request, id, 9, 'mp');
      await labelImages(request, id, ids);
      await page.goto(`/projects/${id}#explore/map`);
      await page.locator('#sim-compute').click();
      await page.locator('dialog[open] button[type="submit"]').click();
      // the first map asks to install the packages of the training environment (the stand-in one only pretends)
      await page.getByRole('button', { name: tr(lang, 'sim.install_confirm') }).click();
      await expect(page.locator(`${MAP} canvas.sim-canvas`)).toBeVisible({ timeout: 60_000 });
      const clusters = page.locator(`${MAP} .sim-row-main`);
      await expect(clusters).toHaveCount(3);

      // pick a cluster; leaving the step and coming back keeps it
      await clusters.first().click();
      await expect(page.locator('#sim-sel-view')).toBeVisible();
      await page.locator('.step[data-step="curation"]').click();
      await expect(page.locator('.step[data-step="curation"]')).toHaveAttribute('aria-current', 'step');
      await page.locator('.step[data-step="explore"]').click();
      await expect(page).toHaveURL(/#explore\/map$/);
      await expect(page.locator('#sim-sel-view')).toBeVisible();

      // the keys of the map: B and V switch the tool, Esc clears the pick
      await page.locator(`${MAP} canvas.sim-canvas`).click({ position: { x: 3, y: 3 } });   // the keys work with the map in focus
      await page.keyboard.press('b');
      await expect(page.locator('#sim-tool-box')).toHaveClass(/active/);
      await page.keyboard.press('v');
      await expect(page.locator('#sim-tool-move')).toHaveClass(/active/);
      await page.keyboard.press('Escape');
      await expect(page.locator('#sim-sel-view')).toBeHidden();

      // exclude the first cluster from the version, then undo it from the toast
      await clusters.first().click();
      await page.locator('#panel-explore .scope-actions').filter({ hasText: tr(lang, 'scopeact.button') }).first().click();
      await page.getByRole('menuitem', { name: tr(lang, 'scopeact.exclude') }).click();
      await page.locator('dialog[open] button[type="submit"]').click();
      await expect(clusters).toHaveCount(2);
      await page.locator('button[data-act="undo-exclude"]').click();
      await expect(clusters).toHaveCount(3);

      // F5 draws the map again on the same tab
      await page.reload();
      await expect(page.locator(`${MAP} canvas.sim-canvas`)).toBeVisible();
      await expect(page.locator('#tab-explore-map')).toHaveAttribute('aria-selected', 'true');

      // the language switch keeps the step, the tab and the map
      await page.locator(`.lang-switch a[data-lang="${other}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('lang', other);
      await expect(page).toHaveURL(/#explore\/map$/);
      await expect(page.locator(`${MAP} canvas.sim-canvas`)).toBeVisible();
      await expect(clusters).toHaveCount(3);
    });
  });
}

test('#1870: the tile pressed in Curation is in the address and stays after F5, Back and the language switch', async ({ page, request }) => {
  const { id } = await makeProject(request, 'Tiles');
  const ids = await addImages(request, id, 5, 'tl');
  ids.push(await addDarkImage(request, id));   // a tile with no image is disabled, so one image has a problem to list
  await labelImages(request, id, ids);
  expect((await request.post(`/api/projects/${id}/curation/analyze`, { data: { recompute: false } })).ok()).toBeTruthy();
  await expect
    .poll(async () => ((await (await request.get(`/api/projects/${id}/curation`)).json()).totals || {}).measured || 0, { timeout: 60_000 })
    .toBe(6);
  await page.goto(`/projects/${id}#curation`);
  const tile = page.locator('.cur-tile[aria-pressed]:not([disabled])').first();
  const key = await tile.getAttribute('data-tile');
  await tile.click();
  await expect(tile).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/problem=[a-z_]+/);
  const pressed = page.locator(`.cur-tile[data-tile="${key}"]`);
  await page.reload();
  await expect(pressed).toHaveAttribute('aria-pressed', 'true');
  await page.goto('/');
  await page.goBack();
  await expect(pressed).toHaveAttribute('aria-pressed', 'true');
  await page.locator('.lang-switch a[data-lang="en"]').click();
  await expect(pressed).toHaveAttribute('aria-pressed', 'true');
  await pressed.click();   // pressing it again shows every image, and the address says so
  await expect(page).toHaveURL(/problem=none/);
});
