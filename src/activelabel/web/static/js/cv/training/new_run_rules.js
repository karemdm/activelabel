// @ts-check
/* The Training step, the new-run dialog: the texts and the rules of its form that need no page (how a list of numbers
 * is written, what a way of starting does, which schedule cannot fit the epochs). */
import { decimalSign, listSeparator, t } from '../../shell/i18n.js';

/** Whether a text that is not a number looks like several numbers written without the list separator of the
 *  language: "0,1,0,2" where the comma is the decimal sign (two commas, digits around them). */
export const listWithoutSeparator = (text) => decimalSign() === ',' && /^\s*-?\d*,\d+,\d/.test(text);

/** Two values as a list of the interface language: "0,1; 0,2" or "0.1, 0.2"; whole numbers ("8; 16") for a setting
 *  that takes only those. */
export const listExample = (whole = false) => (whole ? [8, 16] : [0.1, 0.2]).map((v) => String(v).replace('.', decimalSign())).join(listSeparator());

/** What a way of starting does with this model (#653): the general sentence, then only what is true of it. The
 *  proposal network is in the two-stage R-CNN models only; Ultralytics freezes its first layers for transfer and
 *  trains the whole network at one rate when fine-tuning (no backbone factor); the trainable-layers setting exists
 *  only where the catalogue gives it. `m` is a catalogue model, `start` transfer, finetune or scratch. */
export function startHelpText(m, start) {
  const yolo = m.family === 'ultralytics';
  const has = (name) => (m.params || []).some((p) => p.name === name);
  const parts = [t(`tr.start_${start}_help`)];
  if (start === 'transfer') {
    if (/R-CNN/.test(m.arch || m.label || '')) parts.push(t('tr.start_transfer_rcnn'));
    if (yolo) parts.push(t('tr.start_transfer_yolo'));
  } else if (start === 'finetune') {
    if (yolo) parts.push(t('tr.start_finetune_yolo'));
    else {
      parts.push(t('tr.start_finetune_factor'));
      if (has('trainable_backbone_layers')) parts.push(t('tr.start_finetune_layers'));
    }
  }
  return parts.join(' ');
}

/** The first warmup or patience that cannot fit in the epochs, over every value of the lists (a grid): same rule as the server's
 *  `_check_schedule`. `reads` maps a parameter to its list of numbers. Returns {field, key, value, epochs} or null. */
export function scheduleClash(reads) {
  const epochs = reads.epochs || [];
  if (!epochs.length) return null;
  const shortest = Math.min(...epochs);
  const warmup = reads.warmup_epochs || [];
  if (warmup.length && Math.max(...warmup) > shortest) return { field: 'warmup_epochs', key: 'error.warmup_exceeds_epochs', value: Math.max(...warmup), epochs: shortest };
  const patience = reads.patience || [];
  if (patience.length && Math.max(...patience) >= shortest && Math.max(...patience) > 0) return { field: 'patience', key: 'error.patience_exceeds_epochs', value: Math.max(...patience), epochs: shortest };
  return null;
}

/** Wait after the last change of the new-run form before the server's dry run is asked (milliseconds). */
export const PLAN_DELAY_MS = 400;
