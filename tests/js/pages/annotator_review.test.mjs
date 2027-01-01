import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { settle } from '../helpers/wait.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/5/annotate?mode=review' });
class FakeImage { addEventListener() {} }
for (const [name, value] of Object.entries({
  window, document: window.document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement, KeyboardEvent: window.KeyboardEvent,
  history: window.history, location: window.location, localStorage: window.localStorage, Image: FakeImage,
})) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../src/activelabel/web/static/js/shell/i18n.js');
const { initReview, loadReview } = await import('../../../src/activelabel/web/static/js/pages/annotator_review.js');

setMessages({
  'review.done_one': '{n} reviewed', 'review.done_other': '{n} reviewed', 'review.above_one': '{n} above', 'review.above_other': '{n} above', 'review.empty': 'Nothing waits.', 'review.end_train': 'Train again', 'review.end_more': 'Pre-annotate more images', 'review.end_back': 'Back', 'review.end_annotate_one': 'Annotate the image', 'review.end_annotate_other': 'Annotate the {n} images',
  'review.only_types': 'Classification, detection, polygon and keypoints only.', 'review.only_regression': 'Review the suggested values in Images.', 'review.end': 'Nothing more to review in this queue.', 'review.accepted': 'accepted',
  'review.accept_all': 'Accept all above {score} ({n})', 'annotator.save_saved': 'Saved', 'annotator.open_images': 'Open Images', 'review.confirm_title': 'Accept?', 'review.confirm_cvat': 'Nothing is sent to CVAT.', 'review.batch_note': 'Not trained on until checked.', 'review.batch_note_teaches': 'Trained on.', 'review.confirm_text_one': '{n} at {score} in {images}', 'review.confirm_text_other': '{n} at {score} in {images}', 'review.n_images_one': '{n} image', 'review.n_images_other': '{n} images', 'review.reject_text_one': 'Remove {n} under {score} in {images}', 'review.reject_text_other': 'Remove {n} under {score} in {images}', 'review.batch_rejected_one': '{n} rejected in {images}', 'review.batch_rejected_other': '{n} rejected in {images}', 'review.batch_accepted_one': '{n} accepted in {images}', 'review.batch_accepted_other': '{n} accepted in {images}', 'review.reject_title': 'Reject?', 'review.reject_confirm': 'Reject', 'review.reject_below': 'Reject under {score} ({n})', 'review.hide_low': 'Hide', 'annotator.state_review_one': '{n} suggestion to review', 'annotator.state_review_other': '{n} suggestions to review', 'review.image_clear': 'Nothing left',
  'picker.count': '{n} img', 'review.scope_image': 'This image:', 'review.todo_left_one': 'Images still to annotate: {n}.', 'review.todo_left_other': 'Images still to annotate: {n}.', 'review.show_todo': 'Show Not annotated', 'review.done_accepted': 'Accepted: {name}.', 'review.done_accepted_n_one': '{n} suggestion accepted.', 'review.done_accepted_n_other': '{n} suggestions accepted.', 'review.done_corrected': 'Corrected to {name}.', 'review.done_rejected_one': 'Rejected the suggestion.', 'review.done_rejected_other': 'Rejected {n} suggestions.', 'review.dont_know_keys': 'Press 1 to 9.', 'annotator.undo': 'Undo', 'review.filter_batch': 'Accepted in a batch', 'review.done_confirmed_one': 'Label confirmed.', 'review.done_confirmed_other': '{n} labels confirmed.', 'review.confirm_label': 'Confirm', 'review.scope_queue': 'Whole queue:', 'annotator.filter_todo': 'Not annotated', 'annotator.filter_done': 'Annotated', 'annotator.filter_empty': 'No objects', 'annotator.filter_issues': 'Problems', 'annotator.chip_review': 'Review', 'review.confirm': 'Accept', 'common.cancel': 'Cancel', 'review.end_cleared_one': '{n} back in Not annotated', 'review.end_cleared_other': '{n} back in Not annotated', 'review.loaded': 'Queue: {n} of {total} images loaded',
}, 'en');
const proto = window.HTMLDialogElement.prototype;
if (!proto.showModal) proto.showModal = function showModal() { this.setAttribute('open', ''); };
if (!proto.close) proto.close = function close(value) { this.returnValue = value ?? ''; this.removeAttribute('open'); this.dispatchEvent(new window.Event('close')); };
const BOX = [0.1, 0.1, 0.3, 0.3];
const guess = (label, score) => ({ label, bbox: BOX, score, model: 'm1' });

