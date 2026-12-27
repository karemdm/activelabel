// @ts-check
/* Unhandled errors of the page go to the server log (POST /api/client-errors, #849), so the diagnostics
 * package tells what failed in the browser too. At most MAX_REPORTS per page, each different error once;
 * a report that cannot be sent is dropped (never a toast, never a second error). */

/** The most error reports one page sends (the rest of a burst is dropped). */
export const MAX_REPORTS = 10;
const LIMITS = { message: 2000, source: 500, stack: 8000, page: 500 };

/**
 * A value as text, cut to at most `size` characters (empty for null or undefined).
 * @param {any} text The value to cut.
 * @param {number} size The most characters kept.
 * @returns {string} The cut text.
 */
const cut = (text, size) => String(text == null ? '' : text).slice(0, size);

/**
 * Sends one error report to the server; the request outlives the page (`keepalive`).
 * @param {object} body The report.
 * @returns {Promise<Response>} The request.
 */
const post = (body) => fetch('/api/client-errors', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true,
});

/**
 * The body of a report for an `error` or `unhandledrejection` event; null for an event with nothing to tell.
 * @param {any} event The `error` or `unhandledrejection` event.
 * @param {string} [page] The path of the page.
 * @returns {Record<string, any>|null} The report, or null.
 */
export function errorReport(event, page = '') {
  if (!event) return null;
  if (event.type === 'unhandledrejection') {
    const reason = event.reason;
    const message = reason && reason.message ? reason.message : String(reason);
    return { kind: 'unhandledrejection', message: cut(message, LIMITS.message), stack: cut(reason && reason.stack, LIMITS.stack), page: cut(page, LIMITS.page) };
  }
  if (!event.message && !event.error) return null;  // a resource that failed to load: the server log has the request
  return {
    kind: 'error',
    message: cut(event.message || (event.error && event.error.message), LIMITS.message),
    source: cut(event.filename, LIMITS.source),
    line: Math.max(0, Number(event.lineno) || 0),
    column: Math.max(0, Number(event.colno) || 0),
    stack: cut(event.error && event.error.stack, LIMITS.stack),
    page: cut(page, LIMITS.page),
  };
}

/**
 * Start sending the unhandled errors of `target` (the window). Returns the function that reports one event.
 * @param {Window} [target] Where to listen (the window by default).
 * @param {(body: object) => any} [send] Sends one report (a request to the server by default).
 * @returns {(event: any) => void} The function that reports one event.
 */
export function watchErrors(target = window, send = post) {
  const seen = new Set();
  const report = (event) => {
    const body = errorReport(event, target.location ? target.location.pathname : '');
    if (!body || seen.size >= MAX_REPORTS) return;
    const key = `${body.kind}|${body.message}|${body.source || ''}|${body.line || 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    try {
      Promise.resolve(send(body)).catch(() => {});
    } catch (err) { /* dropped: reporting must never fail the page */ }
  };
  target.addEventListener('error', report);
  target.addEventListener('unhandledrejection', report);
  return report;
}
