import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, localStorage: window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { kindChip, modelsTable, resultHead, sortedModels } = await import('../../../../src/activelabel/web/static/js/cv/models/models_table.js');
const en = JSON.parse(readFileSync(new URL('../../../../src/activelabel/i18n/en.json', import.meta.url), 'utf8'));
setMessages(en, 'en');

const trained = (n, extra = {}) => ({ number: n, model: 'resnet18', metric: 'accuracy', size: 2048, created: '2026-11-28T10:00:00Z',
  results: { val: { accuracy: 0.9 }, test: { accuracy: 0.8 } }, ...extra });

/** What the step gives the table, recording what the rows ask of it. */
function envOf(over = {}) {
  const calls = [];
  const env = {
    open: new Set(), sort: null, arch: (m) => `arch ${m.number}`, detail: (m) => Object.assign(document.createElement('div'), { id: `model-${m.number}` }), busy: () => false,
    toggle: (n) => calls.push(['toggle', n]), onSort: (s) => calls.push(['sort', s.key]), choose: (n, on) => calls.push(['choose', n, on]),
    makeCurrent: (m) => calls.push(['current', m.number]), remove: (m) => calls.push(['remove', m.number]), editNote: (m) => calls.push(['note', m.number]), ...over,
  };
  return { env, calls, chosen: new Set([2]) };
}

test('kindChip: trained, public or own, in the one chip', () => {
  assert.equal(kindChip(trained(1)).dataset.kind, 'trained');
  assert.equal(kindChip({ number: 2, source: 'public' }).dataset.kind, 'public');
  assert.equal(kindChip({ number: 3, source: 'own' }).dataset.kind, 'own');
  const imported = kindChip({ number: 4, source: 'imported' });
  assert.equal(imported.dataset.kind, 'imported', 'an imported model is not shown as trained here (#1764)');
  assert.equal(imported.textContent, 'Imported');
});

test('modelsTable: the result of an imported model says it was measured where it came from (#1764)', () => {
  const { env, chosen } = envOf();
  const box = modelsTable(chosen, [trained(1, { source: 'imported' }), trained(2)], env);
  const cells = (n) => box.querySelectorAll(`tr[data-key="${n}"] td.num > span`);
  assert.equal(cells(1)[0].title, `Accuracy · ${en['md.measured_origin']}`);
  assert.equal(cells(1)[1].title, en['md.measured_origin']);
  assert.equal(cells(2)[0].title, 'Accuracy');
});

test('modelsTable: the Test column shows the score of an evaluation on the test part when training gave none (#2925)', () => {
  const { env, chosen } = envOf();
  const measured = (version) => ({ test: { version, metrics: { accuracy: 0.625 } } });
  const models = [trained(1, { results: { val: { accuracy: 0.9 } }, dataset: 1, evaluation: measured(1) }),
    trained(2, { results: { val: { accuracy: 0.9 } }, dataset: 1, evaluation: measured(2) }),
    { number: 3, source: 'public', model: 'm', metric: 'accuracy', evaluation: measured(4) },
    trained(4, { evaluation: measured(1) })];
  const box = modelsTable(chosen, models, env);
  const test = (n) => box.querySelector(`tr[data-key="${n}"] td[data-col="test"]`).textContent;
  assert.equal(test(1), '0.625');
  assert.equal(test(2), '—', 'another version\'s test is not this model\'s test');
  assert.equal(test(3), '0.625', 'a model not trained here has no version of its own');
  assert.equal(test(4), '0.800', 'the score of the training wins');
});

test('modelsTable: a row has the name, kind, architecture, result and size; only a trained model has the compare box', () => {
  const { env, chosen, calls } = envOf();
  const box = modelsTable(chosen, [trained(1, { current: true }), trained(2), { number: 3, source: 'public', model: 'm' }], env);
  assert.ok(box.querySelector('table.dt.models-table'));
  document.body.appendChild(box);   // a checkbox only fires its change event when it is in the page
  const row = (n) => box.querySelector(`tr[data-key="${n}"]`);
  assert.equal(row(1).querySelector('.md-name strong').textContent, 'm1');
  assert.ok(row(1).classList.contains('is-current'));
  assert.ok(row(1).querySelector('.md-current'));
  assert.match(row(1).querySelectorAll('td.num')[0].textContent, /^0\.900/);
  assert.ok(row(2).querySelector('.cmp-check input').checked, 'chosen for the comparison');
  assert.equal(row(3).querySelector('.cmp-check'), null);
  assert.equal(row(3).querySelectorAll('td.num')[0].textContent, '—');
  row(2).querySelector('.cmp-check input').click();
  row(2).querySelector('[data-act="current"]').click();
  row(2).querySelector('.md-toggle').click();
  assert.deepEqual(calls, [['choose', 2, false], ['current', 2], ['toggle', 2]]);
  box.remove();
});

