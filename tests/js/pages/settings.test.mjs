import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html lang="en"><body><div id="toasts"></div><div id="settings-root"></div></body></html>', { url: 'http://localhost/settings' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, Event: window.Event, location: window.location, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
// jsdom may not implement the modal methods of <dialog>: the smallest stand-ins that keep their contract
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) {
  proto.close = function close(value) {
    if (value !== undefined) this.returnValue = value;
    this.removeAttribute('open');
    this.dispatchEvent(new window.Event('close'));
  };
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const s = await import('../../../src/activelabel/web/static/js/pages/settings.js');

setMessages({
  'settings.integrity_ok': 'No problems', 'settings.integrity_problems_one': '{n} problem', 'settings.integrity_problems_other': '{n} problems',
  'settings.integrity_failed': 'Not checked', 'settings.integrity_open': 'See and fix', 'settings.integrity_check': 'Check integrity',
  'settings.integrity_done_one': '{n} project checked.', 'settings.integrity_done_other': '{n} projects checked.',
  'settings.integrity_none': 'No projects to check.', 'settings.integrity_stopped': 'Stopped: {done} of {total} projects checked.', 'settings.theme_light': 'Light', 'settings.theme_dark': 'Dark', 'settings.theme_system': 'System',
  'settings.workspace_title': 'Workspace', 'features.title': 'Installed parts', 'settings.look_title': 'Language and theme',
}, 'en');

const OK = { ok: true, images: 12, missing_files: [], versions: [], orphan_annotations: [], orphan_thumbnails: 0 };
const BAD = { ok: false, images: 1500, missing_files: [{ id: 1, name: 'a.jpg' }, { id: 2, name: 'b.jpg' }], versions: [{ version: 1, not_in_project: [3], missing_files: [] }], orphan_annotations: [], orphan_thumbnails: 0 };

/** Calls fn with the API answering by method and path; returns the [method, url] asked. */
async function withApi(answers, fn) {
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    asked.push([method, url]);
    const body = answers[`${method} ${url}`];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

test('an integrity row counts the problems and opens the Integrity section of the project only when there are some (#867)', () => {
  assert.equal(s.problemCount(BAD), 3);
  assert.equal(s.problemCount(OK), 0);
  assert.equal(s.problemCount({ ...BAD, point_count_mismatch: ['p1', 'p2'] }), 5);   // #992
  assert.equal(s.problemCount({ ...OK, orphan_files: ['images/a.png'], tasks_missing_images: [{ id: 1 }] }), 2);   // #1683
  const bad = s.integrityRow({ id: 7, name: 'Birds' }, BAD);
  assert.equal(bad.querySelector('th a').getAttribute('href'), '/projects/7#images');
  assert.equal(bad.querySelector('.settings-num').textContent, '1,500');
  assert.equal(bad.querySelector('.status-badge').textContent, '3 problems');
  assert.equal(bad.querySelector('.status-badge').dataset.status, 'warn');
  const open = bad.querySelector('.settings-act a');
  assert.equal(open.textContent, 'See and fix');
  assert.equal(open.getAttribute('href'), '/projects/7#settings/integrity', 'the project opens on its Integrity section');
  const ok = s.integrityRow({ id: 8, name: 'Fruit' }, OK);
  assert.equal(ok.querySelector('.status-badge').textContent, 'No problems');
  assert.equal(ok.querySelector('.settings-act a'), null);
  const failed = s.integrityRow({ id: 9, name: 'Weld' }, null);
  assert.equal(failed.querySelector('.status-badge').textContent, 'Not checked');
  assert.equal(failed.querySelector('.settings-num').textContent, '—');
});

test('"Check integrity" reads every project, one after the other, into a table (#847, #867)', async () => {
  const card = s.integrityCard();
  const asked = await withApi({
    'GET /api/projects': [{ id: 1, name: 'Birds' }, { id: 2, name: 'Fruit' }],
    'GET /api/projects/1/integrity': BAD,
    'GET /api/projects/2/integrity': OK,
  }, () => card.run());
  assert.deepEqual(asked.map(([, url]) => url), ['/api/projects', '/api/projects/1/integrity', '/api/projects/2/integrity']);
  assert.ok(asked.every(([method]) => method === 'GET'), 'the check only reads');
  const rows = card.node.querySelectorAll('.settings-table tbody tr');
  assert.deepEqual([...rows].map((r) => r.dataset.project), ['1', '2']);
  assert.match(card.node.textContent, /2 projects checked\./);
  assert.equal(card.node.querySelector('#set-integrity-check').disabled, false);
});

test('Stop ends the check after the project under way and says how many were checked (#1954)', async () => {
  const card = s.integrityCard();
  const stop = card.node.querySelector('#set-integrity-stop');
  assert.equal(stop.hidden, true, 'Stop shows only while the check runs');
  const asked = await withApi({
    'GET /api/projects': [{ id: 1, name: 'Birds' }, { id: 2, name: 'Fruit' }, { id: 3, name: 'Weld' }],
    'GET /api/projects/1/integrity': OK,
    'GET /api/projects/2/integrity': OK,
  }, async () => {
    const running = card.run();
    assert.equal(stop.hidden, false);
    stop.click();
    await running;
  });
  assert.deepEqual(asked.map(([, url]) => url), ['/api/projects'], 'no project is asked for after Stop');
  assert.match(card.node.textContent, /Stopped: 0 of 3 projects checked\./);
  assert.equal(stop.hidden, true);
  assert.equal(card.node.querySelector('#set-integrity-check').disabled, false);
});

test('"Check integrity" says when there is no project (#867)', async () => {
  const card = s.integrityCard();
  await withApi({ 'GET /api/projects': [] }, () => card.run());
  assert.equal(card.node.querySelector('.settings-table'), null);
  assert.match(card.node.textContent, /No projects to check\./);
});

test('the page has language and theme, the installed parts and the workspace tools (#867)', async () => {
  await withApi({ 'GET /api/training/licences': { licences: [] }, 'GET /api/features': { fiftyone: { installed: true, version: '1.4.0', provides: [] }, training_environment: { exists: false, packages: {} } } }, async () => {
    s.initSettings();
    await settle();
  });
  const root = document.getElementById('settings-root');
  assert.deepEqual([...root.querySelectorAll('section.settings-section')].map((x) => x.id), ['general', 'parts', 'weights', 'licences', 'integrations', 'workspace', 'trash']);
  const links = [...root.querySelectorAll('nav.subnav a')];
  assert.deepEqual(links.map((a) => a.getAttribute('href')), ['#general', '#parts', '#weights', '#licences', '#integrations', '#workspace', '#trash'], 'the subnavigation reaches every section (#1431)');
  assert.ok(root.querySelector('#weights #weights-cache-on'), 'the weights cache has its own section');
  assert.ok(root.querySelector('#workspace #feat-diag-download'), 'the diagnostics package (#849)');
  assert.ok(root.querySelector('#workspace #set-integrity-check'), 'the integrity check (#847)');
  assert.ok(root.querySelector('#parts .feature-card'), 'the installed parts');
  const langs = [...root.querySelectorAll('input[name="set-lang"]')];
  assert.deepEqual(langs.map((i) => i.value), ['pt', 'en']);
  assert.equal(root.querySelector('input[name="set-lang"]:checked').value, 'en');
  const dark = root.querySelector('#set-theme-dark');
  dark.checked = true;
  dark.dispatchEvent(new window.Event('change'));
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(localStorage.getItem('al-theme'), 'dark');
  const system = root.querySelector('#set-theme-system');
  system.checked = true;
  system.dispatchEvent(new window.Event('change'));
  assert.equal(document.documentElement.dataset.theme, undefined, 'the system theme saves nothing');
  assert.equal(localStorage.getItem('al-theme'), null);
  /* #1695: the header button changes the theme with the page open: the radios follow it */
  const { setTheme } = await import('../../../src/activelabel/web/static/js/shell/theme.js');
  setTheme('light');
  assert.equal(root.querySelector('input[name="set-theme"]:checked').value, 'light');
  setTheme('dark');
  assert.equal(root.querySelector('input[name="set-theme"]:checked').value, 'dark');
});

test('#1101: the licences section lists each licence with its acceptance date, and revoking asks first, then deletes and reloads', async () => {
  setMessages({
    'settings.licences_title': 'Accepted licences', 'settings.licence_accepted': 'Accepted on {date}', 'settings.licence_not_accepted': 'Not accepted',
    'settings.licence_revoke': 'Revoke', 'settings.licence_text': 'Read the {name} licence', 'settings.licence_revoke_help': 'help {package}',
    'settings.licence_ask_help': 'ask {package}', 'settings.licence_revoke_title': 'Revoke {name}?', 'settings.licence_revoke_text': 'text', 'common.cancel': 'Cancel',
  }, 'en');
  const lic = { id: 'ultralytics', name: 'AGPL-3.0', package: 'ultralytics', url: 'https://www.gnu.org/licenses/agpl-3.0.html', accepted: true, accepted_at: '2026-12-01T10:00:00+00:00' };
  const row = s.licenceRow(lic, async () => {});
  assert.match(row.textContent, /AGPL-3.0 · ultralytics/);
  assert.match(row.textContent, /Accepted on/);
  assert.ok(row.querySelector('[data-act="revoke-licence"]'));
  const idle = s.licenceRow({ ...lic, accepted: false, accepted_at: null }, async () => {});
  assert.match(idle.textContent, /Not accepted/);
  assert.equal(idle.querySelector('[data-act="revoke-licence"]'), null);
  assert.equal(row.querySelector('a').href, lic.url);
  const section = await withApi({ 'GET /api/training/licences': { licences: [lic] } }, async () => {
    const node = s.licencesSection();
    await settle();
    assert.equal(node.querySelectorAll('.settings-licence').length, 1);
  });
  assert.deepEqual(section, [['GET', '/api/training/licences']]);
});

test('#2277: an address that changes on the page takes it to that section and marks it, as when the page opens on it', () => {
  const root = document.getElementById('settings-root');
  const section = root.querySelector('#licences') || root.appendChild(Object.assign(document.createElement('section'), { id: 'licences' }));
  const scrolled = [];
  section.scrollIntoView = (o) => scrolled.push(o.block);
  const picked = [];
  window.history.replaceState(null, '', '#licences');
  s.openAddress({ pick: (id) => picked.push(id) });
  assert.deepEqual([scrolled, picked], [['start'], ['licences']]);
  window.history.replaceState(null, '', '#nowhere');
  s.openAddress({ pick: (id) => picked.push(id) });
  assert.deepEqual(picked, ['licences'], 'an address that names no section changes nothing');
  window.history.replaceState(null, '', '/settings');
});

test('an address that only changes the hash to #trash reads the Trash again, so the list is not stale', async () => {
  const root = document.getElementById('settings-root');
  root.querySelector('#trash')?.remove();   // the one a page drawn by an earlier test left
  const section = root.appendChild(Object.assign(document.createElement('section'), { id: 'trash' }));
  const body = section.appendChild(Object.assign(document.createElement('div'), { className: 'trash-body', textContent: 'stale' }));
  section.scrollIntoView = () => {};
  window.history.replaceState(null, '', '#trash');
  const asked = await withApi({ 'GET /api/trash': { projects: [], bytes: 0 } }, async () => {
    s.openAddress({ pick: () => {} });
    await settle();
  });
  assert.deepEqual(asked, [['GET', '/api/trash']]);
  assert.equal(body.textContent, 'trash.none', 'the list was drawn from the new answer, not left as it was');
  section.remove();
  window.history.replaceState(null, '', '/settings');
});

test('revoking a licence asks first: no does nothing, yes deletes it and reads the licences again', async () => {
  const lic = { id: 'ultralytics', name: 'AGPL-3.0', package: 'ultralytics', url: 'https://example.org/l', accepted: true, accepted_at: '2026-12-01T10:00:00+00:00' };
  const revoked = [];
  const row = s.licenceRow(lic, async (id) => { revoked.push(id); });
  document.body.append(row);
  row.querySelector('[data-act="revoke-licence"]').click();
  await settle();
  document.querySelector('dialog').close('cancel');
  await settle();
  assert.deepEqual(revoked, []);
  row.querySelector('[data-act="revoke-licence"]').click();
  await settle();
  document.querySelector('dialog').close('ok');
  await settle();
  assert.deepEqual(revoked, ['ultralytics']);
  row.remove();
  const asked = await withApi({ 'GET /api/training/licences': { licences: [lic] }, 'DELETE /api/training/licences/ultralytics': {} }, async () => {
    const node = s.licencesSection();
    document.body.append(node);
    await settle();
    node.querySelector('[data-act="revoke-licence"]').click();
    await settle();
    document.querySelector('dialog').close('ok');
    await settle();
    node.remove();
  });
  assert.deepEqual(asked.map(([m, u]) => `${m} ${u}`), ['GET /api/training/licences', 'DELETE /api/training/licences/ultralytics', 'GET /api/training/licences']);
});

test('the one-key switch of the page is saved and the language radios follow the language of the page', async () => {
  await withApi({ 'GET /api/training/licences': { licences: [] }, 'GET /api/features': { fiftyone: { installed: true, version: '1.4.0', provides: [] }, training_environment: { exists: false, packages: {} } } }, async () => {
    document.getElementById('settings-root').replaceChildren();
    s.initSettings();
    await settle();
  });
  const root = document.getElementById('settings-root');
  const box = root.querySelector('#set-one-key');
  const before = box.checked;
  box.checked = !before;
  box.dispatchEvent(new window.Event('change'));
  assert.equal(root.querySelector('#set-one-key-state').textContent.length > 0, true);
  document.documentElement.lang = 'pt';
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'pt' } }));
  assert.equal(root.querySelector('input[name="set-lang"]:checked').value, 'pt');
  document.documentElement.lang = 'en';
  document.dispatchEvent(new window.CustomEvent('al-language', { detail: { language: 'en' } }));
  assert.equal(root.querySelector('input[name="set-lang"]:checked').value, 'en');
  box.checked = before;
  box.dispatchEvent(new window.Event('change'));
});
