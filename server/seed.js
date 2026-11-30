'use strict';
/* Seed: 2 users and a few files. report.txt / report-copy.txt share every chunk (dedup); report-v2 shares most (CDC). */
const crypto = require('node:crypto');
const { cdcChunks } = require('./lib/chunker');

function prng(seed, len) {
  const out = Buffer.alloc(len);
  let s = seed >>> 0;
  for (let i = 0; i < len; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}
const text = (lines) => Buffer.from(Array.from({ length: lines }, (_, i) => `line ${i}: the quick brown fox ${(i * 7919) % 10007} jumps over the lazy dog\n`).join(''));

async function seed(drive) {
  const now = Date.now();
  drive.run("INSERT INTO users (id, name, email, quota_bytes) VALUES (1, 'alice', 'alice@example.com', ?)", 1024 * 1024 * 1024);
  drive.run("INSERT INTO users (id, name, email, quota_bytes) VALUES (2, 'bob', 'bob@example.com', ?)", 256 * 1024 * 1024);
  const docs = drive.mkdir(1, 'Documents', null);
  const photos = drive.mkdir(1, 'Photos', null);
  const report = text(9000);
  const up = (name, parent, buf, opts) => drive.uploadBuffer(1, name, parent, buf, { chunks: cdcChunks(buf), mime: name.endsWith('.txt') ? 'text/plain' : 'application/octet-stream', ...opts });
  await up('report.txt', docs.id, report);
  await up('report-copy.txt', docs.id, report);
  await up('notes.md', docs.id, Buffer.from('# Notes\n\n- chunk the file\n- hash the chunks\n- upload only what is missing\n'));
  await up('photo-1.bin', photos.id, prng(1, 2.5 * 1024 * 1024));
  await up('photo-2.bin', photos.id, prng(2, 1.2 * 1024 * 1024), { cls: 'warm' });
  await drive.uploadBuffer(1, 'report.txt', docs.id, Buffer.concat([report, Buffer.from('\nappendix: one new paragraph added at the end\n')]), { chunks: cdcChunks(Buffer.concat([report, Buffer.from('\nappendix: one new paragraph added at the end\n')])), mime: 'text/plain' });
  void now;
  drive.events.push('seed', 'seeded 2 users (alice, bob), 2 folders, 5 files (report.txt has 2 versions; report-copy.txt dedups against it)');
}
module.exports = { seed, prng, text };