/** A stand-in server: the project, the review queue, the labels of each image (PUT checks the revision) and the batch accept. */
function serve(task = 'detection', start = null, { linked = false, teaches = false } = {}) {
  const calls = [];
  const gate = {};   // gate[id] = a promise the GET of the labels of that image waits for
  const labels = start ?? { a: { labels: [guess('cat', 0.9)], revision: 'r0' }, b: { labels: [guess('dog', 0.4)], revision: 'r0' } };
  const waiting = () => Object.entries(labels).filter(([, d]) => d.labels.some((l) => l.model));
  const queue = () => waiting().map(([id, d]) => ({ id, name: `${id}.png`, width: 40, height: 30, pending: d.labels.filter((l) => l.model).length, ...(d.video ? { video: d.video, frame: d.frame, time: 0 } : {}) }));
  const scores = () => {   // the summary of GET /review: [model, class, hundredth, count]
    const counts = new Map();
    for (const [, d] of waiting()) for (const l of d.labels) if (l.model && l.score != null) {
      const key = JSON.stringify([l.model, l.label, Math.floor(Math.round(l.score * 1e8) / 1e6)]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts].map(([key, n]) => [...JSON.parse(key), n]);
  };
  globalThis.fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push(`${method} ${url}`);
    let body = {};
    if (url.startsWith('/api/projects/5/preannotations/accept') || url.startsWith('/api/projects/5/preannotations/reject')) {
      const sent = JSON.parse(options.body);
      calls.push(`BODY ${JSON.stringify(sent)}`);
      const reject = url.endsWith('/reject');
      const hit = (l) => l.model && (reject ? l.score < sent.max_score : l.score >= sent.min_score);
      const taken = Object.values(labels).filter((d) => d.labels.some(hit));
      const count = taken.reduce((n, d) => n + d.labels.filter(hit).length, 0);
      if (!sent.dry_run) for (const d of taken) d.labels = reject ? d.labels.filter((l) => !hit(l)) : d.labels.map((l) => (hit(l) ? { label: l.label, bbox: l.bbox } : l)), d.revision += '+';
      body = { images: taken.length, labels: count, skipped: [], backup: sent.dry_run ? '' : 'x' };
    } else if (url.startsWith('/api/projects/5/review')) {
      const q = new URLSearchParams(url.split('?')[1] ?? '');
      const unchecked = Object.entries(labels).filter(([, d]) => d.labels.some((l) => l.source === 'accepted_batch'))
        .map(([id, d]) => ({ id, name: `${id}.png`, width: 40, height: 30, pending: d.labels.filter((l) => l.source === 'accepted_batch').length }));
      const all = q.get('batch') === 'true' ? unchecked : queue();   // #4174: the queue of the labels accepted in a batch
      const order = Object.keys(labels);   // the cursor is the last image read: those answered since skip none (#4371)
      const offset = q.has('after') ? all.filter((i) => order.indexOf(i.id) <= order.indexOf(q.get('after'))).length : Number(q.get('offset') ?? 0);
      const page = all.slice(offset, offset + Number(q.get('limit') ?? 500));
      body = { items: page, total: all.length, offset, next: page.at(-1)?.id ?? '', scores: scores(), models: ['m1'], classes: ['cat', 'dog'], task, batch: unchecked.length };
    }
    else if (url.startsWith('/api/projects/5/images?') && url.includes('facets=true')) {   // the counts of the queue: images per state and per class
      calls.push(`FACETS ${url}`);
      body = { total: 9, items: [], facets: { annotated: { yes: 5, no: 2, pre: 2 }, classes: { cat: 4, dog: 1 }, objects: { 0: 1 }, issue: { any: 3 } } };
    }
    else if (url === '/api/projects/5/sam/prepare') body = { ready: Object.fromEntries(JSON.parse(options.body).images.map((id) => [id, true])), job: null };
    else if (url === '/api/projects/5/sam/decode') { calls.push(`BODY ${options.body}`); body = { candidates: [{ mask: { size: [3, 4], counts: [0, 12] }, score: 0.9, area: 0.5 }], best: 0 }; }
    else if (url === '/api/projects/5/sam/outline') body = { objects: [{ polygons: [[[0.2, 0.2], [0.6, 0.2], [0.4, 0.6]]] }] };
    else if (url === '/api/projects/5/tasks?remote_state=false') body = { tasks: [] };
    else if (url === '/api/projects/5') body = { id: 5, name: 'Pets', task, classes: ['cat', 'dog'], batch_teaches: teaches };
    else if (url === '/api/projects/5/sync/cvat/unsent') body = { linked, count: 0 };
    else if (url.split('?')[0].endsWith('/labels')) {
      const id = url.split('/')[5];
      if (method === 'PUT') {
        const sent = JSON.parse(options.body);
        if (sent.revision !== labels[id].revision) return { ok: false, status: 409, text: async () => JSON.stringify({ code: 'labels_changed', detail: 'changed' }) };
        labels[id] = { labels: sent.labels, revision: `${labels[id].revision}+` };
      }
      if (method === 'GET' && gate[id]) await gate[id];
      body = labels[id];
    }
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return { calls, labels, gate };
}

const press = (code, extra = {}) => document.dispatchEvent(new window.KeyboardEvent('keydown', { code, key: code, bubbles: true, cancelable: true, ...extra }));
const mount = ({ hideLow = false } = {}) => {   // the weak suggestions start hidden for a project that never chose (#3339); most tests want them in view
  if (!hideLow) localStorage.setItem('al-review-hide-low:5', 'off');
  history.replaceState(null, '', '/projects/5/annotate?mode=review');
  document.body.innerHTML = '<nav id="crumbs"></nav><div id="side-project"></div><div id="annotator-root" data-project-id="5"></div><div id="toasts"></div>';   // the breadcrumb and the sidebar of the shell (#1669)
  return document.getElementById('annotator-root');
};

/** The place of the image (said once, in the floating bar, #2081) and the progress of the top bar. */
const place = (root) => `${root.querySelector('.annot-pos-input').value}${root.querySelector('.annot-pos-total').textContent} ${root.querySelector('.annot-progress').textContent}`;   // the position field (#1662)

test('#1669, #4073: laid out as in Continuous Learning: the filters on the line of the chips, the strip over the image with the answers beside the suggestion and the batch buttons', async () => {
  serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  const line = root.querySelector('.annot-top .annot-chipline');
  assert.ok(line.querySelector('.annot-chips') && line.querySelector('.review-bar .review-slider'));
  const strip = root.querySelector('.annot-stage > .annot-state.review-strip');
  assert.equal(strip.nextElementSibling.className, 'annot-work', 'the strip sits right over the image');
  assert.ok(strip.querySelector('.review-actions .review-all') && strip.querySelector('#review-hide-low'));
  assert.equal(strip.dataset.state, 'review');
  assert.equal(strip.querySelector('.review-waiting').textContent, '1 suggestion to review');
  assert.equal(strip.querySelector('.review-waiting').nextElementSibling, strip.querySelector('.review-decide'), 'the answers follow what waits on the image');
  assert.equal(root.querySelector('.annot-toolbar .review-decide'), null, 'no answer left under the image');
  assert.equal(root.querySelector(':scope > .review-bar'), null, 'no separate band under the header');
  screen.keys.destroy();
});

test('#4296: the review shows the frame ruler of a frame of a video, and . and , open the next and the previous frame', async () => {
  serve('detection', { a: { labels: [guess('cat', 0.9)], revision: 'r0', video: 'v1', frame: 8 }, b: { labels: [guess('dog', 0.4)], revision: 'r0', video: 'v1', frame: 2 } });
  const root = mount();
  const screen = await initReview();
  await settle();
  const ruler = root.querySelector('.annot-toolbar > .frame-ruler');
  assert.equal(ruler.hidden, false);
  assert.equal(ruler.querySelector('[data-current="true"]').dataset.from, '1', 'the frames come in the order of the frames');
  press('Comma', { key: ',' });
  await settle();
  assert.match(location.search, /image=b/);
  press('Period', { key: '.' });
  await settle();
  assert.match(location.search, /image=a/);
  screen.keys.destroy();
});

test('#3629, #4074: with no suggestion waiting the header, the chips and the strip stay, and the image area says so with the next steps', async () => {
  serve('classification', {});
  const root = mount();
  const screen = await initReview();
  await settle();
  assert.ok(screen, 'the screen is built, not replaced by a card');
  assert.equal(root.querySelector('.annot-message'), null);
  assert.ok(root.querySelector('.annot-top .annot-chips') && root.querySelector('.review-strip'), 'the chips and the strip stay');
  const end = root.querySelector('.annot-canvas .review-end');
  assert.equal(end.hidden, false, 'the empty state is inside the image area');
  assert.match(end.textContent, /^Nothing waits\./);
  assert.match(end.textContent, /Images still to annotate: 2\./, 'the count of Not annotated, from the facets');
  const links = [...end.querySelectorAll('.review-end-actions a:not([hidden])')];
  assert.deepEqual(links.map((a) => a.textContent), ['Train again', 'Pre-annotate more images', 'Back', 'Show Not annotated']);
  assert.deepEqual(links.filter((a) => a.classList.contains('primary')).map((a) => a.textContent), ['Show Not annotated'], 'one main action');
  assert.match(links[3].getAttribute('href') ?? '', /filter=todo/);
  assert.doesNotMatch(links[3].getAttribute('href') ?? '', /mode=review/);
  assert.equal(root.querySelector('.annot-meta').textContent, '', 'no image is named');
  screen.keys.destroy();
});

test('#1422: Enter accepts: model and score are cleared through PUT with the revision, the count falls and the next image opens', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  assert.match(place(root), /1\/ 2.*0 reviewed/);
  assert.equal(root.querySelectorAll('.shape-box.is-prediction').length, 1);
  press('Enter');
  await settle();
  assert.deepEqual(server.labels.a, { labels: [{ label: 'cat', bbox: BOX, score: null, model: null, source: 'confirmed' }], revision: 'r0+' });
  assert.ok(server.calls.includes('PUT /api/projects/5/images/a/labels'));
  assert.match(place(root), /1\/ 1.*1 reviewed/, 'the place counts the chip pressed, Not reviewed, as on the annotate screen (#3426)');
  assert.match(location.search, /image=b/);
  assert.equal(server.calls.filter((c) => c.includes('cvat') && !c.startsWith('GET ')).length, 0, 'nothing is sent to CVAT');
  screen.keys.destroy();
});

