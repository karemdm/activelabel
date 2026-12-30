import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { initImport } = await import('../../../src/activelabel/web/static/js/pages/import.js');

setMessages({
  'annotate.tool.cvat': 'CVAT', 'annotate.ready': 'Ready', 'annotate.not_ready': 'Not set up', 'annotate.setup': 'Set up {tool} connection',
  'annotate.not_connected': 'Not connected', 'annotate.checking': 'Checking…', 'import.no_images.project': 'No images in {tool}', 'import.row_empty': 'No images in {tool} yet',
  'import.row_linked': 'Already here as "{name}"', 'import.already': 'Already in ActiveLabel as "{name}".', 'import.open_existing': 'Open the project',
}, 'en');

/** Runs initImport with the API answering from `routes` (path -> body); returns the root and the paths asked. */
async function render(routes) {
  const root = document.createElement('div');
  root.id = 'import-root';
  document.body.appendChild(root);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(url);
    const body = routes[url];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, text: async () => JSON.stringify(body ?? {}) };
  };
  try {
    initImport();
    await settle();
  } finally {
    globalThis.fetch = real;
    root.remove();
  }
  return { root, asked };
}

test('without a CVAT login the page offers the setup and does not ask CVAT for projects', async () => {
  const { root, asked } = await render({ '/api/annotation-tools': [{ tool: 'cvat', configured: false }] });
  // what is installed is read once per page (#658); CVAT itself is not asked
  assert.deepEqual(asked.filter((url) => url !== '/api/features'), ['/api/annotation-tools']);
  const card = root.querySelector('.import-source-line[data-tool="cvat"]');
  assert.equal(root.querySelector('.tool-card'), null, 'one source: a line of state, not a card to choose');
  assert.ok(root.querySelector('.import-main .import-list.is-waiting h2'), 'step 2 stays in sight, waiting for the setup (#3699)');
  assert.equal(card.querySelector('.ready-badge').textContent, 'Not set up');
  const link = card.querySelector('a');
  assert.equal(link.textContent, 'Set up CVAT connection');
  assert.equal(link.getAttribute('href'), '/settings?from=import#integrations', 'the connection is set up in the settings of the app, which leads back here (#1432, #3465)');
  assert.equal(card.querySelector('button'), null, 'no second form of the connection here');
});

test('until the list of tools answers the line says Checking, not Set up', async () => {
  const root = document.createElement('div');
  root.id = 'import-root';
  document.body.appendChild(root);
  const real = globalThis.fetch;
  let answer = () => {};
  globalThis.fetch = (url) => new Promise((resolve) => {
    if (url === '/api/annotation-tools') answer = () => resolve({ ok: true, status: 200, text: async () => JSON.stringify([{ tool: 'cvat', configured: false }]) });
    else resolve({ ok: false, status: 404, text: async () => '{}' });
  });
  try {
    initImport();
    await settle();
    const line = root.querySelector('.import-source-line[data-tool="cvat"]');
    assert.equal(line.querySelector('.ready-badge').textContent, 'Checking…');
    assert.equal(line.querySelector('a'), null, 'no Set up link before the answer');
    answer();
    await settle();
    assert.equal(root.querySelector('.ready-badge').textContent, 'Not set up');
    assert.equal(root.querySelector('.import-source-line a').textContent, 'Set up CVAT connection');
  } finally {
    globalThis.fetch = real;
    root.remove();
  }
});

test('with a login it lists the remote projects', async () => {
  const { root, asked } = await render({
    '/api/annotation-tools': [{ tool: 'cvat', configured: true }],
    '/api/import/cvat/projects': { items: [{ id: 4, name: 'Remote cats', kind: 'project', task: 'detection', classes: ['cat'] }] },
  });
  assert.deepEqual(asked, ['/api/annotation-tools', '/api/import/cvat/projects']);
  assert.equal(root.querySelector('.ready-badge').textContent, 'Ready');
  assert.match(root.querySelector('.import-main').textContent, /Remote cats/);
});

test('saved settings of a server that does not answer are not shown as ready (#634)', async () => {
  const { root, asked } = await render({ '/api/annotation-tools': [{ tool: 'cvat', configured: true }] });
  assert.deepEqual(asked, ['/api/annotation-tools', '/api/import/cvat/projects']);   // the list fails (404 here)
  const badge = root.querySelector('.ready-badge');
  assert.equal(badge.textContent, 'Not connected');
  assert.ok(badge.classList.contains('bad'));
  assert.ok(root.querySelector('.import-main .error-state[role="alert"] button'));   // the failure comes with Retry
});

