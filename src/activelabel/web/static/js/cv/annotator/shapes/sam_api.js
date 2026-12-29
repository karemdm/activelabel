// @ts-check
/* The requests of click-to-segment (#1666) to the server (web/api/model/sam_click.py): prepare the images (the
 * encoder runs in a job of the queue; the first time the answer is 409 `sam_consent_required` until the person
 * confirmed the download), decode a prompt on a prepared image, outline the chosen mask, start loading the decoder
 * when the annotator opens (#3411; the answer may wait for the load to end, #3496), stop the warm workers. */
import { api } from '../../../shell/api.js';

/** The model used: SAM 2.1 Tiny (the default of the server). */
export const SAM_MODEL = 'sam2.1-tiny';

/**
 * The requests of a project.
 * @param {number|string} projectId The project.
 * @param {(method: string, path: string, o?: object) => Promise<any>} [call] The request (a stand-in in tests).
 * @returns {{
 *   prepare: (images: string[], consent?: boolean) => Promise<{ready: Record<string, boolean>, job: any, loaded?: boolean}>,
 *   decode: (image: string, prompt: {points: number[][], box: number[]|null}) => Promise<{candidates: any[], best: number}>,
 *   outline: (mask: object, simplify: number) => Promise<{objects: any[]}>,
 *   warm: (wait?: number) => Promise<{loaded: boolean, loading: boolean}>,
 *   close: () => Promise<any>,
 * }} The requests.
 */
export function samApi(projectId, call = api) {
  const base = `/projects/${encodeURIComponent(String(projectId))}/sam`;
  return {
    prepare: (images, consent = false) => call('POST', `${base}/prepare`, { json: { images, model: SAM_MODEL, consent } }),
    decode: (image, prompt) => call('POST', `${base}/decode`, { json: { image, model: SAM_MODEL, points: prompt.points, box: prompt.box } }),
    outline: (mask, simplify) => call('POST', `${base}/outline`, { json: { mask, simplify } }),
    warm: (wait = 0) => call('POST', `${base}/warm`, { json: { model: SAM_MODEL, wait } }),
    close: () => call('POST', '/sam/close'),
  };
}
