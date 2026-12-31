// @ts-check
/* Calls to the JSON API under /api and the texts of its errors (by error code, in the interface language). */
import { I18N, nf, t, tn, tr } from './i18n.js';
import { setConnected } from './online.js';

/* how the interface names the values an error carries (the server sends raw ids, names and numbers) */
const ERROR_PARAMS = {
  runs: (n) => `#${n}`,   // as the screens name the runs (#1772)
  versions: (n) => `v${n}`,
  models: (n) => `m${n}`,
  field: (field) => tr(`error.field.${field}`, field),
  threshold: (name) => tr(`threshold.${name}`, name),   // the label of the field, as in the Limits panel
  file: (file) => file || t('error.this_file'),
  job: (kind) => tr(`job.kind.${kind}.running`, tr(`job.kind.${kind}`, kind)),   // the job that holds the queue (busy_training), still going on (#4035)
  what: (what) => tr(`error.what.${what}`, what),
  technique: (name) => tr(`tr.aug.${name}`, name),   // an augmentation, by its label on the training form
};

/**
 * Adds the ways to name error params that need names the API layer does not know (tasks, tools...).
 * @param {Record<string, (value: any) => string>} namers One function per param key, which writes the value as text.
 */
export function nameErrorParams(namers) {
  Object.assign(ERROR_PARAMS, namers);
}

/**
 * An error's params as texts: numbers formatted, lists joined, known ids named in the interface language.
 * @param {any} params The params of the error (raw ids, names and numbers).
 * @returns {any} The params as texts (an object of strings).
 */
export function errorParams(params) {
  const out = {};
  for (const [key, value] of Object.entries(params || {})) {
    const one = ERROR_PARAMS[key] || ((x) => (typeof x === 'number' ? nf.format(x) : String(x)));
    if (Array.isArray(value)) out[key] = value.filter((x) => typeof x !== 'object').map(one).join(', ');
    else if (value === null || typeof value !== 'object') out[key] = one(value);
  }
  /* an error that names only the first runs and counts them all (#1775) */
  if (Array.isArray(params && params.runs) && typeof params.count === 'number' && params.count > params.runs.length) out.runs += ', …';
  return out;
}

/**
 * One validation problem (HTTP 422): "field: problem", the problem written in the interface language.
 * @param {any} entry One entry of the validation errors (`loc`, `msg`, `type`, `ctx`).
 * @returns {string} The text.
 */
export function validationText(entry) {
  if (!entry || !entry.msg) return JSON.stringify(entry);
  const field = (Array.isArray(entry.loc) ? entry.loc : []).filter((x) => !['body', 'query', 'path'].includes(x) && typeof x === 'string').join(' › ');
  const problem = tr(`error.v.${entry.type}`, entry.msg, errorParams(entry.ctx));
  return field ? `${field}: ${problem}` : problem;
}

/**
 * The text of an error answer: translated by its code (with the params filled in), or, for a code this
 * interface does not know, the server's own text.
 * @param {any} data The answer's JSON (`detail`, `code`, `params`), or null.
 * @param {number} [status] The HTTP status.
 * @returns {string} The text.
 */
export function errorMessage(data, status) {
  const detail = data && data.detail;
  if (Array.isArray(detail)) return detail.map(validationText).join('; ');  // a plain FastAPI 422
  if (data && data.code === 'validation_error' && data.params && Array.isArray(data.params.errors)) {
    return data.params.errors.map(validationText).join('; ');
  }
  const code = data && typeof data.code === 'string' ? data.code : null;
  const counted = data && data.params && typeof data.params.count === 'number';
  if (code && counted && `error.${code}_other` in I18N) return tn(`error.${code}`, data.params.count, errorParams(data.params));
  if (code && `error.${code}` in I18N) return t(`error.${code}`, errorParams(data.params || data));
  return detail ? String(detail) : t('error.http_status', { status: String(status) });  // never a bare "HTTP 500"
}

/**
 * Why a job failed, in the interface language: by its error code (with the params filled in), else the server's own text.
 * @param {any} job The job (`error_code`, `error_params`, `error`).
 * @returns {string} The text.
 */
export function jobFailure(job) {
  const key = `error.${job.error_code}`;
  return job.error_code && key in I18N ? t(key, errorParams(job.error_params)) : job.error;
}

/** The `fiftyone_error` of a result FiftyOne's database did not take (the server's `FIFTYONE_UNAVAILABLE`). */
export const FIFTYONE_UNAVAILABLE = 'fiftyone_unavailable';

/**
 * Why a result did not reach FiftyOne, in the language of the interface: a database that did not answer is one short
 * sentence of its own, without the system's technical text (#3453); any other failure is the sentence with its detail.
 * @param {string} prefix The keys of the result (`sim`, `uniq`, `ts` or `lc`): `<prefix>.fo_down` and `<prefix>.fo_failed`.
 * @param {string} error The `fiftyone_error` of the result.
 * @returns {string} The text.
 */
export function publishFailure(prefix, error) {
  return error === FIFTYONE_UNAVAILABLE ? t(`${prefix}.fo_down`) : t(`${prefix}.fo_failed`, { error });
}

/**
 * An error of a call: the answer's status, code and params, or `offline` when the server did not answer.
 * @typedef {Error & {status?: number, code?: string|null, params?: object, offline?: boolean}} ApiFailure
 */

/**
 * One call to the JSON API under /api.
 * @param {string} method The HTTP method.
 * @param {string} path The path after /api.
 * @param {{json?: unknown, body?: BodyInit|null, signal?: AbortSignal, keepalive?: boolean}} [options] A JSON body, or a
 *   raw one, an abort signal, and whether the call must finish when the page is left (a small body only).
 * @returns {Promise<any>} The answer's JSON, or null when it has none.
 * @throws {ApiFailure} On a network failure or a status that is not 2xx.
 */
