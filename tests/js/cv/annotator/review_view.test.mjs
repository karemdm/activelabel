import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { settle } from '../../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node, HTMLElement: window.HTMLElement })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const v = await import('../../../../src/activelabel/web/static/js/cv/annotator/review_view.js');

setMessages({
  'review.above_one': '{n} above', 'review.above_other': '{n} above', 'review.accept_all': 'Accept all above {score} ({n})', 'review.accepted': 'accepted',
  'review.reject': 'Reject', 'review.reject_row': 'Reject suggestion {n} of {total}: {label}, {score}', 'review.accept_row': 'Accept suggestion {n} of {total}: {label}, {score}', 'review.level_likely': 'Likely', 'review.level_uncertain': 'Uncertain', 'review.level_dont_know': "Don't know", 'review.score_tip': 'The model score, not a probability', 'common.loading': 'Loading…', 'review.accept': 'Accept', 'review.change': 'Pick another class', 'review.accept_hint': 'Accept (Enter or A)', 'review.change_hint': 'Pick another class (press 1 to 9 or type its name)', 'review.reject_hint': 'Reject (X)', 'review.pick_class': 'Pick a class', 'review.dont_know_keys': "Don't know offers no class to accept or reject. Press 1 to 9 or type the name of a class.", 'review.decide': 'Answer the suggestion', 'review.none': 'No labels', 'review.threshold': 'Threshold', 'review.class': 'Class', 'review.class_all': 'All classes', 'review.origin_version': 'version {version}',
  'review.hidden_low_one': '{n} hidden', 'review.hidden_low_other': '{n} hidden',
}, 'en');

test('#1422: the review bar shows the count and the batch button, which is off with nothing above', () => {
  const seen = [];
  const bar = v.reviewBar({ projectId: 1, models: ['m1'], classes: ['cat'], threshold: 0.8, onModel: (m) => seen.push(['model', m]), onClass: () => {}, onThreshold: (n) => seen.push(['t', n]), onAcceptAll: () => seen.push('all') });
  bar.setCounts(132);
  const all = bar.strip.querySelector('.review-all');   // the batch buttons are in the strip over the image (#1669)
  assert.equal(all.textContent, 'Accept all above 0.80 (132)');
  assert.match(bar.element.querySelector('.review-above').textContent, /132 above/);
  all.click();
  const slider = bar.element.querySelector('.review-slider');
  slider.value = '0.5';
  slider.dispatchEvent(new window.Event('input'));
  assert.deepEqual(seen, ['all', ['t', 0.5]]);
  bar.setThreshold(0.5);
  bar.setCounts(0);
  assert.equal(all.disabled, true);
  assert.equal(bar.element.querySelector('.review-value').value, '0.50');
});

test('#4283: the minimum confidence can be typed, up to four decimals cut, and every text names the cutoff sent', () => {
  const seen = [];
  const bar = v.reviewBar({ projectId: 1, models: [], classes: ['cat'], threshold: 0.8, onModel: () => {}, onClass: () => {}, onThreshold: (n) => { seen.push(n); bar.setThreshold(n); }, onAcceptAll: () => {} });
  document.body.replaceChildren(bar.element, bar.strip);
  const field = bar.element.querySelector('.review-value');
  const slider = bar.element.querySelector('.review-slider');
  field.value = '0,88595';
  field.dispatchEvent(new window.Event('change'));
  assert.deepEqual(seen, [0.8859], 'a comma is a decimal mark; a fifth decimal is cut, never rounded up');
  assert.equal(field.value, '0.8859');
  assert.equal(slider.value, '0.88', 'the slider stands on the step at or below it');
  bar.setCounts(2, 1);
  assert.match(bar.strip.querySelector('.review-all').textContent, /above 0\.8859 \(2\)/);
  field.value = 'abc';
  field.dispatchEvent(new window.Event('change'));
  assert.equal(field.value, '0.8859', 'a text that is not a score puts the one in use back');
  field.value = '0.5';
  const key = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
  let leaked = false;
  document.addEventListener('keydown', () => { leaked = true; }, { once: true });
  field.dispatchEvent(key);
  assert.equal(field.value, '0.8859', 'Escape puts it back');
  assert.equal(leaked, false, 'the keys of the screen never act from the field');
  field.value = '0.5';
  field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  assert.deepEqual(seen, [0.8859, 0.5]);
  slider.value = '0.37';
  slider.dispatchEvent(new window.Event('input'));
  assert.equal(seen.at(-1), 0.37);
  assert.equal(field.value, '0.37', 'a step of the slider writes two decimals');
});

