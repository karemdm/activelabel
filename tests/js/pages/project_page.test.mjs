import test from 'node:test';
import assert from 'node:assert/strict';
import { RECENT_KEY, guardDialog, initProject, openPage, project, settle, shownStep, window } from '../helpers/project_page.mjs';

/* The project page as a person meets it: reading, following the address and leaving (moved from the contract test, #2093). */

test('the links to the tools are asked together with the project, not after it', async () => {
  const asked = [];
  let release = () => {};
  const held = new Promise((resolve) => { release = resolve; });
  const root = document.createElement('div');
  root.id = 'project-root';
  document.body.appendChild(root);
  window.AL = { ...(window.AL || {}), projectId: 5 };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    await held;
    return { ok: true, status: 200, text: async () => JSON.stringify(String(url).endsWith('/projects/5') ? project : {}) };
  };
  try {
    initProject();
    await settle();
    assert.ok(asked.includes('/api/projects/5'), 'the project is being read');
    assert.ok(asked.includes('/api/projects/5/links'), 'the links are being read while the project has not answered');
    release();
    await settle();
  } finally {
    release();
    globalThis.fetch = real;
    root.remove();
  }
});

test('an address that changes without a reload moves the page to that step and closes the open window', async () => {
  const { root, restore } = await openPage();
  try {
    assert.equal(shownStep(root), 'images');
    const dlg = document.createElement('dialog');
    document.body.appendChild(dlg);
    dlg.showModal();
    location.hash = '#curation';
    window.dispatchEvent(new window.Event('hashchange'));
    await settle();
    assert.equal(shownStep(root), 'curation');
    assert.equal(dlg.hasAttribute('open'), false, 'the window of the old step is closed');
  } finally {
    restore();
  }
});

test('leaving the page asks only while a window with changes is open', async () => {
  const { restore } = await openPage();
  try {
    const free = new window.Event('beforeunload', { cancelable: true });
    window.dispatchEvent(free);
    assert.equal(free.defaultPrevented, false, 'nothing to lose: no question');
    const dlg = document.createElement('dialog');
    document.body.appendChild(dlg);
    dlg.showModal();
    guardDialog(dlg, () => true);
    const dirty = new window.Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    assert.equal(dirty.defaultPrevented, true, 'a form with changes would be lost');
  } finally {
    restore();
  }
});

test('opening a project puts it among the recent ones the breadcrumb switcher offers', async () => {
  localStorage.removeItem(RECENT_KEY);
  const { restore } = await openPage();
  try {
    assert.deepEqual(JSON.parse(localStorage.getItem(RECENT_KEY)), ['5']);
  } finally {
    restore();
  }
});
