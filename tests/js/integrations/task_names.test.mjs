import test from 'node:test';
import assert from 'node:assert/strict';

const { learnTaskNames, taskName } = await import('../../../src/activelabel/web/static/js/integrations/task_names.js');

test('the names of the tasks a session or plan mentions are read once, by id', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return { ok: true, status: 200, text: async () => JSON.stringify({ tasks: [{ id: 4, name: 'Batch A' }] }) };
  };
  try {
    const ctx = {};
    assert.equal(taskName(ctx, 4), undefined);
    assert.equal(await learnTaskNames(ctx, 2, [4, null, 4]), true);
    assert.equal(taskName(ctx, 4), 'Batch A');
    assert.equal(await learnTaskNames(ctx, 2, [4]), false, 'known: nothing is read');
    assert.equal(asked.length, 1);
    assert.ok(asked[0].includes('ids=4'));
  } finally { globalThis.fetch = real; }
});
