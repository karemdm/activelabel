import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { firstRun } = await import('../../../src/activelabel/web/static/js/pages/projects_first_run.js');

setMessages({
  'onboarding.title': 'Get started in 3 steps', 'onboarding.next': 'Next step', 'onboarding.upcoming': 'Coming up', 'onboarding.create': 'Create my first project',
  'onboarding.create_step.title': 'Create a project', 'onboarding.images_step.title': 'Add images', 'onboarding.annotate_step.title': 'Annotate a few',
  'projects.example_button': 'Example project',
}, 'en');

test('#4064: three steps, the first is next with Create my first project and Example project, the others come later', () => {
  const node = firstRun(() => {});
  assert.equal(node.querySelector('h2').textContent, 'Get started in 3 steps');
  assert.equal(node.getAttribute('aria-labelledby'), node.querySelector('h2').id);
  const steps = [...node.querySelectorAll('.ob-steps > li')];
  assert.deepEqual(steps.map((li) => li.querySelector('h3').textContent), ['Create a project', 'Add images', 'Annotate a few']);
  assert.deepEqual(steps.map((li) => li.querySelector('.ob-step-number').textContent), ['1', '2', '3']);
  assert.deepEqual(steps.map((li) => li.querySelector('.ob-step-chip').textContent), ['Next step', 'Coming up', 'Coming up']);
  assert.deepEqual([...steps[0].querySelectorAll('button')].map((b) => b.textContent), ['Create my first project', 'Example project']);
  assert.ok(steps[0].querySelector('button').classList.contains('primary'));
  assert.equal(steps[1].querySelector('button'), null);
});
