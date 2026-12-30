import test from 'node:test';
import assert from 'node:assert/strict';
import * as i18n from '../../../src/activelabel/web/static/js/shell/i18n.js';

const { setMessages, fmt, t, tr, tn, num, fmtDate, fmtTime, fmtMomentFull, fmtBytes, lower, runName } = i18n;

test('setMessages changes the texts and the locale that importers see (live bindings)', () => {
  setMessages({ hello: 'Olá, {name}' }, 'pt');
  assert.equal(i18n.LOCALE, 'pt');
  assert.equal(i18n.I18N.hello, 'Olá, {name}');
  assert.equal(t('hello', { name: 'Ana' }), 'Olá, Ana');
  assert.equal(num(1234.5), i18n.nf.format(1234.5));
  setMessages(null);
  assert.equal(i18n.LOCALE, 'en');
  assert.deepEqual(i18n.I18N, {});
});

test('fmt fills known placeholders and keeps the others', () => {
  assert.equal(fmt('{a}/{b}', { a: 1 }), '1/{b}');
});

test('t and tr: an unknown key gives the key itself or the fallback', () => {
  setMessages({ known: 'yes' }, 'en');
  assert.equal(t('missing.key'), 'missing.key');
  assert.equal(tr('missing.key', 'Fallback'), 'Fallback');
  assert.equal(tr('known', 'Fallback'), 'yes');
});

test('tn uses _one only for exactly 1 and formats the number in the locale', () => {
  setMessages({ 'img_one': '{n} imagem', 'img_other': '{n} imagens' }, 'pt');
  assert.equal(tn('img', 1), '1 imagem');
  assert.equal(tn('img', 0), '0 imagens');
  assert.equal(tn('img', 1500), '1.500 imagens');
});

test('fmtBytes, fmtDate and lower follow the locale', () => {
  setMessages({}, 'pt');
  assert.equal(fmtBytes(1536), '1,5 kB');
  assert.equal(fmtDate('not a date'), '');
  assert.notEqual(fmtDate('2026-01-02T00:00:00'), '');
  assert.equal(lower('ÁRVORE'), 'árvore');
});

test('runName, nf3 and fmtDateTime are the shared formats (#548)', () => {
  setMessages({}, 'pt');
  assert.equal(runName(3), '#3');
  assert.equal(i18n.nf3.format(0.12345), '0,123');
  assert.equal(i18n.nf4.format(0.12345), '0,1235');
  assert.equal(i18n.fmtDateTime('2026-11-25T12:28:00'), i18n.fmtDate('2026-11-25T12:28:00') + ', 12:28');
  assert.equal(i18n.fmtDateTime('nope'), '');
});

test('decimal comma: numbers and lists are read the way the language writes them (#546)', () => {
  setMessages({}, 'pt');
  assert.equal(i18n.decimalSign(), ',');
  assert.equal(i18n.parseNumber('0,01'), 0.01);
  assert.equal(i18n.parseNumber('0.01'), 0.01);
  assert.ok(Number.isNaN(i18n.parseNumber('0,0,1')));
  assert.ok(Number.isNaN(i18n.parseNumber('')));
  assert.deepEqual(i18n.splitNumbers('0,01, 0,001'), ['0,01', '0,001']);
  assert.deepEqual(i18n.splitNumbers('0,01; 0,001'), ['0,01', '0,001']);
  assert.deepEqual(i18n.splitNumbers('0.01, 0.001'), ['0.01', '0.001']);
  assert.equal(i18n.nfExact.format(0.0001), '0,0001');
  assert.equal(i18n.listSeparator(), '; ');
  assert.deepEqual(i18n.splitNumbers('10,20', true), ['10', '20']);   // whole numbers: every comma separates
  assert.deepEqual(i18n.splitNumbers('10,20'), ['10,20']);
  setMessages({}, 'en');
  assert.equal(i18n.parseNumber('0,01'), NaN);
  assert.deepEqual(i18n.splitNumbers('0.01, 0.001'), ['0.01', '0.001']);
  assert.equal(i18n.listSeparator(), ', ');
});

