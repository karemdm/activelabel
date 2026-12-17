// @ts-check
/* Starts the browser download of a file the server serves at an address. */

/**
 * Clicks a hidden download link for `url`.
 * @param {string} url Where the file is served.
 * @returns {void}
 */
export function downloadFile(url) {
  const link = document.createElement('a');
  link.href = url;
  link.download = '';
  document.body.appendChild(link);
  link.click();
  link.remove();
}
