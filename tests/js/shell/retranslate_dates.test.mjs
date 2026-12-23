import test from 'node:test';
import assert from 'node:assert/strict';
import { redate } from '../../../src/activelabel/web/static/js/shell/retranslate_dates.js';
import { makeTranslator } from '../../../src/activelabel/web/static/js/shell/retranslate.js';

test('a date and a time are written again in the other locale', () => {
  assert.equal(redate('22 dez 2026', 'pt-BR', 'en'), 'Dec 22, 2026');
  assert.equal(redate('Dec 22, 2026', 'en', 'pt-BR'), '22 de dez. de 2026');
  assert.equal(redate('22 de dez. de 2026', 'pt-BR', 'en'), 'Dec 22, 2026');
  assert.equal(redate('22 Dec 2026', 'en', 'en'), 'Dec 22, 2026');
  const there = redate('Dec 22, 2026, 1:05 PM', 'en', 'pt-BR');
  assert.match(there, /22 de dez\. de 2026/);
  assert.match(there, /13:05/);
  assert.equal(redate('Dec 22, 2026, 1:05 PM', 'en', 'en'), 'Dec 22, 2026, 1:05 PM');
});

test('text that is not a date of that locale is left alone', () => {
  assert.equal(redate('pug_07.jpg', 'en', 'pt-BR'), null);
  assert.equal(redate('40 images', 'en', 'pt-BR'), null);
  assert.equal(redate('Order 12 of 2026', 'en', 'pt-BR'), null);
  assert.equal(redate('22 dez 2026', 'en', 'pt-BR'), null);
});

test('a mark around an interface text stays, the text changes', () => {
  const translate = makeTranslator({ 'project.new': 'New project' }, { 'project.new': 'Novo projeto' }, 'en', 'pt-BR');
  assert.equal(translate('New project ▾'), 'Novo projeto ▾');
  assert.equal(translate('New project'), 'Novo projeto');
  assert.equal(translate('Unknown ▾'), null);
  assert.match(translate('22 Dec 2026'), /dez/);
});

test('#2160: a time on its own (with the comma a table puts before it) is written again in the other language', () => {
  assert.equal(redate(', 6:26 PM', 'en', 'pt-BR'), ', 18:26');
  assert.equal(redate(', 18:26', 'pt-BR', 'en'), ', 6:26 PM');
  assert.equal(redate('12:05 AM', 'en', 'pt-BR'), '00:05');
  assert.equal(redate('25:00', 'pt-BR', 'en'), null);
  assert.equal(redate('3:4', 'pt-BR', 'en'), null);
});