test('#1722: the class filter of the review bar is the class picker: "all classes" gives an empty name', async () => {
  const seen = [];
  const bar = v.reviewBar({ projectId: 1, models: [], classes: ['cat', 'dog'], threshold: 0.8, onModel: () => {}, onClass: (c) => seen.push(c), onThreshold: () => {}, onAcceptAll: () => {} });
  document.body.replaceChildren(bar.element);
  const pick = (name) => [...bar.element.querySelectorAll('#review-class [role=option]')].find((o) => o.querySelector('.ipk-name').textContent === name).click();
  for (const name of ['dog', 'All classes']) {
    bar.element.querySelector('#review-class-btn').click();
    await settle();
    pick(name);
  }
  assert.deepEqual(seen, ['dog', '']);
});

test('#1422, #4073: the answers are Accept, Pick another class and Reject, as in Continuous Learning, with their keys in the tooltip, and they go off when nothing waits', () => {
  const seen = [];
  const bar = v.decisionBar({ onReject: () => seen.push('reject'), onChange: () => seen.push('change'), onAccept: () => seen.push('accept') });
  for (const b of bar.element.querySelectorAll('button')) b.click();
  assert.deepEqual(seen, ['accept', 'change', 'reject']);
  assert.equal(bar.element.getAttribute('role'), 'group');
  const titles = [...bar.element.querySelectorAll('button')].map((b) => [b.textContent, b.title]);
  assert.deepEqual(titles, [['Accept', 'Accept (Enter or A)'], ['Pick another class', 'Pick another class (press 1 to 9 or type its name)'], ['Reject', 'Reject (X)']]);
  bar.setEnabled(false, 'why');
  assert.ok([...bar.element.querySelectorAll('button')].every((b) => b.getAttribute('aria-disabled') === 'true' && b.title === 'why'));
  bar.setEnabled(true);
  assert.deepEqual([...bar.element.querySelectorAll('button')].map((b) => [b.textContent, b.title]), titles, 'the tooltips with the keys come back');
  assert.ok([...bar.element.querySelectorAll('button')].every((b) => !b.hasAttribute('aria-disabled')));
});

test('#4073: a Don\'t know offers only Pick a class, as in Continuous Learning, and a suggestion with a level brings the three answers back', () => {
  const bar = v.decisionBar({ onReject: () => {}, onChange: () => {}, onAccept: () => {} });
  bar.setGuessed(false);
  assert.deepEqual([...bar.element.querySelectorAll('button:not([hidden])')].map((b) => b.textContent), ['Pick a class']);
  assert.match(bar.element.querySelector('.review-change').title, /Press 1 to 9/);
  bar.setEnabled(false, 'why');
  bar.setEnabled(true);
  assert.match(bar.element.querySelector('.review-change').title, /Press 1 to 9/, 'the hint of a Don\'t know stays once the buttons are on again');
  bar.setGuessed(true);
  assert.deepEqual([...bar.element.querySelectorAll('button:not([hidden])')].map((b) => b.textContent), ['Accept', 'Pick another class', 'Reject']);
});

