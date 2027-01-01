'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { writePng } = require('./png');

// The selection on the similarity map (#1406, #1407) and the class given in bulk to the marked images of a cluster
// (#1415) against a real server. The map is seeded: its file is written into the workspace of the test server (the
// same folder as playwright.config.js), so no embedding network is needed. Cluster 0 has 3 images in the lower left
// of the map, cluster 1 has 4 in the upper right.

const WORKSPACE = path.join(os.tmpdir(), 'activelabel-e2e-workspace');
const CLUSTER_0 = [[0.15, 0.15], [0.25, 0.2], [0.2, 0.3]];
const CLUSTER_1 = [[0.75, 0.8], [0.85, 0.7], [0.8, 0.85], [0.9, 0.9]];
const PAD = 24 / 400;   // the margin of the map inside its canvas (left, right, top) and at its foot, as map_canvas.js lays it out (MAP_PAD, MAP_PAD_BOTTOM)
const PAD_FOOT = 34 / 400;

/** Collects the page's uncaught errors and console errors. */
function watchErrors(page) {
  const errors = [];
  page.on('pageerror', (err) => errors.push(`page error: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console error: ${msg.text()}`);
  });
  return errors;
}

/** A classification project (classes a and b) with seven images and a finished map of two clusters. */
async function seededMap(request, label) {
  const made = await request.post('/api/projects', { data: { name: `${label} ${Date.now()}`, task: 'classification', classes: ['a', 'b'] } });
  expect(made.ok()).toBeTruthy();
  const { id } = await made.json();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activelabel-e2e-map-'));
  const form = new FormData();
  for (let n = 1; n <= 7; n += 1) {
    form.append('files', new Blob([fs.readFileSync(writePng(path.join(dir, `map${n}.png`), n))], { type: 'image/png' }), `map${n}.png`);
  }
  expect((await request.post(`/api/projects/${id}/images`, { multipart: form })).ok()).toBeTruthy();
  const listed = await (await request.get(`/api/projects/${id}/images?status=active&limit=100`)).json();
  const ids = listed.items.sort((a, b) => a.name.localeCompare(b.name)).map((img) => img.id);
  expect(ids).toHaveLength(7);
  const xy = [...CLUSTER_0, ...CLUSTER_1];
  const group = [0, 0, 0, 1, 1, 1, 1];
  const state = {
    status: 'done', method: 'umap', backbone: 'e2e-seed', points_version: 'e2e-seed', points: { ids, xy, group },
    groups: [{ group: 0, size: 3, typical: ids[0] }, { group: 1, size: 4, typical: ids[3] }],
  };
  fs.writeFileSync(path.join(WORKSPACE, 'projects', String(id), 'similarity.json'), JSON.stringify(state));
  return { id, ids, url: `/projects/${id}` };
}

/** Opens the map of the Curation step and waits until it is drawn. */
async function openMap(page, project) {
  await page.setViewportSize({ width: 1400, height: 1100 });
  await page.goto(`${project.url}#curation`);
  const canvas = page.locator('canvas.sim-canvas');
  await expect(canvas).toBeVisible();
  await canvas.scrollIntoViewIfNeeded();
  return canvas;
}

/** The place on the page of a point of the map (x and y in 0..1, y up). */
async function placeOf(canvas, [x, y]) {
  const box = await canvas.boundingBox();
  const [pad, foot] = [PAD * box.width, PAD_FOOT * box.width];
  return { x: box.x + pad + x * (box.width - 2 * pad), y: box.y + box.width - foot - y * (box.width - pad - foot) };
}

/** Drags the Box tool from one point of the map to another. */
async function dragBox(page, canvas, from, to) {
  await page.locator('#sim-tool-box').click();
  const a = await placeOf(canvas, from);
  const b = await placeOf(canvas, to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 5 });
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
}

