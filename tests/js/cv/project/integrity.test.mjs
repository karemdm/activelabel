import test from 'node:test';
import { projectOf } from '../../helpers/capabilities.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { MAX_ROWS, integrityCard, integritySection, problemList, reportNodes, versionRow, versionsText } = await import('../../../../src/activelabel/web/static/js/cv/project/integrity.js');

const en = JSON.parse(fs.readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const SOUND = { ok: true, images: 3, missing_files: [], versions: [], orphan_annotations: [], orphan_thumbnails: 0 };
const BROKEN = {
  ok: false,
  images: 9,
  missing_files: [{ id: 'a', name: 'cat.png' }],
  versions: [{ version: 2, not_in_project: ['x', 'y'], missing_files: ['a'] }],
  orphan_annotations: ['ghost'],
  orphan_thumbnails: 4,
};
const text = (nodes) => nodes.filter(Boolean).map((n) => n.textContent).join('|');

test('a sound project says so, with the count of images checked', () => {
  const nodes = reportNodes(SOUND).filter(Boolean);
  assert.equal(nodes.length, 1);
  assert.match(nodes[0].textContent, /All good: 3 images checked/);
});

test('each kind of problem gets its own list, and stray thumbnails only a note', () => {
  const nodes = reportNodes(BROKEN).filter(Boolean);
  assert.equal(nodes.filter((n) => n.tagName === 'DETAILS').length, 3);
  const all = text(nodes);
  assert.match(all, /1 image without file/);
  assert.match(all, /cat\.png/);
  assert.match(all, /v2: 2 images out of the project · 1 image without file/);
  assert.match(all, /ghost/);
  assert.match(all, /4 thumbnails without image/);
});

test('a version row names only the problems it has', () => {
  assert.equal(versionRow({ version: 1, not_in_project: ['x'], missing_files: [] }), 'v1: 1 image out of the project');
});

test('a long list shows MAX_ROWS rows and how many more there are', () => {
  const rows = Array.from({ length: MAX_ROWS + 5 }, (_, k) => `img${k}`);
  const list = problemList('T', rows);
  assert.equal(list.querySelectorAll('li').length, MAX_ROWS + 1);
  assert.match(list.lastChild.lastChild.textContent, /and 5 more/);
});

/** A project page stand-in: `active` says whether a thumbnails job runs. */
function makePage() {
  const page = { projectId: 7, ctx: { watchers: [] }, active: false, jobStarted: async () => {} };
  page.kindActive = (kind) => kind === 'rebuild_thumbnails' && page.active;
  return page;
}

/** Answers every fetch with `report` and records the URLs asked. */
function stubFetch(report, asked) {
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(report) };
  };
}

test('the card reads nothing until "Check integrity", then shows the report and the date of the check', async () => {
  const asked = [];
  const real = globalThis.fetch;
  stubFetch(BROKEN, asked);
  try {
    const card = integrityCard(makePage());
    assert.deepEqual(asked, []);
    assert.match(card.node.textContent, /Not checked yet/);
    const running = card.run();
    assert.equal(card.node.querySelector('.integrity-last').hidden, true, 'while it checks, "Not checked yet" is not shown beside "Checking…"');
    await running;
    assert.equal(card.node.querySelector('.integrity-last').hidden, false);
    assert.deepEqual(asked, ['/api/projects/7/integrity']);
    assert.match(card.node.textContent, /cat\.png/);
    assert.match(card.node.textContent, /Last check: /);
    await card.run();
    assert.equal(asked.length, 2);
  } finally {
    globalThis.fetch = real;
  }
});

test('"Remove records without file" appears only when the report has images without file', async () => {
  const real = globalThis.fetch;
  try {
    for (const [report, shown] of [[BROKEN, true], [SOUND, false]]) {
      stubFetch(report, []);
      const card = integrityCard(makePage());
      await card.run();
      const labels = [...card.node.querySelectorAll('button')].map((b) => b.textContent);
      assert.equal(labels.includes(en['integrity.remove']), shown);
      assert.ok(labels.includes(en['integrity.thumbs']));
    }
  } finally {
    globalThis.fetch = real;
  }
});

