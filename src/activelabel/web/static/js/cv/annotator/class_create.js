// @ts-check
/* Classes made from the annotator (#3551): a project may start without classes (the field is optional), so the picker
 * creates one from the text typed, and a drawing tool pressed before any class exists says what to do instead of staying
 * silent. */
import { api } from '../../shell/api.js';
import { t } from '../../shell/i18n.js';
import { toast, toastError } from '../../shell/toast.js';

/** The tools that do not draw, so a press with them needs no class. */
const NO_DRAWING = ['select', 'pan'];

/**
 * Adds a class to the project and to the picker. The list of the project is changed in place, so the shape editors
 * that hold it see the new class.
 * @param {{project: {id: number, classes: string[], class_colors?: Record<string, string>}, picker: {setClasses: (names: string[], colors?: Record<string, string>) => void}}} a The state of the screen.
 * @param {string} name The new class.
 * @returns {Promise<boolean>} Whether the class was created (a refusal is shown as a message).
 */
export async function addClass(a, name) {
  try {
    const next = await api('PATCH', `/projects/${a.project.id}`, { json: { classes: [...a.project.classes, name] } });
    a.project.classes.splice(0, a.project.classes.length, ...next.classes);
    a.project.class_colors = next.class_colors;
    a.picker.setClasses(a.project.classes, a.project.class_colors);
    toast(t('picker.created', { name }));
    return true;
  } catch (err) {
    toastError(err);
    return false;
  }
}

/**
 * Tells a person who presses a drawing tool on an image of a project without classes what to do first.
 * @param {{canvas: {element: HTMLElement}, project: {classes: string[]}, tool?: string, shapes?: {tool?: () => string}|null, picker: {focusSearch: () => void}}} a The state of the screen.
 */
export function watchNoClass(a) {
  a.canvas.element.addEventListener('pointerdown', () => {
    const tool = a.shapes?.tool?.() ?? a.tool;
    if (a.project.classes.length || !tool || NO_DRAWING.includes(tool)) return;
    toast(t('annotator.need_class'));
    a.picker.focusSearch();
  }, { capture: true });   // before the shape layers, which stop the press
}
