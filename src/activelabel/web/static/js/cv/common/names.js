// @ts-check
/* Computer-vision names: task types, curation issues, data-split parts, and the task picker and badge. */
import { el, fill, icon } from '../../shell/dom.js';
import { t, tn, tr } from '../../shell/i18n.js';

/** The task types of a project, in the order the screens list them. */
export const TASKS = ['classification', 'detection', 'segmentation', 'keypoints', 'regression'];

/** The curation issues an image can have, in the order the screens list them. */
export const ISSUES = ['blurry', 'dark', 'bright', 'low_contrast', 'small', 'odd_aspect', 'grayscale', 'near_duplicate', 'file_missing', 'file_changed'];

/** The issues that only describe an image and are not counted as problems (as `INFORMATIVE` of the server). */
export const INFORMATIVE = ['small', 'odd_aspect', 'grayscale'];

/** The images sent in one request when files are uploaded. */
export const CHUNK = 25;

/** The names (lower case) of the files a folder drop leaves out: the ones the system makes itself. */
export const SKIP_FILES = new Set(['.ds_store', 'thumbs.db']);

/**
 * The name of a task type in the interface language.
 * @param {string} task The task type.
 * @returns {string} The name (`?` when none).
 */
export const taskName = (task) => tr(`task.${task}`, task || '?');

/** The number of series colors the folds of a k-fold split cycle through (`fold-0` to `fold-5` in the CSS). */
export const FOLD_COLOURS = 6;

/** The text of a training metric key, in the interface language (the key itself, spaced, when it has no text).
 *  @param {string} m The metric key, such as `map50` or `top1`.
 *  @returns {string} The name to show. */
export const metricName = (m) => tr(`tr.metric.${m}`, tr(`tr.col.${m}`, String(m || '').replace(/_/g, ' ')));

/** The text of the way a run starts (from scratch, pretrained, from a saved model).
 *  @param {string} s The start key.
 *  @returns {string} The name to show. */
export const startName = (s) => tr(`tr.start_${s}`, s);

/**
 * The name of a curation issue in the interface language.
 * @param {string} issue The issue code.
 * @returns {string} The name.
 */
export const issueName = (issue) => tr(`issue.${issue}`, issue);

/**
 * One image's tag (singular: "Blurry" / "Borrada")
 * @param {string} issue The kind of problem.
 * @returns {string} The text.
 */
export const issueTag = (issue) => tr(`tag.${issue}`, issueName(issue));

/** The number in the automatic name of the next task, as the server gives it (`default_name` in tasks_store.py):
 *  one more than the highest "Task N" among the names of the tasks, not among their ids. */
/** The most images per job the server accepts (tasks_store.MAX_JOB_SIZE). */
export const JOB_SIZE_MAX = 100000;

/** Whether the text of "Images per job" is wrong: it may be empty (one job), else a whole number from 1 to
 *  JOB_SIZE_MAX. `badInput` is the browser saying a number field holds text it could not read ("abc" reads as empty). */
export const jobSizeProblem = (raw, badInput = false) => {
  const text = String(raw || '').trim();
  if (badInput) return true;
  return text !== '' && !(/^[1-9]\d*$/.test(text) && Number(text) <= JOB_SIZE_MAX);
};

/**
 * The name of a part of a data split in the interface language.
 * @param {string} p The part: `train`, `val` or `test`.
 * @returns {string} The name (the part itself for another one).
 */
export const partName = (p) => (p === 'train' ? t('ds.part_train') : p === 'val' ? t('ds.part_val') : p === 'test' ? t('ds.part_test') : p === 'none' ? t('ds.part_none') : String(p || ''));

/** An image name that may break after "_", "-", "." and "/" (a `<wbr>` there), so a long name wraps between its
 *  words ("cd79343c2b716645_frame_" / "000045.jpg") and not in the middle of the number that tells names apart (#338).
 *  @param {string} name The image name.
 *  @returns {(string|HTMLElement)[]} Text pieces and `<wbr>` elements, to put inside one element. */
