'use strict';
const { test, expect, LANGS, tr, makeProject, addImages, labelImages } = require('./flow');

// The safety copies of the annotations, in Portuguese and in English (#2727): a bulk class change makes a copy, the
// closed list under the Annotate summary shows it, and Restore brings the old annotations back (after a confirmation).

for (const { lang, locale } of LANGS) {
  test.describe(`safety copies (${lang})`, () => {
    test.use({ locale });

    test('a change makes a safety copy and Restore brings the earlier annotations back', async ({ page, request }) => {
      const { id } = await makeProject(request, `Backups ${lang}`);
      const ids = await addImages(request, id, 4, 'bk');
      await labelImages(request, id, ids, ['a']);
      const classesOf = async () => (await (await request.get(`/api/projects/${id}/images/${ids[0]}/labels`)).json()).labels.map((l) => l.label);
      expect(await classesOf()).toEqual(['a']);

      const changed = await request.post(`/api/projects/${id}/labels/bulk`, { data: { ids, label: 'b', mode: 'replace' } });
      expect(changed.ok()).toBeTruthy();
      expect(await classesOf()).toEqual(['b']);
      expect(((await (await request.get(`/api/projects/${id}/annotations/backups`)).json()).items || []).length).toBeGreaterThan(0);

      await page.goto(`/projects/${id}#annotations/summary`);
      const box = page.locator('.backups-box');
      await box.locator('summary').click();
      await expect(box.locator('.backup-row')).toHaveCount(1);
      await expect(box.locator('.backup-row')).toContainText(tr(lang, 'ann.backup_reason_bulk'));

      await box.getByRole('button', { name: tr(lang, 'ann.backup_restore'), exact: true }).click();
      const dialog = page.locator('dialog[open]');
      await expect(dialog).toContainText(tr(lang, 'ann.backup_restore_title'));
      await dialog.getByRole('button', { name: tr(lang, 'ann.backup_restore'), exact: true }).click();
      await expect(page.locator('.toast, [role="status"]').filter({ hasText: /\d{4}|\d{2}/ }).first()).toBeVisible();
      await expect.poll(classesOf).toEqual(['a']);
      // restoring copied the current annotations first, so the list grew and the restore can be undone
      await expect.poll(async () => ((await (await request.get(`/api/projects/${id}/annotations/backups`)).json()).items || []).length).toBe(2);

      await page.reload();
      await page.locator('.backups-box summary').click();
      await expect(page.locator('.backups-box .backup-row')).toHaveCount(2);
    });
  });
}