test('#1422: the list marks a prediction under the threshold, the accepted one and the selected one, and its buttons decide it', () => {
  const seen = [];
  const panel = v.predictionsPanel({ picker: document.createElement('div'), onSelect: (p) => seen.push(['select', p]), onAccept: (p) => seen.push(['accept', p]), onReject: (p) => seen.push(['reject', p]) });
  const labels = [{ label: 'cat', score: 0.91, model: 'm1' }, { label: 'dog', score: 0.3, model: 'm1' }, { label: 'cow' }];
  panel.render(labels, ['cat', 'dog', 'cow'], 0.8, 1);
  const rows = panel.element.querySelectorAll('.review-row');
  assert.deepEqual([...rows].map((r) => r.className.replace('review-row', '').trim()), ['', 'is-selected is-low', 'is-accepted']);
  assert.match(rows[0].textContent, /0\.91/);
  const note = panel.element.querySelector('.review-hidden-note');
  assert.equal(note.hidden, false, 'the panel counts the suggestions under the threshold (#3339)');
  assert.equal(note.textContent, '1 hidden');
  assert.equal(rows[0].querySelector('.icon-btn').getAttribute('aria-label'), 'Reject suggestion 1 of 3: cat, Likely · 0.91', 'the buttons say which suggestion they decide, with its level beside the score (#4071)');
  assert.match(rows[2].textContent, /accepted/);
  assert.equal(rows[2].querySelectorAll('.icon-btn').length, 0);
  const [reject, accept] = rows[1].querySelectorAll('.icon-btn');
  reject.click();
  accept.click();
  rows[0].querySelector('.review-row-main').click();
  assert.deepEqual(seen, [['reject', 1], ['accept', 1], ['select', 0]]);
  panel.setChanging(true);
  assert.equal(panel.element.querySelector('.review-picker').hidden, false);
  panel.render([], [], 0.8, null);
  assert.equal(panel.element.querySelector('.review-empty').hidden, false);
  assert.equal(note.hidden, true, 'nothing under the threshold, no count');
});

test('#1422, #1423: on the canvas a prediction shows its class and score, dimmed under the threshold; a confirmed label shows its class', () => {
  assert.deepEqual(v.reviewLook({ label: 'cat', bbox: [0.1, 0.2, 0.3, 0.4], score: 0.9, model: 'm1' }, 0.8), { tag: 'cat 0.90', dim: false });
  assert.deepEqual(v.reviewLook({ label: 'dog', score: 0.2, model: 'm1' }, 0.8), { tag: 'dog 0.20', dim: true });
  assert.deepEqual(v.reviewLook({ label: 'cow', bbox: [0, 0, 1, 1] }, 0.8), { tag: 'cow', dim: false });
});

test('#1807, #1669: a score keeps its third decimal when it matters (0.502 and 0.498 are not "0.5"); the picker has a tab of its own, opened by Change class, never under a long list', () => {
  assert.equal(v.reviewLook({ label: 'cat', score: 0.5024, model: 'm1' }, 0.8).tag, 'cat 0.502');
  assert.equal(v.reviewLook({ label: 'cat', score: 0.4976, model: 'm1' }, 0.8).tag, 'cat 0.498');
  const panel = v.predictionsPanel({ picker: document.createElement('div'), onSelect: () => {}, onAccept: () => {}, onReject: () => {} });
  const tabs = [...panel.element.querySelectorAll('[role="tab"]')];
  assert.deepEqual(tabs.map((tab) => tab.id), ['annot-tabbtn-classes', 'annot-tabbtn-shapes', 'annot-tabbtn-info'], 'the tabs of the annotate screen');
  const picker = panel.element.querySelector('.review-picker');
  const list = panel.element.querySelector('.review-list');
  assert.equal(picker.closest('[role="tabpanel"]') === list.closest('[role="tabpanel"]'), false, 'the class picker is not after a list of a hundred rows');
  panel.render([{ label: 'cat', score: 0.9, model: 'm1' }, { label: 'dog', score: 0.4, model: 'm1' }], ['cat', 'dog'], 0.8, null);
  assert.equal(tabs[1].getAttribute('aria-selected'), 'true', 'the suggestions show first');
  assert.match(tabs[1].textContent, /2$/, 'with their count');
  panel.setChanging(true);
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true', 'Change class opens the Classes tab');
  assert.equal(picker.closest('[role="tabpanel"]').hidden, false);
  assert.ok(picker.classList.contains('is-changing'));
});

