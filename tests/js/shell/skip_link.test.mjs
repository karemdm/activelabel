import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><body><a class="skip-link" href="#main">Skip</a><main id="main" tabindex="-1"><button>x</button></main></body>', { url: 'http://localhost/projects/1#curation/labelcheck' });
const { initSkipLink } = await import('../../../src/activelabel/web/static/js/shell/skip_link.js');

test('the skip link focuses the main part and leaves the step and tab in the address (#2062)', () => {
  initSkipLink(window.document);
  const click = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  window.document.querySelector('.skip-link').dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
  assert.equal(window.document.activeElement.id, 'main');
  assert.equal(window.location.hash, '#curation/labelcheck');
});

test('a skip link to a missing target keeps its default behaviour', () => {
  const dom = new JSDOM('<body><a class="skip-link" href="#nowhere">Skip</a></body>');
  initSkipLink(dom.window.document);
  const click = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
  dom.window.document.querySelector('.skip-link').dispatchEvent(click);
  assert.equal(click.defaultPrevented, false);
});