test('#1422, #4073: X rejects a prediction (it is removed), and at the end of the queue the screen says so', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  press('ArrowRight');
  await settle();
  press('KeyX');
  await settle();
  assert.deepEqual(server.labels.b.labels, []);
  assert.equal(root.querySelector('.review-end').hidden, false);
  assert.match(root.querySelector('.review-end').textContent, /Nothing more to review/);
  // #2770, #3088: with no label left the image is back in "Not annotated" but it counts as reviewed, and the end says so
  assert.match(place(root), /1 reviewed/);
  assert.match(root.querySelector('.review-end').textContent, /1 back in Not annotated/);
  // #3212: the header no longer names the last image, and the next step is offered by name
  assert.equal(root.querySelector('.annot-meta').textContent, '');
  const next = /** @type {HTMLAnchorElement} */ (root.querySelector('.review-end-actions a:last-child'));
  assert.equal(next.hidden, false);
  assert.equal(next.textContent, 'Annotate the image');
  assert.match(next.getAttribute('href') ?? '', /filter=todo/);
  assert.doesNotMatch(next.getAttribute('href') ?? '', /mode=review/);
  screen.keys.destroy();
});

test('#1422: Change class accepts the prediction with the class picked', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  root.querySelector('.review-strip .review-change').click();
  assert.equal(root.querySelector('.review-picker').closest('[role="tabpanel"]').hidden, false, 'Pick another class opens the Classes tab');
  root.querySelector('.picker-option[data-name="dog"]').click();
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'dog', bbox: BOX, score: null, model: null, source: 'corrected' }]);
  screen.keys.destroy();
});

test('#1669: a class picked in the Classes tab, without C, changes the class of the suggestion as in Continuous Learning', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  root.querySelector('#annot-tabbtn-classes').click();
  root.querySelector('.picker-option[data-name="dog"]').click();
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'dog', bbox: BOX, score: null, model: null, source: 'corrected' }]);
  localStorage.removeItem('al-annotator-tab');
  screen.keys.destroy();
});

test('#1422: the threshold moves the count, and "accept all above" asks the server for exactly that score', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  assert.match(root.querySelector('.review-all').textContent, /Accept all above 0\.80 \(1\)/);
  const slider = root.querySelector('.review-slider');
  slider.value = '0.3';
  slider.dispatchEvent(new window.Event('input'));
  assert.match(root.querySelector('.review-all').textContent, /\(2\)/);
  slider.value = '0.8';
  slider.dispatchEvent(new window.Event('input'));
  root.querySelector('.review-all').click();
  await settle();
  document.querySelector('dialog').close('ok');
  await settle();
  assert.ok(server.calls.includes('BODY {"min_score":0.8,"task":null,"job":null,"round":null,"images":null,"model":null,"classes":null}'));
  assert.match(place(root), /1\/ 1.*0 reviewed/);
  assert.deepEqual(server.labels.a.labels, [{ label: 'cat', bbox: BOX }]);
  screen.keys.destroy();
});

test('#4283: a typed cutoff between two steps is counted by the server and sent as written, at or above it', async () => {
  const server = serve('detection', { a: { labels: [guess('cat', 0.8859)], revision: 'r0' }, b: { labels: [guess('dog', 0.89)], revision: 'r0' } });
  const root = mount();
  const screen = await initReview();
  await settle();
  const slider = root.querySelector('.review-slider');
  slider.value = '0.88';
  slider.dispatchEvent(new window.Event('input'));
  assert.match(root.querySelector('.review-all').textContent, /Accept all above 0\.88 \(2\)/, 'a step counts both from the summary');
  const field = root.querySelector('.review-value');
  field.value = '0.88595';   // a fifth decimal is cut, never rounded up
  field.dispatchEvent(new window.Event('change'));
  await settle();
  assert.equal(field.value, '0.8859');
  assert.equal(slider.value, '0.88', 'the slider stands on the step at or below it');
  assert.match(root.querySelector('.review-all').textContent, /Accept all above 0\.8859 \(2\)/, 'counted by the server, with the same "at least"');
  assert.equal(localStorage.getItem('al-review-threshold:5:all'), '0.8859');
  const enter = () => field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  field.focus();
  field.value = '0.89';
  enter();
  await settle();
  assert.equal(document.activeElement, field, 'Enter keeps the focus in the field');
  assert.match(root.querySelector('.review-all').textContent, /Accept all above 0\.89 \(1\)/, 'Enter takes the score at once, without leaving the field');
  field.value = '0.8859';
  enter();
  await settle();
  assert.match(root.querySelector('.review-all').textContent, /Accept all above 0\.8859 \(2\)/);
  assert.match(root.querySelector('.review-below').textContent, /0\.8859/);
  root.querySelector('.review-all').click();
  await settle();
  assert.match(document.querySelector('dialog').textContent, /2 at 0\.8859 in 2 images/, 'the question names the number sent');
  document.querySelector('dialog').close('ok');
  await settle();
  assert.ok(server.calls.includes('BODY {"min_score":0.8859,"task":null,"job":null,"round":null,"images":null,"model":null,"classes":null}'));
  screen.keys.destroy();
  localStorage.clear();
});

test('#1423: a box picked on the canvas is nudged with the arrows (saved as a prediction), then Enter accepts it where it is', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  const box = root.querySelector('.shape-box');
  box.focus();
  assert.equal(root.querySelector('.review-row.is-selected .review-row-name').textContent, 'cat');
  assert.equal(root.querySelectorAll('.shape-handle').length, 8);
  press('ArrowRight', { shiftKey: true });
  screen.shapes.flush();
  await settle();
  const moved = server.labels.a.labels[0];
  assert.equal(moved.model, 'm1', 'a moved prediction still waits for review');
  assert.ok(Math.abs(moved.bbox[0] - (0.1 + 10 / 40)) < 1e-9);
  assert.match(location.search, /image=a/, 'the arrow moved the box, not the queue');
  press('Enter');
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ ...moved, score: null, model: null, source: 'confirmed' }]);
  screen.keys.destroy();
});

test('#3095: a suggestion reached with Tab (its box focused) is accepted with Enter pressed on it', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  const box = root.querySelector('.shape-box');
  box.focus();
  box.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'Enter', key: 'Enter', bubbles: true, cancelable: true }));
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'cat', bbox: BOX, score: null, model: null, source: 'confirmed' }]);
  screen.keys.destroy();
});

test('#1426: a predicted polygon is dashed, a vertex moved with the arrows is saved as a prediction, and Enter accepts it', async () => {
  const server = serve('segmentation');
  const ring = [[0.1, 0.1], [0.5, 0.1], [0.3, 0.5]];
  server.labels.a = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.4, 0.4], polygons: [ring], score: 0.9, model: 'm1' }], revision: 'r0' };
  const root = mount();
  const screen = await initReview();
  await settle();
  assert.equal(root.querySelectorAll('.shape-poly.is-prediction').length, 1);
  root.querySelector('.shape-poly').focus();
  root.querySelector('.shape-vertex[data-index="0"]').focus();
  press('ArrowRight', { shiftKey: true });
  screen.shapes.flush();
  await settle();
  const moved = server.labels.a.labels[0];
  assert.equal(moved.model, 'm1', 'a moved prediction still waits for review');
  assert.ok(Math.abs(moved.polygons[0][0][0] - (0.1 + 10 / 40)) < 1e-9);
  assert.match(location.search, /image=a/, 'the arrow moved the vertex, not the queue');
  press('Enter');
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ ...moved, score: null, model: null, source: 'confirmed' }]);
  screen.keys.destroy();
});