test.describe('map selection', () => {
  let errors = [];

  test.beforeEach(({ page }) => {
    errors = watchErrors(page);
  });

  test.afterEach(() => {
    expect(errors, 'the page must run without errors').toEqual([]);
  });

  test('a box over a cluster counts its images, Tag applies to them and Esc clears', async ({ page, request }) => {
    const project = await seededMap(request, 'Map box');
    const canvas = await openMap(page, project);
    await dragBox(page, canvas, [0.05, 0.05], [0.4, 0.4]);
    await expect(page.locator('#panel-curation .toolbar [data-act="annotate"]')).toHaveText('Anotar 3');

    await page.locator('#panel-curation .toolbar').getByRole('button', { name: 'Ações', exact: true }).click();
    await page.getByRole('menuitem', { name: /Aplicar tag/ }).click();
    await page.locator('#scope-tag').fill('e2e-box');
    await page.getByRole('button', { name: 'Aplicar tag', exact: true }).click();
    await expect(page.getByText('Tag “e2e-box” aplicada a 3 imagens.')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('#panel-curation .toolbar [data-act="view"]')).toHaveCount(0);
  });

  test('a box with no image in it selects nothing', async ({ page, request }) => {
    const project = await seededMap(request, 'Map empty box');
    const canvas = await openMap(page, project);
    await dragBox(page, canvas, [0.45, 0.05], [0.6, 0.2]);
    await expect(page.locator('#panel-curation .toolbar [data-act="view"]')).toHaveCount(0);
  });

  test('a click on a cluster selects its points and Esc leaves it', async ({ page, request }) => {
    const project = await seededMap(request, 'Map click');
    const canvas = await openMap(page, project);
    const dot = await placeOf(canvas, CLUSTER_1[0]);
    await page.mouse.move(dot.x, dot.y);
    await page.mouse.click(dot.x, dot.y);
    await expect(page.locator('#panel-curation .toolbar [data-act="annotate"]')).toHaveText('Anotar 4');
    await page.keyboard.press('Escape');
    await expect(page.locator('#panel-curation .toolbar [data-act="view"]')).toHaveCount(0);
  });

  test('a box with a cluster as the scope selects only the points of that cluster', async ({ page, request }) => {
    const project = await seededMap(request, 'Map scoped box');
    const canvas = await openMap(page, project);
    const dot = await placeOf(canvas, CLUSTER_1[0]);
    await page.mouse.move(dot.x, dot.y);
    await page.mouse.click(dot.x, dot.y);
    await expect(page.locator('#panel-curation .toolbar [data-act="annotate"]')).toHaveText('Anotar 4');
    await dragBox(page, canvas, [0.02, 0.02], [0.98, 0.98]);
    await expect(page.locator('#panel-curation .toolbar [data-act="annotate"]')).toHaveText('Anotar 4');
  });

  test('a class given to the marked images of a cluster changes only those', async ({ page, request }) => {
    const project = await seededMap(request, 'Map bulk');
    const canvas = await openMap(page, project);
    const dot = await placeOf(canvas, CLUSTER_1[0]);
    await page.mouse.move(dot.x, dot.y);
    await page.mouse.click(dot.x, dot.y);
    await expect(page.locator('#panel-curation .toolbar [data-act="annotate"]')).toHaveText('Anotar 4');

    await page.getByRole('button', { name: 'Ver imagens (4)' }).click();
    const gallery = page.locator('#map-gallery');
    await expect(gallery).toBeVisible();
    await expect(gallery.locator('.mgal-tile')).toHaveCount(4);
    const unmarked = project.ids[6];
    await gallery.locator(`.mgal-tile[data-id="${unmarked}"]`).click();
    await expect(gallery.locator('#mgal-title')).toContainText('3 de 4 marcadas');

    await gallery.locator('#bulk-class-btn').click();
    await gallery.locator('#bulk-class-search').fill('a');
    await gallery.locator('#bulk-class-list .ipk-option').filter({ has: page.locator('.ipk-name', { hasText: /^a$/ }) }).click();
    await expect(gallery.locator('#bulk-preview')).toContainText(/Vai mudar (até )?3 imagens/);
    await gallery.locator('#bulk-apply').click();
    await expect(page.getByText('Classe dada a 3 imagens.')).toBeVisible();

    const listed = await (await request.get(`/api/projects/${project.id}/images?status=active&limit=100`)).json();
    const classesOf = Object.fromEntries(listed.items.map((img) => [img.id, img.classes || []]));
    for (const id of project.ids.slice(3, 6)) expect(classesOf[id]).toEqual(['a']);
    expect(classesOf[unmarked]).toEqual([]);
    for (const id of project.ids.slice(0, 3)) expect(classesOf[id]).toEqual([]);
  });
});
