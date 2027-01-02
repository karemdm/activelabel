import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { CAPABILITIES } from '../../helpers/capabilities.mjs';

const { window } = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/projects/1' });
for (const [name, value] of Object.entries({ window, document: window.document, Node: window.Node })) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
const { setMessages } = await import('../../../../src/activelabel/web/static/js/shell/i18n.js');
const { CARD_ROWS, activityCard, classBars, goalLine, curationCard, curvePoints, healthCard, healthStats, modelsCard, shownRun, sparkline, stepLink, targetValues, trainingCard, leftOutImages, versionParts, versionsCard } = await import('../../../../src/activelabel/web/static/js/cv/project/overview_cards.js');

setMessages({
  'queue.position': 'Waiting in the queue · #{n}',
  'ovc.health': 'Data health', 'ovc.open_images': 'Open images', 'ovc.health_none': 'No active images yet.',
  'ovc.annotated': 'Annotated images', 'ovc.without_other': '{n} not annotated', 'ovc.without_one': '{n} not annotated', 'ovc.coverage': 'Coverage',
  'ovc.to_review_one': '{n} to review', 'ovc.to_review_other': '{n} to review', 'ovc.in_progress_one': '{n} in progress', 'ovc.in_progress_other': '{n} in progress', 'ovc.empty_other': '{n} without objects, counted as annotated', 'ovc.empty_one': '{n} without objects, counted as annotated', 'ovc.classes': 'Classes', 'ovc.with_images_other': '{n} with images',
  'ovc.objects': 'Objects', 'ovc.per_image': '{n} per annotated image', 'ovc.rarest': 'Rarest class', 'ovc.rarest_tied': 'Rarest classes', 'ovc.each': 'each', 'ovc.balanced_title': 'Class balance', 'ovc.balanced': 'Balanced',
  'ovc.objects_other': '{n} objects', 'ovc.images_other': '{n} images', 'ovc.left_out_other': '{n} left out', 'ovc.by_class_objects': 'Objects per class',
  'ovc.by_class_images': 'Images per class', 'ovc.more_classes_one': '{n} more class in Curation', 'ovc.more_classes_other': '{n} more classes in Curation',
  'ovc.no_issues': 'No problems', 'ovc.analyzed': 'Analyzed images', 'ovc.clean': 'Without problems', 'ovc.excluded_other': '{n} excluded', 'ovc.excluded_one': '{n} excluded', 'ovc.review': 'Review', 'ovc.curation_none': 'Not analyzed yet.',
  'ovc.curation_clean': 'No problem found.', 'status.issues_other': '{n} images with problems', 'step.curation': 'Curation',
  'issue.blurry': 'Blurry', 'issue.dark': 'Dark', 'common.loading': 'Loading…',
  'ovc.versions': 'Dataset versions',
  'ovc.see_all': 'See all {n}', 'step.models': 'Models',
  'status.versions_other': '{n} versions', 'status.models_other': '{n} models', 'ds.fold': 'Fold {n}',
  'ds.part_train': 'Train', 'ds.part_val': 'Validation', 'ds.part_test': 'Test', 'md.current': 'Current',
  'md.trained_badge': 'Trained', 'md.public_badge': 'Public', 'md.own_badge': 'Own', 'ovc.images_one': '{n} image',
  'step.training': 'Training',
  'ovc.curve_label_one': 'Validation {metric} over {n} epoch', 'ovc.curve_label_other': 'Validation {metric} over {n} epochs', 'ovc.curve_caption': 'Validation {metric} per epoch',
  'ovc.activity': 'Recent activity', 'status.runs_other': '{n} runs', 'status.runs_one': '{n} run',
  'tr.run_n': 'Run {n}', 'tr.ph_epoch': 'Training, epoch {e}/{n}', 'tr.ph_training': 'Training', 'tr.st_done': 'Done',
  'queue.waiting': 'Waiting', 'tr.metric.map50': 'mAP50', 'job.kind.analyze': 'Analyze images', 'job.status.done': 'Done',
  'job.status.running': 'Running',
  'ovc.unused_objects_one': '{n} class without objects', 'ovc.unused_objects_other': '{n} classes without objects', 'ovc.informative': 'Informative (not problems)',
  'issue.grayscale': 'Grayscale',
  'ann.goal_under_one': '{n} class is under the goal of {goal} images.', 'ann.goal_under_other': '{n} classes are under the goal of {goal} images.', 'ann.goal_show': 'Show their images',
  'ovc.by_target': 'Values per target', 'ovc.target_values': 'Min {min} · Max {max} · Mean {mean}', 'ovc.target_without_one': '{n} image without a value', 'ovc.target_without_other': '{n} images without a value',
}, 'en');

