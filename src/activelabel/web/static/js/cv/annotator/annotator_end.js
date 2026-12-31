// @ts-check
/* The end of the list on the annotate screen, as Continuous Learning says it: once the image annotated last has no
 * next one in the list (the chip pressed, or the whole queue), a note over the image tells what is left and offers the
 * next step: the images still not annotated, the suggestions that wait for an answer, or Back when all is done.
 * Before, the screen stayed on the image just annotated, the chip showed 0 and the position jumped to the whole queue. */
import { el, fill } from '../../shell/dom.js';
import { t, tn } from '../../shell/i18n.js';

/**
 * What is left once the list ended, and so what the note offers.
 * @param {{todo: number, review: number}} left Images still not annotated, and images whose suggestions wait.
 * @param {boolean} [nextJob] Whether the queue is a job with a next job in its task: once all is annotated, the note
 *   offers that job (#4093, as Continuous Learning), Back stays beside it.
 * @returns {{text: string, action: 'todo'|'review'|'job'|'back'}} The sentence and the next step.
 */
export function endOf(left, nextJob = false) {
  if (left.todo > 0) return { text: tn('annotator.end_todo', left.todo), action: 'todo' };
  if (left.review > 0) return { text: tn('annotator.end_review', left.review), action: 'review' };
  if (nextJob) return { text: t('annotator.end_job_done'), action: 'job' };
  return { text: t('annotator.end_done'), action: 'back' };
}

/**
 * Makes the note of the end of the list (hidden until `show`).
 * @param {{back: string, onTodo: () => void, nextJob?: () => ((() => void)|null)}} o Where Back goes, what shows the
 *   images still not annotated, and the move to the next job of the task (null when there is none).
 * @returns {{element: HTMLElement, show: (left: {todo: number, review: number}, review: string, why?: string) => void, hide: () => void}}
 *   The note, its display from the counts now (with the address of the review and, for a state chip with no image,
 *   why it is empty, said first as Continuous Learning, #4076), and its hiding.
 */
export function endNote(o) {
  const why = el('p', { class: 'annot-end-why', hidden: true });
  const text = el('p', { class: 'annot-end-text' });
  const actions = el('div', { class: 'review-end-actions' });
  const element = el('div', { class: 'review-end annot-end', hidden: true, role: 'status' }, why, text, actions);
  return {
    element,
    show(left, review, reason = '') {
      const toJob = o.nextJob?.() ?? null;
      const end = endOf(left, Boolean(toJob));
      why.textContent = reason;
      why.hidden = !reason;
      text.textContent = end.text;
      const step = {
        todo: () => el('button', { type: 'button', class: 'btn primary', onclick: o.onTodo }, t('annotator.end_show_todo')),
        review: () => el('a', { class: 'btn primary', href: review }, t('pre.review_app')),
        job: () => el('button', { type: 'button', class: 'btn primary', onclick: toJob }, t('annotator.job_next')),
        back: () => el('a', { class: 'btn primary', href: o.back }, t('review.end_back')),
      }[end.action]();
      fill(actions, end.action === 'job' ? [el('a', { class: 'btn', href: o.back }, t('review.end_back')), step] : step);
      element.hidden = false;
    },
    hide() { element.hidden = true; },
  };
}
