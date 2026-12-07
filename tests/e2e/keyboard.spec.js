'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { writePng } = require('./png');

// The keyboard paths of a project (#853): the steps with Tab and Enter, the tabs of a step with the arrow keys, a
// dialog that gives the focus back when it closes, the image window with the arrows and Esc, and a phone-sized
// window in the dark theme. Each test makes its own data through the API, so none depends on another.

/** Collects the page's uncaught errors and console errors. */
function watchErrors(page) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`page error: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console error: ${msg.text()}`);
  });
  return errors;
}

/** A classification project with `count` images, one task each; returns its address. */
async function makeProject(request, label, count) {
  const made = await request.post('/api/projects', { data: { name: `${label} ${Date.now()}`, task: 'classification', classes: ['a', 'b'] } });
  expect(made.ok()).toBeTruthy();
  const { id } = await made.json();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activelabel-e2e-keys-'));
  for (let n = 1; n <= count; n += 1) {
    const file = writePng(path.join(dir, `key${n}.png`), n);
    const sent = await request.post(`/api/projects/${id}/images`, {
      multipart: { files: { name: `key${n}.png`, mimeType: 'image/png', buffer: fs.readFileSync(file) } },
    });
    expect(sent.ok()).toBeTruthy();
  }
  return { id, url: `/projects/${id}` };
}

test.describe('keyboard', () => {
  let errors = [];

  test.beforeEach(({ page }) => {
    errors = watchErrors(page);
  });

  test.afterEach(() => {
    expect(errors, 'the page must run without errors').toEqual([]);
  });

  test('Tab reaches the steps in order and Enter opens the one in focus', async ({ page, request }) => {
    const project = await makeProject(request, 'Keys steps', 2);
    await page.goto(project.url);
    await expect(page.locator('.step[data-step="images"]')).toBeVisible();
    await page.locator('.step[data-step="images"]').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('.step[data-step="annotations"]')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('.step[data-step="curation"]')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.step[data-step="curation"]')).toHaveAttribute('aria-current', 'step');
    await expect(page).toHaveURL(/#curation/);
  });

  test('the tabs of a step move with the arrow keys, wrapping at the ends, and with Home and End, and the open one is marked', async ({ page, request }) => {
    const project = await makeProject(request, 'Keys tabs', 2);
    await page.goto(`${project.url}#images`);
    const tabs = page.locator('.panels > section:not([hidden]) [role="tab"]');
    await expect(tabs.first()).toBeVisible();
    const count = await tabs.count();
    expect(count).toBeGreaterThan(1);
    await tabs.first().focus();
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.first()).toHaveAttribute('aria-selected', 'false');
    await page.keyboard.press('End');
    await expect(tabs.nth(count - 1)).toBeFocused();
    await page.keyboard.press('Home');
    await expect(tabs.first()).toBeFocused();
    await page.keyboard.press('ArrowLeft');   // the list wraps: before the first comes the last
    await expect(tabs.nth(count - 1)).toBeFocused();
    await page.keyboard.press('ArrowRight');   // and after the last comes the first
    await expect(tabs.first()).toBeFocused();
  });

  test('a dialog opens with the focus inside, Esc closes it and the focus goes back to the button that opened it', async ({ page, request }) => {
    const project = await makeProject(request, 'Keys dialog', 1);
    await page.goto(`${project.url}#overview`);
    const edit = page.locator('.project-head button.btn', { hasText: /Editar|Edit/ }).first();
    await edit.focus();
    await page.keyboard.press('Enter');
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(':focus')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(edit).toBeFocused();
  });

  test('the image window moves with the arrow keys, zooms with + and 0, and Esc gives the focus back to the picture', async ({ page, request }) => {
    const project = await makeProject(request, 'Keys viewer', 3);
    await page.goto(`${project.url}#images`);
    const thumbs = page.locator('.gallery-grid .thumb-btn');
    await expect(thumbs).toHaveCount(3);
    await thumbs.first().focus();
    await page.keyboard.press('Enter');
    const box = page.locator('dialog.lightbox[open]');
    await expect(box).toBeVisible();
    const counter = box.locator('.lb-position');
    const first = (await counter.textContent()) || '';
    await page.keyboard.press('ArrowRight');
    await expect(counter).not.toHaveText(first);
    await page.keyboard.press('ArrowLeft');
    await expect(counter).toHaveText(first);
    await page.keyboard.press('+');
    await expect(box.locator('.lb-zoom')).toHaveAttribute('style', /scale\(1\.5\)/);
    await page.keyboard.press('0');
    await expect(box.locator('.lb-zoom')).not.toHaveAttribute('style', /scale/);
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog.lightbox[open]')).toHaveCount(0);
    await expect(thumbs.first()).toBeFocused();
  });

  test('a phone-sized window in the dark theme has no horizontal scroll on the project and the image window', async ({ page, request }) => {
    const project = await makeProject(request, 'Keys phone', 2);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${project.url}?theme=dark#images`);   // the address chooses the theme for this browser
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    await expect(page.locator('.gallery-grid .thumb-btn').first()).toBeVisible();
    expect(await fits()).toBe(true);
    await page.locator('.gallery-grid .thumb-btn').first().click();
    const box = page.locator('dialog.lightbox[open]');
    await expect(box).toBeVisible();
    expect(await fits()).toBe(true);
    await page.keyboard.press('Escape');
  });
});