const summary = (over = {}) => ({
  totals: { images: 10, active: 8, excluded: 2, measured: 8 }, issues: { blurry: 2, dark: 0, near_duplicate: 0 },
  annotated: 6, without_annotations: 2, coverage: 0.75, boxes: 30,
  classes: [{ name: 'car', images: 6, objects: 24 }, { name: 'cone', images: 3, objects: 6 }], ...over,
});
const detection = { task: 'detection', capabilities: CAPABILITIES.detection, classes: ['cone', 'car'], counts: { active: 8, annotated: 6 } };
const texts = (nodes) => [...nodes].map((n) => n.textContent);

test('#861, #2636: the health numbers: coverage, objects per image and the rarest class (the annotated count is in the header)', () => {
  const stats = healthStats(summary(), detection);
  assert.deepEqual(stats.map((s) => s.querySelector('.ov-stat-l').textContent), ['Coverage', 'Objects', 'Rarest class']);
  assert.deepEqual(stats.map((s) => s.querySelector('.ov-stat-v').textContent), ['75%', '30', 'cone']);
  assert.equal(stats[1].querySelector('.ov-stat-d').textContent, '5 per annotated image');
  assert.equal(stats[2].querySelector('.ov-stat-d').textContent, '6 objects · 20%');
});

test('#2636: classes tied for the lowest count are all the rarest: the first is named with +N, the title lists them', () => {
  const classes = [{ name: 'car', images: 6, objects: 24 }, { name: 'cone', images: 3, objects: 6 }, { name: 'bus', images: 3, objects: 6 }];
  const rarest = healthStats(summary({ classes }), detection)[2];
  assert.equal(rarest.querySelector('.ov-stat-l').textContent, 'Rarest classes');
  assert.equal(rarest.querySelector('.ov-stat-v').textContent, 'cone +1 (cone, bus)');
  assert.equal(rarest.querySelector('.ov-stat-name').title, 'cone, bus');
  assert.equal(rarest.querySelector('.ov-stat-d').textContent, '6 objects · 16.7% each');
});

test('#861: classification counts images and classes; regression has no class numbers or bars', () => {
  const cls = { task: 'classification', capabilities: CAPABILITIES.classification, classes: ['car', 'cone'] };
  const stats = healthStats(summary(), cls);
  assert.equal(stats[1].querySelector('.ov-stat-l').textContent, 'Classes');
  assert.equal(stats[2].querySelector('.ov-stat-d').textContent, '3 images · 33.3%');
  assert.equal(classBars(summary(), cls).querySelector('figcaption').textContent, 'Images per class');
  const regression = { task: 'regression', capabilities: CAPABILITIES.regression, classes: ['age'] };
  assert.equal(healthStats(summary({ classes: [] }), regression).length, 1);
  assert.equal(classBars(summary({ classes: [] }), regression), null);
});

test('#861: the bars use the colours of the classes and say how many more classes there are', () => {
  const classes = Array.from({ length: 9 }, (_, i) => ({ name: 'c' + i, images: 1, objects: 9 - i }));
  const project = { task: 'detection', capabilities: CAPABILITIES.detection, classes: classes.map((c) => c.name) };
  const fig = classBars(summary({ classes }), project);
  const fills = fig.querySelectorAll('.bar-fill');
  assert.equal(fills.length, 8);
  assert.match(fills[0].getAttribute('style'), /background: var\(--cat-1\);/);
  assert.match(fills[1].getAttribute('style'), /background: var\(--cat-2\);/);
  assert.equal(fig.querySelector('.ov-more').textContent, '1 more class in Curation');
});