test('#1807: the panel says "Loading" while the labels of an image are read, and not "no labels"', () => {
  const panel = v.predictionsPanel({ picker: document.createElement('div'), onSelect: () => {}, onAccept: () => {}, onReject: () => {} });
  panel.clear();
  assert.equal(panel.element.querySelector('.review-loading').hidden, false);
  assert.equal(panel.element.querySelector('.review-empty').hidden, true);
  panel.render([{ label: 'cat', score: 0.9, model: 'm1' }], ['cat'], 0.8, null);
  assert.equal(panel.element.querySelector('.review-loading').hidden, true);
});

test('#3174: a batch button pressed says it is working and both stay off until the counts are set again', () => {
  setMessages({ 'review.accept_all': 'Accept all above {score} ({n})', 'review.reject_below': 'Reject under {score} ({n})', 'common.working': 'Working…', 'review.threshold': 'Threshold', 'review.class': 'Class', 'review.class_all': 'All classes' }, 'en');
  const bar = v.reviewBar({ projectId: 1, models: [], classes: ['cat'], threshold: 0.6, onModel: () => {}, onClass: () => {}, onThreshold: () => {}, onAcceptAll: () => {} });
  bar.setCounts(5, 7);
  const [all, below] = [bar.strip.querySelector('.review-all'), bar.strip.querySelector('.review-below')];
  bar.setBusy('accept');
  assert.equal(all.textContent, 'Working…');
  assert.equal(all.getAttribute('aria-busy'), 'true');
  assert.equal(below.textContent, 'Reject under 0.60 (7)');
  assert.deepEqual([all.disabled, below.disabled], [true, true]);
  bar.setCounts(5, 7);
  assert.equal(all.textContent, 'Accept all above 0.60 (5)');
  assert.equal(all.hasAttribute('aria-busy'), false);
  assert.deepEqual([all.disabled, below.disabled], [false, false]);
});

test('#1807: the bar has "Reject under" with its count, the hide choice and the note that the threshold is the model\'s', () => {
  setMessages({
    'review.above_one': '{n} above', 'review.above_other': '{n} above', 'review.accept_all': 'Accept all above {score} ({n})', 'review.reject_below': 'Reject under {score} ({n})',
    'review.hide_low': 'Hide', 'review.threshold_suggested': 'suggested by the model', 'review.threshold': 'Threshold', 'review.class': 'Class', 'review.class_all': 'All classes', 'review.origin_version': 'version {version}',
  }, 'en');
  const seen = [];
  const bar = v.reviewBar({ projectId: 1, models: [], classes: ['cat'], threshold: 0.6, hideLow: true, onModel: () => {}, onClass: () => {}, onThreshold: () => {}, onAcceptAll: () => {}, onRejectBelow: () => seen.push('reject'), onHideLow: (on) => seen.push(on) });
  bar.setCounts(5, 7);
  const below = bar.strip.querySelector('.review-below');
  assert.equal(below.textContent, 'Reject under 0.60 (7)');
  below.click();
  bar.setCounts(5, 0);
  assert.equal(below.disabled, true, 'nothing under the threshold: nothing to reject');
  const hide = bar.strip.querySelector('#review-hide-low');
  assert.equal(hide.checked, true);
  hide.checked = false;
  hide.dispatchEvent(new window.Event('change'));
  assert.deepEqual(seen, ['reject', false]);
  const note = bar.element.querySelector('.review-suggested');
  assert.equal(note.hidden, true);
  bar.setSuggested(true);
  assert.equal(note.hidden, false);
  bar.setSuggested(false);
  assert.equal(note.hidden, false, 'the note keeps its room, so the bar does not wrap again while the slider moves');
  assert.equal(note.style.visibility, 'hidden');
});

