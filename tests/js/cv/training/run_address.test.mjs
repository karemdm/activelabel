import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1#training' });
for (const [name, value] of Object.entries({ window, document: window.document, location: window.location, history: window.history })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { runAddress, runFromHash, enterRun, leaveRun, compareAddress, compareFromHash, keepCompareAddress, isBadRunAddress, compareHasMissing, isNewAddress, newAddress, newChoiceOf, placeNewChoice } = await import('../../../../src/activelabel/web/static/js/cv/training/run_address.js');

test('an address names a run, and only a run', () => {
  assert.equal(runAddress(3), '#training/run/3');
  assert.equal(runFromHash('#training/run/12'), 12);
  for (const bad of ['#training', '#training/run', '#training/run/0', '#training/run/x', '#images/run/3']) assert.equal(runFromHash(bad), null, bad);
});

test('opening the detail adds the address, closing it takes it away (Back), and a linked dialog goes to the step', () => {
  window.location.hash = '#training';
  assert.equal(enterRun(4), false);
  assert.equal(location.hash, '#training/run/4');
  let back = 0;
  const real = window.history.back;
  window.history.back = () => { back += 1; };
  leaveRun(4, false);
  assert.equal(back, 1);
  window.history.back = real;
  window.location.hash = '#training/run/5';
  assert.equal(enterRun(5), true, 'the page was there already');
  leaveRun(5, true);
  assert.equal(location.hash, '#training');
  window.location.hash = '#training/run/6';
  leaveRun(5, false);   // another address already: nothing to undo
  assert.equal(location.hash, '#training/run/6');
});

test('#2365: the comparison has an address with its runs in order; choosing replaces it only on the list of the runs', () => {
  assert.deepEqual(compareFromHash('#training/compare/3,1,3,x,0'), [1, 3]);
  assert.deepEqual(compareFromHash('#training'), []);
  assert.equal(compareAddress([4, 2]), '#training/compare/2,4');
  assert.equal(compareAddress([4]), '#training');
  window.location.hash = '#training';
  const before = window.history.length;
  keepCompareAddress(new Set([2, 1]));
  assert.equal(location.hash, '#training/compare/1,2');
  assert.equal(window.history.length, before, 'replaced, not a new step of the history');
  keepCompareAddress(new Set([1]));
  assert.equal(location.hash, '#training');
  window.location.hash = '#training/run/3';
  keepCompareAddress(new Set([1, 2]));
  assert.equal(location.hash, '#training/run/3', 'the detail of a run keeps its own address');
});

test('#3260: an address of a run that cannot exist, or a comparison naming a missing run, is told apart', () => {
  assert.equal(isBadRunAddress('#training/run/abc'), true);
  assert.equal(isBadRunAddress('#training/run/0'), true);
  assert.equal(isBadRunAddress('#training/run/3'), false);
  assert.equal(isBadRunAddress('#training'), false);
  assert.equal(compareHasMissing('#training/compare/1,999', [1, 2]), true);
  assert.equal(compareHasMissing('#training/compare/1,x', [1, 2]), true);
  assert.equal(compareHasMissing('#training/compare/1,2', [1, 2]), false);
  assert.equal(compareHasMissing('#training', [1, 2]), false);
});

test('#4098: the new run has its own address, which keeps the family, the network and the size chosen', () => {
  assert.equal(newAddress(), '#training/new');
  assert.equal(newAddress({ family: 'ultralytics', network: 'YOLO11', size: 'n' }), '#training/new?family=ultralytics&network=YOLO11&size=n');
  assert.equal(newAddress({ family: 'timm', network: 'Conv Next', size: null }), '#training/new?family=timm&network=Conv%20Next');
  for (const yes of ['#training/new', '#training/new?family=timm']) assert.equal(isNewAddress(yes), true, yes);
  for (const no of ['#training', '#training/newer', '#training/run/3']) assert.equal(isNewAddress(no), false, no);
  assert.deepEqual(newChoiceOf('#training/new?family=timm&network=Conv%20Next&size=s&other=1'), { family: 'timm', network: 'Conv Next', size: 's' });
  assert.deepEqual(newChoiceOf('#training/new?family=%E0%A4'), {}, 'a broken escape is ignored: the address still opens');
  assert.deepEqual(newChoiceOf('#training/run/3?family=timm'), {});
});

test('#4098: picking a card replaces the address of the new run, only while it is the new run\'s', () => {
  window.location.hash = '#training/new';
  const before = history.length;
  placeNewChoice({ family: 'timm', network: 'ResNet', size: '50' });
  assert.equal(location.hash, '#training/new?family=timm&network=ResNet&size=50');
  assert.equal(history.length, before, 'no history entry: Back does not walk through clicks');
  window.location.hash = '#training';
  placeNewChoice({ family: 'timm' });
  assert.equal(location.hash, '#training', 'the list keeps its own address');
});