test('#1423: Esc lets the box go, and the arrows move through the queue again', async () => {
  serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  root.querySelector('.shape-box').focus();
  press('Escape');
  assert.equal(root.querySelectorAll('.shape-handle').length, 0);
  press('ArrowRight');
  await settle();
  assert.match(location.search, /image=b/);
  screen.keys.destroy();
});

test('#1422: other project types get a message, and the queue address carries the scope', async () => {
  serve('regression');
  const root = mount();
  assert.equal(await initReview(), null);
  assert.match(root.textContent, /Review the suggested values in Images/);   // regression is reviewed on the Images screen (#1811)
  assert.equal(root.querySelector('a').getAttribute('href'), '/projects/5?annotated=pre#images', 'the Images screen opens on the pre-annotated images');
  assert.equal(root.querySelector('a').textContent, 'Open Images');   // not "Back": the typed address has no page before it (#3187)
  serve();
  assert.equal(typeof (await loadReview(5, { task: 2, job: null })).items.length, 'number');
});

test('#1540: while the next image reads its labels the panel shows none of the image before, and the decision is off', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  let release = () => {};
  server.gate.b = new Promise((resolve) => { release = resolve; });
  press('Enter');
  await settle();
  assert.match(location.search, /image=b/);
  assert.equal(root.querySelectorAll('.review-panel .review-row').length, 0, 'no row of the image before');
  assert.equal(root.querySelector('.review-panel .is-accepted'), null);
  assert.equal(root.querySelector('.review-empty').hidden, true, 'not "no predictions" either');
  release();
  await settle();
  assert.equal(root.querySelectorAll('.review-panel .review-row').length, 1);
  screen.keys.destroy();
});

test('#1807: Enter with nothing selected accepts only the predictions above the threshold, then, with none above it, accepts the one left (#1921)', async () => {
  localStorage.setItem('al-review-threshold:5', '0.8');
  const server = serve('detection', { a: { labels: [guess('cat', 0.9), guess('dog', 0.3), guess('dog', 0.85)], revision: 'r0' } });
  const root = mount();
  const screen = await initReview();
  await settle();
  press('Enter');
  await settle();
  assert.deepEqual(server.labels.a.labels.map((l) => [l.label, l.model ?? null]), [['cat', null], ['dog', 'm1'], ['dog', null]]);
  assert.equal(root.querySelector('.review-end').hidden, true);
  press('Enter');
  await settle();
  assert.deepEqual(server.labels.a.labels.map((l) => [l.label, l.model ?? null]), [['cat', null], ['dog', null], ['dog', null]], 'an explicit accept works below the minimum');
  assert.equal(root.querySelector('.review-end').hidden, false);
  screen.keys.destroy();
});

test('#1807: the threshold of one project is not the threshold of another', async () => {
  localStorage.setItem('al-review-threshold', '0.3');   // the key every project shared before
  localStorage.setItem('al-review-threshold:4', '0.3');
  localStorage.setItem('al-review-threshold:5', '0.8');
  serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  assert.match(root.querySelector('.review-all').textContent, /above 0\.80 \(1\)/);
  screen.keys.destroy();
});

test('#1810: rejecting a prediction above the threshold lowers "accept all above", and Enter lowers it again', async () => {
  localStorage.setItem('al-review-threshold:5', '0.8');
  serve('detection', { a: { labels: [guess('cat', 0.9), guess('dog', 0.95), guess('dog', 0.2)], revision: 'r0' }, b: { labels: [guess('cat', 0.85)], revision: 'r0' } });
  const root = mount();
  const screen = await initReview();
  await settle();
  assert.match(root.querySelector('.review-all').textContent, /\(3\)/);
  root.querySelectorAll('.review-row-act')[0].querySelector('button').click();   // ✕ of the cat at 0.9
  await settle();
  assert.match(root.querySelector('.review-all').textContent, /\(2\)/);
  press('Enter');   // the dog at 0.95; the one at 0.2 stays
  await settle();
  assert.match(root.querySelector('.review-all').textContent, /\(1\)/);
  screen.keys.destroy();
});

test('a decision made with the mouse never leaves the focus on the page: on the ✓ of the next suggestion, on the Accept button, or on the image', async () => {
  localStorage.setItem('al-review-threshold:5', '0.1');
  serve('detection', { a: { labels: [guess('cat', 0.9), guess('dog', 0.95), guess('dog', 0.2)], revision: 'r0' }, b: { labels: [guess('cat', 0.85)], revision: 'r0' } });
  const root = mount();
  const screen = await initReview();
  await settle();
  const act = (i) => root.querySelectorAll('.review-row-act')[i];
  act(0).querySelectorAll('button')[1].focus();
  act(0).querySelectorAll('button')[1].click();   // ✓ of the cat at 0.9
  await settle();
  assert.equal(document.activeElement.closest('li')?.dataset.place, '1', 'the ✓ of the next suggestion that waits');
  const accept = root.querySelector('.review-decide .review-accept');
  accept.focus();
  accept.click();   // the two dogs left: the image is done and the next one opens
  await settle();
  assert.match(location.search, /image=b/);
  assert.match(document.title, / · Pets · /, 'the tab names the image and the project, as on the annotate screen');
  assert.notEqual(document.activeElement, document.body);
  assert.ok(root.contains(document.activeElement), 'the focus stays in the screen');
  screen.keys.destroy();
  localStorage.removeItem('al-review-threshold:5');
});

test('#1810, #4371: the queue comes a page at a time, says "N of M" while it reads, and holds every image at the end, also with one answered meanwhile', async () => {
  const start = {};
  for (let i = 0; i < 502; i += 1) start[`i${i}`] = { labels: [guess('cat', 0.9)], revision: 'r0' };
  const server = serve('detection', start);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const real = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (url.includes('/review?after=')) await held;
    return real(url, options);
  };
  const root = mount();
  const screen = await initReview();
  await settle();
  const loaded = root.querySelector('.review-loaded');
  assert.equal(loaded.hidden, false);
  assert.match(loaded.textContent, /500 of 502/);
  assert.match(root.querySelector('.review-all').textContent, /\(502\)/);   // counted over the whole queue
  assert.match(place(root), /1\/ 502/);
  root.querySelector('.review-decide .review-accept').click();   // i0 answered: it leaves the queue of the server
  await settle();
  release();
  await settle();
  assert.equal(loaded.hidden, true);
  assert.equal(root.querySelector('.annot-rows li[aria-posinset]').getAttribute('aria-setsize'), '501', 'the 501 not reviewed');
  assert.equal(new Set(screen.items.map((i) => i.id)).size, 502, 'no image skipped after the one answered');
  assert.deepEqual(server.calls.filter((c) => c.startsWith('GET /api/projects/5/review')), ['GET /api/projects/5/review?offset=0&limit=500&order=uncertain', 'GET /api/projects/5/review?after=i499&limit=500&order=uncertain'], 'read Uncertain first, the order a review opens in (#4075)');
  screen.keys.destroy();
});

test('an undo at the end of the queue takes the end message away, and the redo brings it back', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  press('ArrowRight');
  await settle();
  press('KeyX');
  await settle();
  const end = root.querySelector('.review-end');
  assert.equal(end.hidden, false);
  press('KeyZ', { ctrlKey: true });
  await settle();
  assert.equal(server.labels.b.labels.length, 1, 'undone');
  assert.equal(end.hidden, true, 'the suggestion is back: the queue is not done');
  press('KeyY', { ctrlKey: true });
  await settle();
  assert.equal(end.hidden, false);
  screen.keys.destroy();
});

