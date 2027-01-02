// @ts-check
/* The task the Curation step is limited to (#2422): a Task picker at the top, the same as the gallery's, and the
 * query the server takes to count only that task's images ("All tasks" is the whole project). */
import { taskPicker, tasksById, tasksPath } from '../../shell/task_picker.js';
import { api } from '../../shell/api.js';
import { el } from '../../shell/dom.js';
import { t } from '../../shell/i18n.js';

/**
 * The query parameter of a task scope, to join to an address.
 * @param {number|null|undefined} task The task, or null for the whole project.
 * @returns {string} `task=2`, or an empty string.
 */
export function taskQuery(task) {
  return task != null ? `task=${task}` : '';
}

/**
 * Adds the task scope to an address of the API.
 * @param {string} path The address, with or without a query.
 * @param {number|null|undefined} task The task, or null for the whole project.
 * @returns {string} The address with `task=` when a task is chosen.
 */
export function withTask(path, task) {
  if (task == null) return path;
  return `${path}${path.includes('?') ? '&' : '?'}${taskQuery(task)}`;
}

/**
 * The task picker bar at the top of Curation. It is hidden while the project has a single task (every task says the
 * same), unless a task is chosen.
 * @param {object} o
 * @param {number} o.projectId The project.
 * @param {(task: number|null) => void} o.onChange Called with the task picked (null: all tasks).
 * @returns {{node: HTMLElement, set: (task: number|null) => Promise<void>, load: () => Promise<void>, name: () => string}} The
 *   bar: `set` shows a task chosen from the address (and reads its name; one the project lacks goes back to every task), `load` reads how many tasks there are, `name`
 *   gives the name of the task chosen ('' for every task).
 */
export function scopeBar({ projectId, onChange }) {
  const node = el('div', { class: 'cur-scope task-pickers', role: 'group', 'aria-label': t('tasks.filter_task'), hidden: true });
  let chosen = null;
  let chosenName = '';
  let count = 0;
  const picker = taskPicker({ projectId, id: 'cur-scope-task', allText: t('tasks.filter_all_tasks'),
    onPick: (task) => { chosen = task ? task.id : null; chosenName = task ? task.name : ''; onChange(chosen); show(); } });
  node.append(picker.node);
  const show = () => { node.hidden = count < 2 && chosen == null; };
  return {
    node,
    name: () => chosenName,
    async set(task) {
      chosen = task;
      chosenName = task == null ? '' : `#${task}`;
      picker.setValue(task == null ? null : { name: `#${task}` });
      show();
      if (task == null) return;
      try {
        const [found] = await tasksById(projectId, [task]);
        if (chosen !== task) return;
        if (found) { picker.setValue(found); chosenName = found.name; return; }
        chosen = null; chosenName = ''; picker.setValue(null); show(); onChange(null);   // a task the project does not have: back to every task (#4577)
      } catch { /* the picker shows the task by its id */ }
    },
    async load() {
      try {
        const page = await api('GET', tasksPath(projectId, '', 0));
        count = Number(page.count ?? page.total) || 0;
      } catch { count = 0; }
      show();
    },
  };
}
