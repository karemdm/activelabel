import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/3?task=2&lang=en#curation/problems' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { curationFromSearch, curationToUrl, withCuration, withoutCuration } = await import('../../../../src/activelabel/web/static/js/cv/curation/curation_address.js');

const state = (over = {}) => ({ issue: '', low: false, view: 'active', decided: false, ...over });

test('a problem, only with issues, every image on purpose, low uniqueness and Excluded each have their own value', () => {
  assert.equal(withCuration('?lang=en', state({ issue: 'near_duplicate' })), '?lang=en&problem=near_duplicate');
  assert.equal(withCuration('', state({ issue: '*' })), '?problem=any');
  assert.equal(withCuration('', state({ decided: true })), '?problem=none');
  assert.equal(withCuration('', state({ low: true })), '?low=1');
  assert.equal(withCuration('', state({ view: 'excluded', issue: 'blurry' })), '?view=excluded');
});

test('before the person chose, the step writes nothing: it opens on the problems by itself', () => {
  assert.equal(withCuration('?task=2', state()), '?task=2');
});

test('each value reads back as the state it was written from; the parameters of others stay', () => {
  for (const shown of [state({ issue: 'near_duplicate', decided: true }), state({ issue: 'dark,bright', decided: true }), state({ issue: '*', decided: true }), state({ decided: true }), state({ low: true, decided: true }), state({ view: 'excluded', decided: true })]) {
    assert.deepEqual(curationFromSearch(withCuration('?task=2', shown)), shown);
  }
  assert.equal(withCuration(withCuration('?task=2&class=a', state({ issue: 'blurry' })), state({ low: true })), '?task=2&class=a&low=1');
});

test('an address that says nothing, or something the step does not know, leaves the step as it starts', () => {
  assert.equal(curationFromSearch(''), null);
  assert.equal(curationFromSearch('?problem=Bad%20Value'), null);
  assert.equal(curationFromSearch('?problem=dark,'), null);
  assert.equal(curationFromSearch('?problem='), null);
  assert.equal(curationFromSearch('?view=other&low=2'), null);
});

test('curationToUrl replaces the history entry and keeps the path and the hash', () => {
  const before = window.history.length;
  curationToUrl(state({ issue: 'blurry', decided: true }));
  assert.equal(window.location.pathname + window.location.search + window.location.hash, '/projects/3?task=2&lang=en&problem=blurry#curation/problems');
  curationToUrl(state());
  assert.equal(window.location.search, '?task=2&lang=en');
  assert.equal(window.history.length, before);
});

test('the other steps take the filter of Curation out of the address and keep what is not ours (#2281)', () => {
  assert.equal(withoutCuration('?lang=en&problem=exact_duplicate&low=1&view=excluded'), '?lang=en');
  assert.equal(withoutCuration('?problem=any'), '');
});

test('the task scope of Curation is kept in `scope`, apart from the gallery\'s `task`, and goes with the step (#2422)', () => {
  assert.equal(withCuration('?task=2', state({ issue: 'blurry', decided: true, task: 5 })), '?task=2&scope=5&problem=blurry');
  assert.equal(withCuration('', state({ task: 5 })), '?scope=5', 'a task alone is written even before a problem was chosen');
  assert.deepEqual(curationFromSearch('?scope=5'), state({ task: 5 }));
  assert.deepEqual(curationFromSearch('?scope=5&problem=any'), state({ issue: '*', decided: true, task: 5 }));
  assert.equal(curationFromSearch('?scope=abc'), null);
  assert.equal(curationFromSearch('?scope=0'), null);
  assert.equal(withoutCuration('?lang=en&scope=5&problem=any'), '?lang=en', 'the other steps do not carry the scope');
});

test('#2520: the tag of the images is its own parameter, kept with a problem and left out of the Excluded tab and of the other steps', () => {
  assert.equal(withCuration('', state({ tag: 'night' })), '?tag=night');
  assert.equal(withCuration('', state({ issue: 'blurry', decided: true, tag: 'a b', task: 3 })), '?scope=3&tag=a+b&problem=blurry');
  assert.equal(withCuration('?tag=old', state({ view: 'excluded', tag: 'night' })), '?view=excluded');
  assert.deepEqual(curationFromSearch('?tag=night'), state({ tag: 'night' }));
  assert.deepEqual(curationFromSearch('?problem=blurry&tag=a+b'), state({ issue: 'blurry', decided: true, tag: 'a b' }));
  assert.equal(curationFromSearch('?tag=%20'), null);
  assert.equal(withoutCuration('?lang=en&tag=night&problem=any'), '?lang=en');
});

test('#3230: a problem the step does not know opens the page as without it; known ones, alone or together, stay', () => {
  assert.equal(curationFromSearch('?problem=zzz'), null);
  assert.equal(curationFromSearch('?problem=dark,zzz'), null);
  assert.equal(curationFromSearch('?problem=blurry').issue, 'blurry');
  assert.equal(curationFromSearch('?problem=dark,bright').issue, 'dark,bright');
  assert.equal(curationFromSearch('?problem=exact_duplicate').issue, 'exact_duplicate');
  assert.equal(curationFromSearch('?problem=kept').issue, 'kept');
});
