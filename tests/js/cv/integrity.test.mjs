import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { MAX_ROWS, integrityCard, problemList, reportNodes, versionRow } = await import('../../../src/activelabel/web/static/js/cv/integrity.js');

const en = JSON.parse(fs.readFileSync(new URL('../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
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

test('the card reads the report of its project once on show and again on "Check now"', async () => {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(BROKEN) };
  };
  try {
    const card = integrityCard(7);
    await card.showOnce();
    await card.showOnce();
    assert.deepEqual(asked, ['/api/projects/7/integrity']);
    assert.match(card.node.textContent, /cat\.png/);
    await card.run();
    assert.equal(asked.length, 2);
  } finally {
    globalThis.fetch = real;
  }
});