test('"Remove the stray files" appears only when the report has files no image points to', async () => {
  const real = globalThis.fetch;
  try {
    for (const [report, shown] of [[{ ...BROKEN, orphan_files: ['images/a.png'] }, true], [BROKEN, false], [SOUND, false]]) {
      stubFetch(report, []);
      const card = integrityCard(makePage());
      await card.run();
      const labels = [...card.node.querySelectorAll('button')].map((b) => b.textContent);
      assert.equal(labels.includes(en['integrity.stray']), shown);
    }
  } finally {
    globalThis.fetch = real;
  }
});

test('the thumbnails button waits for its job, and the report is read again when the job ends', async () => {
  const asked = [];
  const real = globalThis.fetch;
  stubFetch(SOUND, asked);
  try {
    const page = makePage();
    const card = integrityCard(page);
    const thumbs = [...card.node.querySelectorAll('button')].find((b) => b.textContent === en['integrity.thumbs']);
    page.active = true;
    page.ctx.watchers.forEach((watch) => watch());
    assert.equal(thumbs.disabled, true);
    assert.equal(asked.length, 0);
    page.active = false;
    page.ctx.watchers.forEach((watch) => watch());
    assert.equal(thumbs.disabled, false);
    await settle();
    assert.deepEqual(asked, ['/api/projects/7/integrity']);
  } finally {
    globalThis.fetch = real;
  }
});

test('the versions confirmation names the versions, the runs and the models', () => {
  const text = versionsText({ images: 2, versions: [1, 3], runs: [4], models: [2] });
  assert.match(text, /use 2 of these images/);
  assert.match(text, /v1/);
  assert.match(text, /v3/);
  assert.match(text, /#4/);
  assert.match(text, /m2/);
});

test('poses whose number of points is not the project\'s get their own list (#992)', () => {
  const nodes = reportNodes({ ...BROKEN, point_count_mismatch: ['p1', 'p2'] }).filter(Boolean);
  assert.equal(nodes.filter((n) => n.tagName === 'DETAILS').length, 4);
  const all = text(nodes);
  assert.match(all, /Poses with a number of points other than the project's in 2 images/);
  assert.match(all, /p1/);
  assert.equal(reportNodes(BROKEN).filter((n) => n && n.tagName === 'DETAILS').length, 3);   // an older report has no such field
});

test('the Integrity section has its own heading and the id of the anchor, and "Check integrity" is its card', async () => {
  const real = globalThis.fetch;
  const asked = [];
  stubFetch(SOUND, asked);
  try {
    const section = integritySection(makePage(), 'settings/integrity');
    assert.equal(section.node.id, 'settings/integrity');
    assert.equal(section.node.querySelector('h2').textContent, 'Integrity check');
    await section.run();
    assert.deepEqual(asked, ['/api/projects/7/integrity']);
    assert.match(section.node.textContent, /All good: 3 images checked/);
  } finally {
    globalThis.fetch = real;
  }
});

test('files without a record and tasks with missing images get their own lists (#1683)', () => {
  const report = { ...BROKEN, orphan_files: ['images/a.png', 'images/b.png'], tasks_missing_images: [{ id: 1, name: 'Imported', missing: 18 }] };
  const nodes = reportNodes(report).filter(Boolean);
  assert.equal(nodes.filter((n) => n.tagName === 'DETAILS').length, 5);
  const all = text(nodes);
  assert.match(all, /2 image files with no record in the project/);
  assert.match(all, /images\/a\.png/);
  assert.match(all, /1 task lists images that are not in the project/);
  assert.match(all, /Imported: 18 images missing/);
  const only = reportNodes({ ...SOUND, ok: false, orphan_files: ['images/a.png'] }).filter(Boolean);
  assert.equal(only.filter((n) => n.tagName === 'DETAILS').length, 1);
});

test('the help names the pose check only for a keypoints project', () => {
  const page = makePage();
  page.ctx.project = projectOf('detection');
  assert.doesNotMatch(integrityCard(page).node.textContent, /pose/);
  page.ctx.project = projectOf('keypoints');
  assert.match(integrityCard(page).node.textContent, /each pose has the project's number of points/);
});
