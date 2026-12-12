import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { outdatedGroups, staleAlert, staleRing } = await import('../../../src/activelabel/web/static/js/cv/map_stale.js');

setMessages({
  'groups.outdated_alert_one': '{n} group has no outline.', 'groups.outdated_alert_other': '{n} groups have no outline.',
  'groups.keep_all': 'Keep all by their images', 'groups.kept_all_one': '{n} group kept.', 'groups.kept_all_other': '{n} groups kept.',
}, 'en');

const GROUPS = [
  { id: 'g1', name: 'Night', color_index: 0, size: 1, status: 'ok', ids: ['a'] },
  { id: 'g2', name: 'Rain', color_index: 1, size: 2, status: 'outdated', ids: ['b', 'c'] },
  { id: 'g3', name: 'Snow', color_index: 2, size: 1, status: 'ids_only', ids: ['d'] },
];

test('#1290: the images of a group without an outline on this map are ringed', () => {
  assert.deepEqual(outdatedGroups(GROUPS).map((g) => g.id), ['g2']);
  assert.equal(staleRing(null), null);
  assert.equal(staleRing(GROUPS[0]), null);
  assert.deepEqual([...staleRing(GROUPS[1])], ['b', 'c']);
  assert.deepEqual([...staleRing(GROUPS[2])], ['d']);
});

test('#1290: the alert of the outdated groups keeps them all by their images; none without them', async () => {
  assert.equal(staleAlert({ groups: [GROUPS[0], GROUPS[2]], projectId: 3, onDone: () => {} }), null);
  const real = globalThis.fetch;
  const asked = [];
  let done = 0;
  try {
    globalThis.fetch = async (url, opts) => { asked.push([opts.method, url]); return { ok: true, status: 200, text: async () => '{"changed": 1}' }; };
    const alert = staleAlert({ groups: GROUPS, projectId: 3, onDone: () => { done += 1; } });
    document.body.replaceChildren(alert);
    assert.equal(alert.className, 'sim-alert');
    assert.equal(alert.querySelector('p').textContent, '1 group has no outline.');
    alert.querySelector('button').click();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(asked, [['POST', '/api/projects/3/curation/groups/keep-all']]);
    assert.equal(done, 1);
  } finally { globalThis.fetch = real; }
});