test('#2643: the count of more classes leaves out the classes with no object, which the line under the bars counts', () => {
  const classes = [...Array.from({ length: 10 }, (_, i) => ({ name: 'c' + i, images: 1, objects: 10 - i })), { name: 'z1', images: 0, objects: 0 }, { name: 'z2', images: 0, objects: 0 }];
  const project = { task: 'detection', capabilities: CAPABILITIES.detection, classes: classes.map((c) => c.name) };
  const fig = classBars(summary({ classes }), project);
  assert.equal(fig.querySelectorAll('.bar-fill').length, 8);
  assert.equal(fig.querySelector('.ov-more:not(.ov-unused)').textContent, '2 more classes in Curation');
  assert.match(fig.querySelector('.ov-unused').textContent, /2 classes without objects/);
});

test('#861: the health card while reading, without images and with its numbers', () => {
  const opened = [];
  assert.equal(healthCard(null, detection, () => {}).getAttribute('aria-busy'), 'true');
  const empty = healthCard(summary({ totals: { images: 0, active: 0, excluded: 0, measured: 0 } }), { ...detection, counts: {} }, () => {});
  assert.equal(empty.querySelector('a, button'), null, 'an empty project has one way on, the Add images of the overview');
  assert.equal(empty.querySelector('.ds-empty p').textContent, 'No active images yet.');
  const card = healthCard(summary(), detection, (step) => opened.push(step));
  assert.equal(card.querySelectorAll('.ov-stat').length, 3);
  card.querySelector('[data-step="images"]').click();
  assert.deepEqual(opened, ['images']);
});

test('#861: the curation card lists only the kinds with problems, and says when there is none to show', () => {
  const card = curationCard(summary(), { active: 8, analyzed: 8, with_issues: 2 }, () => {});
  assert.equal(card.querySelector('.status-badge').textContent, '2 images with problems');
  assert.deepEqual(texts(card.querySelectorAll('.ov-list li')), ['Blurry2']);
  assert.deepEqual(texts(card.querySelectorAll('.ov-stat')), ['Analyzed images82 excluded', 'Without problems75%6 images'], 'two numbers fill the card like the health one');
  const clean = curationCard(summary({ issues: { blurry: 0 } }), { active: 8, analyzed: 8, with_issues: 0 }, () => {});
  assert.equal(clean.querySelector('.status-badge').textContent, 'No problems');
  assert.equal(clean.querySelector('.ds-empty p').textContent, 'No problem found.');
  const none = curationCard(summary({ totals: { images: 8, active: 8, excluded: 0, measured: 0 } }), { active: 8 }, () => {});
  assert.ok(none.querySelector('[data-step="curation"]'));
  assert.equal(curationCard(null, {}, () => {}).querySelector('a, button'), null);
  assert.equal(none.querySelector('.status-badge'), null);
  assert.equal(none.querySelector('.ds-empty p').textContent, 'Not analyzed yet.');
});

test('#861: images marked without objects count in the coverage, as in the Annotations step', () => {
  const stats = healthStats(summary(), { ...detection, counts: { active: 8, annotated: 7, empty: 1 } });   // annotated includes the one without objects (#2720)
  assert.equal(stats[0].querySelector('.ov-stat-v').textContent, '87.5%');
  assert.equal(stats[0].querySelector('.ov-stat-d').textContent, '1 not annotated · 1 without objects, counted as annotated');
});

test('the images with a suggestion to review are not also counted as without annotation (the gallery facets add up)', () => {
  const stats = healthStats(summary({ preannotated: 1 }), detection);
  assert.equal(stats[0].querySelector('.ov-stat-v').textContent, '75%');
  assert.equal(stats[0].querySelector('.ov-stat-d').textContent, '1 not annotated · 1 to review');
});

