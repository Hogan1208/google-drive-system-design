'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { startServer } = require('../index');
const { cdcChunks, fixedChunks, sha256 } = require('../lib/chunker');

let n = 0;
async function boot(extra = {}) {
  const dataDir = path.join(__dirname, '..', 'data', `test-${process.pid}-${++n}`);
  const app = await startServer({ dataDir, reset: true, port: 0, jobs: false, seed: false, ...extra });
  await app.ready;
  app.drive.run("INSERT INTO users (id, name, email, quota_bytes) VALUES (1, 'alice', 'a@x', 100000000)");
  app.drive.run("INSERT INTO users (id, name, email, quota_bytes) VALUES (2, 'bob', 'b@x', 100000000)");
  app.base = `http://localhost:${app.server.address().port}`;
  const close = app.close;
  app.close = async () => { await close(); fs.rmSync(dataDir, { recursive: true, force: true }); };
  return app;
}
const rnd = (len) => crypto.randomBytes(len);
const upload = (app, name, buf, opts = {}) => app.drive.uploadBuffer(1, name, null, buf, { chunks: fixedChunks(buf, 64 * 1024), ...opts });
const download = async (app, id, headers = {}, q = '') => {
  const r = await fetch(`${app.base}/api/files/${id}/content?user=alice${q}`, { headers });
  return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
};

test('chunk + hash roundtrip: fixed and content-defined chunks reassemble to the original', () => {
  const buf = rnd(700 * 1024);
  for (const parts of [fixedChunks(buf, 100000), cdcChunks(buf, { min: 4096, avg: 16384, max: 65536 })]) {
    assert.equal(Buffer.concat(parts).compare(buf), 0);
    assert.equal(sha256(Buffer.concat(parts)), sha256(buf));
  }
  const cdc = cdcChunks(buf, { min: 4096, avg: 16384, max: 65536 });
  assert.ok(cdc.every((c) => c.length <= 65536) && cdc.length > 5);
});

test('CDC is shift-resistant: inserting a byte at the front keeps almost all chunk hashes', () => {
  const buf = rnd(600 * 1024);
  const opt = { min: 4096, avg: 16384, max: 65536 };
  const a = new Set(cdcChunks(buf, opt).map(sha256));
  const b = cdcChunks(Buffer.concat([Buffer.from([7]), buf]), opt).map(sha256);
  assert.ok(b.filter((h) => a.has(h)).length / b.length > 0.8);
});

