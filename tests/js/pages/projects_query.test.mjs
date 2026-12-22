import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, sessionStorage: window.sessionStorage, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const q = await import('../../../src/activelabel/web/static/js/pages/projects_query.js');

test('#1956: the address is read into the search, the type and the page (from 0); a wrong page is the first', () => {
  assert.deepEqual(q.readAddress('?q=gatos&type=detection&page=3'), { query: 'gatos', task: 'detection', page: 2 });
  assert.deepEqual(q.readAddress(''), { query: '', task: '', page: 0 });
  assert.equal(q.readAddress('?page=abc').page, 0);
  assert.equal(q.readAddress('?page=-4').page, 0);
});

test('#1956: the address is written without the defaults and keeps what is not ours', () => {
  const base = { query: '', task: '', page: 0, sort: 'updated', desc: true };
  assert.equal(q.writeAddress('', base), '');
  assert.equal(q.writeAddress('', { ...base, query: ' gatos ', task: 'detection', page: 1 }), '?q=gatos&type=detection&page=2');
  assert.equal(q.writeAddress('?lang=pt&q=old&page=5', base), '?lang=pt');
});

test('#1956: the server query has the page, the order and only the filters that are set', () => {
  const choice = { query: '', task: '', page: 2, sort: 'name', desc: false };
  assert.equal(q.listQuery(choice), 'limit=50&offset=100&sort=name&desc=false');
  assert.equal(q.listQuery({ ...choice, query: ' a b ', task: 'detection' }), 'limit=50&offset=100&sort=name&desc=false&q=a+b&task=detection');
  assert.equal(q.filtering(choice), false);
  assert.equal(q.filtering({ ...choice, task: 'detection' }), true);
});

test('#1956: the order has a default direction, is shared with the table head and the last page is found', () => {
  assert.equal(q.defaultDesc('name'), false);
  assert.equal(q.defaultDesc('images'), true);
  assert.deepEqual(q.tableSort({ sort: 'images', desc: true }), { key: 'images', dir: 'descending' });
  assert.equal(q.lastPage(0), 0);
  assert.equal(q.lastPage(50), 0);
  assert.equal(q.lastPage(51), 1);
  assert.equal(q.lastPage(120), 2);
});

test('#1956: the order and the view are kept for the session; an unknown value falls back to the default', () => {
  window.sessionStorage.clear();
  assert.deepEqual(q.rememberedOrder(), { sort: 'updated', desc: true });
  q.remember(q.SORT_KEY, 'name');
  assert.deepEqual(q.rememberedOrder(), { sort: 'name', desc: false });
  q.remember(q.DIR_KEY, 'desc');
  assert.deepEqual(q.rememberedOrder(), { sort: 'name', desc: true });
  q.remember(q.SORT_KEY, 'nope');
  assert.equal(q.rememberedOrder().sort, 'updated');
  window.sessionStorage.clear();
});
