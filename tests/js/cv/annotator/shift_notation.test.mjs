import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const SRC = '../../../../src/activelabel/';
const read = (path) => readFileSync(new URL(SRC + path, import.meta.url), 'utf8');

/** Files that write the labels of the keys shown in the help (Atalhos) and the hints of the buttons. */
const LABEL_FILES = [
  'web/static/js/cv/annotator/annotator_flags.js', 'web/static/js/cv/annotator/annotator_notes.js', 'web/static/js/cv/annotator/view_keys.js',
  'web/static/js/cv/annotator/shapes/key_draw.js', 'web/static/js/cv/annotator/shapes/shape_copy.js', 'web/static/js/cv/annotator/shapes/tools.js',
  'web/static/js/pages/annotator.js', 'web/static/js/shell/hotkeys.js',
];

test('#4401: the help and the hints write Shift as "Shift + X" (the notation of the Continuous Learning), never with the arrow sign', () => {
  for (const file of LABEL_FILES) assert.ok(!read(file).includes('⇧'), `${file} has ⇧`);
  for (const lang of ['pt', 'en']) {
    const messages = JSON.parse(read(`i18n/${lang}.json`));
    for (const [key, text] of Object.entries(messages)) {
      assert.ok(!text.includes('⇧'), `${lang} ${key} has ⇧`);
      assert.ok(!/(^|[^+\w])Shift\+/.test(text), `${lang} ${key} writes "Shift+" without spaces`);
    }
  }
});
