'use strict';
const { test, expect, LANGS, tr, makeProject, addImages, labelImages, addTask } = require('./flow');

// From data to a reviewed model, in the browser, in Portuguese and in English (#1838), with the stand-in workers of the
// test server (no torch, no weights): a new split version, a short training, the run saved as a model, its evaluation,
// the pre-annotation of new images and their review in the annotator (accept with Enter, reject with Del, accept
// with the button). On each screen: F5, the step buttons and the browser's back and forward, Esc on a dialog, and
// the language switched in the middle.

const REVIEW_COUNT = (lang, n) => tr(lang, 'review.done_other', { n, total: 3 });   // the three images that got suggestions

for (const { lang, locale, other } of LANGS) {
  test.describe(`model flow (${lang})`, () => {
    test.use({ locale });
    test.setTimeout(240_000);

    test('version, training, model, evaluation, pre-annotation and review', async ({ page, request }) => {
      const { id } = await makeProject(request, `Model ${lang}`);
      const ids = await addImages(request, id, 12, 'md');
      await labelImages(request, id, ids);

      // a new version of the split, from the Data split step
      await page.goto(`/projects/${id}#datasets`);
      await expect(page.locator('#panel-datasets')).toContainText(tr(lang, 'ds.empty'));   // the list is read: the button of the empty state is the one to click
      await page.getByRole('button', { name: tr(lang, 'ds.new') }).filter({ visible: true }).first().click();
      await page.locator('dialog[open] button[type="submit"]').click();
      await expect(page.locator('#panel-datasets')).toContainText('v1');
      await page.reload();
      await expect(page.locator('.step[data-step="datasets"]')).toHaveAttribute('aria-current', 'step');
      await expect(page.locator('#panel-datasets')).toContainText('v1');

      // the new run is a view with its own address (#4098): F5 keeps it, Back takes the list back
      await page.locator('.step[data-step="training"]').click();
      await expect(page.locator('#panel-training')).toContainText(tr(lang, 'tr.empty'));
      await page.getByRole('button', { name: tr(lang, 'tr.new') }).filter({ visible: true }).first().click();
      await expect(page.locator('.tr-new-view')).toBeVisible();
      await expect(page).toHaveURL(/#training\/new\?family=/);
      await page.reload();
      await expect(page.locator('.tr-new-view')).toBeVisible();
      await page.goBack();
      await expect(page.locator('.tr-new-view')).toHaveCount(0);

      // a short training from the version: 2 epochs, then one click starts it
      await page.locator('.step[data-step="datasets"]').click();
      await page.getByRole('button', { name: tr(lang, 'ds.train_with') }).first().click();
      await expect(page).toHaveURL(/#training/);
      await page.locator('.tr-new-view .tr-adv summary').first().click();   // the hyperparameters are folded
      await page.locator('#tr-p-epochs').fill('2');
      await page.locator('#tr-start').click();
      await expect(page.locator('#panel-training')).toContainText(tr(lang, 'tr.st_done'), { timeout: 90_000 });

      // F5 on Training keeps the run; save it as the first model
      await page.reload();
      await expect(page.locator('#panel-training')).toContainText(tr(lang, 'tr.st_done'));
      await page.getByRole('button', { name: tr(lang, 'md.save'), exact: true }).first().click();
      await page.locator('dialog[open] button[type="submit"]').click();
      await page.locator('.step[data-step="models"]').click();
      await expect(page.locator('#panel-models')).toContainText('m1');

      // the browser's back goes to Training and forward comes back to Models
      await page.goBack();
      await expect(page).toHaveURL(/#training/);
      await expect(page.locator('.step[data-step="training"]')).toHaveAttribute('aria-current', 'step');
      await page.goForward();
      await expect(page).toHaveURL(/#models/);
      await expect(page.locator('#panel-models')).toContainText('m1');

      // evaluate the model; the result stays after F5 and after another step
      await page.getByRole('button', { name: tr(lang, 'md.evaluate'), exact: true }).click();
      await page.locator('dialog[open] button[type="submit"]').click();
      const evaluation = page.getByText(tr(lang, 'md.eval_title', { n: 1 }), { exact: true });
      await expect(evaluation).toBeVisible({ timeout: 90_000 });
      await page.reload();
      await expect(evaluation).toBeVisible();
      await page.locator('.step[data-step="training"]').click();
      await page.locator('.step[data-step="models"]').click();
      await expect(evaluation).toBeVisible();

      // the language switch keeps the step and the evaluation, now in the other language
      await page.locator(`.lang-switch a[data-lang="${other}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('lang', other);
      await expect(page.locator('.step[data-step="models"]')).toHaveAttribute('aria-current', 'step');
      await expect(page.getByText(tr(other, 'md.eval_title', { n: 1 }), { exact: true })).toBeVisible();

      // pre-annotate four new images with the model: the Annotate step opens on the Pre-annotate tab
      await addTask(request, id, 'Fresh images', 4, 4);
      await page.reload();
      await page.getByRole('button', { name: tr(other, 'md.preannotate') }).first().click();
      await expect(page.locator('#tab-annotations-preannotate')).toHaveAttribute('aria-selected', 'true');
      await page.locator('#pre-start').click();
      await expect(page.getByRole('button', { name: tr(other, 'pre.accept') })).toBeVisible({ timeout: 90_000 });

      // review them in the annotator: Enter accepts, Del rejects, the button accepts
      await page.goto(`/projects/${id}/annotate?mode=review`);
      await expect(page.locator('.review-accept')).toBeVisible();
      const waiting = page.locator('.review-row-act').first();   // the keys do nothing until the suggestions of the image are read (slower on Firefox)
      await expect(waiting).toBeVisible();
      await page.keyboard.press('Enter');
      await expect(page.getByText(tr(other, 'review.done_one', { n: 1, total: 3 }), { exact: true })).toBeVisible();
      await expect(waiting).toBeVisible();
      const left = page.locator('[data-chip="todo"] .annot-chip-n');   // the images still waiting for review (Not reviewed; the Review chip names the screen only, #3961)
      await expect(left).toHaveText('2');
      await page.keyboard.press('x');   // X rejects a suggestion; Delete only removes a shape of the person (#4073)
      await expect(left).toHaveText('1');   // every suggestion rejected: the image goes back to Not annotated and still counts as reviewed (#1808, #3088)
      await expect(page.getByText(tr(other, 'review.done_other', { n: 2, total: 3 }), { exact: true })).toBeVisible();
      await expect(waiting).toBeVisible();
      await page.locator('.review-accept').click();
      await expect(page.getByText(REVIEW_COUNT(other, 3), { exact: true })).toBeVisible();
      await expect(left).toHaveText('0');

      // F5 in the middle of the review keeps the mode and the image; it comes once the screen says every decision is
      // saved, as a person sees it (a decision still saving makes the browser ask first, #3896)
      await expect(page.locator('.annot-save')).toHaveText(tr(other, 'annotator.save_saved'));
      const here = page.url();
      await page.reload();
      await expect(page).toHaveURL(here);
      await expect(page.getByText(tr(other, 'review.empty'))).toBeVisible();   // every suggestion was reviewed: the queue is empty after F5
    });
  });
}
