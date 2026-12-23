'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect, LANGS, tr, makeProject } = require('./flow');

// A project made from a video (#2095), in both languages: the video is chosen in New task, the plan says how many
// frames the task gets, the task is created by its job and its frames show up in the gallery after F5.

const PYTHON = process.env.ACTIVELABEL_E2E_PYTHON || 'python';
const TASKS = '#tab-images-tasks-pane';
const GALLERY = '#tab-images-gallery-pane';

/** A 2-second, 30 fps, 60-frame video made with the test helper; returns its path. */
function makeClip() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activelabel-e2e-video-'));
  const script = path.join(__dirname, '..', 'helpers', 'make_video.py');
  return execFileSync(PYTHON, [script, path.join(dir, 'clip.mp4')], { encoding: 'utf8' }).trim().split(/\r?\n/).pop();
}

for (const { lang, locale } of LANGS) {
  test.describe(`video task (${lang})`, () => {
    test.use({ locale });

    test('a video becomes a task with one frame per second; its frames are in the gallery after F5', async ({ page, request }) => {
      const { id } = await makeProject(request, `Video ${lang}`);
      const clip = makeClip();
      await page.goto(`/projects/${id}#images/tasks`);
      await page.locator('#new-task-btn').click();
      await page.locator('#nt-mode-video').click();
      await page.locator('#video-input').setInputFiles(clip);
      const dialog = page.locator('dialog[open]');
      await expect(dialog).toContainText(tr(lang, 'video.frames_n_other', { n: 60 }));
      // the plan: 2 frames (one every second = 30 frames)
      await expect(dialog).toContainText(tr(lang, 'video.summary_other', { n: 2, step: '@' }).split('@')[0]);
      await page.locator('#task-name').fill('Clip task');
      await page.locator('#new-task-create').click();
      await expect(dialog).toContainText(tr(lang, 'video.created_other', { n: 2 }));
      await page.locator('#new-task-close').click();
      await expect(page.locator('dialog[open]')).toHaveCount(0);
      const row = page.locator(`${TASKS} tbody tr`).filter({ hasText: 'Clip task' });
      await expect(row).toHaveCount(1);

      await page.reload();
      await expect(page.locator(`${TASKS} tbody tr`).filter({ hasText: 'Clip task' })).toHaveCount(1);
      await page.goto(`/projects/${id}#images`);
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(2);
    });
  });
}
