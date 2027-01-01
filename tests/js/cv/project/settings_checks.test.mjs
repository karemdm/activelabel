import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, Element: window.Element, HTMLElement: window.HTMLElement, localStorage: window.localStorage, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const c = await import('../../../../src/activelabel/web/static/js/cv/project/settings_checks.js');

setMessages({
  'ps.checks_title': 'Geometry issues', 'ps.checks_intro': 'What the checks point out.', 'ps.checks_reset': 'Back to the defaults', 'ps.checks_wrong': 'Use a number from {min} to {max}.',
  'ps.checks_min_area': 'Very small object, under this % of the image', 'ps.checks_min_area_default': 'Default: {value}%', 'ps.checks_duplicate_iou': 'Boxes of one class that overlap more than', 'ps.checks_duplicate_iou_default': 'Default: {value}',
  'ps.checks_island_pixels': 'Tiny piece', 'ps.checks_island_pixels_default': 'Default: {value}', 'ps.checks_island_count': 'Pieces', 'ps.checks_island_count_default': 'Default: {value}',
}, 'en');

test('#4079: a field shows the area as a percent and reads back only a number in range, whole for a count', () => {
  const [area, , pixels] = c.FIELDS;
  assert.equal(c.shownValue(area, 0.0005), '0.05');
  assert.equal(c.readValue(area, '0,1'), 0.001);
  assert.equal(c.readValue(area, '101'), null);
  assert.equal(c.readValue(area, ' '), null);
  assert.equal(c.readValue(pixels, '2.5'), null);
  assert.equal(c.readValue(pixels, '20'), 20);
});

test('#4079: a detection project sets the small share and the duplicates; Back to the defaults fills them and a wrong value says its range', () => {
  const editor = c.checksEditor({ task: 'detection', geometry_limits: { duplicate_iou: 0.8, island_count: 3 } });
  document.body.replaceChildren(editor.node);
  const inputs = [...editor.node.querySelectorAll('input')];
  assert.deepEqual(inputs.map((i) => i.id), ['ps-check-min_area', 'ps-check-duplicate_iou']);
  assert.deepEqual(inputs.map((i) => i.value), ['0.05', '0.8']);
  assert.deepEqual([...editor.node.querySelectorAll('.hint')].map((p) => p.textContent), ['Default: 0.05%', 'Default: 0.9']);
  assert.deepEqual(editor.get(), { geometry_limits: { min_area: 0.0005, duplicate_iou: 0.8, island_count: 3 } }, 'the threshold of segmentation keeps what was saved');
  inputs[0].value = '200';
  inputs[0].dispatchEvent(new window.Event('input'));
  assert.equal(inputs[0].getAttribute('aria-invalid'), '');
  assert.equal(editor.node.querySelector('.field-error:not([hidden])').textContent, 'Use a number from 0 to 100.');
  assert.equal(editor.get().geometry_limits.min_area, null, 'sent as null, which the server refuses');
  /** @type {HTMLButtonElement} */ (editor.node.querySelector('button')).click();
  assert.deepEqual(inputs.map((i) => i.value), ['0.05', '0.9']);
  assert.equal(inputs[0].hasAttribute('aria-invalid'), false);
});

test('#4079: a segmentation project sets the small share and the tiny loose pieces', () => {
  const editor = c.checksEditor({ task: 'segmentation' });
  assert.deepEqual([...editor.node.querySelectorAll('input')].map((i) => i.id), ['ps-check-min_area', 'ps-check-island_pixels', 'ps-check-island_count']);
  assert.deepEqual(editor.get(), { geometry_limits: { min_area: 0.0005, island_pixels: 16, island_count: 5 } });
});

test('#4079: the section sends the limits with the page Save, through PATCH of the project', async () => {
  const sent = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => { sent.push([init.method, url, JSON.parse(init.body)]); return { ok: true, status: 200, text: async () => JSON.stringify({ geometry_limits: { min_area: 0.001 } }) }; };
  try {
    const page = { projectId: 4, ctx: { project: { id: 4, task: 'detection', geometry_limits: {} } }, refreshProject: async () => true };
    const part = c.checksSection(page, 'settings/checks');
    document.body.replaceChildren(part.node);
    assert.equal(part.node.querySelector('h2').textContent, 'Geometry issues');
    const area = /** @type {HTMLInputElement} */ (part.node.querySelector('#ps-check-min_area'));
    area.value = '0.1';
    area.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(part.dirty(), true);
    assert.equal(await part.save(), true);
    assert.deepEqual(sent, [['PATCH', '/api/projects/4', { geometry_limits: { min_area: 0.001, duplicate_iou: 0.9 } }]]);
  } finally { globalThis.fetch = real; }
});
