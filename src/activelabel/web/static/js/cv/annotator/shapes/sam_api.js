// @ts-check
/* The requests of click-to-segment (#1666) to the server (web/api/model/sam_click.py): list the networks, prepare the
 * images (the encoder runs in a job of the queue; the first time the answer is 409 `sam_consent_required` until the
 * person confirmed the download), decode a prompt on a prepared image, outline the chosen mask, start loading the
 * decoder when the annotator opens (#3411; the answer may wait for the load to end, #3496), stop the warm workers.
 * The network is SAM 2.1 Tiny or MobileSAM, as in Continuous Learning (#4089, components/shapes/sam-config.js
 * `ENGINE_KEY`): the choice is kept in the browser, so every screen of every project starts with the last one. */
import { api } from '../../../shell/api.js';
import { readItem, writeItem } from '../../../shell/storage.js';

/** The default network: SAM 2.1 Tiny (the default of the server). */
export const SAM_MODEL = 'sam2.1-tiny';
/** The networks offered, in the order of the picker. */
export const SAM_MODELS = [SAM_MODEL, 'mobilesam'];
/** Where the network chosen is kept in the browser. */
export const MODEL_KEY = 'activelabel.sam_model';

/**
 * The network chosen last (the default when none was, or the one kept is not offered any more).
 * @param {import('../../../shell/storage.js').Store} [store] Where the choice is kept (default: localStorage).
 * @returns {string} Its key.
 */
export function savedModel(store = undefined) {
  const kept = readItem(MODEL_KEY, SAM_MODEL, store);
  return SAM_MODELS.includes(String(kept)) ? String(kept) : SAM_MODEL;
}

/**
 * The requests of a project, with the network in use.
 * @param {number|string} projectId The project.
 * @param {(method: string, path: string, o?: object) => Promise<any>} [call] The request (a stand-in in tests).
 * @param {import('../../../shell/storage.js').Store} [store] Where the network chosen is kept (default: localStorage).
 * @returns {{
 *   model: () => string,
 *   setModel: (key: string) => void,
 *   models: () => Promise<{models: Array<{key: string, label: string, licence: string}>}>,
 *   prepare: (images: string[], consent?: boolean) => Promise<{ready: Record<string, boolean>, job: any, loaded?: boolean}>,
 *   decode: (image: string, prompt: {points: number[][], box: number[]|null}) => Promise<{candidates: any[], best: number}>,
 *   outline: (mask: object, simplify: number) => Promise<{objects: any[]}>,
 *   warm: (wait?: number) => Promise<{loaded: boolean, loading: boolean}>,
 *   close: () => Promise<any>,
 * }} The requests (`model`: the network in use; `setModel`: use and keep another one).
 */
export function samApi(projectId, call = api, store = undefined) {
  const base = `/projects/${encodeURIComponent(String(projectId))}/sam`;
  let model = savedModel(store);
  return {
    model: () => model,
    setModel(key) { model = key; writeItem(MODEL_KEY, key, store); },
    models: () => call('GET', base),
    prepare: (images, consent = false) => call('POST', `${base}/prepare`, { json: { images, model, consent } }),
    decode: (image, prompt) => call('POST', `${base}/decode`, { json: { image, model, points: prompt.points, box: prompt.box } }),
    outline: (mask, simplify) => call('POST', `${base}/outline`, { json: { mask, simplify } }),
    warm: (wait = 0) => call('POST', `${base}/warm`, { json: { model, wait } }),
    close: () => call('POST', '/sam/close'),
  };
}
