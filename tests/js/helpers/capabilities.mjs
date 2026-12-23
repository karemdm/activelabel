/* The capabilities the server sends for each task (#1915), copied from `Task.capabilities` into
   capabilities.json; tests/activelabel/labels/test_tasks.py checks that the copy is still the server's. */
import { readFileSync } from 'node:fs';

/** The capabilities of each task, by task. */
export const CAPABILITIES = JSON.parse(readFileSync(new URL('./capabilities.json', import.meta.url), 'utf-8'));

/** Every task, in the order the server lists them. */
export const TASKS = Object.keys(CAPABILITIES);

/**
 * A project of a task as the server sends it: its task and capabilities, plus any other field.
 * @param {string} task The task.
 * @param {Object} [fields] Other fields of the project.
 * @returns {Object} The project.
 */
export function projectOf(task, fields = {}) {
  return { task, capabilities: CAPABILITIES[task], ...fields };
}
