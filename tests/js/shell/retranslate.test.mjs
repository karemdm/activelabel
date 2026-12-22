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