test('#3671: the images in progress in the annotator are neither annotated nor not annotated', () => {
  const stats = healthStats(summary(), { ...detection, counts: { active: 8, annotated: 5, in_progress: 2 } });
  assert.equal(stats[0].querySelector('.ov-stat-v').textContent, '62.5%');
  assert.equal(stats[0].querySelector('.ov-stat-d').textContent, '1 not annotated · 2 in progress');
});

test('#861: the parts of a version: train, val and test, or the folds and test', () => {
  assert.deepEqual(versionParts({ sizes: { train: 6, val: 2, test: 2 } }).map((p) => [p.cls, p.label, p.n]),
    [['train', 'Train', 6], ['val', 'Validation', 2], ['test', 'Test', 2]]);
  assert.deepEqual(versionParts({ sizes: { folds: [3, 3, ['a', 'b']], test: 1 } }).map((p) => [p.cls, p.n]),
    [['fold-0', 3], ['fold-1', 3], ['fold-2', 2], ['test', 1]]);
  assert.deepEqual(versionParts({}), []);
});

test('#861: the versions card lists the newest versions with their split, and says when there is none', () => {
  const opened = [];
  const versions = [1, 2, 3, 4].map((n) => ({ version: n, sizes: { train: 6, val: n === 4 ? 0 : 2, test: 2 } }));
  const card = versionsCard(versions, { active: 10 }, (step) => opened.push(step));
  assert.equal(card.querySelector('.status-badge'), null, 'no count above the list: the sidebar has it (#2636)');
  const rows = card.querySelectorAll('.ov-rows li');
  assert.equal(rows.length, CARD_ROWS);
  assert.deepEqual([...rows].map((li) => li.querySelector('.ov-key').textContent), ['v4', 'v3', 'v2']);
  assert.equal(rows[0].querySelector('.ov-sub').textContent, '8 images');
  assert.equal(rows[0].querySelector('.ds-bar').getAttribute('aria-label'), 'Train 6, Validation 0, Test 2');
  assert.equal(rows[0].querySelectorAll('.ds-seg').length, 2);   // an empty part draws nothing
  assert.deepEqual([...card.querySelectorAll('.ov-legend li')].map((li) => li.textContent), ['Train', 'Validation', 'Test']);
  const links = card.querySelectorAll('[data-step="datasets"]');
  assert.equal(links.length, 1, '#3954: one link to the step, "See all 4", not a second one in the head');
  assert.equal(links[0].textContent, 'See all 4');
  links[0].click();
  assert.deepEqual(opened, ['datasets']);
});

test('#3651: a version row says how many images the version left out, so its count is not read as the whole project', () => {
  const v = { version: 1, sizes: { train: 14, val: 4, test: 3 }, warnings: [{ code: 'background_left_out', images: 19 }, { code: 'unlabelled_left_out', images: 2 }, { code: 'few_images', part: 'val', images: 4 }] };
  assert.equal(leftOutImages(v), 21);
  assert.equal(leftOutImages({}), 0);
  const card = versionsCard([v], { active: 42 }, () => {});
  assert.equal(card.querySelector('.ov-rows .ov-sub').textContent, '21 images · 21 left out');
  const whole = versionsCard([{ version: 2, sizes: { train: 6, val: 2, test: 2 }, warnings: [] }], { active: 10 }, () => {});
  assert.equal(whole.querySelector('.ov-rows .ov-sub').textContent, '10 images', 'nothing left out: nothing said');
});

test('#861: the models card puts the current model first, with its kind and metric', () => {
  const models = [
    { number: 1, source: 'public', label: 'Faster R-CNN (COCO)', current: false },
    { number: 2, source: 'trained', model: 'resnet18', metric: 'accuracy', results: { val: { accuracy: 0.9123 } }, current: true },
    { number: 3, source: 'own', label: 'my net' },
    { number: 4, source: 'trained', model: 'resnet50' },
  ];
  const card = modelsCard(models, { active: 10 }, () => {});
  const rows = [...card.querySelectorAll('.ov-rows li')];
  assert.deepEqual(rows.map((li) => li.querySelector('.ov-key').textContent), ['m2', 'm4', 'm3']);
  assert.equal(rows[0].querySelector('.md-kind').textContent, 'Trained');
  assert.equal(rows[0].querySelector('.status-badge').textContent, 'Current');
  assert.match(rows[0].querySelector('.ov-n').textContent, /0\.912$/);   // the metric is named before its value (#2264)
  assert.equal(card.querySelector('.ov-more a').textContent, 'See all 4');   // four models, three rows: the rest is one click away
  assert.equal(rows[2].querySelector('.md-kind').textContent, 'Own');
  assert.equal(rows[2].querySelector('.ov-name').textContent, 'my net');
  assert.equal(rows[1].querySelector('.ov-n'), null);
});

