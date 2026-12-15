'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { writePng } = require('./png');

// Box editing in the full-screen annotator (#1423): a box of a detection project is moved with the mouse, nudged
// with the arrow keys and given another class with a number key; each change is saved with the revision and a field
// the editor does not change (the CVAT track id of the box) is kept. Nothing is sent to CVAT.

/** A detection project with one image of 64 × 64 px and two boxes, one of them tracked; returns its ids. */
async function makeBoxes(request) {
  const made = await request.post('/api/projects', { data: { name: `Boxes ${Date.now()}`, task: 'detection', classes: ['cat', 'dog'] } });
  expect(made.ok()).toBeTruthy();
  const { id } = await made.json();
  const file = writePng(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'activelabel-e2e-boxes-')), 'box.png'), 3);
  const sent = await request.post(`/api/projects/${id}/images`, { multipart: { files: { name: 'box.png', mimeType: 'image/png', buffer: fs.readFileSync(file) } } });
  expect(sent.ok()).toBeTruthy();
  const image = (await (await request.get(`/api/projects/${id}/images`)).json()).items[0].id;
  const read = await (await request.get(`/api/projects/${id}/images/${image}/labels`)).json();
  const labels = [{ label: 'cat', bbox: [0.1, 0.1, 0.4, 0.4], track: 9 }, { label: 'dog', bbox: [0.6, 0.6, 0.3, 0.3] }];
  expect((await request.put(`/api/projects/${id}/images/${image}/labels`, { data: { labels, revision: read.revision } })).ok()).toBeTruthy();
  return { id, image };
}

test('a box is moved with the mouse, nudged with the arrows and gets another class, its track kept', async ({ page, request }) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const { id, image } = await makeBoxes(request);
  const labelsNow = async () => (await (await request.get(`/api/projects/${id}/images/${image}/labels`)).json()).labels;
  await page.goto(`/projects/${id}/annotate`);
  const cat = page.locator('.shape-box[data-place="0"]');
  await expect(page.locator('.shape-box')).toHaveCount(2);
  const box = await cat.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 30, box.y + box.height / 2 + 10, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.shape-handle')).toHaveCount(8);
  await expect.poll(async () => (await labelsNow())[0].bbox[0]).toBeGreaterThan(0.1);
  const dragged = (await labelsNow())[0].bbox;
  await page.keyboard.press('Shift+ArrowDown');
  await expect.poll(async () => (await labelsNow())[0].bbox[1]).toBeCloseTo(Math.min(dragged[1] + 10 / 64, 0.6), 5);
  await page.keyboard.press('Digit2');
  await expect.poll(async () => (await labelsNow())[0].label).toBe('dog');
  const [first, second] = await labelsNow();
  expect(first.track).toBe(9);
  expect(second).toEqual({ label: 'dog', bbox: [0.6, 0.6, 0.3, 0.3] });
  await expect(page.locator('.annot-save')).toHaveText('Salvo');
  expect(errors).toEqual([]);
});

test('the Box tool draws boxes by dragging and by two clicks, each saved with relative coordinates; Esc cancels and Ctrl+Z undoes (#1424)', async ({ page, request }) => {
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  const { id, image } = await makeBoxes(request);
  const labelsNow = async () => (await (await request.get(`/api/projects/${id}/images/${image}/labels`)).json()).labels;
  await page.goto(`/projects/${id}/annotate`);
  await expect(page.locator('.shape-box')).toHaveCount(2);
  const frame = await page.locator('[data-layer="labels"]').boundingBox();
  const at = (fx, fy) => [frame.x + frame.width * fx, frame.y + frame.height * fy];
  const drag = async (from, to) => {
    await page.mouse.move(...at(...from));
    await page.mouse.down();
    await page.mouse.move(...at(...to), { steps: 6 });
    await page.mouse.up();
  };
  await page.keyboard.press('Digit2');
  await page.keyboard.press('KeyB');
  await expect(page.locator('.shape-tool[data-tool="box"]')).toHaveAttribute('aria-pressed', 'true');
  await drag([0.05, 0.6], [0.3, 0.95]);
  await expect.poll(async () => (await labelsNow()).length).toBe(3);
  const [x, y, w, h] = (await labelsNow())[2].bbox;
  expect((await labelsNow())[2].label).toBe('dog');
  for (const [value, want] of [[x, 0.05], [y, 0.6], [w, 0.25], [h, 0.35]]) expect(Math.abs(value - want)).toBeLessThan(0.03);
  await expect(page.locator('.shape-handle')).toHaveCount(8);
  await expect(page.locator('.shape-box.is-selected')).toHaveCount(1);
  await page.mouse.move(...at(0.5, 0.05));
  await page.mouse.down();
  await page.mouse.move(...at(0.7, 0.3), { steps: 4 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.locator('.shape-draft')).toHaveCount(0);
  expect(await labelsNow()).toHaveLength(3);
  await page.mouse.click(...at(0.4, 0.05));
  await page.mouse.move(...at(0.55, 0.2), { steps: 4 });
  await page.mouse.click(...at(0.55, 0.2));
  await expect.poll(async () => (await labelsNow()).length).toBe(4);
  for (const v of (await labelsNow())[3].bbox) expect(v >= 0 && v <= 1).toBeTruthy();
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await labelsNow()).length).toBe(3);
  expect((await labelsNow())[0].track).toBe(9);
  await page.keyboard.press('KeyV');
  await page.locator('.shape-box[data-place="0"]').click();
  await page.keyboard.press('Control+d');
  await expect.poll(async () => (await labelsNow()).length).toBe(4);
  expect(Object.keys((await labelsNow())[3]).sort()).toEqual(['bbox', 'label']);
  expect(errors).toEqual([]);
});
