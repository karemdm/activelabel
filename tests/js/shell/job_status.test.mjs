import test from 'node:test';
import assert from 'node:assert/strict';

const { isActiveJob, isActiveStatus, isFinishedJob, isFinishedStatus, isStoppedJob, isStoppedStatus } = await import('../../../src/activelabel/web/static/js/shell/job_status.js');

test('#3753: queued and running are active, done, failed and cancelled are finished, failed and cancelled are stopped', () => {
  const statuses = ['queued', 'running', 'done', 'failed', 'cancelled'];
  assert.deepEqual(statuses.filter(isActiveStatus), ['queued', 'running']);
  assert.deepEqual(statuses.filter(isFinishedStatus), ['done', 'failed', 'cancelled']);
  assert.deepEqual(statuses.filter(isStoppedStatus), ['failed', 'cancelled']);
  assert.deepEqual(statuses.filter((status) => isActiveJob({ status })), ['queued', 'running']);
  assert.deepEqual(statuses.filter((status) => isFinishedJob({ status })), ['done', 'failed', 'cancelled']);
  assert.deepEqual(statuses.filter((status) => isStoppedJob({ status })), ['failed', 'cancelled']);
});

test('#3753: nothing, or no status, is neither active, finished nor stopped', () => {
  for (const job of [null, undefined, {}]) {
    assert.equal(isActiveJob(job) || isFinishedJob(job) || isStoppedJob(job), false);
  }
  assert.equal(isActiveStatus(undefined), false);
});