test('#2264: the models card goes current first, then the best result (the lowest for an error), and names the model like the catalog', () => {
  const m = (number, value, extra = {}) => ({ number, source: 'trained', model: `arch${number}`, metric: 'map50', results: { val: { map50: value } }, ...extra });
  const order = (models) => [...modelsCard(models, { active: 5 }, () => {}).querySelectorAll('.ov-key')].map((e) => e.textContent);
  assert.deepEqual(order([m(1, 0.1, { current: true }), m(2, 0.46), m(3, 0.2), m(4, 0.3)]), ['m1', 'm2', 'm4']);
  assert.deepEqual(order([m(1, 3, { metric: 'mae', results: { val: { mae: 3 } } }), m(2, 1, { metric: 'mae', results: { val: { mae: 1 } } })]), ['m2', 'm1']);
  const named = modelsCard([m(1, 0.1)], { active: 5 }, () => {}, (id) => (id === 'arch1' ? 'SSDlite 320 MobileNetV3' : ''));
  assert.equal(named.querySelector('.ov-name').textContent, 'SSDlite 320 MobileNetV3');
  const runs = [3, 2, 1].map((number) => ({ number, status: 'done', model: 'x' }));
  assert.equal(trainingCard(runs, { active: 5 }, () => {}).querySelector('.ov-more a').textContent, 'See all 3');
});

test('#861: the training card shows the run going on, else the newest', () => {
  const runs = [{ number: 3, status: 'done' }, { number: 2, status: 'running' }, { number: 1, status: 'done' }];
  assert.equal(shownRun(runs).number, 2);
  assert.equal(shownRun([{ number: 5, status: 'failed' }, { number: 4, status: 'done' }]).number, 5);
  assert.equal(shownRun([]), null);
  assert.equal(shownRun(undefined), null);
});

test('#861: the curve reads the validation metric per epoch, else the first validation value that is not the loss', () => {
  const rows = [{ epoch: 1, val_loss: 1, val_map50: 0.2 }, { epoch: 2, val_loss: 0.8, val_map50: 0.4 }, { epoch: 3, val_loss: 0.7, val_map50: null }];
  assert.deepEqual(curvePoints(rows, 'map50'), { key: 'val_map50', points: [[1, 0.2], [2, 0.4]] });
  assert.deepEqual(curvePoints([{ epoch: 1, val_loss: 1, val_acc: 0.5 }], 'f1').key, 'val_acc');
  assert.deepEqual(curvePoints(null, 'map50'), { key: '', points: [] });
});

test('#861: a mini curve needs two points, and says what it shows', () => {
  assert.equal(sparkline([[1, 0.2]], 'x'), null);
  const svg = sparkline([[1, 0.2], [2, 0.4], [3, 0.4]], 'Validation mAP50 over 3 epochs');
  assert.equal(svg.getAttribute('role'), 'img');
  assert.equal(svg.getAttribute('aria-label'), 'Validation mAP50 over 3 epochs');
  assert.equal(svg.querySelector('polyline').getAttribute('points').split(' ').length, 3);
  assert.ok(svg.querySelector('.ov-spark-end'));
  assert.ok(sparkline([[1, 0.5], [2, 0.5]], 'flat'));   // a flat curve still draws
});