test('#1674: each suggestion says where it comes from (model, network, dataset version), and so does the model filter', () => {
  const origins = { m1: { number: 1, arch: 'yolo26n', version: 2 }, m2: { number: 2, arch: '', version: null } };
  assert.equal(v.originText(origins, 'm1'), 'm1 · yolo26n · version 2');
  assert.equal(v.originText(origins, 'm2'), 'm2', 'a card without a version says only the name');
  assert.equal(v.originText(origins, 'm9'), 'm9', 'a deleted model keeps its name');
  assert.equal(v.originText(origins, null), '');
  const panel = v.predictionsPanel({ picker: document.createElement('div'), onSelect: () => {}, onAccept: () => {}, onReject: () => {} });
  panel.render([{ label: 'cat', score: 0.9, model: 'm1' }, { label: 'dog' }, { label: 'cat', score: 0.7, model: 'm2' }], ['cat', 'dog'], 0.5, null, {}, origins);
  const rows = panel.element.querySelectorAll('.review-row');
  assert.equal(panel.element.querySelector('.review-source').hidden, true, 'two models: each row says its own');
  assert.equal(rows[2].querySelector('.review-row-origin').textContent, 'm2');
  assert.equal(rows[0].querySelector('.review-row-origin').textContent, 'm1 · yolo26n · version 2');
  assert.deepEqual([...rows[0].querySelectorAll('.review-origin-part')].map((p) => p.textContent), ['m1', 'yolo26n', 'version 2'], 'it wraps between parts, never inside "version 2"');
  assert.equal(rows[1].querySelector('.review-row-origin'), null, 'a label of a person has no origin');
  const bar = v.reviewBar({ projectId: 1, models: ['m1'], origins, classes: ['cat'], threshold: 0.5, onModel: () => {}, onClass: () => {}, onThreshold: () => {}, onAcceptAll: () => {} });
  assert.deepEqual([...bar.element.querySelectorAll('select option')].map((o) => [o.value, o.textContent]).slice(1), [['m1', 'm1 · yolo26n · version 2']]);
});

test('#3961: the decision bar has no Segment by click of its own: the tool column has it (S), one control per action', () => {
  const bar = v.decisionBar({ onReject: () => {}, onChange: () => {}, onAccept: () => {} });
  assert.deepEqual([...bar.element.querySelectorAll('button')].map((b) => b.className), ['btn primary review-accept', 'btn review-change', 'btn review-reject']);
});

test('#2489, #1669: the warning stays with the filters, the batch buttons stay together in the strip over the image; a new queue replaces the models of the filter', () => {
  const origins = { m1: { arch: 'yolo26n', version: 1 }, m2: { arch: 'yolo26s', version: 2 } };
  const bar = v.reviewBar({ projectId: 1, models: ['m1', 'm2'], origins, classes: ['cat'], threshold: 0.5, onModel: () => {}, onClass: () => {}, onThreshold: () => {}, onAcceptAll: () => {} });
  const warning = bar.element.querySelector('.review-warning');
  assert.equal(warning.hidden, true);
  bar.setWarning('Low result');
  assert.equal(warning.hidden, false);
  assert.equal(warning.textContent, 'Low result');
  const actions = bar.strip.querySelector('.review-actions');
  assert.deepEqual([...actions.children].map((b) => b.className.split(' ').pop()), ['review-scope', 'review-below', 'review-all']);
  assert.equal(actions, bar.strip.lastElementChild, 'the batch buttons end the strip');
  assert.equal(bar.element.querySelector('.review-actions'), null);
  bar.setImage(2);
  assert.equal(bar.strip.dataset.state, 'review');
  bar.setImage(1, { label: 'petunia', score: 0.28 });
  assert.equal(bar.strip.querySelector('.review-waiting').textContent, 'review.suggested_class review.level_dont_know · 0.28', '#3421, #4071: a classification names the class suggested, its level and its score');
  bar.setImage(1, null, 1);
  assert.match(bar.strip.querySelector('.review-waiting').textContent, /^review\.hidden_low/, '#3696: the one waiting is hidden, so the image says so instead of naming it');
  bar.setImage(2, null, 1);
  assert.match(bar.strip.querySelector('.review-waiting').textContent, /^annotator\.state_review/, 'one of two is shown: the count');
  bar.setImage(0);
  assert.equal(bar.strip.dataset.state, 'done');
  bar.setWarning('');
  assert.equal(warning.hidden, true);
  const select = bar.element.querySelector('select');
  select.value = 'm2';
  assert.equal(bar.setModels(['m2', 'm3'], { ...origins, m3: { arch: 'rtdetr', version: 3 } }), 'm2', 'the model chosen stays when the new queue has it');
  assert.deepEqual([...select.options].map((o) => o.value), ['', 'm2', 'm3']);
  assert.equal(select.options[2].textContent, 'm3 · rtdetr · version 3');
  assert.equal(bar.setModels(['m3'], origins), '', 'a model gone from the queue is no longer chosen');
  assert.equal(select.value, '');
  assert.equal(select.hidden, true, 'one model: no choice to offer');
  bar.setModels(['m2', 'm3'], origins);
  assert.equal(select.hidden, false);
});