test('#1807: Ctrl+Z undoes an acceptance and Ctrl+Y (as Ctrl+Shift+Z) does it again', async () => {
  const server = serve();
  mount();
  const screen = await initReview();
  await settle();
  press('Enter');
  await settle();
  assert.equal(server.labels.a.labels[0].model, null, 'accepted');
  press('KeyZ', { ctrlKey: true });
  await settle();
  assert.equal(server.labels.a.labels[0].model, 'm1', 'undone');
  press('KeyY', { ctrlKey: true });
  await settle();
  assert.equal(server.labels.a.labels[0].model, null, 'Ctrl+Y redid it');
  press('KeyZ', { ctrlKey: true });
  await settle();
  press('KeyZ', { ctrlKey: true, shiftKey: true });
  await settle();
  assert.equal(server.labels.a.labels[0].model, null, 'Ctrl+Shift+Z still redoes');
  const redo = screen.keys.list().filter((k) => k.description === screen.keys.list().find((r) => r.id === 'annotator.redo')?.description);
  assert.equal(redo.length, 1, 'the help lists redo once, with both keys');
  assert.match(redo[0].label, /Shift \+ Z, .*Y$/);
  screen.keys.destroy();
});

test('#1807: "Reject under" counts the predictions under the threshold, asks with images and suggestions, and removes only them', async () => {
  const server = serve('detection', { a: { labels: [guess('cat', 0.9), guess('dog', 0.2)], revision: 'r0' }, b: { labels: [guess('dog', 0.4)], revision: 'r0' } });
  const root = mount();
  const screen = await initReview();
  await settle();
  const button = root.querySelector('.review-below');
  assert.equal(button.textContent, 'Reject under 0.80 (2)');
  button.click();
  await settle();
  assert.ok(server.calls.includes('BODY {"max_score":0.8,"task":null,"job":null,"round":null,"images":null,"model":null,"classes":null,"dry_run":true}'), 'counted first, nothing written');
  const dialog = document.querySelector('dialog[open]');
  assert.match(dialog.textContent, /Remove 2 under 0\.80 in 2 images/);
  dialog.close('ok');
  await settle();
  assert.deepEqual(server.labels.a.labels, [guess('cat', 0.9)], 'the one above stays a prediction');
  assert.equal(server.labels.b.labels.length, 0);
  screen.keys.destroy();
});

test('#3194: the accept-all question says "Nothing is sent to CVAT" only in a project linked to CVAT', async () => {
  for (const linked of [false, true]) {
    const server = serve('detection', { a: { labels: [guess('cat', 0.9)], revision: 'r0' } }, { linked });
    const root = mount();
    const screen = await initReview();
    await settle();
    root.querySelector('.review-all').click();
    await settle();
    const dialog = document.querySelector('dialog[open]');
    assert.equal(/Nothing is sent to CVAT/.test(dialog.textContent), linked, `linked: ${linked}`);
    assert.equal(root.querySelector('.review-all').disabled, false, 'free again while the question is open');
    dialog.close('cancel');
    await settle();
    screen.keys.destroy();
    assert.ok(server);
  }
});

test('#4072: the accept-all question says the batch does not teach until checked, unless the project lets it', async () => {
  for (const teaches of [false, true]) {
    serve('detection', { a: { labels: [guess('cat', 0.9)], revision: 'r0' } }, { teaches });
    const root = mount();
    const screen = await initReview();
    await settle();
    root.querySelector('.review-all').click();
    await settle();
    const dialog = document.querySelector('dialog[open]');
    assert.match(dialog.textContent, teaches ? /in 1 image Trained on\./ : /in 1 image Not trained on until checked\./);
    dialog.close('cancel');
    await settle();
    screen.keys.destroy();
  }
});

test('#3144: rejecting the whole queue in one step says what was done, empties the name and tells how many went back to Not annotated', async () => {
  const server = serve('detection', { a: { labels: [guess('dog', 0.2)], revision: 'r0' }, b: { labels: [guess('dog', 0.4)], revision: 'r0' } });
  const root = mount();
  const screen = await initReview();
  await settle();
  assert.match(root.querySelector('.annot-meta').textContent, /\.png/);
  assert.match(root.querySelector('.review-below').textContent, /under 0\.40 \(1\)/, '#3202: the start never takes the whole queue');
  const slider = /** @type {HTMLInputElement} */ (root.querySelector('.review-slider'));
  slider.value = '0.8';
  slider.dispatchEvent(new window.Event('input'));
  root.querySelector('.review-below').click();
  await settle();
  document.querySelector('dialog[open]').close('ok');
  await settle();
  await settle();
  assert.deepEqual([server.labels.a.labels, server.labels.b.labels], [[], []]);
  assert.match(document.body.textContent, /2 rejected in 2 images/);
  assert.equal(root.querySelector('.annot-meta').textContent, '', 'no image is left: no name either');
  assert.equal(root.querySelector('.review-end').hidden, false);
  assert.match(root.querySelector('.review-end').textContent, /2 back in Not annotated/);
  screen.keys.destroy();
});

test('#1807: the accept-all question says how many images, and a no leaves everything as it was', async () => {
  const server = serve('detection', { a: { labels: [guess('cat', 0.9), guess('dog', 0.95)], revision: 'r0' }, b: { labels: [guess('dog', 0.4)], revision: 'r0' } });
  const root = mount();
  const screen = await initReview();
  await settle();
  root.querySelector('.review-all').click();
  await settle();
  const dialog = document.querySelector('dialog[open]');
  assert.match(dialog.textContent, /2 at 0\.80 in 1 image/);
  dialog.close('cancel');
  await settle();
  assert.equal(server.labels.a.labels[0].model, 'm1');
  assert.ok(!server.calls.some((c) => c.startsWith('BODY') && !c.includes('dry_run')));
  screen.keys.destroy();
});

test('#1807: the threshold starts from the confidence the model suggested until the person chooses one, then it is kept', async () => {
  localStorage.clear();
  serve();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const answer = await originalFetch(url, options);
    if (!url.startsWith('/api/projects/5/review?')) return answer;
    const body = JSON.parse(await answer.text());
    return { ok: true, status: 200, text: async () => JSON.stringify({ ...body, suggested: { m1: 0.61 } }) };
  };
  const root = mount();
  const screen = await initReview();
  await settle();
  assert.equal(root.querySelector('.review-value').value, '0.61');
  assert.equal(root.querySelector('.review-suggested').hidden, false, 'says where the number comes from');
  const slider = root.querySelector('.review-slider');
  slider.value = '0.7';
  slider.dispatchEvent(new window.Event('input'));
  assert.equal(root.querySelector('.review-suggested').style.visibility, 'hidden', 'the note goes but keeps its room (no reflow)');
  assert.equal(localStorage.getItem('al-review-threshold:5:all'), '0.7');
  screen.keys.destroy();
  const again = mount({ hideLow: true });
  const second = await initReview();
  await settle();
  assert.equal(again.querySelector('.review-value').value, '0.70', 'a chosen threshold wins over the suggestion');
  second.keys.destroy();
  localStorage.clear();
});

