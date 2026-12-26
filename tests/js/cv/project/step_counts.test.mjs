import test from 'node:test';
import assert from 'node:assert/strict';

const { countModels, countRuns, countVersions, firstRead } = await import('../../../../src/activelabel/web/static/js/cv/project/step_counts.js');

/** Calls fn with the API answering each GET with `answer(url)` (or failing when it gives null), and gives back the URLs asked. */
async function withApi(answer, fn) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const body = answer(String(url));
    return body ? { ok: true, status: 200, text: async () => JSON.stringify(body) } : { ok: false, status: 500, text: async () => '{}' };
  };
  try { await fn(); } finally { globalThis.fetch = real; }
  return asked;
}

const newPage = () => {
  const page = { projectId: 5, ctx: {}, renderStepper: () => { page.drawn += 1; }, drawn: 0 };
  return page;
};

test('#2463: the counts of the step bar are read into the page state and the bar is drawn again', async () => {
  const page = newPage();
  const asked = await withApi((url) => (url.includes('/datasets') ? { versions: [{ version: 1 }, { version: 2 }] }
    : url.includes('/runs') ? { runs: [{ number: 3 }], total: 3, active: [3] } : { models: [{ number: 1 }], current: 1 }), async () => {
    await countVersions(page);
    await countRuns(page);
    await countModels(page);
  });
  assert.deepEqual([page.ctx.datasetCount, page.ctx.runCount, page.ctx.runActive, page.ctx.modelCount, page.ctx.currentModel], [2, 3, 1, 1, 1]);
  assert.equal(page.ctx.runs.length, 1);
  assert.equal(page.drawn, 3);
  assert.equal(asked[1], '/api/projects/5/runs?sort=number&desc=true&limit=50&offset=0', 'the newest runs first, unfiltered: the table\'s first page');
});

test('a count that cannot be read leaves the count as it was, marks the list as unread and draws the bar', async () => {
  const page = newPage();
  await withApi(() => null, async () => {
    await countVersions(page);
    await countRuns(page);
    await countModels(page);
  });
  assert.equal(page.ctx.datasetCount, undefined);
  assert.equal(page.ctx.runCount, undefined);
  assert.equal(page.ctx.modelCount, undefined);
  assert.deepEqual(page.ctx.unread, { versions: true, runs: true, models: true });
  assert.equal(page.drawn, 3, 'the bar says so');
  await withApi(() => ({ versions: [], runs: [], models: [], total: 0 }), async () => {
    await countVersions(page);
    await countRuns(page);
    await countModels(page);
  });
  assert.deepEqual(page.ctx.unread, { versions: false, runs: false, models: false }, 'a later read that works clears it');
});

test('#2112, #2463: the first read of the runs and of the models is kept in the page state for the step to share', async () => {
  const page = newPage();
  const asked = await withApi(() => ({ runs: [], models: [], total: 0 }), async () => {
    await countRuns(page);
    await countModels(page);
    assert.ok(firstRead(page.ctx, 'runs').firstRead, 'kept for the Training step');
    assert.ok(firstRead(page.ctx, 'models').firstRead, 'kept for the Models step');
    await countRuns(page, { canShare: false, query: 'sort=best&desc=false&limit=50&offset=0' });   // the step read its list already
  });
  assert.equal(asked.length, 3);
  assert.equal(asked[2], '/api/projects/5/runs?sort=best&desc=false&limit=50&offset=0');
  assert.equal(firstRead(page.ctx, 'runs').firstRead, null, 'nothing kept once the step has read');
});
