'use strict';
const { test, expect, LANGS, tr, makeProject, addImages, addDarkImage, labelImages } = require('./flow');

// Curation and its map in the browser, in Portuguese and in English (#1838): the map is computed from the screen with
// the stand-in embeddings worker (three clear clusters), a cluster is picked, the pick stays when the person leaves the
// step and comes back, the tool keys and Esc work, the cluster is excluded from the version and the toast brings it back.

const MAP = '#cur-map';   // the map is a part of Curation (#3973)

for (const { lang, locale, other } of LANGS) {
  test.describe(`curation flow (${lang})`, () => {
    test.use({ locale });

    test('compute the map, pick a cluster, leave and come back, keys, exclude and undo, F5 and language', async ({ page, request }) => {
      test.setTimeout(120_000);   // the first map of the run installs the stand-in packages and computes on a slow runner
      const { id } = await makeProject(request, `Map ${lang}`);
      const ids = await addImages(request, id, 12, 'mp');   // the automatic grouping tries one group per 4 images at most (#3198): 12 give the three clusters of the stand-in worker
      await labelImages(request, id, ids);
      await page.goto(`/projects/${id}#curation`);
      await page.locator('#sim-compute').click();
      await page.locator('dialog[open] button[type="submit"]').click();
      // the first map asks to install the packages of the training environment (the stand-in one only pretends)
      await page.getByRole('button', { name: tr(lang, 'sim.install_confirm') }).click();
      await expect(page.locator(`${MAP} canvas.sim-canvas`)).toBeVisible({ timeout: 60_000 });
      const clusters = page.locator(`${MAP} .sim-row-main`);
      await expect(clusters).toHaveCount(3);
      // the map is drawn before its computation ends; the tools that pick images turn on once it ends (#3399), so the
      // keys below wait for it, as a person sees the Box button turn on (#3926)
      await expect(page.locator('#sim-tool-box')).toBeEnabled({ timeout: 60_000 });

      // pick a cluster; leaving the step and coming back keeps it
      await clusters.first().click();
      await expect(page.locator('#panel-curation .toolbar [data-act="view"]')).toBeVisible();
      await page.locator('.step[data-step="images"]').click();
      await expect(page.locator('.step[data-step="images"]')).toHaveAttribute('aria-current', 'step');
      await page.locator('.step[data-step="curation"]').click();
      await expect(page).toHaveURL(/#curation$/);
      await expect(page.locator('#panel-curation .toolbar [data-act="view"]')).toBeVisible();

      // the keys of the map: B and V switch the tool, Esc clears the pick
      // the keys work with the map in focus: the map draws again after the step opens (its poll), and a redraw can take the
      // focus off the canvas, so the click is repeated until the canvas really holds it (#4509)
      const canvas = page.locator(`${MAP} canvas.sim-canvas`);
      await expect(async () => {
        await canvas.click({ position: { x: 3, y: 3 } });
        await expect(canvas).toBeFocused({ timeout: 1000 });
      }).toPass({ timeout: 15_000 });
      await page.keyboard.press('b');
      await expect(page.locator('#sim-tool-box')).toHaveClass(/active/);
      await page.keyboard.press('v');
      await expect(page.locator('#sim-tool-move')).toHaveClass(/active/);
      await page.keyboard.press('Escape');
      await expect(page.locator('#panel-curation .toolbar [data-act="view"]')).toBeHidden();

      // Esc clears the pick from anywhere on the page, not only with the focus in the panel (#4426)
      await clusters.first().click();
      await expect(page.locator('#panel-curation .toolbar [data-act="view"]')).toBeVisible();
      await page.locator('.step[data-step="curation"]').focus();
      await page.keyboard.press('Escape');
      await expect(page.locator('#panel-curation .toolbar [data-act="view"]')).toBeHidden();

      // exclude the first cluster from the version, then undo it from the toast
      await clusters.first().click();
      await page.locator('#panel-curation .toolbar [data-act="exclude"]').click();   // the one Exclude of the bar (#3974)
      await page.locator('#cur-exclude-map').click();   // the reason: the cluster of the map (#1742, #3977)
      await page.locator('dialog[open] button[type="submit"]').click();
      await expect(clusters).toHaveCount(2);
      await page.locator('button[data-act="undo-exclude"]').click();
      await expect(clusters).toHaveCount(3);

      // F5 draws the map again in the step
      await page.reload();
      await expect(page.locator(`${MAP} canvas.sim-canvas`)).toBeVisible();
      await expect(page).toHaveURL(/#curation$/);

      // the language switch keeps the step and the map
      await page.locator(`.lang-switch a[data-lang="${other}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('lang', other);
      await expect(page).toHaveURL(/#curation$/);
      await expect(page.locator(`${MAP} canvas.sim-canvas`)).toBeVisible();
      await expect(clusters).toHaveCount(3);
    });
  });
}

test('#1870: the problem chip chosen in Curation is in the address and stays after F5, Back and the language switch', async ({ page, request }) => {
  const { id } = await makeProject(request, 'Tiles');
  const ids = await addImages(request, id, 5, 'tl');
  ids.push(await addDarkImage(request, id));   // a chip with no image is disabled, so one image has a problem to list
  await labelImages(request, id, ids);
  expect((await request.post(`/api/projects/${id}/curation/analyze`, { data: { recompute: false } })).ok()).toBeTruthy();
  await expect
    .poll(async () => ((await (await request.get(`/api/projects/${id}/curation`)).json()).totals || {}).measured || 0, { timeout: 60_000 })
    .toBe(6);
  await page.goto(`/projects/${id}#curation`);
  const chip = page.locator('.issue-chips [data-issue="dark"]');
  await chip.click();
  await expect(chip).toHaveAttribute('aria-checked', 'true');
  await expect(page).toHaveURL(/problem=dark/);
  const pressed = chip;
  await page.reload();
  await expect(pressed).toHaveAttribute('aria-checked', 'true');
  await page.goto('/');
  await page.goBack();
  await expect(pressed).toHaveAttribute('aria-checked', 'true');
  await page.locator('.lang-switch a[data-lang="en"]').click();
  await expect(pressed).toHaveAttribute('aria-checked', 'true');
  await page.locator('.issue-chips [data-issue=""]').click();   // every image, and the address says so
  await expect(page).toHaveURL(/problem=none/);
});