test('#4429: the typed score is kept per model: another model starts from its own suggestion and the first gets its score back', async () => {
  localStorage.clear();
  serve();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const answer = await originalFetch(url, options);
    if (!url.startsWith('/api/projects/5/review?')) return answer;
    const body = JSON.parse(await answer.text());
    return { ok: true, status: 200, text: async () => JSON.stringify({ ...body, models: ['m1', 'm2'], suggested: { m1: 0.61, m2: 0.42 } }) };
  };
  const root = mount();
  const screen = await initReview();
  await settle();
  const pick = (model) => {
    const select = root.querySelector('.review-select[aria-label="Model"]') ?? root.querySelector('.review-select');
    select.value = model;
    select.dispatchEvent(new window.Event('change'));
  };
  pick('m1');
  const slider = root.querySelector('.review-slider');
  slider.value = '0.8';
  slider.dispatchEvent(new window.Event('input'));
  assert.equal(localStorage.getItem('al-review-threshold:5:m:m1'), '0.8');
  pick('m2');
  assert.equal(root.querySelector('.review-value').value, '0.42', 'the other model starts from its own suggestion');
  pick('m1');
  assert.equal(root.querySelector('.review-value').value, '0.80', 'the first model gets what was typed back');
  screen.keys.destroy();
  localStorage.clear();
});

test('#1807, #3339: the predictions under the threshold start hidden, and the choice is kept for the project', async () => {
  localStorage.clear();
  serve();
  const root = mount({ hideLow: true });
  const screen = await initReview();
  await settle();
  assert.equal(root.classList.contains('hide-low'), true, 'hidden on the first visit');
  const box = root.querySelector('#review-hide-low');
  assert.equal(box.checked, true);
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.equal(root.classList.contains('hide-low'), false);
  assert.equal(localStorage.getItem('al-review-hide-low:5'), 'off');
  screen.keys.destroy();
  const again = mount({ hideLow: true });
  const second = await initReview();
  await settle();
  assert.equal(again.classList.contains('hide-low'), false, 'back on the screen they stay shown');
  second.keys.destroy();
  localStorage.clear();
});

test('#3717: with the only suggestion hidden under the threshold the decisions are off and Enter, A, X and C do nothing', async () => {
  localStorage.clear();
  localStorage.setItem('al-review-threshold:5', '0.8');
  const server = serve('detection', { a: { labels: [guess('cat', 0.3)], revision: 'r0' } });
  const root = mount({ hideLow: true });
  const screen = await initReview();
  await settle();
  const buttons = [...root.querySelectorAll('.review-decide button')];
  assert.ok(buttons.length && buttons.every((b) => b.getAttribute('aria-disabled') === 'true' && /hidden/.test(b.title)), 'off, with the reason in the hint');
  press('Enter');
  press('KeyA');
  press('KeyX');
  press('KeyC');
  await settle();
  assert.deepEqual(server.labels.a.labels, [guess('cat', 0.3)], 'the hidden suggestion was not decided');
  const box = root.querySelector('#review-hide-low');
  box.checked = false;
  box.dispatchEvent(new window.Event('change'));
  assert.ok(buttons.every((b) => !b.hasAttribute('aria-disabled') && !/hidden/.test(b.title)), 'shown again: the decisions are back');
  screen.keys.destroy();
  localStorage.clear();
});

/** One image with a suggestion in view (0.9) and one under the minimum (0.3), the weak ones hidden. */
async function mixed() {
  localStorage.clear();
  localStorage.setItem('al-review-threshold:5', '0.8');
  const server = serve('detection', { a: { labels: [guess('cat', 0.9), guess('dog', 0.3)], revision: 'r0' } });
  const root = mount({ hideLow: true });
  const screen = await initReview();
  await settle();
  return { server, root, screen };
}

test('#3749: on an image with one suggestion in view and one hidden, X and Reject take away only the one in view', async () => {
  for (const decide of [() => press('KeyX'), (root) => root.querySelector('.review-decide .review-reject').click()]) {
    const { server, root, screen } = await mixed();
    decide(root);
    await settle();
    assert.deepEqual(server.labels.a.labels, [guess('dog', 0.3)], 'the hidden one was kept for later');
    screen.keys.destroy();
  }
  localStorage.clear();
});

test('#3749: on an image with one suggestion in view and one hidden, a class picked in the Classes tab changes only the one in view', async () => {
  const { server, root, screen } = await mixed();
  root.querySelector('#annot-tabbtn-classes').click();
  root.querySelector('.picker-option[data-name="dog"]').click();
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'dog', bbox: BOX, score: null, model: null, source: 'corrected' }, guess('dog', 0.3)]);
  localStorage.removeItem('al-annotator-tab');
  screen.keys.destroy();
  localStorage.clear();
});

test('#3749: Change class turns itself off when the threshold leaves no suggestion in view', async () => {
  const { root, screen } = await mixed();
  root.querySelector('.review-change').click();
  assert.equal(root.querySelector('.review-picker').classList.contains('is-changing'), true);
  const slider = root.querySelector('.review-slider');
  slider.value = '0.95';
  slider.dispatchEvent(new window.Event('input'));
  await settle();
  assert.equal(root.querySelector('.review-picker').classList.contains('is-changing'), false, 'nothing in view to change');
  screen.keys.destroy();
  localStorage.clear();
});

test('#1809: the project crumb returns to the tab the review was opened from, else to Annotations', async () => {
  serve();
  mount();
  history.replaceState(null, '', '/projects/5/annotate?mode=review&task=1&from=annotations%2Fpreannotate');
  const first = await initReview();
  await settle();
  assert.equal(document.querySelector('#crumbs li:nth-child(2) a')?.getAttribute('href'), '/projects/5#annotations/preannotate');
  assert.equal(document.querySelector('.review-end-back')?.getAttribute('href'), '/projects/5#annotations/preannotate', 'the end of the queue goes back to the same tab');
  first.keys.destroy();
  mount();
  const second = await initReview();
  await settle();
  assert.equal(document.querySelector('#crumbs li:nth-child(2) a')?.getAttribute('href'), '/projects/5#annotations');
  second.keys.destroy();
});

test('#1674: S on a selected suggestion of a segmentation project starts SAM from its box, and Enter puts the mask in its place, reviewed', async () => {
  const server = serve('segmentation');
  const ring = [[0.1, 0.1], [0.5, 0.1], [0.3, 0.5]];
  server.labels.a = { labels: [{ label: 'cat', bbox: [0.1, 0.1, 0.4, 0.4], polygons: [ring], score: 0.6, model: 'm1' }], revision: 'r0' };
  const root = mount();
  window.HTMLCanvasElement.prototype.getContext = () => null;   // jsdom draws no canvas
  const screen = await initReview();
  await settle();
  assert.equal(root.querySelector('.review-refine'), null, 'the tool column has it, not the decision bar (#3961)');
  assert.ok(root.querySelector('.shape-tool[data-tool="sam"]'), 'Segment by click is a tool of the column');
  root.querySelector('.shape-poly').focus();
  press('KeyS');
  await settle();
  await settle();
  const sent = server.calls.filter((c) => c.startsWith('BODY')).map((c) => JSON.parse(c.slice(5)));
  assert.deepEqual(sent.at(-1).box.map((v) => Math.round(v * 10) / 10), [0.1, 0.1, 0.5, 0.5], 'the box of the suggestion');
  assert.equal(root.querySelector('.review-decide').hidden, true, 'one Enter on screen: the decision bar steps aside (#2770)');
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
  await settle();
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'cat', bbox: [0.2, 0.2, 0.4, 0.4], polygons: [[[0.2, 0.2], [0.6, 0.2], [0.4, 0.6]]] }], 'a label of the person, no score');
  assert.equal(screen.sam.state.on, false, 'the tool leaves once the mask is kept');
  assert.equal(root.querySelector('.review-decide').hidden, false, 'and the decision bar comes back');
  screen.keys.destroy();
});

