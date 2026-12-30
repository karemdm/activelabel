'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const base = require('@playwright/test');
const { writePng, writeFlatPng } = require('./png');

// Shared pieces of the flow specs (#1838): a test that fails on any console error, the two languages with the texts
// read from the app's own translation files (so a renamed text never breaks a spec), and helpers that make data
// through the API (fast and stable) so a spec can spend its time on the flow it checks in the browser.

const I18N = path.join(__dirname, '..', '..', 'src', 'activelabel', 'i18n');
const TEXTS = { pt: require(path.join(I18N, 'pt.json')), en: require(path.join(I18N, 'en.json')) };

/** The two languages the flows run in; `locale` is what the browser sends, so the first page opens in it. */
const LANGS = [
  { lang: 'pt', locale: 'pt-BR', other: 'en' },
  { lang: 'en', locale: 'en-US', other: 'pt' },
];

/**
 * A text of the app in a language.
 * @param {string} lang 'pt' or 'en'.
 * @param {string} key Translation key, for example 'projects.title'.
 * @param {Record<string, string|number>} [params] Values of the {placeholders}.
 * @returns {string} The text.
 */
function tr(lang, key, params = {}) {
  const text = TEXTS[lang][key];
  if (text === undefined) throw new Error(`no text ${key} in ${lang}`);
  return text.replace(/\{(\w+)\}/g, (_, name) => String(params[name]));
}

/** WebKit reports a fetch that the page abandons (a navigation or F5 with requests in flight) as an uncaught error. */
const WEBKIT_ABORTED_FETCH = /due to access control checks\.?$/;

/**
 * Runs in every page before its own scripts: a violation of the Content-Security-Policy is also logged with what the
 * browser refused and where (WebKit's own console line says neither, #3774).
 */
function reportPolicyViolations() {
  document.addEventListener('securitypolicyviolation', (e) => {
    const where = e.sourceFile ? ` at ${e.sourceFile}:${e.lineNumber}:${e.columnNumber}` : '';
    const what = e.blockedURI ? ` blocked ${e.blockedURI}` : '';
    const sample = e.sample ? ` sample "${String(e.sample).slice(0, 120)}"` : '';
    console.error(`policy violation: ${e.violatedDirective}${what}${where}${sample} on ${location.pathname}${location.hash}`);
  });
}

/** Every test fails when the page throws or logs a console error (a missing import shows up only like this). */
const test = base.test.extend({
  consoleGuard: [
    async ({ page, browserName }, use) => {
      const errors = [];
      await page.addInitScript(reportPolicyViolations);
      page.on('pageerror', (err) => {
        if (browserName === 'webkit' && WEBKIT_ABORTED_FETCH.test(err.message)) return;
        errors.push(`page error: ${err.message}`);
      });
      page.on('console', (msg) => {
        if (msg.type() !== 'error') return;
        const { url, lineNumber } = msg.location();
        errors.push(`console error: ${msg.text()}${url ? ` (${url}:${lineNumber})` : ''}`);
      });
      await use(errors);
      base.expect(errors, 'the page must run without console errors').toEqual([]);
    },
    { auto: true },
  ],
});
const { expect } = base;

/** A project through the API; returns its id. */
async function makeProject(request, label, task = 'classification', classes = ['a', 'b']) {
  const name = `${label} ${Date.now()}`;
  const made = await request.post('/api/projects', { data: { name, task, classes } });
  expect(made.ok()).toBeTruthy();
  return { id: (await made.json()).id, name };
}

/** Uploads `count` generated images (names `<prefix>1.png`...) and returns their ids in name order. */
async function addImages(request, id, count, prefix = 'img') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activelabel-e2e-flow-'));
  const form = new FormData();
  for (let n = 1; n <= count; n += 1) {
    const file = writePng(path.join(dir, `${prefix}${n}.png`), n);
    form.append('files', new Blob([fs.readFileSync(file)], { type: 'image/png' }), `${prefix}${n}.png`);
  }
  expect((await request.post(`/api/projects/${id}/images`, { multipart: form })).ok()).toBeTruthy();
  const listed = await (await request.get(`/api/projects/${id}/images?status=active&limit=500`)).json();
  return listed.items.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })).map((img) => img.id);
}

/** Adds one black image (Curation lists it as dark) and returns its id. */
async function addDarkImage(request, id, name = 'dark.png') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activelabel-e2e-dark-'));
  const form = new FormData();
  form.append('files', new Blob([fs.readFileSync(writeFlatPng(path.join(dir, name), 0))], { type: 'image/png' }), name);
  expect((await request.post(`/api/projects/${id}/images`, { multipart: form })).ok()).toBeTruthy();
  const listed = await (await request.get(`/api/projects/${id}/images?status=active&limit=500`)).json();
  return listed.items.find((img) => img.name === name).id;
}

/** Expects the annotator's position field to show image `at` of `total` (the number is a field, the total next to it). */
async function expectPosition(page, at, total) {
  await expect(page.locator('.annot-pos-input')).toHaveValue(String(at));
  await expect(page.locator('.annot-pos-total')).toHaveText(`/ ${total}`);
}

/** Gives each image the class `classes[k % classes.length]` (a classification project). */
async function labelImages(request, id, ids, classes = ['a', 'b']) {
  for (const [k, image] of ids.entries()) {
    const read = await (await request.get(`/api/projects/${id}/images/${image}/labels`)).json();
    const body = { labels: [{ label: classes[k % classes.length] }], revision: read.revision };
    expect((await request.put(`/api/projects/${id}/images/${image}/labels`, { data: body })).ok()).toBeTruthy();
  }
}

/** A task of `count` generated images, `jobSize` per job, closed; returns the task's id. */
let taskSeed = 0;   // each image of each task has its own pixels: the server drops a duplicate
async function addTask(request, id, name, count, jobSize) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activelabel-e2e-task-'));
  const form = new FormData();
  for (let n = 1; n <= count; n += 1) {
    taskSeed += 1;
    const file = writePng(path.join(dir, `${name.replace(/\W+/g, '')}${n}.png`), 1000 + taskSeed);
    form.append('files', new Blob([fs.readFileSync(file)], { type: 'image/png' }), path.basename(file));
  }
  form.append('name', name);
  form.append('job_size', String(jobSize));
  form.append('open', 'false');
  const made = await request.post(`/api/projects/${id}/tasks`, { multipart: form });
  expect(made.ok()).toBeTruthy();
  return (await made.json()).task.id;
}

module.exports = { test, expect, WEBKIT_ABORTED_FETCH, LANGS, tr, makeProject, addImages, addDarkImage, expectPosition, labelImages, addTask };
