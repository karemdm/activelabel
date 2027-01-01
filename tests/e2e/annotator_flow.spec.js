'use strict';
const { test, expect, LANGS, tr, makeProject, addImages, expectPosition } = require('./flow');

// The full-screen annotator, in Portuguese and in English (#1838): a class given with a number key, the arrows between
// images, undo, the saved mark, a box drawn with the mouse and kept when moving to another image and back, the
// shortcuts window, F5, the project crumb and the browser's back, and the language of the address.

for (const { lang, locale, other } of LANGS) {
  test.describe(`annotator flow (${lang})`, () => {
    test.use({ locale });

    test('number keys, arrows, undo, saved mark, shortcuts window, F5, back and language', async ({ page, request }) => {
      const { id, name } = await makeProject(request, `Annot ${lang}`);
      await addImages(request, id, 4, 'an');
      await page.goto(`/projects/${id}/annotate?filter=all`);   // the arrows go through every image (without a filter it opens on Not annotated, #3419)
      const progress = page.locator('.annot-progress');
      await expectPosition(page, 1, 4);

      // a class with a number key: saved, and the annotator goes to the next image
      await page.keyboard.press('Digit1');
      await expect(page.locator('.annot-save')).toHaveText(tr(lang, 'annotator.save_saved'));
      await expect(progress).toContainText(tr(lang, 'annotator.done_one', { n: 1, total: 4 }));
      await expectPosition(page, 2, 4);
      await page.keyboard.press('Digit2');
      await expect(progress).toContainText(tr(lang, 'annotator.done_other', { n: 2, total: 4 }));

      // the arrows move between images; undo takes the class back
      await page.keyboard.press('ArrowLeft');
      await expectPosition(page, 2, 4);
      await expect(page.locator('.annot-state-class')).toHaveText('b');
      await page.keyboard.press('Control+z');
      await expect(progress).toContainText(tr(lang, 'annotator.done_one', { n: 1, total: 4 }));
      await page.keyboard.press('Control+Shift+z');
      await expect(progress).toContainText(tr(lang, 'annotator.done_other', { n: 2, total: 4 }));

      // the shortcuts window opens with ? and closes with Esc
      await page.getByRole('button', { name: tr(lang, 'annotator.keyboard') }).click();
      await expect(page.locator('dialog[open]')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('dialog[open]')).toHaveCount(0);

      // F5 stays on the same image
      const here = page.url();
      await page.reload();
      await expect(page).toHaveURL(here);
      await expectPosition(page, 2, 4);
      await expect(page.locator('.annot-state-class')).toHaveText('b');

      // the address in the other language shows the screen in it
      await page.goto(`${here}${here.includes('?') ? '&' : '?'}lang=${other}`);
      await expect(progress).toContainText(tr(other, 'annotator.done_other', { n: 2, total: 4 }));

      // the project crumb leaves for the project; the browser's back comes to the same image
      await page.locator('#crumbs').getByRole('link', { name, exact: true }).click();
      await page.waitForURL(new RegExp(`/projects/${id}(\\?|#|$)`));
      await expect(page.locator('#crumbs')).toContainText(name);
      await page.goBack();
      await expect(page).toHaveURL(/\/annotate/);
      await expectPosition(page, 2, 4);
    });

    test('a box is drawn with the mouse and kept when going to another image and back', async ({ page, request }) => {
      const { id } = await makeProject(request, `Draw ${lang}`, 'detection', ['cat', 'dog']);
      await addImages(request, id, 3, 'dr');
      await page.goto(`/projects/${id}/annotate?filter=all`);   // the arrows go through every image (without a filter it opens on Not annotated, #3419)
      await expectPosition(page, 1, 3);
      const frame = await page.locator('[data-layer="labels"]').boundingBox();
      const at = (fx, fy) => [frame.x + frame.width * fx, frame.y + frame.height * fy];
      await page.keyboard.press('Digit1');
      await page.keyboard.press('KeyB');
      await expect(page.locator('.shape-tool[data-tool="box"]')).toHaveAttribute('aria-pressed', 'true');
      await page.mouse.move(...at(0.2, 0.2));
      await page.mouse.down();
      await page.mouse.move(...at(0.6, 0.7), { steps: 6 });
      await page.mouse.up();
      await expect(page.locator('.shape-box')).toHaveCount(1);
      await expect(page.locator('.annot-save')).toHaveText(tr(lang, 'annotator.save_saved'));

      // another image has no box; coming back brings it
      await page.getByRole('button', { name: tr(lang, 'annotator.next'), exact: true }).click();
      await expectPosition(page, 2, 3);
      await expect(page.locator('.shape-box')).toHaveCount(0);
      await page.getByRole('button', { name: tr(lang, 'annotator.prev'), exact: true }).click();
      await expect(page.locator('.shape-box')).toHaveCount(1);

      // F5 draws the box again (once the server has it); Delete removes it and undo puts it back
      await expect
        .poll(async () => {   // the first shape leaves the image In progress, not annotated (#3555)
          const listed = await (await request.get(`/api/projects/${id}/images?status=active&limit=500`)).json();
          return listed.items.filter((img) => img.in_progress).length;
        })
        .toBe(1);
      await page.reload();
      await expect(page.locator('.shape-box')).toHaveCount(1);
      await page.locator('.shape-box').click();
      await page.keyboard.press('Delete');
      await expect(page.locator('.shape-box')).toHaveCount(0);
      await expect(page.locator('.annot-save')).toHaveText(tr(lang, 'annotator.save_saved'));
      await page.keyboard.press('Control+z');
      await expect(page.locator('.shape-box')).toHaveCount(1);
    });
  });
}
