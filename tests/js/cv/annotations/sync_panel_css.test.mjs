import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('#3592: the CVAT card inside the CVAT panel is flat: the panel is the one card', () => {
  const css = readFileSync(new URL('../../../../src/activelabel/web/static/css/annotations.css', import.meta.url), 'utf8');
  const rule = css.split('\n').find((line) => line.startsWith('.sync-panel .cvat-card'));
  assert.ok(rule, 'a rule for the card inside the panel');
  assert.match(rule, /border: 0/);
  assert.match(rule, /padding: 0/);
});
