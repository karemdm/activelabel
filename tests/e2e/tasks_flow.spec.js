'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { writePng } = require('./png');
const { test, expect, LANGS, tr, makeProject, addTask } = require('./flow');

// Tasks and jobs of a project in the browser, in Portuguese and in English (#1838): a task made from the screen with
// a job size, its jobs unfolded, a job opened in the gallery, search, F5, the back button and the language switch.

const TASKS = '#tab-images-tasks-pane';
const GALLERY = '#tab-images-gallery-pane';

for (const { lang, locale, other } of LANGS) {
  test.describe(`tasks and jobs flow (${lang})`, () => {
    test.use({ locale });

    test('a task made from the screen gets its jobs; a job opens its images; back, F5 and language keep the place', async ({ page, request }) => {
      const { id } = await makeProject(request, `Tasks ${lang}`);
      await page.goto(`/projects/${id}#images/tasks`);
      await expect(page.locator('#tab-images-tasks')).toHaveAttribute('aria-selected', 'true');

      // New task: a name, 2 images per job and 5 images make 3 jobs
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activelabel-e2e-tasks-'));
      const images = [1, 2, 3, 4, 5].map((n) => writePng(path.join(dir, `job${n}.png`), n));
      await page.locator('#new-task-btn').click();
      await page.locator('#task-name').fill('Jobs task');
      await page.locator('#task-job-size').fill('2');
      await page.locator('#file-input').setInputFiles(images);
      await page.locator('#new-task-create').click();
      // the dialog stays open with the report of the upload; Close puts the person back on the list
      await page.locator('#new-task-close').click();
      await expect(page.locator('dialog[open]')).toHaveCount(0);
      const row = page.locator(`${TASKS} tbody tr`).filter({ hasText: 'Jobs task' }).first();
      await expect(row).toContainText('0/5');

      // unfold the jobs and open the second one in the gallery
      await row.getByRole('button', { name: new RegExp(`^${tr(lang, 'tasks.show_jobs')}`) }).click();
      const seeJob2 = page.getByRole('button', { name: tr(lang, 'tasks.see_images_job', { n: 2, name: 'Jobs task' }) });
      await expect(seeJob2).toBeVisible();
      await seeJob2.click();
      await expect(page.locator('#tab-images-gallery')).toHaveAttribute('aria-selected', 'true');
      await expect(page).toHaveURL(/task=\d+&job=2/);
      await expect(page.locator(`${GALLERY} .grid-info`)).toHaveText(tr(lang, 'grid.range', { from: 1, to: 2, total: 2 }));

      // F5 opens the same job
      await page.reload();
      await expect(page.locator(`${GALLERY} .grid-info`)).toHaveText(tr(lang, 'grid.range', { from: 1, to: 2, total: 2 }));
      await expect(page).toHaveURL(/task=\d+&job=2/);

      // the language switch keeps the project (the job is lost: #1917, see known_issues.spec.js)
      await page.locator(`.lang-switch a[data-lang="${other}"]`).click();
      await expect(page.locator('html')).toHaveAttribute('lang', other);
      await expect(page.locator('#crumbs')).toContainText('Tasks');
    });

    test('the task list is searched and the tab stays when the person goes to another step and back', async ({ page, request }) => {
      const { id } = await makeProject(request, `Search ${lang}`);
      await addTask(request, id, 'Alpha batch', 4, 2);
      await addTask(request, id, 'Beta batch', 4, 2);
      await page.goto(`/projects/${id}#images/tasks`);
      const rows = page.locator(`${TASKS} tbody tr`);
      await expect(rows.filter({ hasText: 'Alpha batch' })).toHaveCount(1);
      await expect(rows.filter({ hasText: 'Beta batch' })).toHaveCount(1);
      await page.locator('#tasks-search').fill('beta');
      await expect(rows.filter({ hasText: 'Alpha batch' })).toHaveCount(0);
      await expect(rows.filter({ hasText: 'Beta batch' })).toHaveCount(1);

      // another step and back: the tab is the Tasks one and the list is complete again or still searched
      await page.locator('.step[data-step="curation"]').click();
      await expect(page.locator('.step[data-step="curation"]')).toHaveAttribute('aria-current', 'step');
      await page.locator('.step[data-step="images"]').click();
      await expect(page.locator('#tab-images-tasks')).toHaveAttribute('aria-selected', 'true');
      await expect(rows.filter({ hasText: 'Beta batch' })).toHaveCount(1);
      await expect(page.locator('#tasks-search')).toHaveValue('beta');
      await expect(rows.filter({ hasText: 'Alpha batch' })).toHaveCount(0);
    });
  });
}

test('#1869: a shortcut that opens another tab puts it in the address (job images, so F5 and Back return to it)', async ({ page, request }) => {
  const { id } = await makeProject(request, 'Address');
  await addTask(request, id, 'Jobs task', 6, 2);
  await page.goto(`/projects/${id}#images/tasks`);
  await page.locator('#tab-images-tasks-pane tbody tr').filter({ hasText: 'Jobs task' }).first().locator('button[aria-expanded]').first().click();
  await page.locator('#tab-images-tasks-pane tr.dt-sub button.job-row[aria-label*="2"]').first().click();
  await expect(page.locator('#tab-images-gallery')).toHaveAttribute('aria-selected', 'true');
  await expect(page).toHaveURL(/#images\/gallery$/);
});

test('#1917: the language switch keeps the job opened from Tasks and jobs', async ({ page, request }) => {
  const { id } = await makeProject(request, 'Lang job');
  await addTask(request, id, 'Jobs task', 5, 2);
  await page.goto(`/projects/${id}#images/tasks`);
  await page.locator('#tab-images-tasks-pane tbody tr').filter({ hasText: 'Jobs task' }).first().locator('button[aria-expanded]').first().click();
  await page.locator('#tab-images-tasks-pane tr.dt-sub button.job-row[aria-label*="2"]').first().click();
  await expect(page).toHaveURL(/task=\d+&job=2/);
  await page.locator('.lang-switch a[data-lang="en"]').click();
  await expect(page).toHaveURL(/task=\d+&job=2/);
});
