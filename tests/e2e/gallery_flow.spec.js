'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writePng } = require('./png');
const { test, expect, LANGS, tr, makeProject, addImages, labelImages } = require('./flow');

// Step 1 of a project in the browser, in Portuguese and in English (#1838): images and annotations imported from the
// screen, the gallery with its filters, pages and selection (kept when the person leaves the step and comes back),
// the keyboard on the cards, and the language switched in the middle, and the filters and the page kept in the address (#1870).

const GALLERY = '#tab-images-gallery-pane';

/** A COCO file with one box in each of `names` (images of 64 x 64 px). */
function cocoFile(dir, names) {
  const coco = {
    images: names.map((name, k) => ({ id: k + 1, file_name: name, width: 64, height: 64 })),
    categories: [{ id: 1, name: 'cat' }, { id: 2, name: 'dog' }],
    annotations: names.map((_, k) => ({ id: k + 1, image_id: k + 1, category_id: 1 + (k % 2), bbox: [8, 8, 24, 24], area: 576, iscrowd: 0 })),
  };
  const file = path.join(dir, 'coco.json');
  fs.writeFileSync(file, JSON.stringify(coco));
  return file;
}

for (const { lang, locale, other } of LANGS) {
  test.describe(`gallery flow (${lang})`, () => {
    test.use({ locale });

    test('import images and a COCO file from the screen, then filter the gallery by "annotated"', async ({ page, request }) => {
      const { id, name } = await makeProject(request, `Import ${lang}`, 'detection', ['cat', 'dog']);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activelabel-e2e-import-'));
      const names = [1, 2, 3].map((n) => `pic${n}.png`);
      const images = names.map((file, n) => writePng(path.join(dir, file), n + 1));
      await page.goto(`/projects/${id}#images`);
      await page.locator('#file-input').setInputFiles(images);
      await page.locator('#new-task-create').click();
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(3);
      await expect(page.locator(`${GALLERY} .grid-info`)).toHaveText(tr(lang, 'grid.range', { from: 1, to: 3, total: 3 }));

      // F5 clears the report of the upload that covers the step buttons; the images are there
      await page.reload();
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(3);

      // the annotations come in on the Annotate step, tab "Import and sync"
      await page.locator('.step[data-step="annotations"]').click();
      await page.locator('#tab-annotations-sync').click();
      await expect(page).toHaveURL(/#annotations\/sync$/);
      await page.locator('#ann-input').setInputFiles(cocoFile(dir, names));
      await page.locator('button[data-action="import"]').click();
      await expect(page.getByText(tr(lang, 'summary.labels_imported'), { exact: true })).toBeVisible();
      await expect
        .poll(async () => (await (await request.get(`/api/projects/${id}`)).json()).counts.annotated, { timeout: 30_000 })
        .toBe(3);

      // back to the gallery: every image is annotated, the filter finds them all and F5 keeps the step and tab
      await page.locator('.step[data-step="images"]').click();
      await page.locator('#tab-images-gallery').click();
      await page.locator('#gf-annotated-yes').check();
      await expect(page.locator(`${GALLERY} .grid-info`)).toHaveText(tr(lang, 'grid.range', { from: 1, to: 3, total: 3 }));
      await page.locator('#gf-annotated-yes').uncheck();
      await page.locator('#gf-annotated-no').check();
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(0);
      await page.reload();
      await expect(page.locator('.step[data-step="images"]')).toHaveAttribute('aria-current', 'step');

      // the language switch keeps the step and the filter in the address (still "not annotated": no card), and the
      // images come back when the filter is cleared
      await page.locator(`.lang-switch a[data-lang="${other}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('lang', other);
      await expect(page.locator('#crumbs')).toContainText(name);
      await expect(page.locator('#gf-annotated-no')).toBeChecked();
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(0);
      await page.locator('#gf-annotated-no').uncheck();
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(3);
    });

    test('pages, class filter and selection stay when the person leaves the step and comes back; the keyboard moves between cards', async ({ page, request }) => {
      const { id } = await makeProject(request, `Pages ${lang}`);
      const ids = await addImages(request, id, 70, 'pg');
      await labelImages(request, id, ids);
      await page.goto(`/projects/${id}#images`);
      const info = page.locator(`${GALLERY} .grid-info`);
      await expect(info).toHaveText(tr(lang, 'grid.range', { from: 1, to: 60, total: 70 }));
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(60);

      // page 2 and one image marked
      await page.getByRole('button', { name: tr(lang, 'grid.next') }).click();
      await expect(info).toHaveText(tr(lang, 'grid.range', { from: 61, to: 70, total: 70 }));
      await page.locator(`${GALLERY} .thumb input[type="checkbox"]`).first().check();
      await expect(page.locator('#gallery-selection')).toContainText(tr(lang, 'cur.selected_one', { n: 1 }));
      // the selection bar keeps one line from 1280 px (#4339)
      await page.setViewportSize({ width: 1280, height: 800 });
      expect((await page.locator('#gallery-selection').boundingBox())?.height).toBeLessThan(70);

      // to another step and back: the page and the mark are where they were
      await page.locator('.step[data-step="curation"]').click();
      await expect(page.locator('.step[data-step="curation"]')).toHaveAttribute('aria-current', 'step');
      await page.locator('.step[data-step="images"]').click();
      await expect(info).toHaveText(tr(lang, 'grid.range', { from: 61, to: 70, total: 70 }));
      await expect(page.locator('#gallery-selection')).toContainText(tr(lang, 'cur.selected_one', { n: 1 }));

      // a class filter starts again from page 1 and finds half of the images; unchecking it brings all back
      await page.locator('#gf-class-0').check();
      await expect(info).toHaveText(tr(lang, 'grid.range', { from: 1, to: 35, total: 35 }));
      await page.locator('#gf-class-0').uncheck();
      await expect(info).toHaveText(tr(lang, 'grid.range', { from: 1, to: 60, total: 70 }));

      // the arrow keys move the focus from card to card and Space marks the card in focus
      await page.locator(`${GALLERY} .thumb-btn`).first().focus();
      await page.keyboard.press('ArrowRight');
      await expect(page.locator(`${GALLERY} .thumb-btn`).nth(1)).toBeFocused();
      await page.keyboard.press('Space');
      await expect(page.locator('#gallery-selection')).toContainText(tr(lang, 'cur.selected_one', { n: 1 }));

      // the language switch loads the page again in the other language, on the same step
      await page.locator(`.lang-switch a[data-lang="${other}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('lang', other);
      await expect(info).toHaveText(tr(other, 'grid.range', { from: 1, to: 60, total: 70 }));
    });

    test('#4398: the selection bar keeps one line at 1024, 1280, 1440 and 1920 px with the filters column open and 3 images marked', async ({ page, request }) => {
      const { id } = await makeProject(request, `Bar ${lang}`);
      const ids = await addImages(request, id, 6, 'bar');
      await labelImages(request, id, ids);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`/projects/${id}#images`);
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(6);
      for (const n of [0, 1, 2]) await page.locator(`${GALLERY} .thumb input[type="checkbox"]`).nth(n).check();
      await expect(page.locator('#gallery-selection')).toContainText('3');
      for (const width of [1024, 1280, 1440, 1920]) {
        await page.setViewportSize({ width, height: 800 });
        // the Filters button opens the column where it is a drawer (narrow screens); wider, the column is already there
        const toggle = page.locator('#gallery-filters-toggle');
        if (await toggle.isVisible() && (await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
        await expect(page.locator('#gallery-filters')).toBeVisible();
        const box = await page.locator('#gallery-selection').boundingBox();
        expect(box?.height, `bar height at ${width} px`).toBeLessThan(70);
        const lastRight = await page.locator('#gallery-delete').evaluate((e) => e.getBoundingClientRect().right);
        expect(lastRight, `Delete inside the bar at ${width} px`).toBeLessThanOrEqual((box?.x ?? 0) + (box?.width ?? 0));
      }
    });

    test('#4399: the top button stays Select all (N) with part of the images marked and clears only with all marked; the × then leaves', async ({ page, request }) => {
      const { id } = await makeProject(request, `All ${lang}`);
      const ids = await addImages(request, id, 6, 'all');
      await labelImages(request, id, ids);
      await page.goto(`/projects/${id}#images`);
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(6);
      for (const n of [0, 1, 2]) await page.locator(`${GALLERY} .thumb input[type="checkbox"]`).nth(n).check();
      const top = page.locator('#gallery-select-toggle button');
      await expect(top).toHaveAttribute('data-act', 'all');
      await expect(page.locator('#gallery-clear')).toBeVisible();
      await top.click();
      await expect(top).toHaveAttribute('data-act', 'clear');
      await expect(page.locator('#gallery-clear')).toHaveCount(0);
      await page.locator(`${GALLERY} .thumb-btn`).first().focus();   // Esc is heard from the grid
      await page.keyboard.press('Escape');
      await expect(page.locator('#gallery-selection')).toBeHidden();
      await expect(top).toHaveAttribute('data-act', 'all');
      /* #4426: and from anywhere else on the page, with the focus out of the grid */
      await top.click();
      await expect(page.locator('#gallery-selection')).toBeVisible();
      await page.locator('#gallery-filters').click({ position: { x: 2, y: 2 } });
      await page.keyboard.press('Escape');
      await expect(page.locator('#gallery-selection')).toBeHidden();
    });

    test('exclude the selected images from the gallery and undo it from the toast', async ({ page, request }) => {
      const { id } = await makeProject(request, `Exclude ${lang}`);
      const ids = await addImages(request, id, 6, 'ex');
      await labelImages(request, id, ids);
      await page.goto(`/projects/${id}#images`);
      const info = page.locator(`${GALLERY} .grid-info`);
      await expect(info).toHaveText(tr(lang, 'grid.range', { from: 1, to: 6, total: 6 }));
      for (const n of [1, 2]) await page.locator(`${GALLERY} .thumb input[type="checkbox"]`).nth(n).check();
      if (await page.locator('#gallery-more').count()) await page.locator('#gallery-more').click();   // Exclude is behind the menu when FiftyOne can edit (#3569)
      await page.locator('#gallery-exclude').click();
      await page.locator('dialog[open] button[data-act="confirm-exclude"]').click();
      await expect(info).toHaveText(tr(lang, 'grid.range', { from: 1, to: 4, total: 4 }));
      await page.locator('button[data-act="undo-exclude"]').click();
      await expect(info).toHaveText(tr(lang, 'grid.range', { from: 1, to: 6, total: 6 }));
    });
  });
}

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
