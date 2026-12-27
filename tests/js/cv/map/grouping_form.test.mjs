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
const { groupingForm, startGroups } = await import('../../../../src/activelabel/web/static/js/cv/map/grouping_form.js');

setMessages({
  'sim.regroup.auto': 'Automatic', 'sim.regroup.auto.help': 'the map chooses', 'sim.regroup.kmeans': 'Number of groups', 'sim.regroup.kmeans.help': 'you say how many',
  'sim.regroup.hdbscan': 'Free size', 'sim.regroup.hdbscan.help': 'some stay out', 'sim.regroup.groups': 'Groups', 'sim.regroup.min_size': 'Smallest group',
  'sim.regroup.legend': 'How to group', 'sim.regroup.noise_hint': 'No group.', 'sim.regroup.groups_invalid': 'Groups: 2 to {max}', 'sim.regroup.min_size_invalid': 'Smallest: at least {min}', 'sim.regroup.groups_range': 'From 2 to {max}.',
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

test('#1739: k-means starts from the clusters of the map and the range shows before any error', () => {
  assert.equal(startGroups({ method: 'kmeans', groups: 6 }, 3), 6);
  assert.equal(startGroups({ method: 'auto' }, 3), 3);
  assert.equal(startGroups({ method: 'hdbscan' }, 80), 50);
  assert.equal(startGroups({}, 0), 4);
  const form = groupingForm({ images: 30, current: { method: 'auto' }, clusters: 5 });
  choose(form, 'kmeans');
  assert.equal(form.node.querySelector('#rg-groups').value, '5');
  assert.equal(form.node.querySelector('#rg-range').textContent, 'From 2 to 30.');
  assert.equal(form.node.querySelector('#rg-error').hidden, true);
});

test('the radios of the methods have a name: a fieldset with its legend, the error after it', () => {
  const form = groupingForm({});
  const group = form.node.querySelector('fieldset.rg-group');
  assert.ok(group, 'the methods are one group');
  assert.equal(group.querySelector(':scope > legend').textContent, 'How to group');
  assert.equal(group.querySelectorAll('input[type=radio][name=rg-method]').length, 3);
  assert.equal(group.nextElementSibling.id, 'rg-error');
});