test('#861: the training card has the run, its state, model, best value and curve', () => {
  const opened = [];
  const runs = [{ number: 2, status: 'running', epoch: 3, epochs: 10, step: 4, steps: 10, model: 'frcnn', metric: 'map50', best: { epoch: 2, value: 0.4567 } }];
  const metrics = [{ epoch: 1, val_map50: 0.2 }, { epoch: 2, val_map50: 0.4567 }];
  const card = trainingCard(runs, { active: 5 }, (step) => opened.push(step), metrics, 'Faster R-CNN');
  assert.equal(card.querySelector('.ov-card-t .status-badge'), null, 'no count above the run (#2636)');
  assert.equal(card.querySelector('.ov-key').textContent, 'Run 2');
  assert.equal(card.querySelector('.ov-rows .status-badge').textContent, 'Training, epoch 3/10');
  assert.equal(card.querySelector('.ov-name').textContent, 'Faster R-CNN');
  assert.match(card.querySelector('.ov-n').textContent, /0\.457$/);
  assert.equal(card.querySelector('.ov-curve figcaption').textContent, 'Validation mAP50 per epoch');
  assert.equal(card.querySelector('[data-step]'), null, '#3954: one run and no second link in the head');
  assert.deepEqual(opened, []);
  const bare = trainingCard([{ number: 1, status: 'queued', model: 'resnet18', queue_position: 2 }], { active: 5 }, () => {});
  assert.equal(bare.querySelector('.ov-rows .status-badge').textContent, 'Waiting in the queue · #2', 'the queue text of the Training step (#3497)');
  assert.equal(bare.querySelector('.ov-name').textContent, 'resnet18');   // no catalog name yet: the id
  assert.equal(bare.querySelector('.ov-curve'), null);
  assert.equal(bare.querySelector('.ov-n'), null);
});

test('#861: the activity card is the summary of the jobs by state (#3954)', () => {
  const jobs = [
    { id: 1, kind: 'analyze', status: 'done', created: '2026-12-01T10:00:00', finished: '2026-12-01T10:05:00' },
    { id: 2, kind: 'analyze', status: 'running', created: '2026-12-03T10:00:00', started: '2026-12-03T10:00:01' },
    { id: 3, kind: 'mystery', status: 'done', created: '2026-12-02T10:00:00' },
    { id: 4, kind: 'analyze', status: 'done', created: '2026-11-30T10:00:00' },
  ];
  const card = activityCard(jobs);
  assert.equal(card.querySelector('.ov-rows'), null, '#3954: no list, the activity bar has it');
  assert.deepEqual([...card.querySelectorAll('.ov-stat')].map((x) => x.textContent), ['Running1', 'Done3']);
});

test('#2159: a class with no object is not the rarest: it is counted as unused, with a link to Curation', () => {
  const classes = [{ name: 'car', images: 6, objects: 24 }, { name: 'cone', images: 3, objects: 6 }, { name: 'carnation', images: 0, objects: 0 }];
  const stats = healthStats(summary({ classes }), detection);
  assert.equal(stats[2].querySelector('.ov-stat-v').textContent, 'cone');
  assert.equal(stats[2].querySelector('.ov-stat-d').textContent, '6 objects · 20%');
  const opened = [];
  const line = classBars(summary({ classes }), detection, (step) => opened.push(step)).querySelector('.ov-unused a');
  assert.equal(line.textContent, '1 class without objects');
  line.click();
  assert.deepEqual(opened, ['curation']);
  const one = [{ name: 'car', images: 6, objects: 24 }, { name: 'carnation', images: 0, objects: 0 }];
  assert.equal(healthStats(summary({ classes: one }), detection).length, 2, 'one class in use: nothing to compare, no rarest');
  assert.equal(classBars(summary(), detection).querySelector('.ov-unused'), null);
});