test('parseNumber reads thousands grouping in Portuguese (#653)', () => {
  setMessages({}, 'pt-BR');
  assert.equal(i18n.parseNumber('1.000'), 1000);
  assert.equal(i18n.parseNumber('10.000,5'), 10000.5);
  assert.equal(i18n.parseNumber('1.000.000'), 1e6);
  assert.equal(i18n.parseNumber('-1.000'), -1000);
  assert.equal(i18n.parseNumber('0.001'), 0.001);
  assert.equal(i18n.parseNumber('1.5'), 1.5);
  assert.equal(i18n.parseNumber('0,01'), 0.01);
  assert.ok(Number.isNaN(i18n.parseNumber('0,1,0,2')));
});

test('parseNumber reads thousands grouping in English (#653)', () => {
  setMessages({}, 'en');
  assert.equal(i18n.parseNumber('1,000'), 1000);
  assert.equal(i18n.parseNumber('10,000.5'), 10000.5);
  assert.equal(i18n.parseNumber('0.001'), 0.001);
  assert.ok(Number.isNaN(i18n.parseNumber('0,01')));
});

test('plural texts of the screens read the real files: 1 item is singular in both languages (#1051)', async () => {
  const { readFileSync } = await import('node:fs');
  const load = (lang) => JSON.parse(readFileSync(new URL(`../../../src/activelabel/i18n/${lang}.json`, import.meta.url), 'utf8'));
  setMessages(load('pt'), 'pt');
  assert.equal(tn('cur.measured', 1, { measured: '1' }), '1 de 1 imagem medida.');
  assert.equal(tn('cur.measured', 2, { measured: '1' }), '1 de 2 imagens medidas.');
  assert.equal(tn('cur.hist_count', 1), 'até 1 imagem por faixa');
  assert.equal(tn('al.chip_round', 1, { round: 3 }), 'Rodada 3: 1 imagem');
  assert.equal(tn('tr.compare', 2), '2 modelos comparados');
  assert.equal(tn('tr.compare', 1), '1 modelo');
  assert.equal(tn('ds.b_video_split', 1), 'vídeo em 1 trecho');
  setMessages(load('en'), 'en');
  assert.equal(tn('cur.measured', 1, { measured: '1' }), '1 of 1 image measured.');
  assert.equal(tn('al.result', 1, { pool: '5' }), '1 image suggested out of 5 not annotated, from the most uncertain to the least.');
  assert.equal(tn('ts.search_done', 1, { query: 'cat' }), '"cat": 1 image ranked.');
  assert.equal(tn('error.sync_task_has_new_images', 1, { name: 'T' }), "The task \"T\" in CVAT has 1 image added since the last synchronization, so it was not deleted. Compare again.");
  setMessages(null);
});

test('#1148: a metric value always has three decimals, with the decimal sign of the language', () => {
  setMessages({}, 'pt-BR');
  assert.deepEqual([0.4, 0.31, 0.274, 1, 0].map(i18n.fmtMetric), ['0,400', '0,310', '0,274', '1,000', '0,000']);
  setMessages({}, 'en');
  assert.deepEqual([0.4, 0.31].map(i18n.fmtMetric), ['0.400', '0.310']);
});

test('rangeText writes one number for a one-image range', () => {
  assert.equal(i18n.rangeText(7, 7), i18n.num(7));
  assert.equal(i18n.rangeText(5, 7), `${i18n.num(5)}–${i18n.num(7)}`);
});

test('scoreNum: two decimals, three when the third matters, in the decimal sign of the language (#1807)', () => {
  setMessages({}, 'pt-BR');
  assert.equal(i18n.scoreNum(0.8), '0,80');
  assert.equal(i18n.scoreNum(0.5024), '0,502');
  setMessages({}, 'en');
  assert.equal(i18n.scoreNum(0.8), '0.80');
  assert.equal(i18n.scoreNum(0.5), '0.50');
});

test('#2160: the time and the full moment follow the language, and are empty for a bad date', () => {
  setMessages({}, 'pt');
  assert.equal(fmtTime('2026-12-22T18:26:09'), '18:26');
  assert.match(fmtMomentFull('2026-12-22T18:26:09'), /18:26:09/);
  setMessages({}, 'en');
  assert.equal(fmtTime('2026-12-22T18:26:09'), '6:26 PM');
  assert.equal(fmtTime('nope'), '');
  assert.equal(fmtMomentFull('nope'), '');
});

test('{help} is the address of the troubleshooting guide unless a value is given', () => {
  assert.equal(fmt('Help: {help}'), `Help: ${i18n.HELP_URL}`);
  assert.equal(fmt('Help: {help}', { help: 'X' }), 'Help: X');
  assert.equal(fmt('{other}'), '{other}');
});
