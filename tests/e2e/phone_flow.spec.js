'use strict';
const { test, expect, LANGS, tr, makeProject, addImages } = require('./flow');

// The main path on a phone (#2095): 390 x 844 px with touch, in both languages. Below 960 px the steps are in a
// drawer opened by the menu button and, under 768 px, in the bottom bar (#4068); the gallery must show its cards,
// switch steps through the drawer and the bar and never scroll sideways.

const GALLERY = '#tab-images-gallery-pane';

for (const { lang, locale } of LANGS) {
  test.describe(`phone viewport (${lang})`, () => {
    test.use({ locale, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    // skipped before the browser context is made: Firefox refuses `isMobile` there
    test.skip(({ browserName }) => browserName === 'firefox', 'Firefox has no mobile emulation (isMobile) in Playwright');

    test('home, menu drawer and gallery fit in 390 px and the steps open from the drawer', async ({ page, request }) => {
      const { id, name } = await makeProject(request, `Phone ${lang}`);
      await addImages(request, id, 3, 'phone');

      await page.goto('/');
      await expect(page.getByRole('heading', { level: 1, name: tr(lang, 'projects.title'), exact: true })).toBeVisible();
      await expect(page.getByText(name, { exact: true })).toBeVisible();

      await page.goto(`/projects/${id}#images`);
      await expect(page.locator('#crumbs')).toContainText(name);
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(3);
      await expect(page.locator(`${GALLERY} .grid-info`)).toHaveText(tr(lang, 'grid.range', { from: 1, to: 3, total: 3 }));

      // the steps live in the drawer: closed until the menu button is tapped
      const menu = page.locator('#menu-toggle');
      await expect(menu).toHaveAttribute('aria-expanded', 'false');
      await menu.tap();
      await expect(menu).toHaveAttribute('aria-expanded', 'true');
      await page.locator('.step[data-step="curation"]').tap();
      await expect(page.locator('.step[data-step="curation"]')).toHaveAttribute('aria-current', 'step');
      await expect(page).toHaveURL(/#curation/);

      // back to the images through the drawer: the three cards are still there
      await menu.tap();
      await page.locator('.step[data-step="images"]').tap();
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(3);

      // the bottom bar (#4068): Images is marked, More opens the other steps, the top bar keeps one line
      const bar = page.locator('#bottombar');
      await expect(bar.locator('[data-place="images"]')).toHaveAttribute('aria-current', 'page');
      await bar.locator('#bottom-more-button').tap();
      await bar.locator('.bottom-sheet [data-place="training"]').tap();
      await expect(page).toHaveURL(/#training/);
      await expect(bar.locator('#bottom-more-button')).toHaveClass(/is-current/);
      await bar.locator('[data-place="images"]').tap();
      await expect(page.locator(`${GALLERY} .thumb`)).toHaveCount(3);
      expect((await page.locator('.topbar').boundingBox()).height).toBeLessThanOrEqual(60);

      const widths = await page.evaluate(() => ({ window: window.innerWidth, page: document.documentElement.scrollWidth }));
      expect(widths.page, `page is wider than the window: ${JSON.stringify(widths)}`).toBeLessThanOrEqual(widths.window);
    });
  });
}