test('the Classes tab counts the images of each class in the queue, read again after a decision', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  const count = (name) => root.querySelector(`.picker-option[data-name="${name}"] .picker-count`).textContent;
  assert.deepEqual([count('cat'), count('dog')], ['4 img', '1 img']);
  const asked = server.calls.filter((c) => c.startsWith('FACETS')).length;
  press('Enter');
  await settle();
  assert.ok(server.calls.filter((c) => c.startsWith('FACETS')).length > asked, 'a saved decision reads the counts again');
  screen.keys.destroy();
});

test('the chips of the review keep their counts, read from the facets of the queue, and the strip names the scope of each side', async () => {
  serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  const chip = (id) => root.querySelector(`[data-chip="${id}"]`);
  assert.deepEqual(['label-todo', 'review', 'label-done', 'label-empty', 'label-issues'].map((id) => chip(id).textContent), ['Not annotated2', 'Review', 'Annotated5', 'No objects1', 'Problems3']);
  assert.match(chip('label-empty').getAttribute('href'), /filter=empty/);
  const strip = root.querySelector('.review-strip');
  assert.match(strip.textContent, /^This image:1 suggestion to review/);
  assert.equal(strip.querySelector('.review-actions').firstElementChild.textContent, 'Whole queue:', 'the batch buttons act on the whole queue');
  screen.keys.destroy();
});

test('#3168: a failed first read of the counts is tried again, so the chips of a first open get their numbers', async () => {
  serve();
  const served = globalThis.fetch;
  let failures = 1;
  globalThis.fetch = async (url, options) => (url.includes('facets=true') && failures-- > 0
    ? { ok: false, status: 503, text: async () => JSON.stringify({ detail: 'busy' }) }
    : served(url, options));
  const root = mount();
  const screen = await initReview();
  await settle();
  const counts = () => ['label-todo', 'label-done', 'label-empty'].map((id) => root.querySelector(`[data-chip="${id}"] .annot-chip-n`).textContent);
  assert.ok(root.querySelector('[data-chip="label-todo"] .annot-chip-n.is-pending'), 'the first read failed: no number yet');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await settle();
  assert.deepEqual(counts(), ['2', '5', '1'], 'the read tried again brings the numbers');
  screen.keys.destroy();
});

test('#3566: the review keeps the tool column; B picks the box, and a shape of the person selected goes with Delete while the suggestion stays', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  const rail = root.querySelector('.annot-work > .shape-tools');
  assert.ok(rail, 'the tool column sits left of the image');
  assert.deepEqual([...rail.querySelectorAll('[data-tool]')].map((b) => b.dataset.tool), ['select', 'box', 'pan']);
  press('KeyB');
  assert.equal(rail.querySelector('[data-tool="box"]').getAttribute('aria-pressed'), 'true');
  screen.shapes.replace([...screen.shapes.labels(), { label: 'dog', bbox: [0.5, 0.5, 0.2, 0.2] }]);   // a box the model missed, drawn here
  screen.shapes.flush();
  await settle();
  assert.equal(server.labels.a.labels.length, 2);
  screen.shapes.select(1);
  press('Delete');
  screen.shapes.flush();
  await settle();
  assert.deepEqual(server.labels.a.labels, [guess('cat', 0.9)], 'only the shape drawn went; the suggestion still waits');
  screen.keys.destroy();
});

/** Whether the page asks before it goes (a `beforeunload` that the screen cancels). */
const asksBeforeLeaving = () => {
  const event = new window.Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

test('#3896: while a decision is still saving, F5 asks first; once saved it does not, and after the page goes the next save is sent with keepalive', async () => {
  serve();
  const served = globalThis.fetch;
  let release = () => {};
  const held = new Promise((resolve) => { release = resolve; });
  const puts = [];
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === 'PUT') { puts.push(Boolean(options.keepalive)); await held; }
    return served(url, options);
  };
  mount();
  const screen = await initReview();
  await settle();
  assert.equal(asksBeforeLeaving(), false, 'nothing decided yet');
  press('Enter');
  await settle();
  assert.equal(asksBeforeLeaving(), true, 'the acceptance is still on its way to the server');
  release();
  await settle();
  assert.equal(asksBeforeLeaving(), false, 'saved: F5 goes at once');
  window.dispatchEvent(new window.Event('pagehide'));
  press('KeyX');
  await settle();
  assert.deepEqual(puts, [false, true], 'the save made after the page went outlives it');
  screen.keys.destroy();
});

test('#4073: A accepts and the toast says so with Undo, which brings the image back with its suggestion; Delete leaves a suggestion alone', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  press('Delete');
  press('KeyC');
  await settle();
  assert.deepEqual(server.labels.a.labels, [guess('cat', 0.9)], 'Delete and C no longer answer a suggestion');
  press('KeyA');
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'cat', bbox: BOX, score: null, model: null, source: 'confirmed' }]);
  assert.match(root.querySelector('.annot-meta').textContent, /b\.png/, 'the next image opens');
  const toast = document.querySelector('#toasts .toast-undo');
  assert.match(toast.textContent, /^Accepted: cat\. Undo$/);
  toast.querySelector('button').click();
  await settle();
  assert.deepEqual(server.labels.a.labels, [guess('cat', 0.9)], 'undone');
  assert.match(root.querySelector('.annot-meta').textContent, /a\.png/, 'the image is back');
  assert.equal(document.querySelector('#toasts .toast-undo'), null, 'the spent Undo goes with its toast');
  screen.keys.destroy();
});

test('#4073: a digit answers with that class, X rejects, and U undoes the last answer; each answer replaces the toast before', async () => {
  const server = serve();
  const root = mount();
  const screen = await initReview();
  await settle();
  press('Digit2');
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'dog', bbox: BOX, score: null, model: null, source: 'corrected' }]);
  assert.match(document.querySelector('#toasts .toast-undo').textContent, /Corrected to dog\./);
  press('KeyU');
  await settle();
  assert.deepEqual(server.labels.a.labels, [guess('cat', 0.9)]);
  press('KeyX');
  await settle();
  assert.deepEqual(server.labels.a.labels, []);
  assert.deepEqual([...document.querySelectorAll('#toasts .toast-undo')].map((n) => n.textContent), ['Rejected the suggestion. Undo']);
  assert.ok(root.querySelector('.review-strip'));
  screen.keys.destroy();
});

test('#4073: a classification Don\'t know offers only Pick a class; A says how to answer it and a digit gives the class', async () => {
  const server = serve('classification', { a: { labels: [{ label: 'cat', score: 0.2, model: 'm1' }], revision: 'r0' }, b: { labels: [{ label: 'dog', score: 0.9, model: 'm1' }], revision: 'r0' } });
  const root = mount();
  const screen = await initReview();
  await settle();
  const shown = () => [...root.querySelectorAll('.review-strip .review-decide button:not([hidden])')].map((b) => b.className);
  assert.deepEqual(shown(), ['btn review-change']);
  press('KeyA');
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'cat', score: 0.2, model: 'm1' }], 'nothing to accept');
  assert.match(document.querySelector('#toasts').textContent, /Press 1 to 9\./);
  press('Digit2');
  await settle();
  assert.deepEqual(server.labels.a.labels, [{ label: 'dog', score: null, model: null, source: 'corrected' }]);
  assert.deepEqual(shown(), ['btn primary review-accept', 'btn review-change', 'btn review-reject'], 'a Likely one has the three answers');
  screen.keys.destroy();
});

