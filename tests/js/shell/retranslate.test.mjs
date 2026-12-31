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

test('a word two keys read differently ("Small": the tag "Pequena", the filter "Pequenas") follows the place it sits in', () => {
  const en = { 'issue.small': 'Small', 'tag.small': 'Small', 'grid.finding_other': 'Findings: {names}' };
  const pt = { 'issue.small': 'Pequenas', 'tag.small': 'Pequena', 'grid.finding_other': 'Achados: {names}' };
  document.body.innerHTML = '<div class="thumb-tags"><span class="tag">Small</span></div><button class="chip">Small</button>';
  const toPt = makeTranslator(en, pt, 'en', 'pt-BR');
  retranslate(document.body, toPt);
  assert.equal(document.querySelector('.tag').textContent, 'Pequena');
  assert.equal(document.querySelector('.chip').textContent, 'Pequenas');
  assert.equal(toPt('Findings: Small, Small', null), 'Achados: Pequena, Pequena');   // the names an image lists are its tags
});

test('numbers with a percent sign or a unit take the separators of the language, and the "· optional" mark is a text of its own', () => {
  const toPt = makeTranslator({ opt: 'optional' }, { opt: 'opcional' }, 'en', 'pt-BR');
  assert.equal(toPt('83.3%'), '83,3%');
  assert.equal(toPt('761.2 kB'), '761,2 kB');
  assert.equal(toPt('· optional'), '· opcional');
  assert.equal(toPt('83%'), null);
});

test('the same word of two screens ("Done" of a task filter and of a status) takes the text of the screen it is on', () => {
  const en = { 'tasks.progress_done': 'Done', 'job.status.done': 'Done', 'job.status.done2': 'Done', 'tasks.job_state.in_progress': 'In progress', 'job.status.running': 'Running', 'job.status.running2': 'Running' };
  const pt = { 'tasks.progress_done': 'Concluídas', 'job.status.done': 'Concluído', 'job.status.done2': 'Concluído', 'tasks.job_state.in_progress': 'Em andamento', 'job.status.running': 'Em andamento', 'job.status.running2': 'Em andamento' };
  document.body.innerHTML = '<select id="tasks-progress"><option>Done</option></select><span class="badge">Done</span><span class="job-state">In progress</span>';
  retranslate(document.body, makeTranslator(en, pt, 'en', 'pt-BR'));
  assert.equal(document.querySelector('option').textContent, 'Concluídas');
  assert.equal(document.querySelector('.badge').textContent, 'Concluído');
  const back = makeTranslator(pt, en, 'pt-BR', 'en');
  document.body.innerHTML = '<span class="job-state">Em andamento</span><span class="badge">Em andamento</span>';
  retranslate(document.body, back);
  assert.equal(document.querySelector('.job-state').textContent, 'In progress');
  assert.equal(document.querySelector('.badge').textContent, 'Running');
});

test('#2201: what the person wrote (translate="no") keeps its words, even when they are an interface text', () => {
  document.body.innerHTML = `<h1 translate="no" title="Save">Images</h1><p><a translate="no" href="/x"><b>Save</b></a> Save</p>
    <ul translate="no"><li aria-label="Search">Search</li></ul><button>Images</button>`;
  const translate = makeTranslator(EN, PT, 'en', 'pt-BR');
  retranslate(document.body, translate);
  const body = document.body;
  assert.equal(body.querySelector('h1').textContent, 'Images');
  assert.equal(body.querySelector('h1').title, 'Save');
  assert.equal(body.querySelector('b').textContent, 'Save', 'a descendant of the name stays too');
  assert.equal(body.querySelector('p').lastChild.nodeValue, ' Salvar', 'the text next to the name is the interface');
  assert.equal(body.querySelector('li').textContent, 'Search');
  assert.equal(body.querySelector('li').getAttribute('aria-label'), 'Search');
  assert.equal(body.querySelector('button').textContent, 'Imagens');
  const name = body.querySelector('b').firstChild;
  assert.equal(retranslate(name, translate), 0, 'a text node alone is checked against its ancestors');
  assert.equal(name.nodeValue, 'Save');
});

test('#2201: a placeholder holds what the person wrote, so a name equal to an interface text is not translated; the tags of a finding are', () => {
  const en = { size: 'Size {a} of {b}', 'grid.finding': 'Finding: {names}', 'tag.small': 'Small' };
  const pt = { size: 'Tamanho {a} de {b}', 'grid.finding': 'Achado: {names}', 'tag.small': 'Pequena' };
  const toPt = makeTranslator(en, pt, 'en', 'pt-BR');
  assert.equal(toPt('Size Small of Small'), 'Tamanho Small de Small');
  assert.equal(toPt('Finding: Small'), 'Achado: Pequena');
});

test('the theme buttons of App settings ("Light", "Dark") keep their own words when the language changes (#4056)', () => {
  const en = { 'tr.opt.light': 'Light', 'settings.theme_light': 'Light', 'issue.dark': 'Dark', 'settings.theme_dark': 'Dark', 'tr.repro_platform': 'System', 'settings.theme_system': 'System' };
  const pt = { 'tr.opt.light': 'Leve', 'settings.theme_light': 'Claro', 'issue.dark': 'Escuras', 'settings.theme_dark': 'Escuro', 'tr.repro_platform': 'Sistema', 'settings.theme_system': 'Do sistema' };
  document.body.innerHTML = '<div class="set-choices"><button data-theme-choice="light">Light</button><button data-theme-choice="dark">Dark</button><button data-theme-choice="system">System</button></div>';
  retranslate(document.body, makeTranslator(en, pt, 'en', 'pt-BR'));
  assert.deepEqual([...document.querySelectorAll('button')].map((l) => l.textContent), ['Claro', 'Escuro', 'Do sistema']);
});
