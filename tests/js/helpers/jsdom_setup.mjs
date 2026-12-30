/**
 * What every jsdom of the tests lacks (#3786): a canvas that draws, and a window that opens tabs. Without it jsdom
 * answers `Not implemented: HTMLCanvasElement.prototype.getContext` and `window.open` with an error line for every
 * call, and those lines hide a real error in the log. `npm run test:js` loads this file with `--import`; a test that
 * needs the stand-in loads it itself (it does its work once).
 *
 * The 2D context is a stand-in that keeps what the code gave it: `images` has every `putImageData` (their pixels in
 * `data`), `calls` the name and arguments of every other call. It answers `createImageData`/`getImageData` with a
 * real buffer and every other method with nothing.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MARK = Symbol.for('activelabel.jsdom_setup');

/**
 * The 2D context of a canvas: a recorder.
 * @param {HTMLCanvasElement} canvas The canvas it belongs to.
 * @returns {Record<string, any>} The context.
 */
export function recordingContext(canvas) {
  const images = [];
  const calls = [];
  const own = {
    canvas, images, calls,
    createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    getImageData: (x, y, width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData: (image, x, y) => { images.push({ image, x, y, data: image.data, width: image.width, height: image.height }); },
    measureText: (text) => ({ width: String(text).length * 6 }),
  };
  return new Proxy(own, {
    get: (target, name) => {
      if (name in target || typeof name === 'symbol') return target[name];   // a symbol is jsdom looking for its own wrapper
      return (...args) => { calls.push([name, ...args]); };
    },
    set: (target, name, value) => { target[name] = value; return true; },
  });
}

/**
 * Installs the stand-ins in jsdom (once per process).
 * @returns {void}
 */
function install() {
  if (globalThis[MARK]) return;
  globalThis[MARK] = true;
  const original = require('jsdom/lib/jsdom/browser/not-implemented.js');
  const quiet = new Set(['window.open']);
  require.cache[require.resolve('jsdom/lib/jsdom/browser/not-implemented.js')].exports = (name, window) => {
    if (!quiet.has(name)) original(name, window);   // any other missing feature still says so
  };
  require('jsdom');   // all of jsdom first: its parts load one into the other in an order of their own
  const { implementation } = require('jsdom/lib/jsdom/living/nodes/HTMLCanvasElement-impl.js');
  implementation.prototype.getContext = function getContext(kind) {
    if (kind !== '2d') return null;
    this._standIn ??= recordingContext(this);
    return this._standIn;
  };
}

install();
