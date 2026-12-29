import test from 'node:test';
import assert from 'node:assert/strict';

const { projectHits, REMOTE_LIMIT } = await import('../../../src/activelabel/web/static/js/shell/search_remote.js');
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');

setMessages({ 'search.image': 'Image', 'search.task': 'Task', 'search.run_hint': 'Training run', 'tr.run_n': 'Run {n}', 'md.saved_as': 'Model m{n}' }, 'en');

/** Answers the API with `answers` by the part of the address that tells the list; records every address. */
function serve(answers) {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const key = Object.keys(answers).find((k) => String(url).includes(k));
    const answer = answers[key];
    if (answer instanceof Error) throw answer;
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  return asked;
}

test('a task leads to the gallery filtered by it and a run to its detail, both asked by the server with a small limit', async () => {
  const asked = serve({ '/tasks?': { tasks: [{ id: 3, name: 'Lote 03' }] }, '/runs?': { runs: [{ number: 2, name: 'yolo', model_number: 1 }] }, '/images?': { items: [{ id: 'i9', name: 'lote_9.jpg' }] } });
  const hits = await projectHits(7, ' lote ');
  assert.deepEqual(hits, [
    { kind: 'task', label: 'Lote 03', hint: 'Task', href: '/projects/7?task=3#images' },
    { kind: 'run', label: 'Run 2 · yolo', hint: 'Model m1', href: '/projects/7#training/run/2' },
    { kind: 'image', label: 'lote_9.jpg', hint: 'Image', href: '/projects/7?image=i9#images' },   // the image opens in the viewer (#3582)
  ]);
  assert.equal(REMOTE_LIMIT, 3);
  assert.equal(asked.length, 3);
  assert.ok(asked.every((u) => /(q|name)=lote/.test(u) && u.includes(`limit=${REMOTE_LIMIT}`)));
});

test('nothing is asked for an empty text or without a project, and a part that fails is left out', async () => {
  const asked = serve({ '/tasks?': new Error('offline'), '/runs?': { runs: [{ number: 5, name: '', model_number: null }] } });
  assert.deepEqual(await projectHits(7, '  '), []);
  assert.deepEqual(await projectHits('', 'x'), []);
  assert.equal(asked.length, 0);
  assert.deepEqual((await projectHits(7, 'x')).map((h) => [h.kind, h.label, h.hint]), [['run', 'Run 5', 'Training run']]);
});
