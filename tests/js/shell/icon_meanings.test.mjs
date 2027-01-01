import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const JS = 'src/activelabel/web/static/js';
const { ICONS } = await import('../../../src/activelabel/web/static/js/shell/dom.js');

/** Every script of the interface under a folder. */
function scripts(folder) {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? scripts(path) : name.endsWith('.js') ? [path] : [];
  });
}

test('the star says one thing, the current or best model; pre-annotate, suggest, save as model and Curation have their own icons (#2267)', () => {
  const stars = scripts(JS).filter((file) => /icon\('star'|emptyState\('star'|icon: 'star'|: 'star'/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(stars.map((file) => relative(JS, file).replaceAll('\\', '/')).sort(), ['cv/models/models.js', 'cv/models/models_table.js']);
  for (const name of ['wand', 'target', 'filter', 'box']) assert.ok(ICONS[name], `the icon ${name} exists`);
  const models = readFileSync(join(JS, 'cv/models/models.js'), 'utf8');
  assert.match(models, /md-star[^\n]*icon\('star', 12\)/, 'the star beside the current model');
  assert.match(models, /data-act': 'preannotate'[^\n]*icon\('wand'/);
  assert.match(readFileSync(join(JS, 'cv/annotations/next_images.js'), 'utf8'), /id: 'al-suggest'[^\n]*icon\('target'/);
  assert.match(readFileSync(join(JS, 'cv/annotations/preannotate.js'), 'utf8'), /id: 'pre-start'[^\n]*icon\('wand'/);
  assert.match(readFileSync(join(JS, 'cv/training/training_actions.js'), 'utf8'), /icon\('box', 16\), t\('md\.save'\)/);
});

test('Duplicate has its own icon, not the copy of Copy previous beside it in the annotator bar', () => {
  assert.ok(ICONS.duplicate && ICONS.duplicate !== ICONS.copy);
  assert.match(readFileSync(join(JS, 'cv/annotator/annotator_view.js'), 'utf8'), /annot-duplicate[^\n]*icon\('duplicate'\)/);
  assert.match(readFileSync(join(JS, 'cv/annotator/shapes/shape_copy.js'), 'utf8'), /annot-copy-prev[^\n]*icon\('copy', 16\)/);
});