test('#4174: the chip Accepted in a batch opens the labels to check; A confirms them as they are, with Undo', async () => {
  const batch = (label, bbox = BOX) => ({ label, bbox, source: 'accepted_batch' });
  const server = serve('detection', {
    a: { labels: [guess('cat', 0.9)], revision: 'r0' },
    c: { labels: [batch('dog'), batch('cat', [0.5, 0.5, 0.2, 0.2]), { label: 'cat', bbox: BOX, source: 'confirmed' }], revision: 'r0' },
  });
  const root = mount();
  const screen = await initReview();
  await settle();
  const chip = root.querySelector('[data-chip="batch"]');
  assert.match(chip.textContent, /Accepted in a batch/);
  assert.equal(chip.querySelector('.annot-chip-n').textContent, '1');
  chip.click();
  await settle();
  assert.ok(server.calls.some((c) => c.includes('/review?') && c.includes('batch=true')), 'the queue of the labels accepted in a batch is read');
  assert.match(root.querySelector('.annot-meta').textContent, /c\.png/);
  assert.deepEqual([...root.querySelectorAll('.review-decide button')].filter((b) => !b.hidden).map((b) => b.textContent), ['Confirm']);
  press('KeyA');
  await settle();
  assert.deepEqual(server.labels.c.labels.map((l) => [l.label, l.source]), [['dog', 'confirmed'], ['cat', 'confirmed'], ['cat', 'confirmed']]);
  const toast = document.querySelector('#toasts .toast-undo');
  assert.match(toast.textContent, /^2 labels confirmed\. Undo$/);
  toast.querySelector('button').click();
  await settle();
  assert.deepEqual(server.labels.c.labels.map((l) => l.source), ['accepted_batch', 'accepted_batch', 'confirmed'], 'undone');
  screen.keys.destroy();
});


test('#4174: a link with filter=batch opens the review on the labels accepted in a batch', async () => {
  const server = serve('detection', { a: { labels: [guess('cat', 0.9)], revision: 'r0' }, c: { labels: [{ label: 'dog', bbox: BOX, source: 'accepted_batch' }], revision: 'r0' } });
  const root = mount();
  history.replaceState(null, '', '/projects/5/annotate?mode=review&filter=batch');
  const screen = await initReview();
  await settle();
  assert.ok(server.calls.some((c) => c.includes('/review?') && c.includes('batch=true')));
  assert.match(root.querySelector('.annot-meta').textContent, /c\.png/);
  assert.equal(root.querySelector('[data-chip="batch"]').getAttribute('aria-pressed'), 'true');
  assert.deepEqual([...root.querySelectorAll('.review-decide button')].filter((b) => !b.hidden).map((b) => b.textContent), ['Confirm']);
  screen.keys.destroy();
});

test('#4075: a review opens Uncertain first, as in Continuous Learning; the import order chosen for the project and type is kept over it', async () => {
  localStorage.removeItem('review.order.5.detection');
  let server = serve();
  mount();
  let screen = await initReview();
  await settle();
  assert.ok(server.calls.some((c) => c.startsWith('GET /api/projects/5/review?') && c.includes('order=uncertain')));
  assert.equal(/** @type {HTMLSelectElement} */ (document.getElementById('review-order')).value, 'uncertain');
  screen.keys.destroy();
  localStorage.setItem('review.order.5.detection', 'default');
  server = serve();
  mount();
  screen = await initReview();
  await settle();
  assert.ok(server.calls.filter((c) => c.startsWith('GET /api/projects/5/review?')).every((c) => !c.includes('order=')), 'the choice kept wins');
  assert.equal(/** @type {HTMLSelectElement} */ (document.getElementById('review-order')).value, 'default');
  screen.keys.destroy();
  localStorage.removeItem('review.order.5.detection');
});

test('#4370: the answer of an older save does not bring back a suggestion already accepted, and the last save carries every decision', async () => {
  localStorage.setItem('al-review-threshold:5', '0.1');
  const server = serve('detection', { a: { labels: [guess('cat', 0.9), guess('dog', 0.8), guess('cat', 0.7)], revision: 'r0' }, b: { labels: [guess('cat', 0.85)], revision: 'r0' } });
  const serverFetch = globalThis.fetch;
  const held = [];
  const sent = [];
  globalThis.fetch = async (url, options = {}) => {
    if (options.method === 'PUT' && url.includes('/images/a/')) {
      sent.push(JSON.parse(options.body).labels);
      await new Promise((resolve) => { held.push(resolve); });
    }
    return serverFetch(url, options);
  };
  const root = mount();
  const screen = await initReview();
  await settle();
  const accept = () => root.querySelectorAll('.review-row-act')[0].querySelectorAll('button')[1].click();
  accept();   // ✓ of the cat at 0.9
  await settle();
  accept();   // ✓ of the dog at 0.8, before the first save comes back
  await settle();
  held.shift()();   // the first save comes back
  await settle();
  assert.equal(root.querySelectorAll('.review-row-act').length, 1, 'the dog stays accepted on screen');
  accept();   // ✓ of the cat at 0.7
  await settle();
  while (held.length) { held.shift()(); await settle(); }
  assert.equal(sent.at(-1).filter((l) => l.model).length, 0, 'the last save keeps the three decisions');
  assert.equal(server.labels.a.labels.filter((l) => l.model).length, 0);
  globalThis.fetch = serverFetch;
  screen.keys.destroy();
  localStorage.removeItem('al-review-threshold:5');
});

test('#4372: a server count that comes after the cutoff moved to a step is left out: the button keeps the count of the cutoff shown', async () => {
  serve('detection', { a: { labels: [guess('cat', 0.8859)], revision: 'r0' }, b: { labels: [guess('dog', 0.89)], revision: 'r0' } });
  const serverFetch = globalThis.fetch;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (url, options = {}) => {
    if (options.body?.includes('"dry_run":true')) await held;
    return serverFetch(url, options);
  };
  const root = mount();
  const screen = await initReview();
  await settle();
  const field = root.querySelector('.review-value');
  field.value = '0.8859';
  field.dispatchEvent(new window.Event('change'));   // the count is asked to the server
  await settle();
  const slider = root.querySelector('.review-slider');
  slider.value = '0.89';
  slider.dispatchEvent(new window.Event('input'));   // a step: counted from the summary, before the server answers
  assert.match(root.querySelector('.review-all').textContent, /above 0\.89 \(1\)/);
  release();
  await settle();
  assert.match(root.querySelector('.review-all').textContent, /above 0\.89 \(1\)/, 'the late count of 0.8859 is not shown');
  globalThis.fetch = serverFetch;
  screen.keys.destroy();
  localStorage.clear();
});

test('another order keeps the image on screen, and an order whose queue could not be read is not kept', async () => {
  localStorage.setItem('review.order.5.detection', 'default');
  serve();
  mount();
  const screen = await initReview();
  await settle();
  press('ArrowRight');
  await settle();
  assert.match(location.search, /image=b/);
  const select = /** @type {HTMLSelectElement} */ (document.getElementById('review-order'));
  select.value = 'uncertain';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  assert.match(location.search, /image=b/, 'the queue read again stays on the image');
  assert.equal(localStorage.getItem('review.order.5.detection'), 'uncertain');
  const serverFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => (url.startsWith('/api/projects/5/review') ? { ok: false, status: 500, text: async () => '{"detail": "down"}' } : serverFetch(url, options));
  select.value = 'default';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  assert.equal(select.value, 'uncertain', 'the menu shows the order of the queue on screen');
  assert.equal(localStorage.getItem('review.order.5.detection'), 'uncertain');
  globalThis.fetch = serverFetch;
  screen.keys.destroy();
  localStorage.removeItem('review.order.5.detection');
});