test('modelsTable: an unfolded model shows its detail under the row; the menu edits the note and deletes, and a busy model cannot be deleted (#2636, #1759)', () => {
  const { env, chosen, calls } = envOf({ open: new Set([2]), busy: (m) => m.number === 3 });
  const box = modelsTable(chosen, [trained(1, { current: true }), trained(2), trained(3)], env);
  document.body.appendChild(box);
  assert.equal(box.querySelectorAll('tr.dt-detail').length, 1);
  assert.ok(box.querySelector('tr.dt-detail #model-2'));
  assert.equal(box.querySelector('.md-delete'), null, 'no loose trash button: the menu, as in the other steps');
  const entries = (n) => {
    const trigger = /** @type {HTMLButtonElement} */ (box.querySelector(`tr[data-key="${n}"] .md-menu`));
    trigger.focus();
    trigger.click();
    return [...box.querySelectorAll(`tr[data-key="${n}"] [role="menuitem"]`)];
  };
  assert.equal(box.querySelector('tr[data-key="1"] .md-menu').getAttribute('aria-label'), 'Actions of model m1');
  const two = entries(2);
  assert.equal(two.length, 2);
  two[1].click();
  entries(2)[0].click();
  const three = entries(3);
  assert.ok(three[1].getAttribute('aria-disabled') === 'true' || three[1].disabled, 'a model being exported is not deleted');
  assert.match(three[1].textContent, /cancel it/, 'and the entry says why (#1759)');
  three[1].click();
  assert.deepEqual(calls, [['remove', 2], ['note', 2]]);
  box.remove();
});

test('modelsTable: the heads sort by result', () => {
  const { env, chosen, calls } = envOf({ sort: { key: 'metric', dir: 'descending' } });
  const box = modelsTable(chosen, [trained(1), trained(2, { results: { val: { accuracy: 0.95 } } })], env);
  assert.deepEqual([...box.querySelectorAll('tbody tr')].map((r) => r.dataset.key), ['2', '1']);
  assert.equal(box.querySelector('th[aria-sort]').getAttribute('aria-sort'), 'descending');
  box.querySelector('[data-sort="size"]').click();
  assert.deepEqual(calls, [['sort', 'size']]);
});

test('sortedModels: every model in the order of the sorted column, before the step cuts a page (#1765)', () => {
  const models = [trained(1, { results: { val: { accuracy: 0.2 } } }), trained(2, { results: { val: { accuracy: 0.9 } } }), trained(3)];
  assert.deepEqual(sortedModels(models, { sort: { key: 'metric', dir: 'descending' }, arch: () => '' }).map((m) => m.number), [2, 3, 1]);
  assert.deepEqual(sortedModels(models, { sort: { key: 'number', dir: 'descending' }, arch: () => '' }).map((m) => m.number), [3, 2, 1]);
  const same = sortedModels(models, { sort: null, arch: () => '' });
  assert.deepEqual(same.map((m) => m.number), [1, 2, 3]);
  assert.notEqual(same, models, 'a copy');
});

test('modelsTable: the Validation head (#2360) names the metric they share; mixed metrics are named in each cell (#1766)', () => {
  assert.equal(resultHead([trained(1), trained(2)]), 'Validation (Accuracy)');
  assert.equal(resultHead([]), 'Validation');
  const { env, chosen } = envOf();
  const same = modelsTable(chosen, [trained(1), trained(2)], env);
  assert.equal(same.querySelector('th[data-col="metric"]').textContent, 'Validation (Accuracy)');
  assert.equal(same.querySelector('.md-metric-name'), null, 'one metric: the head says it once');
  const mixed = modelsTable(chosen, [trained(1), trained(2, { metric: 'loss', results: { val: { loss: 0.7 } } })], env);
  assert.equal(mixed.querySelector('th[data-col="metric"]').textContent, 'Validation');
  assert.deepEqual([...mixed.querySelectorAll('.md-metric-name')].map((x) => x.textContent.trim()), ['Accuracy', 'Loss']);
});

test('modelsTable: the metric in the Result head never breaks at its hyphen (#1766)', () => {
  const head = resultHead([trained(1, { metric: 'map50_95' })]);
  assert.ok(head.includes('\u2011') && !head.includes('-'), head);
});

test('modelsTable: the row of a model shows its heat maps job after the dialog closed (#2362)', () => {
  const { env, chosen } = envOf({ maps: (m) => (m.number === 2 ? { kind: 'running', text: 'Maps 3/8' } : null) });
  const box = modelsTable(chosen, [trained(1), trained(2)], env);
  const badges = [...box.querySelectorAll('[data-testid="md-maps"]')];
  assert.equal(badges.length, 1, 'only the model the maps are for');
  assert.equal(badges[0].textContent, 'Maps 3/8');
  assert.ok(badges[0].classList.contains('running'));
  assert.ok(badges[0].closest('tr').querySelector('[data-col="number"]').contains(badges[0]), 'in the model cell');
  assert.ok(badges[0].parentElement.classList.contains('md-name-cell') && !badges[0].closest('.md-name'), 'under the name, so the column does not widen while it changes');
});

test('modelsTable: the unfold button names its row in aria-controls only while the row is shown (#2614)', () => {
  const { env, chosen } = envOf({ open: new Set([2]) });
  const box = modelsTable(chosen, [trained(1), trained(2)], env);
  const toggles = [...box.querySelectorAll('.md-toggle')];
  assert.equal(toggles[0].getAttribute('aria-controls'), null);
  assert.equal(toggles[1].getAttribute('aria-controls'), 'model-2');
  assert.ok(box.querySelector('#model-2'));
});
