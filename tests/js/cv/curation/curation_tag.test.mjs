import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { until } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { tagFilter } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_tag.js');

setMessages({ 'cur.tag_label': 'Tag', 'cur.tag_any': 'Any tag' }, 'en');

/** Answers the image list with these tags (or fails). */
function answering(tags) {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    if (!tags) return { ok: false, status: 500, text: async () => '{}' };
    return { ok: true, status: 200, text: async () => JSON.stringify({ total: 0, items: [], facets: { tags } }) };
  };
  return asked;
}

test('#2520: the picker is hidden while no image has a tag, then lists the tags with their images and tells the choice', async () => {
  const real = globalThis.fetch;
  try {
    const asked = answering({});
    const picked = [];
    const filter = tagFilter({ projectId: 3, task: () => 2, onChange: (tag) => picked.push(tag) });
    document.body.append(filter.node);
    await filter.load();
    assert.match(asked[0], /^\/api\/projects\/3\/images\?status=active&limit=1&facets=true&task=2$/);
    assert.equal(filter.node.hidden, true);
    answering({ night: 3, Check: 12 });
    await filter.load();
    assert.equal(filter.node.hidden, false);
    const select = filter.node.querySelector('select');
    assert.deepEqual([...select.options].map((o) => o.textContent), ['Any tag', 'Check (12)', 'night (3)']);
    select.value = 'night';
    select.dispatchEvent(new window.Event('change'));
    assert.deepEqual(picked, ['night']);
    assert.equal(filter.value(), 'night');
    filter.hide(true);
    assert.equal(filter.node.hidden, true, 'the Excluded tab has no tag filter');
    filter.hide(false);
    filter.set('gone');
    assert.deepEqual([...select.options].map((o) => o.value), ['', 'Check', 'gone', 'night'], 'a tag of the address that no image has now still shows');
    assert.equal(select.value, 'gone');
    answering(null);
    await filter.load();   // a failed read leaves no tags, not an error
    assert.equal(select.options.length, 2);
    await until(() => true);
    filter.node.remove();
  } finally { globalThis.fetch = real; }
});