test('the second tab of a classification review is named after its suggestions, not shapes; the origin has its tooltip', () => {
  setMessages({ 'annotator.tab_classes': 'Classes', 'annotator.tab_shapes': 'Shapes', 'annotator.tab_info': 'Info', 'review.predictions': 'Suggestions', 'review.origin_version': 'version {version}' }, 'en');
  const tabNames = (panel) => [...panel.element.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent.replace(/\d+$/, '').trim());
  const shapes = v.predictionsPanel({ picker: document.createElement('div'), onSelect: () => {}, onAccept: () => {}, onReject: () => {} });
  assert.deepEqual(tabNames(shapes), ['Classes', 'Shapes', 'Info']);
  const classes = v.predictionsPanel({ picker: document.createElement('div'), onSelect: () => {}, onAccept: () => {}, onReject: () => {}, classification: true });
  assert.deepEqual(tabNames(classes), ['Classes', 'Suggestions', 'Info']);
  classes.render([{ label: 'cat', score: 0.9, model: 'm1' }], ['cat'], 0.5, null, {}, { m1: { number: 1, arch: 'mobilenet', version: 1 } });
  assert.equal(classes.element.querySelector('.review-source span').title, 'm1 · mobilenet · version 1');
  const countOf = (panel) => panel.element.querySelector('[role="tab"][id$="shapes"] .tab-count, [role="tab"]:nth-child(2)').textContent.replace(/\D+/g, '');
  classes.render([{ label: 'cat' }], ['cat'], 0.5, null, {});
  assert.equal(countOf(classes), '', '#3575: a class already confirmed is not a suggestion waiting: no count on the tab');
  shapes.render([{ label: 'cat' }], ['cat'], 0.5, null, {});
  assert.equal(countOf(shapes), '1', 'a detection review counts the shapes');
});

