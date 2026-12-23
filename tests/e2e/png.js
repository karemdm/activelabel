'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/**
 * Writes a small RGB PNG with a diagonal gradient; every `seed` gives a different picture, so the app does not
 * reject the files as duplicates.
 *
 * @param {string} file Where to write it.
 * @param {number} seed Any number: changes the colours.
 * @param {number} [size] Width and height in pixels.
 * @returns {string} The same path.
 */
function writePng(file, seed, size = 64) {
  const rows = [];
  for (let y = 0; y < size; y += 1) {
    const row = Buffer.alloc(1 + size * 3); // first byte: filter type 0 (none)
    for (let x = 0; x < size; x += 1) {
      row[1 + x * 3] = (x * 4 + seed * 70) % 256;
      row[2 + x * 3] = (y * 4 + seed * 40) % 256;
      row[3 + x * 3] = ((x + y) * 2 + seed * 90) % 256;
    }
    rows.push(row);
  }
  return savePng(file, rows, size);
}

/**
 * Writes the PNG of already built rows.
 *
 * @param {string} file Where to write it.
 * @param {Buffer[]} rows The scanlines, each with its filter byte.
 * @param {number} size Width and height in pixels.
 * @returns {string} The same path.
 */
function savePng(file, rows, size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  const data = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

/**
 * Writes a PNG of one flat grey (0 is black): the app measures it as a dark, low-contrast, blurry image, so Curation
 * has a problem to list.
 *
 * @param {string} file Where to write it.
 * @param {number} grey The grey level, 0 to 255.
 * @param {number} [size] Width and height in pixels.
 * @returns {string} The same path.
 */
function writeFlatPng(file, grey, size = 64) {
  const row = Buffer.alloc(1 + size * 3, grey);
  row[0] = 0;
  return savePng(file, Array.from({ length: size }, () => row), size);
}

module.exports = { writePng, writeFlatPng };