test('upload → commit → download roundtrip over HTTP, with Range', async () => {
  const app = await boot();
  try {
    const buf = rnd(400 * 1024 + 123);
    const r = await upload(app, 'a.bin', buf);
    assert.equal(r.version, 1);
    const full = await download(app, r.file_id);
    assert.equal(sha256(full.body), sha256(buf));
    const part = await download(app, r.file_id, { Range: 'bytes=70000-140000' });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 70000-140000/${buf.length}`);
    assert.equal(part.body.compare(buf.subarray(70000, 140001)), 0);
    const tail = await download(app, r.file_id, { Range: 'bytes=-100' });
    assert.equal(tail.body.compare(buf.subarray(buf.length - 100)), 0);
  } finally { await app.close(); }
});

test('dedup: identical content stores zero new chunks; refcounts add up', async () => {
  const app = await boot();
  try {
    const buf = rnd(300 * 1024);
    await upload(app, 'one.bin', buf);
    const before = app.drive.get('SELECT COUNT(*) AS n FROM chunks').n;
    const up = app.drive.createUpload(1, { name: 'two.bin', size: buf.length, chunks: fixedChunks(buf, 64 * 1024).map((c) => ({ id: sha256(c), bytes: c.length })) });
    assert.equal(up.missing.length, 0);
    assert.equal(up.dedup_hits, up.chunk_count);
    app.drive.commit(1, up.upload_id);
    assert.equal(app.drive.get('SELECT COUNT(*) AS n FROM chunks').n, before);
    assert.ok(app.drive.all('SELECT refcount FROM chunks').every((c) => c.refcount === 2));
    const s = app.drive.dedupStats();
    assert.equal(s.dedup_ratio, 2);
  } finally { await app.close(); }
});

test('resumable upload: failed mid-way, GET shows bitmap, resume uploads only the missing chunks', async () => {
  const app = await boot();
  try {
    const buf = rnd(500 * 1024);
    const parts = fixedChunks(buf, 64 * 1024);
    const list = parts.map((c) => ({ id: sha256(c), bytes: c.length }));
    const up = app.drive.createUpload(1, { name: 'r.bin', size: buf.length, chunks: list });
    for (const i of [0, 1, 2]) await app.drive.putChunk(up.upload_id, list[i].id, parts[i]);
    await assert.rejects(async () => app.drive.commit(1, up.upload_id), (e) => e.code === 'chunks_missing');
    const st = await (await fetch(`${app.base}/api/uploads/${up.upload_id}`)).json();
    assert.equal(st.bitmap.slice(0, 4), '1110');
    assert.equal(st.missing.length, parts.length - 3);
    const again = await (await fetch(`${app.base}/api/chunks/missing`, { method: 'POST', body: JSON.stringify({ chunks: list.map((x) => x.id) }) })).json();
    assert.equal(again.missing.length, parts.length - 3);
    for (const h of st.missing) {
      const part = parts[list.findIndex((x) => x.id === h)];
      const res = await fetch(`${app.base}/api/uploads/${up.upload_id}/chunks/${h}`, { method: 'PUT', body: part });
      assert.equal(res.status, 200);
      const res2 = await fetch(`${app.base}/api/uploads/${up.upload_id}/chunks/${h}`, { method: 'PUT', body: part }); // idempotent retry
      assert.equal((await res2.json()).stored, false);
    }
    const c = await fetch(`${app.base}/api/uploads/${up.upload_id}/commit?user=alice`, { method: 'POST', body: '{}' });
    assert.equal(c.status, 200);
    const bad = await fetch(`${app.base}/api/uploads/${up.upload_id}/chunks/${'0'.repeat(64)}`, { method: 'PUT', body: Buffer.from('x') });
    assert.ok(bad.status >= 400);
    const replay = await (await fetch(`${app.base}/api/uploads/${up.upload_id}/commit?user=alice`, { method: 'POST', body: '{}' })).json();
    assert.equal(replay.idempotent_replay, true);
  } finally { await app.close(); }
});

test('PUT with a body that does not hash to the id is rejected', async () => {
  const app = await boot();
  try {
    const up = app.drive.createUpload(1, { name: 'x', size: 0 });
    const r = await fetch(`${app.base}/api/uploads/${up.upload_id}/chunks/${sha256(Buffer.from('a'))}`, { method: 'PUT', body: Buffer.from('b') });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error, 'hash_mismatch');
  } finally { await app.close(); }
});

test('commit atomicity: an abort inside the transaction leaves no manifest, refcount, version or change behind', async () => {
  const app = await boot();
  try {
    const buf = rnd(200 * 1024);
    const parts = fixedChunks(buf, 64 * 1024);
    const list = parts.map((c) => ({ id: sha256(c), bytes: c.length }));
    const up = app.drive.createUpload(1, { name: 'atomic.bin', size: buf.length, chunks: list });
    for (let i = 0; i < parts.length; i++) await app.drive.putChunk(up.upload_id, list[i].id, parts[i]);
    app.drive.hooks.afterRefcount = () => { throw new Error('boom'); };
    assert.throws(() => app.drive.commit(1, up.upload_id));
    app.drive.hooks = {};
    const count = (t) => app.drive.get(`SELECT COUNT(*) AS n FROM ${t}`).n;
    assert.equal(count('manifests'), 0);
    assert.equal(count('manifest_chunks'), 0);
    assert.equal(count('file_versions'), 0);
    assert.equal(count('files'), 0);
    assert.equal(count('changes'), 0);
    assert.ok(app.drive.all('SELECT refcount FROM chunks').every((c) => c.refcount === 0));
    assert.equal(app.drive.get('SELECT used_bytes FROM users WHERE id = 1').used_bytes, 0);
    assert.equal(app.drive.session(up.upload_id).state, 'open');
    assert.equal(app.drive.commit(1, up.upload_id).version, 1);
    assert.equal(count('changes'), 1);
  } finally { await app.close(); }
});

test('quota and base_version conflicts are enforced at commit', async () => {
  const app = await boot();
  try {
    app.drive.run('UPDATE users SET quota_bytes = 300000 WHERE id = 1');
    assert.throws(() => app.drive.createUpload(1, { name: 'big', size: 400000 }), (e) => e.code === 'quota_exceeded');
    const a = await upload(app, 'v.bin', rnd(100000));
    await upload(app, 'v.bin', rnd(100000)); // v2
    await assert.rejects(upload(app, 'v.bin', rnd(50000), { fileId: a.file_id, base_version: 1 }), (e) => e.code === 'version_conflict');
  } finally { await app.close(); }
});

for (const cls of ['hot', 'warm']) {
  test(`degraded read with a dead node (${cls === 'hot' ? '3x replicated' : 'erasure coded'})`, async () => {
    const app = await boot();
    try {
      const buf = rnd(350 * 1024);
      const r = await upload(app, 'd.bin', buf, { cls });
      const scheme = app.drive.get('SELECT DISTINCT scheme FROM chunks').scheme;
      assert.equal(scheme, cls === 'hot' ? '3x' : 'ec4_1');
      const holders = new Set(app.drive.all('SELECT locations FROM chunks').flatMap((c) => JSON.parse(c.locations)));
      for (const id of holders) {
        app.store.setNode(id, { up: false });
        const d = await download(app, r.file_id);
        if (cls === 'warm' || holders.size) assert.equal(sha256(d.body), sha256(buf), `node ${id} down`);
        if (cls === 'warm') assert.ok(Number(d.headers.get('x-drive-degraded')) >= 0);
        app.store.setNode(id, { up: true });
      }
      if (cls === 'warm') { // kill a node that holds a DATA shard → must reconstruct from parity
        const chunk = app.drive.get('SELECT * FROM chunks LIMIT 1');
        app.store.setNode(JSON.parse(chunk.locations)[0], { up: false });
        const d = await download(app, r.file_id);
        assert.equal(sha256(d.body), sha256(buf));
        assert.ok(Number(d.headers.get('x-drive-degraded')) > 0);
        assert.ok(app.store.counters.degradedReads > 0);
        app.store.setNode(JSON.parse(chunk.locations)[1], { up: false }); // second loss: EC(4+1) cannot survive two
        assert.equal((await download(app, r.file_id)).status, 503);
      }
    } finally { await app.close(); }
  });
}

test('repair re-creates lost replicas / shards on healthy nodes', async () => {
  const app = await boot();
  try {
    const bufH = rnd(200 * 1024);
    const bufW = rnd(200 * 1024);
    const h = await upload(app, 'h.bin', bufH);
    const w = await upload(app, 'w.bin', bufW, { cls: 'warm' });
    const victim = JSON.parse(app.drive.get("SELECT locations FROM chunks WHERE scheme = '3x'").locations)[0];
    app.store.setNode(victim, { up: false });
    assert.ok(app.store.underReplicated() > 0);
    const out = await app.store.repairAll({ force: true });
    assert.ok(out.repaired > 0);
    assert.equal(app.store.underReplicated(), 0);
    for (const c of app.drive.all('SELECT locations FROM chunks')) assert.ok(!JSON.parse(c.locations).includes(victim));
    // now the system survives ANOTHER failure because the lost copies were rebuilt
    const another = JSON.parse(app.drive.get("SELECT locations FROM chunks WHERE scheme = '3x'").locations)[0];
    app.store.setNode(another, { up: false });
    assert.equal(sha256((await download(app, h.file_id)).body), sha256(bufH));
    assert.equal(sha256((await download(app, w.file_id)).body), sha256(bufW));
  } finally { await app.close(); }
});

test('scrubber detects corrupted copies/shards and repairs them; reads also skip a corrupt replica', async () => {
  const app = await boot();
  try {
    const bufH = rnd(150 * 1024);
    const bufW = rnd(150 * 1024);
    const h = await upload(app, 'h.bin', bufH);
    const w = await upload(app, 'w.bin', bufW, { cls: 'warm' });
    const hc = app.drive.get("SELECT chunk_id FROM chunks WHERE scheme = '3x'");
    const wc = app.drive.get("SELECT chunk_id FROM chunks WHERE scheme != '3x'");
    app.store.corrupt(hc.chunk_id);
    app.store.corrupt(wc.chunk_id);
    assert.equal(sha256((await download(app, h.file_id)).body), sha256(bufH)); // checksum on read falls through to a healthy copy
    assert.equal(sha256((await download(app, w.file_id)).body), sha256(bufW)); // bad shard → parity reconstruction
    const out = await app.store.scrubAll();
    assert.ok(out.corrupt >= 2, JSON.stringify(out));
    assert.ok(out.repaired >= 2);
    const again = await app.store.scrubAll();
    assert.equal(again.corrupt, 0);
    assert.equal(app.store.underReplicated(), 0);
  } finally { await app.close(); }
});

test('tiering moves cold chunks from 3x replication to erasure coding and saves space', async () => {
  const app = await boot();
  try {
    const buf = rnd(256 * 1024);
    const r = await upload(app, 't.bin', buf);
    const before = app.drive.dedupStats();
    const out = await app.jobs.tier({ ageMs: 0 });
    assert.ok(out.moved > 0);
    const after = app.drive.dedupStats();
    assert.equal(after.replicated_chunks, 0);
    assert.ok(after.physical_bytes < before.physical_bytes * 0.5);
    assert.equal(sha256((await download(app, r.file_id)).body), sha256(buf));
    assert.equal(app.drive.get('SELECT COUNT(*) AS n FROM stripes').n, after.ec_chunks);
  } finally { await app.close(); }
});

test('versions, restore, trash and empty-trash maintain refcounts; GC frees only unreferenced chunks after the grace period', async () => {
  const app = await boot();
  try {
    const a = rnd(130 * 1024);
    const b = rnd(130 * 1024);
    const r1 = await upload(app, 'doc.bin', a);
    await upload(app, 'doc.bin', b);
    assert.equal(app.drive.versions(r1.file_id).length, 2);
    app.drive.restoreVersion(1, r1.file_id, 1);
    assert.equal(app.drive.file(r1.file_id).head_version, 3);
    assert.equal(sha256((await download(app, r1.file_id)).body), sha256(a));
    app.drive.trash(1, r1.file_id);
    assert.ok(app.drive.all('SELECT refcount FROM chunks').every((c) => c.refcount > 0)); // trash keeps bytes
    app.drive.emptyTrash(1);
    assert.ok(app.drive.all('SELECT refcount FROM chunks').every((c) => c.refcount === 0));
    assert.ok(app.drive.get('SELECT COUNT(*) AS n FROM gc_candidates').n > 0);
    const early = await app.drive.gc({ graceMs: 60000 });
    assert.equal(early.swept, 0);
    assert.ok(early.skipped_grace > 0);
    const late = await app.drive.gc({ graceMs: 0 });
    assert.ok(late.swept > 0);
    assert.equal(app.drive.get('SELECT COUNT(*) AS n FROM chunks').n, 0);
    const files = fs.readdirSync(path.join(app.dataDir, 'nodes', 'n1')).flatMap((d) => fs.readdirSync(path.join(app.dataDir, 'nodes', 'n1', d)));
    assert.equal(files.length, 0);
  } finally { await app.close(); }
});

test('GC race: with grace 0 a dedup hit is swept (commit fails safely); with a grace period it survives', async () => {
  const app = await boot();
  try {
    const naive = await app.drive.gcRaceDemo(1, 0);
    assert.equal(naive.ok, false);
    assert.ok(naive.steps.at(-1).includes('chunks_missing'));
    const safe = await app.drive.gcRaceDemo(1, 30000);
    assert.equal(safe.ok, true);
    assert.ok(safe.steps.at(-1).includes('commit OK'));
    assert.equal(app.drive.get("SELECT COUNT(*) AS n FROM files WHERE name LIKE 'race-b-%'").n, 1);
  } finally { await app.close(); }
});

test('sync: per-owner change feed with cursors, share fan-out, long-poll wake-up, echo origin', async () => {
  const app = await boot();
  try {
    const f = await upload(app, 's.bin', rnd(20000), { device: 'A' });
    const c0 = await (await fetch(`${app.base}/api/changes?owner=alice&cursor=0`)).json();
    assert.equal(c0.changes.length, 1);
    assert.equal(c0.changes[0].kind, 'create');
    assert.equal(c0.changes[0].origin, 'A');
    const cur = c0.cursor;
    assert.equal((await (await fetch(`${app.base}/api/changes?owner=alice&cursor=${cur}`)).json()).changes.length, 0);
    assert.equal((await (await fetch(`${app.base}/api/changes?owner=bob&cursor=0`)).json()).changes.length, 0);
    const poll = fetch(`${app.base}/api/changes?owner=bob&cursor=0&wait=10`).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 100));
    const t0 = Date.now();
    await (await fetch(`${app.base}/api/files/${f.file_id}/share?user=alice`, { method: 'POST', body: JSON.stringify({ with: 'bob', role: 'viewer' }) })).json();
    const got = await poll;
    assert.ok(Date.now() - t0 < 2000, 'long-poll returns as soon as the change lands');
    assert.equal(got.changes[0].kind, 'share');
    assert.equal((await fetch(`${app.base}/api/files/${f.file_id}/content?user=bob`)).status, 200);
    assert.equal((await fetch(`${app.base}/api/files/${f.file_id}/content?user=bob`, { method: 'POST' })).status, 405);
    await upload(app, 's.bin', rnd(20000));
    const next = await (await fetch(`${app.base}/api/changes?owner=bob&cursor=${got.cursor}`)).json();
    assert.equal(next.changes[0].kind, 'update');
    assert.equal(next.changes[0].head_version, 2);
    const ids = (await (await fetch(`${app.base}/api/changes?owner=alice&cursor=0`)).json()).changes.map((c) => c.change_id);
    assert.deepEqual(ids, [...ids].sort((x, y) => x - y));
  } finally { await app.close(); }
});

test('folders: pagination, move/rename, cycle guard, trash is recursive; shared folder inherits access', async () => {
  const app = await boot();
  try {
    const d = app.drive;
    const folder = d.mkdir(1, 'F', null);
    for (let i = 0; i < 7; i++) await d.uploadBuffer(1, `f${i}.txt`, folder.id, Buffer.from('x' + i));
    let seen = [];
    let cursor = null;
    do { const p = d.list(1, folder.id, { limit: 3, cursor }); seen.push(...p.items.map((x) => x.name)); cursor = p.next_cursor; } while (cursor);
    assert.deepEqual(seen, ['f0.txt', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt', 'f6.txt']);
    const sub = d.mkdir(1, 'sub', folder.id);
    assert.throws(() => d.move(1, folder.id, { parent_id: sub.id }), (e) => e.code === 'cycle');
    assert.throws(() => d.mkdir(1, 'sub', folder.id), (e) => e.code === 'name_exists');
    const first = d.list(1, folder.id).items[0];
    assert.equal(d.move(1, first.id, { name: 'renamed.txt' }).name, 'renamed.txt');
    d.share(1, folder.id, 'bob', 'viewer');
    const inner = d.list(1, folder.id).items.find((x) => x.name === 'f3.txt');
    assert.equal(d.role(2, inner), 'viewer');
    assert.throws(() => d.trash(2, inner.id), (e) => e.code === 'forbidden');
    assert.equal(d.trash(1, folder.id).trashed, 1 + 7 + 1);
    d.untrash(1, folder.id);
    assert.equal(d.list(1, folder.id).items.length, 8);
  } finally { await app.close(); }
});

test('read-only SQL console rejects writes', async () => {
  const app = await boot();
  try {
    const q = (sql) => fetch(`${app.base}/api/sql`, { method: 'POST', body: JSON.stringify({ sql }) });
    assert.equal((await q('SELECT COUNT(*) AS n FROM users')).status, 200);
    assert.equal((await q('PRAGMA table_info(chunks)')).status, 200);
    for (const bad of ['DELETE FROM users', 'DROP TABLE files', 'SELECT 1; DELETE FROM users', 'PRAGMA journal_mode = DELETE', 'INSERT INTO users VALUES (9,1,1,1,1)']) assert.equal((await q(bad)).status, 400, bad);
    assert.equal(app.drive.get('SELECT COUNT(*) AS n FROM users').n, 2);
  } finally { await app.close(); }
});

test('expired upload sessions reject chunks and leave orphan chunks for GC', async () => {
  const app = await boot({ sessionTtlMs: 1 });
  try {
    const buf = rnd(5000);
    const up = app.drive.createUpload(1, { name: 'e', size: buf.length, chunks: [{ id: sha256(buf), bytes: buf.length }] });
    await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(app.drive.putChunk(up.upload_id, sha256(buf), buf), (e) => e.code === 'upload_expired');
    assert.equal(app.drive.expireSessions(), 1);
  } finally { await app.close(); }
});
