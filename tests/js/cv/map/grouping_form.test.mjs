import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { this.returnValue = value || ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { groupingForm } = await import('../../../../src/activelabel/web/static/js/cv/map/grouping_form.js');

setMessages({
  'sim.regroup.auto': 'Automatic', 'sim.regroup.auto.help': 'the map chooses', 'sim.regroup.kmeans': 'Number of groups', 'sim.regroup.kmeans.help': 'you say how many',
  'sim.regroup.hdbscan': 'Free size', 'sim.regroup.hdbscan.help': 'some stay out', 'sim.regroup.groups': 'Groups', 'sim.regroup.min_size': 'Smallest group',
  'sim.regroup.noise_hint': 'No group.', 'sim.regroup.groups_invalid': 'Groups: 2 to {max}', 'sim.regroup.min_size_invalid': 'Smallest: at least {min}',
}, 'en');

const choose = (form, method) => {
  const radio = form.node.querySelector(`input[value="${method}"]`);
  radio.checked = true;
  radio.dispatchEvent(new window.Event('change'));
};

test('#1398: the form starts on the grouping in use and automatic without one', () => {
  assert.equal(groupingForm({}).node.querySelector('input[value=auto]').checked, true);
  const form = groupingForm({ current: { method: 'kmeans', groups: 6 } });
  assert.equal(form.node.querySelector('input[value=kmeans]').checked, true);
  assert.equal(form.node.querySelector('#rg-groups').value, '6');
  assert.deepEqual(form.read(), { method: 'kmeans', groups: 6, min_size: 5 });
});

test('#1398: each way gives its body, and a number out of range gives null with the error shown', () => {
  const form = groupingForm({ images: 8 });
  assert.deepEqual(form.read(), { method: 'auto', groups: 0, min_size: 5 });
  choose(form, 'kmeans');
  form.node.querySelector('#rg-groups').value = '9';
  assert.equal(form.read(), null);
  assert.equal(form.node.querySelector('#rg-error').hidden, false);
  assert.match(form.node.querySelector('#rg-error').textContent, /2 to 8/);
  assert.equal(form.node.querySelector('#rg-groups').getAttribute('aria-invalid'), 'true');
  form.node.querySelector('#rg-groups').value = '4';
  assert.deepEqual(form.read(), { method: 'kmeans', groups: 4, min_size: 5 });
  assert.equal(form.node.querySelector('#rg-error').hidden, true);
  choose(form, 'hdbscan');
  form.node.querySelector('#rg-size').value = '1';
  assert.equal(form.read(), null);
  form.node.querySelector('#rg-size').value = '7';
  assert.deepEqual(form.read(), { method: 'hdbscan', groups: 0, min_size: 7 });
});