test('#2159: an informative check is not a problem on the card either: it is listed apart, like the badge counts it', () => {
  const card = curationCard(summary({ issues: { blurry: 0, grayscale: 1 } }), { active: 8, analyzed: 8, with_issues: 0 }, () => {});
  assert.equal(card.querySelector('.status-badge').textContent, 'No problems');
  assert.equal(card.querySelector('.ov-list'), null);
  assert.equal(card.querySelector('.ds-empty p').textContent, 'No problem found.');
  assert.equal(card.querySelector('.ov-info').textContent, 'Informative (not problems): Grayscale 1');
  const mixed = curationCard(summary({ issues: { blurry: 2, grayscale: 1 } }), { active: 8, analyzed: 8, with_issues: 2 }, () => {});
  assert.deepEqual(texts(mixed.querySelectorAll('.ov-list li')), ['Blurry2']);
  assert.match(mixed.querySelector('.ov-info').textContent, /Grayscale 1/);
});

test('#2964: a regression project shows min, max, mean, a histogram and the images without a value per target', () => {
  const regression = { task: 'regression', capabilities: CAPABILITIES.regression, classes: ['age', 'size'], counts: { active: 8, annotated: 8 } };
  const targets = [
    { name: 'age', count: 8, without: 0, min: 1, max: 9, mean: 4.5, edges: [1, 5, 9], hist: [5, 3] },
    { name: 'size', count: 6, without: 2, min: 0.5, max: 2, mean: 1.25, edges: [0.5, 1.25, 2], hist: [4, 2] },
    { name: 'none', count: 0, without: 8, min: null, max: null, mean: null, edges: [], hist: [] },
  ];
  const figure = targetValues(summary({ classes: [], targets }), regression);
  const rows = [...figure.querySelectorAll('.ov-target')];
  assert.equal(rows.length, 3);
  assert.equal(rows[0].querySelector('.ov-target-figures').textContent, 'Min 1 · Max 9 · Mean 4.5');
  assert.equal(rows[0].querySelectorAll('.tg-bar').length, 2);
  assert.equal(rows[0].querySelector('.ov-target-gap'), null);
  assert.equal(rows[1].querySelector('.ov-target-gap').textContent, '2 images without a value');
  assert.equal(rows[2].querySelector('.ov-target-figures'), null);   // no value at all: only the count of the images without
  assert.equal(rows[2].querySelector('.tg-hist'), null);
  const card = healthCard(summary({ classes: [], targets }), regression, () => {});
  assert.ok(card.querySelector('.ov-targets'));
  assert.equal(targetValues(summary({ classes: [] }), regression), null);   // a summary without targets
  assert.equal(targetValues(summary({ targets }), detection), null);   // a type with classes counts per class
});

test('#3651: a way to a step is a link with its address; a plain click opens the step and focuses its title', () => {
  const head = document.body.appendChild(document.createElement('div'));
  head.className = 'step-title-row';
  const opened = [];
  const link = stepLink('datasets', 'btn small', (step) => {
    opened.push(step);
    head.replaceChildren(document.createElement('h1'));   // the page draws the title of the step it opens
  }, 'Open data split');
  document.body.append(link);
  assert.equal(link.tagName, 'A');
  assert.equal(link.getAttribute('href'), '#datasets');
  link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
  assert.deepEqual(opened, [], 'Ctrl+click is the browser\'s: a new tab at the address');
  const plain = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  link.dispatchEvent(plain);
  assert.deepEqual(opened, ['datasets']);
  assert.equal(plain.defaultPrevented, true);
  assert.equal(document.activeElement, head.querySelector('h1'));
  head.remove();
  link.remove();
});

test('#4065: under the bars, the classes with fewer images than the goal, with the link that shows their images', () => {
  const classes = [{ name: 'car', images: 12, objects: 30 }, { name: 'cone', images: 3, objects: 6 }, { name: 'carnation', images: 0, objects: 0 }];
  const shown = [];
  const line = classBars(summary({ classes }), detection, null, (names) => shown.push(names)).querySelector('.ov-goal');
  assert.equal(line.firstChild.textContent, '2 classes are under the goal of 10 images.');
  line.querySelector('button').click();
  assert.deepEqual(shown, [['cone', 'carnation']]);
  assert.equal(goalLine(classes, null).querySelector('button'), null, 'no class filter to open: the line has no link');
  assert.equal(goalLine([{ name: 'car', images: 10, objects: 10 }], null), null, 'every class reached the goal: no line');
});