export async function api(method, path, { json, body, signal, keepalive = false } = {}) {
  /** @type {RequestInit & {headers: Record<string, string>}} */
  const init = { method, headers: { Accept: 'application/json' }, signal };
  if (keepalive) init.keepalive = true;
  if (json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(json);
  } else if (body) {
    init.body = body;
  }
  let response;
  try {
    response = await fetch(`/api${path}`, init);
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    const lost = /** @type {ApiFailure} */ (new Error(t('common.network_error')));
    lost.offline = true;   // the page shows one warning for it (shell/connection.js), not an error at every read
    setConnected(false);
    throw lost;
  }
  let data = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = null;
    }
  }
  if (!response.ok) throw answerFailure(data, response.status);
  setConnected(true);
  return data;
}

/**
 * The error of an answer that is not 2xx, with its status, code and params.
 * @param {any} data The answer's JSON, or null.
 * @param {number} status The HTTP status.
 * @returns {ApiFailure} The error.
 */
function answerFailure(data, status) {
  const err = /** @type {ApiFailure} */ (new Error(errorMessage(data, status)));
  err.status = status;
  err.code = data && typeof data.code === 'string' ? data.code : null;
  err.params = data && data.params ? data.params : {};
  /* a gateway in front of the server that cannot reach it answers 502/503/504 with no code of ours */
  err.offline = [502, 503, 504].includes(status) && !err.code;
  setConnected(!err.offline);
  return err;
}

/**
 * A POST of a form under /api that says how many of its bytes went (#2291): the same answer and errors as `api`, an
 * AbortError when the signal aborts. Without XMLHttpRequest it is a plain `api` call, with no progress.
 * @param {string} path The path after /api.
 * @param {FormData} form The form.
 * @param {{signal?: AbortSignal, onProgress?: (loaded: number, total: number) => void}} [options] An abort signal and
 *   what hears the bytes sent.
 * @returns {Promise<any>} The answer's JSON, or null when it has none.
 * @throws {ApiFailure} On a network failure or a status that is not 2xx.
 */
export function apiUpload(path, form, { signal, onProgress } = {}) {
  if (typeof XMLHttpRequest === 'undefined') return api('POST', path, { body: form, signal });
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const aborted = () => reject(new DOMException('The upload was cancelled', 'AbortError'));
    if (signal && signal.aborted) { aborted(); return; }
    if (signal) signal.addEventListener('abort', () => xhr.abort(), { once: true });
    if (onProgress) xhr.upload.addEventListener('progress', (e) => { if (e.lengthComputable) onProgress(e.loaded, e.total); });
    xhr.addEventListener('abort', aborted);
    xhr.addEventListener('error', () => {
      const lost = /** @type {ApiFailure} */ (new Error(t('common.network_error')));
      lost.offline = true;
      setConnected(false);
      reject(lost);
    });
    xhr.addEventListener('load', () => settleUpload(xhr, resolve, reject));
    xhr.open('POST', `/api${path}`);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.send(form);
  });
}

/**
 * The answer of an upload: its JSON, or the error of a status that is not 2xx.
 * @param {XMLHttpRequest} xhr The finished request.
 * @param {(data: any) => void} resolve Gets the JSON.
 * @param {(err: ApiFailure) => void} reject Gets the error.
 */
function settleUpload(xhr, resolve, reject) {
  let data = null;
  try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch (e) { data = null; }
  if (xhr.status >= 200 && xhr.status < 300) { setConnected(true); resolve(data); } else reject(answerFailure(data, xhr.status));
}

/** How long a read kept for the next one stays fresh, in milliseconds. */
const SHARE_MS = 5000;

/**
 * Keeps a read that is in flight for the first read of a panel that opens right after: the status line of a step and
 * its table ask for the same page, and the second one takes the first one's answer instead of asking again (#2112).
 *
 * @param {Promise<*>} promise The read.
 * @param {number} [now] The clock, in milliseconds (a stand-in in tests).
 * @returns {{promise: Promise<*>, until: number}} What to keep and give to `takeShared`.
 */
export const shareRead = (promise, now = Date.now()) => ({ promise, until: now + SHARE_MS });

/**
 * The kept read, when there is one and it is still fresh; null otherwise (the caller asks the server).
 *
 * @param {{promise: Promise<*>, until: number}|null|undefined} held What `shareRead` gave.
 * @param {number} [now] The clock, in milliseconds (a stand-in in tests).
 * @returns {Promise<*>|null} The read, with a failure turned into null.
 */
export const takeShared = (held, now = Date.now()) => (held && now <= held.until ? held.promise.catch(() => null) : null);

/**
 * One read for two askers (#2112): the first one to come keeps its request in `holder.firstRead`, the second takes
 * that answer (and asks itself only if it failed or went stale). Once `canShare` is false nothing is kept.
 *
 * @param {{firstRead?: {promise: Promise<*>, until: number}|null}} holder Where the request is kept.
 * @param {boolean} canShare Whether this read is the first one of the panel and the same page as the other's.
 * @param {() => Promise<*>} ask Asks the server.
 * @returns {Promise<*>} The answer.
 */
export async function readOnce(holder, canShare, ask) {
  const kept = canShare ? takeShared(holder.firstRead) : null;
  holder.firstRead = null;
  if (kept) {
    const answer = await kept;
    if (answer) return answer;
  }
  const asked = ask();
  if (canShare) holder.firstRead = shareRead(asked);
  return asked;
}