test('a remote project without images cannot be imported and says why (#634)', async () => {
  const root = document.createElement('div');
  root.id = 'import-root';
  document.body.appendChild(root);
  const routes = {
    '/api/annotation-tools': [{ tool: 'cvat', configured: true }],
    '/api/import/cvat/projects': { items: [{ id: 7, name: 'Empty', kind: 'project', images: 0, classes: ['x'] }] },
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(routes[url] ?? {}) });
  try {
    initImport();
    await settle();
    window.matchMedia = () => ({ matches: false });   // jsdom has none
    const row = root.querySelector('.import-table tbody tr');
    assert.ok(row.classList.contains('is-disabled') && row.querySelector('input').disabled);   // marked in the list
    assert.match(row.textContent, /No images in CVAT yet/);
    row.click();
    assert.equal(root.querySelector('#import-side button[type="submit"]'), null);   // a click does not select it
    row.querySelector('input').dispatchEvent(new window.Event('change'));
    const side = root.querySelector('#import-side');
    assert.ok(side.querySelector('button[type="submit"]').disabled);
    assert.match(side.textContent, /No images in CVAT/);
  } finally {
    globalThis.fetch = real;
    root.remove();
  }
});

test('a remote project that already has a local project is marked and leads to it, not to a second import (#684)', async () => {
  const root = document.createElement('div');
  root.id = 'import-root';
  document.body.appendChild(root);
  const routes = {
    '/api/annotation-tools': [{ tool: 'cvat', configured: true }],
    '/api/import/cvat/projects': { items: [{ id: 3, name: 'Streets', kind: 'project', images: 9, classes: ['car'], linked_to: { id: 12, name: 'Streets (2)' } }] },
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(routes[url] ?? {}) });
  try {
    initImport();
    await settle();
    window.matchMedia = () => ({ matches: false });
    const row = root.querySelector('.import-table tbody tr');
    assert.match(row.textContent, /Already here as "Streets \(2\)"/);
    row.click();
    const side = root.querySelector('#import-side');
    assert.equal(side.querySelector('button[type="submit"]'), null);
    assert.equal(side.querySelector('a.btn').getAttribute('href'), '/projects/12');
    assert.match(side.textContent, /Already in ActiveLabel as "Streets \(2\)"/);
  } finally {
    globalThis.fetch = real;
    root.remove();
  }
});

test('#1630: an empty name is marked on the field and the mark goes away when the name is typed', async () => {
  const root = document.createElement('div');
  root.id = 'import-root';
  document.body.appendChild(root);
  const routes = {
    '/api/annotation-tools': [{ tool: 'cvat', configured: true }],
    '/api/import/cvat/projects': { items: [{ id: 4, name: 'Remote cats', kind: 'project', images: 9, task: 'detection', classes: ['cat'] }] },
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(routes[url] ?? {}) });
  try {
    initImport();
    await settle();
    window.matchMedia = () => ({ matches: false });
    root.querySelector('.import-table tbody tr').click();
    const name = root.querySelector('#import-name');
    name.value = '  ';
    root.querySelector('#import-side form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    assert.equal(name.getAttribute('aria-invalid'), 'true');
    assert.equal(root.querySelector('#import-name-error').hidden, false);
    name.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(root.querySelector('#import-name-error').hidden, true);
  } finally {
    globalThis.fetch = real;
    root.remove();
  }
});

test('#1056, #2965: a pending setup is no error and no second notice: the card above has the one warning and the button', async () => {
  const { root } = await render({ '/api/annotation-tools': [{ tool: 'cvat', configured: false }] });
  assert.equal(root.querySelector('.error-state'), null);
  assert.equal(root.querySelector('.callout[role="status"]'), null);
});

test('the result of an import says whether the link to CVAT allows Open in CVAT, Compare and sync right away (#567)', async () => {
  setMessages({ 'import.linked': 'Linked: Open in CVAT and Compare work.', 'import.not_linked': 'Not linked: no sync yet.', 'import.another': 'Import another', 'import.start': 'Import' }, 'en');
  for (const [linked, line, cls] of [[true, 'Linked: Open in CVAT and Compare work.', 'ok'], [false, 'Not linked: no sync yet.', 'warn'], [undefined, null, null]]) {
    const root = document.createElement('div');
    root.id = 'import-root';
    document.body.appendChild(root);
    const result = { name: 'Streets', images_added: 2, labels: 3, classes: ['car'], project_id: 5, ...(linked === undefined ? {} : { linked }) };
    const routes = {
      '/api/annotation-tools': [{ tool: 'cvat', configured: true }],
      '/api/import/cvat/projects': { items: [{ id: 3, name: 'Streets', kind: 'project', images: 9, classes: ['car'] }] },
      '/api/import': { id: 'j1', status: 'done', result },
    };
    const real = globalThis.fetch;
    globalThis.fetch = async (url) => ({ ok: true, status: 200, text: async () => JSON.stringify(routes[url] ?? {}) });
    try {
      initImport();
      await settle();
      window.matchMedia = () => ({ matches: false });
      root.querySelector('.import-table tbody tr').click();
      root.querySelector('#import-side form').dispatchEvent(new window.Event('submit', { cancelable: true }));
      await settle();
      const report = root.querySelector('.report-line');
      if (line === null) assert.equal(report, null, 'an import that does not say: no line');
      else {
        assert.equal(report.textContent, line);
        assert.ok(report.classList.contains(cls));
      }
      assert.equal(root.querySelector('a.btn.primary').getAttribute('href'), '/projects/5');
      [...root.querySelectorAll('button')].find((b) => b.textContent === 'Import another').click();
    } finally {
      globalThis.fetch = real;
      root.remove();
    }
  }
});