test('one model: its origin is said once over the list, not on every row; a click on ✓ or ✕ leaves the focus on the next suggestion that waits', () => {
  setMessages({ 'review.origin_all': 'Suggestions from', 'review.origin_version': 'version {version}', 'review.accepted': 'accepted', 'review.accept': 'Accept', 'review.reject': 'Reject' }, 'en');
  const origins = { m1: { arch: 'YOLO26 n', version: 1 } };
  assert.equal(v.sharedModel([{ label: 'a', score: 0.9, model: 'm1' }, { label: 'b' }, { label: 'c', score: 0.4, model: 'm1' }]), 'm1');
  assert.equal(v.sharedModel([{ label: 'a', score: 0.9, model: 'm1' }, { label: 'c', score: 0.4, model: 'm2' }]), null);
  assert.equal(v.sharedModel([{ label: 'a', score: 0.9 }]), null, 'a suggestion without a model: nothing to say once');
  assert.equal(v.sharedModel([{ label: 'b' }]), null);
  let labels = [{ label: 'cat', score: 0.9, model: 'm1' }, { label: 'dog', score: 0.8, model: 'm1' }, { label: 'cat', score: 0.7, model: 'm1' }];
  const seen = [];
  const panel = v.predictionsPanel({ picker: document.createElement('div'), onSelect: () => {}, onAccept: (i) => { seen.push(['accept', i]); labels = labels.map((lb, j) => (j === i ? { label: lb.label } : lb)); panel.render(labels, ['cat', 'dog'], 0.5, null, {}, origins); }, onReject: (i) => { seen.push(['reject', i]); labels = labels.filter((_, j) => j !== i); panel.render(labels, ['cat', 'dog'], 0.5, null, {}, origins); } });
  document.body.append(panel.element);
  panel.render(labels, ['cat', 'dog'], 0.5, null, {}, origins);
  const source = panel.element.querySelector('.review-source');
  assert.equal(source.hidden, false);
  assert.equal(source.textContent, 'Suggestions from m1 · YOLO26 n · version 1');
  assert.equal(panel.element.querySelectorAll('.review-row-origin').length, 0, 'not repeated on each row');
  const accepts = () => [...panel.element.querySelectorAll('.review-row-accept')];
  accepts()[1].focus();
  accepts()[1].click();
  assert.deepEqual(seen, [['accept', 1]]);
  assert.equal(document.activeElement, accepts()[1], 'the ✓ of the row after it (now the second one that waits)');
  assert.equal(document.activeElement.closest('li').dataset.place, '2');
  document.activeElement.closest('li').querySelector('.review-row-act button').click();   // ✕ of the last row
  assert.deepEqual(seen.at(-1), ['reject', 2]);
  assert.equal(document.activeElement.closest('li').dataset.place, '0', 'nothing waits after it: the first that waits');
  panel.element.remove();
});

test('#3467: the batch buttons of the strip wrap inside it when it is narrow, never past its edge', () => {
  const css = readFileSync(new URL('../../../../src/activelabel/web/static/css/review.css', import.meta.url), 'utf8');
  const rule = css.match(/\.review-actions \{([^}]*)\}/)[1];
  assert.match(rule, /flex-wrap: wrap/);
  assert.match(rule, /max-width: 100%/);
});

test('the minimum confidence field keeps its 4.5rem: its rule outweighs the 100% width of every number field', () => {
  const css = readFileSync(new URL('../../../../src/activelabel/web/static/css/review.css', import.meta.url), 'utf8');
  assert.match(css.match(/^\.review-threshold \.review-value \{([^}]*)\}/m)[1], /inline-size: 4\.5rem/, 'two classes beat input[type="number"] of components.css');
  assert.doesNotMatch(css, /^\.review-value \{/m);
});

test('#4071: a suggestion shows its level in words beside its score, never in percent, with the tooltip of the score', () => {
  setMessages({ 'review.level_likely': 'Likely', 'review.level_uncertain': 'Uncertain', 'review.level_dont_know': "Don't know", 'review.score_tip': 'The model score, not a probability' }, 'en');
  assert.deepEqual([0.95, 0.7, 0.69, 0.4, 0.39, 0, null].map((s) => v.levelOf(s)), ['likely', 'likely', 'uncertain', 'uncertain', 'dont_know', 'dont_know', 'dont_know']);
  const chip = v.levelChip(0.82);
  assert.equal(chip.textContent, 'Likely · 0.82');
  assert.equal(chip.className, 'review-level is-likely');
  assert.equal(chip.title, 'The model score, not a probability');
  assert.doesNotMatch(chip.textContent, /%/);
  assert.equal(v.levelChip(0.5).querySelector('.review-level-word').textContent, 'Uncertain');
  assert.equal(v.levelText(0.299), "Don't know · 0.299", 'the third decimal stays when it tells two apart');
  const panel = v.predictionsPanel({ picker: document.createElement('div'), onSelect: () => {}, onAccept: () => {}, onReject: () => {} });
  panel.render([{ label: 'tulip', score: 0.82, model: 'm1' }], ['tulip'], 0.5, null);
  assert.equal(panel.element.querySelector('.review-row .review-level').textContent, 'Likely · 0.82', 'the Suggestions tab has the level beside the number');
});


