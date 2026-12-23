import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const settings = await import('../../../../src/activelabel/web/static/js/cv/annotations/preannotate_settings.js');

setMessages({ 'pre.opt_fix': 'Fix the values', 'error.no_class_selected': 'Choose a class' }, 'en');

const MODEL = {
  number: 1,
  classes: [{ name: 'cat', in_project: true }, { name: 'dog', in_project: true }, { name: 'car', in_project: false }],
  options: [
    { name: 'confidence', type: 'float', min: 0, max: 1, step: 0.01, default: 0.5 },
    { name: 'tiles', type: 'bool', default: false },
  ],
};
const tab = () => /** @type {*} */ ({ projectId: 7, page: { ctx: { project: { task: 'detection' } } }, settings: {}, form: { query: '' }, redraw: () => {} });

test('splitPrompts and promptProblem check the texts of a class as the server does', () => {
  assert.deepEqual(settings.splitPrompts('cat, a cat\n, cat'), ['cat', 'a cat']);
  assert.equal(settings.promptProblem(''), 'pre.prompt_empty');
  assert.equal(settings.promptProblem('cat'), null);
});

test('the settings are remembered per project and read back; unreadable ones count as none', () => {
  const block = tab();
  settings.settingsOf(block, MODEL).options.confidence = '0.7';
  settings.remember(block);
  assert.deepEqual(settings.loadSettings(7), { 1: { options: { confidence: '0.7' }, classes: null } });
  assert.deepEqual(settings.loadSettings(8), {});
  localStorage.setItem('al-pre-settings', '{broken');
  assert.deepEqual(settings.loadSettings(7), {});
  localStorage.clear();
});

test('only the changed options are sent, as numbers or booleans; a value out of range blocks the run', () => {
  const block = tab();
  assert.deepEqual(settings.sentOptions(block, MODEL), {});
  assert.deepEqual(settings.usableClasses(MODEL), ['cat', 'dog']);
  settings.settingsOf(block, MODEL).options = { confidence: '0,25', tiles: 1 };
  assert.deepEqual(settings.sentOptions(block, MODEL), { confidence: 0.25, tiles: true });
  assert.equal(settings.settingsProblem(block, MODEL), null);
  settings.settingsOf(block, MODEL).options.confidence = '3';
  assert.equal(settings.settingsProblem(block, MODEL), 'Fix the values');
  settings.settingsOf(block, MODEL).options = {};
  settings.settingsOf(block, MODEL).classes = [];
  assert.deepEqual(settings.chosenClasses(block, MODEL), []);
  assert.equal(settings.settingsProblem(block, MODEL), 'Choose a class');
});

test('the settings block lists the classes of the model and resets them all at once', () => {
  const block = tab();
  let drawn = 0;
  block.redraw = () => { drawn += 1; };
  settings.settingsOf(block, MODEL).classes = ['cat'];
  const node = settings.settingsBlock(block, MODEL);
  assert.deepEqual([...node.querySelectorAll('.pre-chips button')].map((b) => b.getAttribute('aria-pressed')), ['true', 'false']);
  node.querySelector('.pre-set-foot button').click();
  assert.deepEqual(block.settings[1], { options: {}, classes: null });
  assert.equal(drawn, 1);
  localStorage.clear();
});

test('#1809: a run without tiles says "no tiles" once, not "tile size 0" with an overlap and a whole-image pass', () => {
  setMessages({ 'pre.set_no_tiles': 'no tiles', 'pre.opt_tile_size': 'Tile size' }, 'en');
  const schema = [
    { name: 'tile_size', type: 'int', default: 512 },
    { name: 'tile_overlap', type: 'float', default: 0.2 },
    { name: 'tile_full_image', type: 'bool', default: true },
  ];
  const off = settings.summaryParts(tab(), { tile_size: 0, tile_overlap: 0.3, tile_full_image: false }, schema, null, 0);
  assert.deepEqual(off, ['no tiles']);
  const on = settings.summaryParts(tab(), { tile_size: 256, tile_overlap: 0.3 }, schema, null, 0);
  assert.equal(on.length, 2);
  assert.ok(!on.some((p) => p.includes('no tiles')));
});
