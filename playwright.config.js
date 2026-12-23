'use strict';
const os = require('node:os');
const path = require('node:path');
const { defineConfig, devices } = require('@playwright/test');

// A port and a workspace of the tests' own: never the default port (8090) and never ~/.activelabel.
const PORT = 8107;
const WORKSPACE = path.join(os.tmpdir(), 'activelabel-e2e-workspace');
const PYTHON = process.env.ACTIVELABEL_E2E_PYTHON || 'python';

module.exports = defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,   // an unstable test must show up, not pass on a second try (#2094)
  timeout: 60_000,
  expect: { timeout: 10_000 },   // a wait on the screen that takes longer fails fast instead of using up the test's minute
  reporter: process.env.CI ? [['line'], ['html', { open: 'never' }]] : [['list']],
  use: {
    // the app picks the language from the browser's Accept-Language before ACTIVELABEL_LANG, so ask for Portuguese
    locale: 'pt-BR',
    baseURL: `http://127.0.0.1:${PORT}`,
    actionTimeout: 10_000,   // a click that cannot happen fails in 10 s with what is in the way, not after the whole minute
    navigationTimeout: 20_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  // PW_CHANNEL=chrome (CI: the runner's own Google Chrome) or msedge (Windows) avoids downloading a browser.
  // PW_ALL_BROWSERS=1 (the weekly job "ui-browsers" of scheduled-tests.yml) adds Firefox and WebKit; they need `npx playwright install firefox webkit`.
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], channel: process.env.PW_CHANNEL || undefined } },
    ...(process.env.PW_ALL_BROWSERS
      ? [{ name: 'firefox', use: { ...devices['Desktop Firefox'] } }, { name: 'webkit', use: { ...devices['Desktop Safari'] } }]
      : []),
  ],
  webServer: {
    // isolated_server.py gives the server its own mongod and FiftyOne folders (never ~/.fiftyone or a shared service).
    command: `${PYTHON} tests/helpers/isolated_server.py --port ${PORT} --workspace "${WORKSPACE}" --lang pt --fake-workers`,
    url: `http://127.0.0.1:${PORT}/`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