export function breakableName(name) {
  const pieces = String(name || '').split(/(?<=[_\-./])/);
  return pieces.flatMap((piece, i) => (i < pieces.length - 1 ? [piece, el('wbr')] : [piece]));
}

/** An image name in two parts for a narrow card (#4592): what comes before the last "/", "_" or "-", and the rest,
 *  which holds the number and the extension that tell names apart ("carnation/train_" and "00068.jpg"). Each part is
 *  cut on its own line (the start at its end, the rest at its start), so the name is cut in the middle, never lost.
 *  @param {string} name The image name.
 *  @returns {{head: string, tail: string}} The two parts; `head` is empty when the name has no separator. */
export function nameParts(name) {
  const text = String(name || '');
  const at = Math.max(text.lastIndexOf('/'), text.lastIndexOf('_'), text.lastIndexOf('-'));
  return at > 0 && at < text.length - 1 ? { head: text.slice(0, at + 1), tail: text.slice(at + 1) } : { head: '', tail: text };
}

/** Large selectable cards for the task. Returns {node, get, set, setMode}; `setMode` tells the Segmentation card
 *  which mode the project has (`semantic` describes regions by class instead of the outline of each object).
 *  @param {string} name The name of the radio group (the ids of the cards start with it).
 *  @param {string|null} [value] The task chosen at first (`detection` when none).
 *  @returns {{node: HTMLElement, get: function(): string, set: function(string): void, setMode: function(string): void}} The picker. */
export function taskPicker(name, value) {
  let current = value ?? 'detection';   // '' chooses none (the New project dialog, as Continuous Learning)
  let segMode = 'instance';
  const node = el('div', { class: 'task-cards', role: 'radiogroup' });
  const draw = () => {
    fill(node,
      ...TASKS.map((task) => {
        const id = `${name}-${task}`;
        const input = el('input', { type: 'radio', name, id, value: task, class: 'sr-only' });
        input.checked = task === current;
        input.addEventListener('change', () => {
          current = task;
          draw();
          node.querySelector(`input[value="${task}"]`).focus();
        });
        return el(
          'label',
          { class: `task-card task-${task}${task === current ? ' selected' : ''}`, for: id },
          input,
          icon(task, 28),
          el('span', { class: 'task-card-title' }, taskName(task)),
          el('span', { class: 'task-card-help' }, t(task === 'segmentation' && segMode === 'semantic' ? 'task.segmentation.help.semantic' : `task.${task}.help`)),
        );
      }),
    );
  };
  draw();
  return {
    node, get: () => current, set: (v) => { current = v; draw(); },
    setMode: (mode) => { segMode = mode; draw(); },
  };
}

/**
 * The type badge: the task color (app.css .task-<type>) always with its icon and its name (#621); a segmentation
 * project adds its mode (`instance` or `semantic`, #1080)
 * @param {string} task The kind of task.
 * @param {string|null} [mode] `instance` or `semantic`, for a segmentation project.
 * @returns {HTMLElement} The badge.
 */
export const taskBadge = (task, mode = null) => el('span', { class: `badge task-badge task-${task}` }, icon(task, 14), taskName(task),
  mode ? ` · ${t(`segmode.${mode}.badge`)}` : null);

/** How far the annotation of a project is (its counts, as the API gives them), in a few words.
 *  @param {{annotated?: number, empty?: number, in_progress?: number}} c The counts of the project (images annotated, images marked empty
 *    and images in progress in the annotator).
 *  @returns {string} The text. */
export function annotationStatus(c) {
  if (c.annotated > 0) return tn('status.annotated', c.annotated);
  if (c.in_progress > 0) return tn('status.in_progress', c.in_progress);   // none finished yet (#3671)
  return c.empty > 0 ? tn('status.empty', c.empty) : t('status.annotations_none');
}

/** A device (``auto``, ``cpu``, ``cuda:N``, ``mps``) as the training dialog and the Pre-annotate tab name it. */
export const deviceName = (d) => (d.startsWith('cuda:') ? t('tr.device_gpu', { n: d.slice(5) }) : tr(`tr.device_${d}`, d));
