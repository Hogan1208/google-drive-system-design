'use strict';
/* Chunking: fixed-size and content-defined (gear rolling hash). The browser UI (app.html) embeds the identical algorithm. */
const crypto = require('node:crypto');

const GEAR = (() => {
  let s = 0x9e3779b9;
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = s;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    t[i] = (x ^ (x >>> 14)) >>> 0;
  }
  return t;
})();

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function fixedChunks(buf, size = 1 << 20) {
  const out = [];
  for (let o = 0; o < buf.length; o += size) out.push(buf.subarray(o, Math.min(buf.length, o + size)));
  return out;
}

/** Content-defined chunking: cut where (hash & mask) == 0 after `min` bytes, force a cut at `max`. Demo scale (avg 256 KiB); production avg is 4 MiB. */
function cdcChunks(buf, { min = 64 << 10, avg = 256 << 10, max = 1 << 20 } = {}) {
  const mask = (1 << Math.round(Math.log2(avg))) - 1;
  const out = [];
  let start = 0;
  let h = 0;
  for (let i = 0; i < buf.length; i++) {
    h = ((h << 1) + GEAR[buf[i]]) >>> 0;
    const len = i - start + 1;
    if ((len >= min && (h & mask) === 0) || len >= max) {
      out.push(buf.subarray(start, i + 1));
      start = i + 1;
      h = 0;
    }
  }
  if (start < buf.length) out.push(buf.subarray(start));
  return out;
}

function manifestOf(chunks) {
  return chunks.map((c) => ({ id: sha256(c), bytes: c.length }));
}

module.exports = { fixedChunks, cdcChunks, manifestOf, sha256, GEAR };
