import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html lang="en"><head><title>Images · App</title></head><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window: dom.window, document: dom.window.document, Node: dom.window.Node, localStorage: dom.window.localStorage })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { makeTranslator, renumber, retranslate } = await import('../../../src/activelabel/web/static/js/shell/retranslate.js');

const EN = { save: 'Save', images: 'Images', selected_one: '{n} selected', selected_other: '{n} selected', size: 'Size {a} of {b}', same: 'OK', search: 'Search' };
const PT = { save: 'Salvar', images: 'Imagens', selected_one: '{n} selecionada', selected_other: '{n} selecionadas', size: 'Tamanho {a} de {b}', same: 'OK', search: 'Buscar' };

test('renumber keeps the digits and takes the separators of the other language', () => {
  assert.equal(renumber('1,234', 'en', 'pt-BR'), '1.234');
  assert.equal(renumber('1.234,5', 'pt-BR', 'en'), '1,234.5');
  assert.equal(renumber('0.50', 'en', 'pt-BR'), '0,50');
  assert.equal(renumber('12', 'en', 'pt-BR'), '12');
  assert.equal(renumber('name', 'en', 'pt-BR'), 'name');
});

test('texts, tooltips and placeholders change; names the person typed, code and equal texts stay', () => {
  document.body.innerHTML = `<button title="Save">  Save </button><input placeholder="Search" value="Save">
    <p>Images · 3 selected</p><p>Size 1,500 of my-file</p><textarea>Save</textarea><code>Save</code><span>Save the whales</span><b>OK</b>`;
  const translate = makeTranslator(EN, PT, 'en', 'pt-BR');
  assert.ok(retranslate(document.body, translate) === 5);
  const body = document.body;
  assert.equal(body.querySelector('button').title, 'Salvar');
  assert.equal(body.querySelector('button').textContent, '  Salvar ');
  assert.equal(body.querySelector('input').placeholder, 'Buscar');
  assert.equal(body.querySelector('input').getAttribute('value'), 'Save');  // what the person typed stays
  assert.equal(body.querySelectorAll('p')[0].textContent, 'Imagens · 3 selecionadas');
  assert.equal(body.querySelectorAll('p')[1].textContent, 'Tamanho 1.500 de my-file');
  assert.equal(body.querySelector('textarea').textContent, 'Save');
  assert.equal(body.querySelector('code').textContent, 'Save');
  assert.equal(body.querySelector('span').textContent, 'Save the whales');
  assert.equal(body.querySelector('b').textContent, 'OK');
});

test('#1987: a text of two sentences joined by the page changes sentence by sentence, and a "de" inside it is not taken for a placeholder', () => {
  const en = { out: 'Objects below it stay out.', default: 'Default {v}.', of: 'Size {a} of {b}', miss: 'Class {class} is missing in {part}.', few: 'Only {n} groups of images.' };
  const pt = { out: 'Objetos abaixo dela ficam de fora.', default: 'Padrão {v}.', of: 'Tamanho {a} de {b}', miss: 'A classe {class} não aparece em {part}.', few: 'Só {n} grupos de imagens.' };
  const toEn = makeTranslator(pt, en, 'pt-BR', 'en');
  assert.equal(toEn('Objetos abaixo dela ficam de fora. Padrão 0,5.'), 'Objects below it stay out. Default 0.5.');
  assert.equal(toEn('A classe cat não aparece em val. Só 2 grupos de imagens.'), 'Class cat is missing in val. Only 2 groups of images.');
  const toPt = makeTranslator(en, pt, 'en', 'pt-BR');
  assert.equal(toPt('Objects below it stay out. Default 0.5.'), 'Objetos abaixo dela ficam de fora. Padrão 0,5.');
  assert.equal(toPt('Something else. Another thing.'), null);   // no sentence is an interface text
  assert.equal(toPt('Size 3 of 4'), 'Tamanho 3 de 4');
});

test('#2013: "{n} de {total}" only takes numbers: a name with a "de" (a project) stays as it is', () => {
  const toEn = makeTranslator({ position: '{n} de {total}' }, { position: '{n} of {total}' }, 'pt-BR', 'en');
  assert.equal(toEn('3 de 40'), '3 of 40');
  assert.equal(toEn('Mapa de teste 885226'), null);
});

test('#2016: the example text of a field changes, what is typed in it does not', () => {
  document.body.innerHTML = '<textarea placeholder="Save">Save</textarea><pre title="Save">Save</pre>';
  const translate = makeTranslator(EN, PT, 'en', 'pt-BR');
  retranslate(document.body, translate);
  assert.equal(document.querySelector('textarea').placeholder, 'Salvar');
  assert.equal(document.querySelector('textarea').textContent, 'Save');
  assert.equal(document.querySelector('pre').title, 'Salvar');
  assert.equal(document.querySelector('pre').textContent, 'Save');
});
