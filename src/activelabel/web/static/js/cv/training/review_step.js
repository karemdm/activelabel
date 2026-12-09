// @ts-check
/* The Training step, the last step of the new-run dialog (#957): each training the run will queue with the values
 * its config.yaml will hold (the model's own defaults included), what to know before it starts, and the
 * config.yaml itself to download. The server's plan (`review` of POST /training/plan) gives everything. */
import { el, icon } from '../../shell/dom.js';
import { listSeparator, t, tr } from '../../shell/i18n.js';
import { choiceName, paramName, paramText } from './run_format.js';

/** The settings shown for every training, in the order of the server's review. */
export const REVIEW_PARAMS = ['lr', 'batch_size', 'optimizer', 'image_size', 'augmentation', 'epochs'];

/** The text of one warning of the review: `{code, params}` from the server. */
export function reviewWarning(w) {
  const p = w.params || {};
  if (w.code === 'double_compensation') return t('tr.double_compensation_some', p);
  if (w.code === 'licence') return t('tr.review_licence', { name: p.name, models: (p.models || []).join(listSeparator()) });
  if (w.code === 'few_val_images') return t('tr.alert.few_val_images', p);
  return tr(`tr.review_${w.code}`, w.code, p);
}

/** One cell of a training: its value, "(default)" when the model's own default is used. */
function cell(child, name) {
  if (!(name in child.params)) return el('td', null, '–');
  const custom = name === 'augmentation' && child.augmentations.length ? `: ${child.augmentations.map(choiceName).join(listSeparator())}` : '';
  const text = `${paramText(child.params[name])}${custom}`;
  return el('td', null, child.defaults.includes(name) ? [text, ' ', el('span', { class: 'muted' }, t('tr.review_default'))] : text);
}

function childRow(child) {
  const fold = child.fold == null ? '' : ` · ${t('ds.fold', { n: Number(child.fold) + 1 })}`;
  return el('tr', null,
    el('th', { scope: 'row' }, child.id),
    el('td', { class: 'tr-review-model' }, `${child.label}${fold}`),
    ...REVIEW_PARAMS.map((name) => cell(child, name)));
}

/** Save the config.yaml text as a file. */
export function downloadYaml(text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/x-yaml;charset=utf-8' }));
  const a = el('a', { href: url, download: 'config.yaml', hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** The nodes of the review: the trainings table, the warnings and the download button. */
export function reviewNodes(review) {
  const warnings = review.warnings || [];
  return [
    el('h3', { class: 'section-title', id: 'tr-review-title' }, t('tr.review_title')),
    el('p', { class: 'muted' }, t('tr.review_intro')),
    el('div', { class: 'tr-table-wrap' }, el('table', { class: 'tr-table tr-review-table', 'aria-labelledby': 'tr-review-title' },
      el('thead', null, el('tr', null,
        el('th', { scope: 'col' }, t('tr.review_training')),
        el('th', { scope: 'col', class: 'tr-review-model' }, t('tr.model')),
        ...REVIEW_PARAMS.map((name) => el('th', { scope: 'col' }, paramName(name))))),
      el('tbody', null, ...(review.children || []).map(childRow)))),
    warnings.length
      ? el('ul', { class: 'tr-warnings', 'data-testid': 'tr-review-warnings' }, ...warnings.map((w) => el('li', null, icon('warning', 14), el('span', null, reviewWarning(w)))))
      : el('p', { class: 'hint ok' }, t('tr.review_no_warnings')),
    el('p', null, el('button', { type: 'button', class: 'btn small', 'data-act': 'yaml', onclick: () => downloadYaml(review.config_yaml || '') }, icon('download', 16), t('tr.review_yaml'))),
  ];
}
