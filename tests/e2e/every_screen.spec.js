'use strict';
const { test, expect, makeProject, addImages, labelImages } = require('./flow');

// Every screen of the app opens without a console error and without a failed request (#3757), as the CL's
// test_every_screen does: the screens of the app, the sections of Settings, each step of a project, the annotator
// and its review queue with no suggestions. A project with a few labelled images gives the steps something to draw.

const APP_SCREENS = ['/', '/projects/new', '/projects/import', '/activity', '/settings'];
const SETTINGS_SECTIONS = ['general', 'shortcuts', 'templates', 'parts', 'storage', 'licences', 'integrations', 'workspace', 'trash'];
const PROJECT_STEPS = ['overview', 'images', 'curation', 'annotations', 'datasets', 'training', 'models', 'settings'];

/** Collects the requests the server answered with an error and those that failed (not the ones a navigation abandons). */
function watchRequests(page) {
  const failed = [];
  page.on('response', (res) => {
    if (res.status() >= 400) failed.push(`${res.status()} ${res.url()}`);
  });
  page.on('requestfailed', (req) => {
    const reason = req.failure()?.errorText ?? '';
    if (!/ERR_ABORTED|NS_BINDING_ABORTED|cancelled/i.test(reason)) failed.push(`failed ${req.url()} (${reason})`);
  });
  return failed;
}

/** Opens an address and waits until the page has stopped loading. */
async function open(page, address) {
  await page.goto(address);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('main')).toBeVisible();
}

test('every screen opens with no console error and no failed request', async ({ page, request }) => {
  const { id } = await makeProject(request, 'Screens');
  await labelImages(request, id, await addImages(request, id, 3, 'sc'));
  const failed = watchRequests(page);
  const addresses = [
    ...APP_SCREENS,
    ...SETTINGS_SECTIONS.map((section) => `/settings#${section}`),
    ...PROJECT_STEPS.map((step) => `/projects/${id}#${step}`),
    `/projects/${id}/annotate`,
    `/projects/${id}/annotate?mode=review`,   // no suggestions yet: the empty queue
  ];
  for (const address of addresses) {
    await open(page, address);
    expect(failed, `requests of ${address}`).toEqual([]);
  }
});
