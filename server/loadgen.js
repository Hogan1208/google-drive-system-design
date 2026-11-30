#!/usr/bin/env node
'use strict';
/*
 * Load generator: N concurrent uploaders (some content duplicated across files), then downloads everything and compares hashes.
 *   node server/loadgen.js [--url http://localhost:7272] [--clients 8] [--files 6] [--size-kib 768] [--dup 0.4] [--user alice]
 */
const crypto = require('node:crypto');
const { cdcChunks, sha256 } = require('./lib/chunker');

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const [k, v] = a.slice(2).split('=');
  args[k] = v !== undefined ? v : process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : true;
}
const url = args.url || process.env.URL || 'http://localhost:7272';
const clients = Number(args.clients || 8);
const perClient = Number(args.files || 6);
const sizeKiB = Number(args['size-kib'] || 768);
const dup = Number(args.dup ?? 0.4);
const user = args.user || 'alice';

const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0);
const api = async (method, path, body, raw) => {
  const r = await fetch(url + path + (path.includes('?') ? '&' : '?') + 'user=' + user, { method, body: raw ? body : body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${await r.text()}`);
  return r.json();
};

async function main() {
  const run = crypto.randomBytes(3).toString('hex');
  const folder = await api('POST', '/api/files', { name: `loadgen-${run}`, is_folder: true });
  const shared = Array.from({ length: 4 }, () => crypto.randomBytes(sizeKiB * 1024)); // the "popular" content
  const commitMs = [];
  const done = [];
  let bytes = 0, chunksSent = 0, chunksSkipped = 0;
  const t0 = performance.now();
  async function client(ci) {
    for (let i = 0; i < perClient; i++) {
      const buf = Math.random() < dup ? shared[(ci + i) % shared.length] : crypto.randomBytes(sizeKiB * 1024);
      const parts = cdcChunks(buf);
      const list = parts.map((p) => ({ id: sha256(p), bytes: p.length }));
      const up = await api('POST', '/api/uploads', { name: `c${ci}-f${i}.bin`, parent_id: folder.id, size: buf.length, chunks: list });
      const need = new Set(up.missing);
      chunksSkipped += list.length - need.size;
      const todo = parts.filter((p, idx) => need.has(list[idx].id) && list.findIndex((x) => x.id === list[idx].id) === idx);
      for (let k = 0; k < todo.length; k += 4) await Promise.all(todo.slice(k, k + 4).map((p) => api('PUT', `/api/uploads/${up.upload_id}/chunks/${sha256(p)}`, p, true)));
      chunksSent += todo.length;
      const c0 = performance.now();
      const res = await api('POST', `/api/uploads/${up.upload_id}/commit`, { sha256: sha256(buf) });
      commitMs.push(performance.now() - c0);
      bytes += buf.length;
      done.push({ id: res.file_id, sha: sha256(buf), size: buf.length });
    }
  }
  await Promise.all(Array.from({ length: clients }, (_, i) => client(i)));
  const upSec = (performance.now() - t0) / 1000;

  const d0 = performance.now();
  let bad = 0, dbytes = 0;
  const queue = done.slice();
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let f; (f = queue.pop()); ) {
      const r = await fetch(`${url}/api/files/${f.id}/content?user=${user}`);
      const buf = Buffer.from(await r.arrayBuffer());
      dbytes += buf.length;
      if (r.status !== 200 || sha256(buf) !== f.sha) bad++;
    }
  }));
  const dSec = (performance.now() - d0) / 1000;
  const status = await (await fetch(url + '/api/status')).json();
  commitMs.sort((a, b) => a - b);
  console.log(`\nmini-Drive load test @ ${url}`);
  console.log(`  uploaders        ${clients} concurrent × ${perClient} files × ${sizeKiB} KiB (${Math.round(dup * 100)}% from a shared pool)`);
  console.log(`  upload           ${done.length} files, ${(bytes / 1e6).toFixed(1)} MB logical in ${upSec.toFixed(2)} s  → ${(bytes / 1e6 / upSec).toFixed(1)} MB/s logical`);
  console.log(`  chunks           ${chunksSent} sent, ${chunksSkipped} skipped by dedup (${((100 * chunksSkipped) / Math.max(1, chunksSent + chunksSkipped)).toFixed(0)}% of declared)`);
  console.log(`  commit latency   p50 ${pct(commitMs, 50).toFixed(1)} ms   p95 ${pct(commitMs, 95).toFixed(1)} ms   p99 ${pct(commitMs, 99).toFixed(1)} ms   (single SQLite txn)`);
  console.log(`  download         ${(dbytes / 1e6).toFixed(1)} MB in ${dSec.toFixed(2)} s → ${(dbytes / 1e6 / dSec).toFixed(1)} MB/s`);
  console.log(`  verify           ${done.length - bad}/${done.length} files hash-identical after download ${bad ? '❌' : '✅'}`);
  console.log(`  server dedup     logical ${(status.dedup.logical_bytes / 1e6).toFixed(1)} MB / unique ${(status.dedup.unique_bytes / 1e6).toFixed(1)} MB = ratio ${status.dedup.dedup_ratio}; physical ${(status.dedup.physical_bytes / 1e6).toFixed(1)} MB (overhead ${status.dedup.overhead_factor}x)\n`);
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.error(e.message); process.exit(1); });
