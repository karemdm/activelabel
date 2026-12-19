// @ts-check
/* The names of the tasks that the Annotations step mentions (the scope of a session or of a comparison): read by id when
 * they are needed, so the step never reads every task of a big project. */
import { tasksById } from '../shell/task_picker.js';

/**
 * The name of a task already learned.
 * @param {{taskNames?: Map<number, string>}} ctx The page's shared state.
 * @param {number} id The task.
 * @returns {string|undefined} Its name, or undefined while it is not known.
 */
export const taskName = (ctx, id) => (ctx.taskNames ? ctx.taskNames.get(id) : undefined);

/**
 * Reads the names of the tasks not known yet.
 * @param {{taskNames?: Map<number, string>}} ctx The page's shared state (its `taskNames` grows).
 * @param {number} projectId The project.
 * @param {(number|null|undefined)[]} ids The tasks wanted.
 * @returns {Promise<boolean>} Whether a name was learned (then what shows it is drawn again).
 */
export async function learnTaskNames(ctx, projectId, ids) {
  const names = ctx.taskNames || (ctx.taskNames = new Map());
  const missing = [...new Set(ids.filter((id) => id != null && !names.has(id)))];
  if (!missing.length) return false;
  let found = [];
  try { found = await tasksById(projectId, missing); } catch { return false; }   // the step shows "#2" meanwhile
  for (const task of found) names.set(task.id, task.name);
  return found.length > 0;
}