test('#4174: in the batch queue the answer is only Confirm, the strip counts the labels to check and the filters of the suggestions hide', () => {
  setMessages({
    'review.accept': 'Accept', 'review.change': 'Pick another class', 'review.reject': 'Reject', 'review.accept_hint': 'Accept (Enter or A)', 'review.confirm_label': 'Confirm',
    'review.confirm_label_hint': 'Confirm (Enter or A)', 'review.batch_tag': 'accepted in a batch', 'review.batch_waiting_one': '{n} to check', 'review.batch_waiting_other': '{n} to check', 'review.batch_clear': 'All checked',
  }, 'en');
  const bar = v.decisionBar({ onReject: () => {}, onChange: () => {}, onAccept: () => {} });
  bar.setConfirm(true);
  const shown = () => [...bar.element.querySelectorAll('button')].filter((x) => !x.hidden).map((x) => [x.textContent, x.title]);
  assert.deepEqual(shown(), [['Confirm', 'Confirm (Enter or A)']]);
  bar.setConfirm(false);
  assert.deepEqual(shown().map(([text]) => text), ['Accept', 'Pick another class', 'Reject']);
  const review = v.reviewBar({ projectId: 1, models: [], classes: ['cat'], threshold: 0.8, onModel: () => {}, onClass: () => {}, onThreshold: () => {}, onAcceptAll: () => {} });
  review.setBatch(2);
  assert.equal(review.element.hidden, true);
  assert.equal(review.strip.querySelector('.review-actions').hidden, true);
  assert.equal(review.strip.querySelector('.review-waiting').textContent, '2 to check');
  review.setBatch(0);
  assert.equal(review.strip.dataset.state, 'done');
  assert.equal(review.strip.querySelector('.review-waiting').textContent, 'All checked');
  review.setBatch(null);
  assert.equal(review.element.hidden, false);
  assert.equal(review.strip.querySelector('.review-actions').hidden, false);
  assert.deepEqual(v.reviewLook({ label: 'cat', bbox: [0, 0, 1, 1], source: 'accepted_batch' }, 0.8), { tag: 'cat · accepted in a batch', dim: false });
});

test('#4158: the minimum confidence says what it does in its tooltip, as in Continuous Learning', () => {
  setMessages({ 'review.threshold': 'Minimum confidence', 'review.threshold_help': 'Suggestions under this value are dimmed' }, 'en');
  const bar = v.reviewBar({ projectId: 1, models: ['m1'], classes: ['cat'], threshold: 0.8, onModel: () => {}, onClass: () => {}, onThreshold: () => {}, onAcceptAll: () => {} });
  assert.equal(bar.element.querySelector('.review-threshold').title, 'Suggestions under this value are dimmed');
});

test('#4085: on the review of a detection project the shapes tab is named Boxes, as on the annotate screen', () => {
  setMessages({ 'annotator.tab_boxes': 'Boxes', 'annotator.tab_shapes': 'Shapes' }, 'en');
  const tabOf = (/** @type {object} */ extra) => v.predictionsPanel({ picker: document.createElement('div'), onSelect: () => {}, onAccept: () => {}, onReject: () => {}, ...extra }).element.querySelector('#annot-tabbtn-shapes, [role=tab]:nth-child(2)').textContent;
  assert.match(tabOf({ boxes: true }), /^Boxes/);
  assert.match(tabOf({}), /^Shapes/);
});

test('#4499: the row of a suggestion in a track says its track, as the name on the image does', () => {
  setMessages({ 'tracks.mark': 'ID {track}' }, 'en');
  const panel = v.predictionsPanel({ picker: document.createElement('div'), onSelect: () => {}, onAccept: () => {}, onReject: () => {} });
  panel.render([{ label: 'car', score: 0.9, model: 'm1', track: 3 }, { label: 'dog', score: 0.9, model: 'm1' }], ['car', 'dog'], 0.5, null);
  const names = [...panel.element.querySelectorAll('.review-row-name')];
  assert.equal(names[0].textContent, 'car · ID 3');
  assert.equal(names[1].textContent, 'dog', 'a suggestion without a track says only its class');
});
