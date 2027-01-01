import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body><div id="toasts"></div></body></html>', { url: 'http://localhost/projects/3' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { readMap } = await import('../../../../src/activelabel/web/static/js/cv/images/gallery_map.js');
setMessages({ 'error.http_status': 'Error {status}' }, 'en');

/** Answers the map routes: `fail` says how many reads of the similarity map fail before one works. */
function serve(fail) {
  const left = { fail };
  globalThis.fetch = async (url) => {
    const path = new URL(String(url), 'http://localhost').pathname;
    const bad = path.endsWith('/similarity') && left.fail-- > 0;
    const body = bad ? {} : path.endsWith('/similarity') ? { points_count: 10, groups: [{ group: 3, size: 6 }] } : { groups: [] };
    return { ok: !bad, status: bad ? 500 : 200, text: async () => JSON.stringify(body) };
  };
}
function side(scope) {
  const s = { maps: [], setMap: (info) => s.maps.push(info), state: () => ({ scope }) };
  return s;
}

test('#4380: a failed read keeps a cluster filter, says the error once and reads again', async () => {
  serve(2);
  const s = side('cluster:3');
  const total = await readMap({ projectId: 3, side: s, delay: 1 });
  assert.equal(s.maps.length, 1, 'the map is given only once it was read: a failure never clears it');
  assert.equal(s.maps[0].total, 10);
  assert.equal(total, 10);
  assert.equal((document.body.textContent.match(/Error 500/g) || []).length, 1, 'the error is said once');
});

test('#4380: when every try fails the filter stays (the map is not told it is gone)', async () => {
  serve(99);
  const s = side('cluster:3');
  assert.equal(await readMap({ projectId: 3, side: s, delay: 1 }), 0);
  assert.deepEqual(s.maps, []);
});

test('#4380: without a cluster or group filter a failed read gives the gallery no map, as before', async () => {
  serve(99);
  const s = side('all');
  assert.equal(await readMap({ projectId: 3, side: s, delay: 1 }), 0);
  assert.deepEqual(s.maps, [null]);
});
