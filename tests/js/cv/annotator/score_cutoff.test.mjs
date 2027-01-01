import test from 'node:test';
import assert from 'node:assert/strict';

const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const c = await import('../../../../src/activelabel/web/static/js/cv/annotator/score_cutoff.js');

test('#4283: a step is the hundredth at or below a score, so the suggestion stays shown at it', () => {
  assert.deepEqual([0.87626, 0.8859, 0.88585, 0.29, 0.58, 0.009, 1].map((s) => c.stepBelow(s)), [0.87, 0.88, 0.88, 0.29, 0.58, 0, 1]);
  assert.ok(Array.from({ length: 1001 }, (_, i) => i / 1000).every((s) => c.stepBelow(s) <= s));
  assert.equal(c.stepBelow(0.88595, 4), 0.8859);
  assert.deepEqual([0.88, 0.8859, 0.3].map(c.onHundredth), [true, false, true]);
});

test('#4283: a typed score keeps four decimals cut, and the text is the exact cutoff in the language', () => {
  assert.deepEqual(['0,88595', '0.9', ' 0.8859 ', '1', '0'].map(c.parseCutoff), [0.8859, 0.9, 0.8859, 1, 0]);
  assert.deepEqual(['', 'abc', '1.2', '-0.1'].map(c.parseCutoff), [null, null, null, null]);
  setMessages({}, 'en');
  assert.deepEqual([0.88, 0.885, 0.8859, 0, 1].map(c.cutoffText), ['0.88', '0.885', '0.8859', '0.00', '1.00']);
  setMessages({}, 'pt-BR');
  assert.equal(c.cutoffText(0.8859), '0,8859');
  setMessages({}, 'en');
});

test('#4283: the counts of a typed cutoff come from the server without writing, and a late answer is left out', async () => {
  const sent = [];
  let release;
  const held = new Promise((r) => { release = r; });
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    sent.push([url, body]);
    if (body.min_score === 0.5 || body.max_score === 0.5) await held;
    return { ok: true, status: 200, text: async () => JSON.stringify({ labels: url.endsWith('/accept') ? 3 : 1, images: 1 }) };
  };
  const got = [];
  const bodyOf = (value) => (accept) => ({ [accept ? 'min_score' : 'max_score']: value });
  const old = c.serverCounts('/projects/5/preannotations', bodyOf(0.5), (up, down) => got.push(['old', up, down]));
  await c.serverCounts('/projects/5/preannotations', bodyOf(0.8859), (up, down) => got.push(['new', up, down]));
  release();
  await old;
  assert.deepEqual(got, [['new', 3, 1]]);
  assert.deepEqual(sent.slice(2), [['/api/projects/5/preannotations/accept', { min_score: 0.8859, dry_run: true }], ['/api/projects/5/preannotations/reject', { max_score: 0.8859, dry_run: true }]]);
});

test('#4372: dropCounts leaves out the answer of a count still on its way', async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  globalThis.fetch = async (url) => { await held; return { ok: true, status: 200, text: async () => JSON.stringify({ labels: url.endsWith('/accept') ? 3 : 1, images: 1 }) }; };
  const got = [];
  const late = c.serverCounts('/projects/5/preannotations', () => ({}), (up, down) => got.push([up, down]));
  c.dropCounts();
  release();
  await late;
  assert.deepEqual(got, []);
});
