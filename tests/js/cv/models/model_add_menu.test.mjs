import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, sessionStorage: window.sessionStorage, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { addModelMenu } = await import('../../../../src/activelabel/web/static/js/cv/models/model_add_menu.js');

setMessages({
  'md.add_model': 'Add model', 'md.add_public': 'Public', 'md.add_public_hint': 'ph', 'md.add_public_none': 'none', 'md.add_own': 'Own',
  'md.add_own_hint': 'oh', 'md.add_package': 'Package', 'md.add_package_hint': 'kh',
}, 'en');

function make(available) {
  const calls = [];
  const wrap = addModelMenu({
    publicAvailable: () => available.value,
    onPublic: () => calls.push('public'), onOwn: () => calls.push('own'), onPackage: () => calls.push('package'),
  });
  document.body.appendChild(wrap);
  return { wrap, calls, trigger: wrap.querySelector('button') };
}

test('#1430: one primary button opens Public, Own and Package, each calling its dialog', () => {
  const { wrap, calls, trigger } = make({ value: true });
  assert.equal(trigger.textContent, 'Add model ▾');
  assert.ok(trigger.classList.contains('primary'));
  trigger.click();
  const items = [...wrap.querySelectorAll('[role="menuitem"]')];
  assert.deepEqual(items.map((i) => i.querySelector('.menu-label').textContent), ['Public', 'Own', 'Package']);
  items[0].click();
  trigger.click();
  wrap.querySelectorAll('[role="menuitem"]')[1].click();
  trigger.click();
  wrap.querySelectorAll('[role="menuitem"]')[2].click();
  assert.deepEqual(calls, ['public', 'own', 'package']);
  wrap.remove();
});

test('#1430: with no public model for the type, the Public entry is disabled and says why', () => {
  const { wrap, calls, trigger } = make({ value: false });
  trigger.click();
  const first = wrap.querySelector('[role="menuitem"]');
  assert.equal(first.getAttribute('aria-disabled'), 'true');
  assert.equal(first.querySelector('.menu-reason').textContent, 'none');
  first.click();
  assert.deepEqual(calls, []);
  wrap.remove();
});