test('a login CVAT refuses is said as it is, not as "not set up yet"', async () => {
  setMessages({ 'import.retry': 'Try again' }, 'en');
  const root = document.createElement('div');
  root.id = 'import-root';
  document.body.appendChild(root);
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => (url === '/api/annotation-tools'
    ? { ok: true, status: 200, text: async () => JSON.stringify([{ tool: 'cvat', configured: true }]) }
    : { ok: false, status: 400, text: async () => JSON.stringify({ detail: 'CVAT login failed at http://x: check the username and password.', code: 'cvat_login_failed', params: {} }) });
  try {
    initImport();
    await settle();
    const card = root.querySelector('.error-state');
    assert.ok(card.textContent.includes('check the username and password'));
    assert.ok(!card.textContent.includes('import.not_configured'), 'the setup is done: the login is what failed');
    assert.ok([...card.querySelectorAll('button')].some((b) => b.textContent === 'Try again'));
  } finally {
    globalThis.fetch = real;
    root.remove();
  }
});

/** Opens the page with one CVAT project, imports it and gets `job` as the answer of the start; `after` runs on the page. */
async function importing(job, after, cancelAnswer = { ok: true, status: 200, text: async () => '{}' }) {
  setMessages({ 'queue.cancel': 'Stop', 'import.back': 'Back to the list', 'import.cancelling': 'Stopping…', 'import.cancelled': 'Import stopped.', 'import.failed_title': 'Import failed' }, 'en');
  const root = document.createElement('div');
  root.id = 'import-root';
  document.body.appendChild(root);
  const routes = {
    '/api/annotation-tools': [{ tool: 'cvat', configured: true }],
    '/api/import/cvat/projects': { items: [{ id: 3, name: 'Streets', kind: 'project', images: 9, classes: ['car'] }] },
    '/api/import': job,
  };
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    asked.push(`${init.method || 'GET'} ${url}`);
    if (String(url).endsWith('/cancel')) return cancelAnswer;
    return { ok: true, status: 200, text: async () => JSON.stringify(routes[url] ?? {}) };
  };
  try {
    initImport();
    await settle();
    window.matchMedia = () => ({ matches: false });
    root.querySelector('.import-table tbody tr').click();
    root.querySelector('#import-side form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await settle();
    await after(root);
  } finally {
    globalThis.fetch = real;
    root.remove();
  }
  return asked;
}

test('a running import can be stopped: a refusal gives the button back, an accepted stop is asked once', async () => {
  const running = { id: 'j1', status: 'running', done: 2, total: 9 };
  const refused = await importing(running, async (root) => {
    assert.ok(root.querySelector('.job-progress'));
    const stop = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Stop');
    stop.click();
    await settle();
    assert.equal(stop.disabled, false);
    assert.equal(stop.textContent, 'Stop');
  }, { ok: false, status: 500, text: async () => JSON.stringify({ detail: 'busy', code: 'x' }) });
  assert.ok(refused.includes('POST /api/jobs/j1/cancel'));
  const accepted = await importing(running, async (root) => {
    const stop = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Stop');
    stop.click();
    await settle();
    assert.equal(stop.disabled, true);
    assert.equal(stop.textContent, 'Stopping…');
  });
  assert.equal(accepted.filter((a) => a.endsWith('/cancel')).length, 1);
});

test('a cancelled or failed import says so and Back returns to the list', async () => {
  for (const [job, text] of [[{ id: 'j2', status: 'cancelled' }, 'Import stopped.'], [{ id: 'j3', status: 'failed', error: 'boom' }, 'Import failed']]) {
    await importing(job, async (root) => {
      assert.match(root.textContent, new RegExp(text));
      [...root.querySelectorAll('button')].find((b) => b.textContent === 'Back to the list').click();
      await settle();
      assert.ok(root.querySelector('.import-table'), 'the list is back');
    });
  }
});
