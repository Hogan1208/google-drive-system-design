(function () {
  const { c, sim } = CA;

  const STYLE = `<style>
    @M .ad-seq { display: grid; grid-template-columns: 1.25fr 1fr; gap: 12px; }
    @media (max-width: 1100px) { @M .ad-seq { grid-template-columns: 1fr; } }
    @M .ad-svgbox { background: #050913; border: 1px solid var(--border); border-radius: 10px; padding: 4px; overflow: auto; max-height: 520px; }
    @M .ad-svgbox svg { width: 100%; min-width: 560px; display: block; }
    @M .ad-msg { background: #050913; border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; font-family: var(--mono); font-size: 0.76em; white-space: pre-wrap; min-height: 200px; line-height: 1.5; overflow: auto; max-height: 520px; }
    @M .ad-msg .h { color: #93c5fd; font-weight: 700; } @M .ad-msg .n { color: #fbbf24; font-family: var(--sans, inherit); }
    @M .ad-msg .bad { color: #f87171; } @M .ad-msg .ok { color: #4ade80; }
    @M .ad-chips { display: flex; flex-wrap: wrap; gap: 4px; margin: 6px 0; min-height: 30px; }
    @M .ad-chip { font-family: var(--mono); font-size: 0.74em; padding: 3px 6px; border-radius: 5px; background: #12306a; border: 1px solid #2f5bb7; color: #dbeafe; }
    @M .ad-chip.dup { background: #5b1414; border-color: #b91c1c; color: #fecaca; }
    @M .ad-chip.hole { background: transparent; border-style: dashed; color: #64748b; border-color: #334155; }
    @M .ad-tbl { width: 100%; border-collapse: collapse; font-size: 0.76em; font-family: var(--mono); }
    @M .ad-tbl th { text-align: left; color: var(--muted); font-weight: 600; border-bottom: 1px solid var(--border); padding: 2px 6px; }
    @M .ad-tbl td { padding: 2px 6px; border-bottom: 1px solid #101a30; }
    @M .ad-tbl tr.new td { animation: adflash 1.4s ease-out; }
    @M .ad-tbl tr.zero td { color: #f87171; }
    @M .ad-tbl tr.trash td { color: #94a3b8; text-decoration: line-through; }
    @keyframes adflash { from { background: #7c4a03; } to { background: transparent; } }
    @M .ad-cards { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 10px; }
    @media (max-width: 1100px) { @M .ad-cards { grid-template-columns: 1fr; } }
    @M .ad-card { background: var(--bg2); border: 1px solid var(--border); border-radius: 10px; padding: 8px 10px; }
    @M .ad-card h5 { margin: 0 0 4px; font-size: 0.82em; color: #93c5fd; }
    @M .ad-bar { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; align-items: center; }
    @M .ad-sl { display: inline-grid; grid-template-columns: auto 120px 40px; gap: 6px; align-items: center; font-size: 0.82em; }
    @M .ad-log { max-height: 190px; overflow: auto; font-size: 0.78em; }
  </style>`.replace(/@M/g, '.m-api-data-model');

  /* ---------- sequence scenarios ---------- */
  const ACT = ['Client', 'Drive API', 'Blob store', 'Metadata DB', 'Change feed'];
  const S = (f, t, l, m, n, k) => ({ f, t, l, m, n, k: k || 'req' });
  const J = (o) => JSON.stringify(o, null, 2);
  const INIT = S(0, 1, 'POST /v1/uploads',
    'POST /v1/uploads\nAuthorization: Bearer ya29…\nIdempotency-Key: 7f3c-…\n\n' + J({ name: 'report.pdf', parent_id: 'fld_9a1', size: 9437184, mime: 'application/pdf', sha256: 'e3b0c442…', chunk_size: 4194304 }),
    'Control plane: authz + quota check (needs 9 MB free) before any byte moves.');
  const SESS = S(1, 3, 'INSERT upload_session', "INSERT INTO upload_sessions (id, owner_id, total_bytes, chunk_size, state, expires_at)\nVALUES ('up_5d2', 42, 9437184, 4194304, 'open', now()+interval '24 hours');",
    'The session row (or Redis key) tracks progress: 24 h TTL, received bitmap.', 'int');
  const INITR = S(1, 0, '200 {upload_id, urls}', 'HTTP/1.1 200 OK\n\n' + J({ upload_id: 'up_5d2', chunk_size: 4194304, chunks: 3, urls: ['https://blob/…/0?sig=…', '…/1?sig=…', '…/2?sig=…'], expires_in: 3600 }),
    'Signed URLs let bytes bypass the API (data plane).', 'res');
  const PUT = (i, ok = true, last = false) => S(0, 2, `PUT chunk ${i}`,
    `PUT /up_5d2/chunks/${i}?sig=…\nContent-Range: bytes ${i * 4194304}-${last ? 9437183 : (i + 1) * 4194304 - 1}/9437184\nX-Chunk-SHA256: 9f86d0${i}…\nContent-Length: ${last ? 1048576 : 4194304}\n\n<binary>`,
    ok ? 'Idempotent: same offset + same hash ⇒ same result.' : 'Connection resets halfway — the client cannot tell if the chunk landed.', ok ? 'req' : 'fail');
  const OK = (i) => S(2, 0, `200 ETag chunk ${i}`, `HTTP/1.1 200 OK\nETag: "9f86d0${i}…"\nX-Received-Bytes: ${(i + 1) * 4194304}`, 'Chunk is durable (replicated) before 200.', 'res');
  const STATUS = S(0, 1, 'GET /v1/uploads/up_5d2', 'GET /v1/uploads/up_5d2\n\n→ 200 ' + J({ state: 'open', received: [0], next_offset: 4194304 }),
    'Resume = ask the server, never trust local memory.');
  const COMMIT = (key) => S(0, 1, 'POST :commit', `POST /v1/uploads/up_5d2:commit\n${key ? 'Idempotency-Key: 7f3c-…\n' : ''}\n` + J({ chunks: [{ idx: 0, sha256: '9f86d00…' }, { idx: 1, sha256: '9f86d01…' }, { idx: 2, sha256: '9f86d02…' }], file_sha256: 'e3b0c442…' }),
    'The client declares the manifest; the server verifies every chunk exists and hashes match.');
  const VERIFY = S(1, 2, 'HEAD chunks', 'HEAD /up_5d2/chunks/{0,1,2}\n→ 200 ×3 (sizes and checksums match the manifest)', 'Never trust the client\'s claim.', 'int');
  const TXN = S(1, 3, 'COMMIT TXN', "BEGIN;\n INSERT INTO file_versions(file_id,version,size_bytes,sha256,object_key) VALUES ('f_77',1,9437184,…);\n UPDATE files SET head_version=1,size_bytes=9437184 WHERE id='f_77';\n INSERT INTO changes(owner_id,file_id,kind) VALUES (42,'f_77','create') RETURNING change_id; -- 9812\n UPDATE users SET used_bytes=used_bytes+9437184 WHERE id=42;\nCOMMIT;",
    'The single metadata transaction is the COMMIT POINT: file is visible iff this commits.', 'int');
  const PUB = S(1, 4, 'publish change 9812', 'topic file-changes key=f_77\n{"owner":42,"change_id":9812,"file_id":"f_77","kind":"create"}', 'Transactional outbox in S2+; feeds sync notifications, search, thumbnails.', 'int');
  const DONE = S(1, 0, '200 {file_id, version:1}', 'HTTP/1.1 200 OK\n\n' + J({ file_id: 'f_77', version: 1, change_id: 9812, state: 'committed' }), 'Visible in listing within ~1 s.', 'res');

  const SCEN = {
    happy: { name: 'Resumable upload — happy path (9 MB, 3 chunks)', steps: [INIT, SESS, INITR, PUT(0), OK(0), PUT(1), OK(1), PUT(2, true, true), OK(2), COMMIT(true), VERIFY, TXN, PUB, DONE] },
    resume: { name: 'Network drop mid-chunk → resume', steps: [INIT, INITR, PUT(0), OK(0), PUT(1, false),
      S(2, 0, '✗ connection reset', 'TCP RST after 1.9 MB of chunk 1.\nThe partial chunk is discarded; the blob store only exposes complete chunks.', 'Chunks are atomic: either fully stored or not at all.', 'fail'),
      STATUS, S(1, 0, '200 {received:[0]}', 'HTTP/1.1 200 OK\n\n' + J({ state: 'open', received: [0], next_offset: 4194304 }), 'The server is the source of truth.', 'res'),
      PUT(1), OK(1), PUT(2, true, true), OK(2), COMMIT(true), TXN, DONE] },
    dup: { name: 'Lost commit response → idempotent retry', steps: [COMMIT(true), VERIFY, TXN,
      S(1, 0, '200 … ✗ lost', 'The response is dropped by a flaky mobile network after the DB committed.', 'Client sees a timeout: did it commit or not?', 'fail'),
      S(0, 1, 'POST :commit (retry)', 'POST /v1/uploads/up_5d2:commit\nIdempotency-Key: 7f3c-…   ← same key as before\n\n{…same body…}', 'Same key + same body ⇒ replay, not a second version.'),
      S(1, 3, 'lookup key → replay', "SELECT response FROM idempotency WHERE key='7f3c-…' AND owner_id=42;  -- hit\n(or: upload_sessions.state='committed' ⇒ return the stored result)", 'Key is stored in the same transaction as the commit.', 'int'),
      S(1, 0, '200 same result', 'HTTP/1.1 200 OK\nIdempotent-Replayed: true\n\n' + J({ file_id: 'f_77', version: 1, change_id: 9812 }), 'Exactly one version exists. Without the key you would see version 2.', 'res')] },
    poll: { name: 'Sync: device B catches up with a cursor', steps: [
      S(0, 1, 'GET /changes?cursor=9800', 'GET /v1/changes?cursor=c1.9800&page_size=100\nAuthorization: Bearer …', 'Cursor = last change_id the device has applied (opaque to clients).'),
      S(1, 3, 'SELECT changes > 9800', "SELECT change_id, file_id, kind FROM changes\n WHERE owner_id = 42 AND change_id > 9800\n ORDER BY change_id LIMIT 101;", 'Primary-key range scan: O(page).', 'int'),
      S(1, 0, '200 {changes[], next_cursor}', 'HTTP/1.1 200 OK\n\n' + J({ changes: [{ change_id: 9812, file_id: 'f_77', kind: 'create', version: 1, name: 'report.pdf' }, { change_id: 9813, file_id: 'f_12', kind: 'trash' }], next_cursor: 'c1.9813', has_more: false }), 'Device applies in order, then persists next_cursor atomically with its local DB.', 'res'),
      S(0, 1, 'GET /changes:wait?cursor=9813', 'GET /v1/changes:wait?cursor=c1.9813&timeout=30\n(long-poll, held open)', 'No change yet: the request parks on the notification service.'),
      S(4, 1, 'change 9814 arrives', 'notification: owner 42 → change_id 9814', 'Feed wakes the parked request.', 'int'),
      S(1, 0, '200 {changes:[9814]}', 'HTTP/1.1 200 OK\n\n{"changes":[{"change_id":9814,"kind":"update","file_id":"f_77","version":2}],"next_cursor":"c1.9814"}', 'Latency: commit → device B ≈ 0.5–3 s p50.', 'res'),
      S(0, 2, 'GET content (changed chunks)', 'GET /v1/files/f_77/content?version=2  → 302 signed URL\nRange: bytes=4194304-8388607', 'Only the changed chunk is downloaded (delta sync).')] },
    expired: { name: 'Sync: cursor expired → full resync', steps: [
      S(0, 1, 'GET /changes?cursor=100', 'GET /v1/changes?cursor=c1.100', 'Laptop was in a drawer for 4 months; change log retention is 30 d.'),
      S(1, 0, '410 CURSOR_EXPIRED', 'HTTP/1.1 410 Gone\n\n' + J({ error: { code: 'CURSOR_EXPIRED', message: 'Change log truncated', resync: '/v1/changes:startCursor' } }), 'Not 404: tells the client exactly what to do.', 'fail'),
      S(0, 1, 'GET /changes:startCursor', 'GET /v1/changes:startCursor\n→ {"cursor":"c1.9814"}', 'Take a fresh cursor FIRST, then list — so nothing slips between.'),
      S(0, 1, 'GET /files?parent_id=root…', 'GET /v1/files?parent_id=root&page_size=1000&page_token=…', 'Walk the tree, diff against the local DB (Merkle-ish: compare version + sha256).'),
      S(1, 0, '200 {files[], next_page_token}', 'HTTP/1.1 200 OK\n\n{"files":[…],"next_page_token":"CgYI…"}', 'Resync is expensive: rate-limit it and jitter the clients.', 'res'),
      S(0, 1, 'GET /changes?cursor=9814', 'GET /v1/changes?cursor=c1.9814', 'Back to incremental mode.')] },
    conflict: { name: 'Concurrent edit → 412 → conflict copy', steps: [
      S(0, 1, 'PATCH /files/f_77 (If-Match v2)', 'PATCH /v1/files/f_77\nIf-Match: "v2"\n\n{"name":"report-final.pdf"}', 'Device A edited while offline against v2.'),
      S(1, 3, 'UPDATE … WHERE head_version=2', "UPDATE files SET name='report-final.pdf', head_version=head_version\n WHERE id='f_77' AND head_version = 2;  -- 0 rows", 'Compare-and-swap in SQL. Someone already moved head to v3.', 'int'),
      S(1, 0, '412 PRECONDITION_FAILED', 'HTTP/1.1 412 Precondition Failed\nETag: "v3"\n\n' + J({ error: { code: 'VERSION_CONFLICT', current_version: 3 } }), 'Never silently overwrite.', 'fail'),
      S(0, 1, 'POST /files (conflict copy)', 'POST /v1/files\n{"name":"report-final (conflicted copy – laptop).pdf","parent_id":"fld_9a1","from_upload":"up_9c0"}', 'Client keeps both versions: data loss is worse than a duplicate.'),
      S(1, 0, '201 Created', 'HTTP/1.1 201 Created\n{"file_id":"f_91","version":1}', '', 'res')] },
  };

  /* ---------- idempotent chunk retry simulation ---------- */
  const N_CH = 10;
  function simulateRetry(mode, pReq, pResp, seed) {
    const rnd = sim.rng(seed);
    const ev = [];
    let server = [], attempts = 0, dupes = 0, restarts = 0, verdict = '', committed = false;
    const snap = (txt, kind) => ev.push({ txt, kind, server: server.slice(), attempts, dupes, restarts, verdict: '' });
    outer:
    for (;;) {
      server = [];
      for (let i = 0; i < N_CH; i++) {
        let ok = false;
        for (let tries = 0; tries < 12 && !ok; tries++) {
          attempts++;
          if (rnd() < pReq) { snap(`chunk ${i}: request lost → timeout, retry`, 'warn'); continue; }
          if (mode === 'offset') {
            if (server[i] === undefined) { server[i] = i; } else { dupes++; snap(`chunk ${i}: server already has offset ${i}·4 MiB, same hash → 200 no-op`, 'dim'); }
          } else {
            if (server.includes(i)) dupes++;
            server.push(i);
          }
          if (rnd() < pResp) { snap(`chunk ${i}: stored, but response lost → client retries`, 'warn'); continue; }
          ok = true; snap(`chunk ${i}: ack`, 'ok');
        }
        if (!ok) { verdict = 'Gave up after 12 tries.'; snap(verdict, 'err'); break outer; }
      }
      const good = server.length === N_CH && server.every((v, k) => v === k);
      if (mode === 'append-blind') {
        committed = true;
        verdict = good ? 'Committed ✔ (lucky: no duplicates)' : `Committed a CORRUPT file: ${server.length} chunks stored instead of ${N_CH}. Nobody noticed.`;
        snap('commit (server trusts the client)', good ? 'ok' : 'err'); break;
      }
      if (mode === 'append-check') {
        if (good) { committed = true; verdict = 'Committed ✔'; snap('commit: file sha256 matches', 'ok'); break; }
        snap(`commit REJECTED: sha256 mismatch (${server.length} chunks) → restart from zero`, 'err');
        if (++restarts > 3) { verdict = 'Gave up after 3 restarts — wasted ' + attempts + ' sends.'; break; }
        continue;
      }
      committed = true; verdict = 'Committed ✔ — converged despite every retry.'; snap('commit: manifest verified', 'ok'); break;
    }
    ev.push({ txt: verdict, kind: committed && /✔/.test(verdict) ? 'ok' : 'err', server: server.slice(), attempts, dupes, restarts, verdict, last: true });
    return ev;
  }

  /* ---------- model explorer ---------- */
  const hex = (s) => (sim.fnv1a(s) >>> 0).toString(16).padStart(8, '0');
  const MIB = 1048576;
  function newModel() { return { files: [], versions: [], manifests: {}, chunks: {}, changes: [], seq: 0, cid: 0, edits: 0, fresh: new Set() }; }
  function mkChunk(M, tok, mib) {
    const id = hex(tok);
    if (!M.chunks[id]) { M.chunks[id] = { id, bytes: mib * MIB, ref: 0 }; M.fresh.add('c' + id); return true; }
    return false;
  }
  function mkManifest(M, ids) {
    const mid = hex(ids.join('|')).slice(0, 6);
    if (!M.manifests[mid]) {
      M.manifests[mid] = { id: mid, chunks: ids.slice(), ref: 0 };
      ids.forEach((id) => { M.chunks[id].ref++; });
      M.fresh.add('m' + mid);
    }
    return mid;
  }
  function addVersion(M, f, mid) {
    f.head++;
    M.manifests[mid].ref++;
    M.versions.push({ file: f.id, v: f.head, mid });
    M.changes.push({ id: 9800 + ++M.seq, kind: f.head === 1 ? 'create' : 'update', file: f.id });
    M.fresh.add('v' + f.id + f.head);
  }
  const mSize = (M, mid) => M.manifests[mid].chunks.reduce((a, id) => a + M.chunks[id].bytes, 0);
  function headManifest(M, f) { return M.versions.find((v) => v.file === f.id && v.v === f.head).mid; }
  function mUpload(M, name, toks) {
    const f = { id: 'f' + (M.files.length + 1), name, head: 0, trashed: false };
    M.files.push(f); M.fresh.add('f' + f.id);
    const ids = toks.map((t) => { mkChunk(M, t[0], t[1]); return hex(t[0]); });
    addVersion(M, f, mkManifest(M, ids));
    return f;
  }
  const BASE = [['r1', 4], ['r2', 4], ['r3', 4], ['r4', 4], ['r5', 2]];
  function modelOp(M, op) {
    M.fresh = new Set();
    const f1 = M.files[0];
    if (op === 'up') { if (!f1) mUpload(M, 'report.pdf', BASE); return; }
    if (!f1) return;
    if (op === 'edit') {
      const ids = M.manifests[headManifest(M, f1)].chunks.slice();
      const tok = 'e' + (++M.edits);
      mkChunk(M, tok, 4); ids[2] = hex(tok);
      addVersion(M, f1, mkManifest(M, ids));
    } else if (op === 'append') {
      const ids = M.manifests[headManifest(M, f1)].chunks.slice();
      const tok = 'a' + (++M.edits);
      mkChunk(M, tok, 1); ids.push(hex(tok));
      addVersion(M, f1, mkManifest(M, ids));
    } else if (op === 'copy') {
      const f = { id: 'f' + (M.files.length + 1), name: 'report-copy.pdf', head: 0, trashed: false };
      M.files.push(f); M.fresh.add('f' + f.id);
      addVersion(M, f, headManifest(M, f1));
    } else if (op === 'restore') {
      const first = M.versions.find((v) => v.file === f1.id && v.v === 1);
      addVersion(M, f1, first.mid);
    } else if (op === 'trash') {
      const f = M.files.filter((x) => !x.trashed).pop();
      if (f) { f.trashed = true; M.changes.push({ id: 9800 + ++M.seq, kind: 'trash', file: f.id }); M.fresh.add('f' + f.id); }
    } else if (op === 'purge') {
      M.files.filter((f) => f.trashed).forEach((f) => {
        M.versions.filter((v) => v.file === f.id).forEach((v) => {
          const m = M.manifests[v.mid];
          if (--m.ref === 0) { m.chunks.forEach((id) => { M.chunks[id].ref--; }); delete M.manifests[v.mid]; }
        });
        M.versions = M.versions.filter((v) => v.file !== f.id);
        M.files = M.files.filter((x) => x !== f);
        M.changes.push({ id: 9800 + ++M.seq, kind: 'delete', file: f.id });
      });
    } else if (op === 'gc') {
      Object.keys(M.chunks).forEach((id) => { if (M.chunks[id].ref <= 0) delete M.chunks[id]; });
    }
  }

  /* ---------- page HTML ---------- */
  function html() {
    return STYLE + `
<h2>API design principles</h2>
<p>The Drive API has two faces that must never be mixed: a small, strongly-consistent <b>control plane</b> (metadata, sessions, commits — KBs per call) and a bulky <b>data plane</b> (chunk bytes — MBs per call, direct to storage).</p>
${c.stats([
  { label: 'Style', value: 'REST + custom verbs (:commit)' },
  { label: 'Bytes', value: 'signed URLs, 4 MiB chunks' },
  { label: 'Writes', value: 'Idempotency-Key + If-Match' },
  { label: 'Sync', value: 'opaque cursor over change_id' },
])}
${c.callout('key', 'Five rules', '<b>1.</b> Never put file bytes in a metadata call. <b>2.</b> Every write is safely retryable. <b>3.</b> Every list is paginated by an opaque token. <b>4.</b> Every mutation of an existing file is conditional (<code>If-Match</code>). <b>5.</b> Errors are machine-readable (<code>code</code>) and say what the client should do next.')}
${c.table(['Resource / action', 'Endpoint', 'Notes'], [
  ['Create folder / file stub', '<code>POST /v1/files</code>', 'Folder = <code>mime: application/vnd.drive.folder</code>'],
  ['Get / list', '<code>GET /v1/files/{id}</code>, <code>GET /v1/files?parent_id=&amp;page_token=</code>', 'Listing p99 &lt; 300 ms for 10 K children'],
  ['Rename / move', '<code>PATCH /v1/files/{id}</code> + <code>If-Match</code>', 'Move = change <code>parent_id</code>, one txn'],
  ['Trash / restore', '<code>DELETE /v1/files/{id}</code>, <code>:untrash</code>', 'Soft delete → tombstone + 30 d retention'],
  ['Start upload', '<code>POST /v1/uploads</code>', 'Returns <code>upload_id</code> + signed chunk URLs'],
  ['Upload a chunk', '<code>PUT …/chunks/{idx}</code> (<code>Content-Range</code>, <code>X-Chunk-SHA256</code>)', 'Idempotent by offset'],
  ['Upload status', '<code>GET /v1/uploads/{id}</code>', 'Returns received chunks → resume'],
  ['Commit', '<code>POST /v1/uploads/{id}:commit</code>', 'The commit point: one metadata txn'],
  ['Download', '<code>GET /v1/files/{id}/content</code> → 302 signed URL', 'Honors <code>Range</code>; CDN-cacheable'],
  ['Versions', '<code>GET …/versions</code>, <code>POST …/versions/{n}:restore</code>', 'Restore = new head pointing at old manifest'],
  ['Dedup probe (S3)', '<code>POST /v1/chunks:missing</code>', 'Send hashes, get back which to upload'],
  ['Sync', '<code>GET /v1/changes?cursor=</code>, <code>:startCursor</code>, <code>:wait</code>', 'Pull + long-poll'],
])}

<h2>The resumable-upload protocol</h2>
<p>Five calls: <b>init → N × PUT chunk → (status on failure) → commit</b>. Nothing is visible until commit. Step through it below, including the failure paths.</p>
${c.lab('Lab 1 — Protocol sequence player', 'Pick a scenario and press <b>Next</b> (or <b>Play</b>). Each arrow shows the exact HTTP/SQL message on the right and why it exists.', `
<div class="ad-bar">
  <select id="ad-sel">${Object.keys(SCEN).map((k) => `<option value="${k}">${SCEN[k].name}</option>`).join('')}</select>
  <button class="btn btn-sm" id="ad-prev">◀ Prev</button>
  <button class="btn btn-primary btn-sm" id="ad-next">Next ▶</button>
  <button class="btn btn-good btn-sm" id="ad-play">▶ Play</button>
  <button class="btn btn-ghost btn-sm" id="ad-reset">Reset</button>
  <span class="pill" id="ad-pos">0 / 0</span>
</div>
<div class="ad-seq"><div class="ad-svgbox"><svg id="ad-svg" xmlns="http://www.w3.org/2000/svg"></svg></div><div class="ad-msg" id="ad-msg"></div></div>`)}
${c.steps([
  { title: 'Init', html: 'Authz + quota check. Server stores the session (24 h TTL) and returns <code>upload_id</code>, chunk size and signed URLs.' },
  { title: 'Chunk PUTs (parallel, 3–8 in flight)', html: 'Each chunk carries <code>Content-Range</code> and its SHA-256. Blob store acks only after durable write.' },
  { title: 'Resume', html: 'After any failure: <code>GET /uploads/{id}</code> ⇒ received set ⇒ send only the missing chunks.' },
  { title: 'Commit', html: 'Client sends the manifest; server verifies each chunk, then runs <b>one metadata transaction</b> (version + head + change + quota).' },
  { title: 'Visible', html: 'Listing shows the file; change feed notifies other devices; workers start thumbnails/scan/index.' },
])}
${c.code(`// Browser/desktop client: resumable, parallel, backoff with full jitter
async function uploadFile(file, parentId, api) {
  const sess = await api.post('/v1/uploads', { name: file.name, parent_id: parentId, size: file.size,
    chunk_size: 4 << 20 }, { 'Idempotency-Key': crypto.randomUUID() });
  const n = Math.ceil(file.size / sess.chunk_size);
  let todo = new Set([...Array(n).keys()]);
  const status = await api.get('/v1/uploads/' + sess.upload_id);          // resume support
  status.received.forEach((i) => todo.delete(i));
  const hashes = [];
  async function sendChunk(i) {
    const blob = file.slice(i * sess.chunk_size, (i + 1) * sess.chunk_size);
    const sha = await sha256Hex(blob);
    hashes[i] = sha;
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(sess.urls[i], { method: 'PUT', body: blob, headers: {
          'Content-Range': 'bytes ' + i * sess.chunk_size + '-' + (i * sess.chunk_size + blob.size - 1) + '/' + file.size,
          'X-Chunk-SHA256': sha } });
        if (r.ok) return;
        if (r.status === 403) sess.urls[i] = (await api.post('/v1/uploads/' + sess.upload_id + ':refresh', { idx: i })).url;
        else if (r.status < 500 && r.status !== 429) throw new Error('fatal ' + r.status);
      } catch (e) { if (attempt > 8) throw e; }
      await new Promise((ok) => setTimeout(ok, Math.random() * Math.min(30000, 250 * 2 ** attempt))); // full jitter
    }
  }
  await pool([...todo], 4, sendChunk);                                    // 4 chunks in flight
  return api.post('/v1/uploads/' + sess.upload_id + ':commit', { chunks: hashes.map((h, idx) => ({ idx, sha256: h })) },
    { 'Idempotency-Key': sess.upload_id + ':commit' });
}`, { lang: 'js', title: 'client upload loop' })}

<h2>Idempotency and retries</h2>
<p>Networks lose <b>requests</b> and, worse, <b>responses</b>. The client cannot tell them apart, so every call must be safe to repeat.</p>
${c.dialogue([
  { who: 'i', text: 'A mobile client sends chunk 5. It times out. What do you do?' },
  { who: 'bad', text: 'Retry. The server will just append the bytes again.' },
  { who: 'note', text: 'If the first attempt landed and only the ACK was lost, the file now has chunk 5 twice. Appends are not idempotent.' },
  { who: 'c', text: 'Chunk writes are addressed by <b>offset</b> (Content-Range) — a PUT of the same range with the same hash is a no-op. The commit carries an Idempotency-Key stored in the same transaction as the version insert. And on any doubt the client asks <code>GET /uploads/{id}</code> instead of guessing.' },
  { who: 'i', text: 'What if the same key arrives with a different body?' },
  { who: 'c', text: '422/409 <code>IDEMPOTENCY_KEY_REUSED</code>: the server stores a hash of the request alongside the key. Replaying a different request under a used key is a client bug and must fail loudly.' },
  { who: 'good', text: 'Names the failure (lost response), offsets not appends, key + request fingerprint, status query as the source of truth.' },
], 'Retry semantics')}
${c.lab('Lab 2 — Idempotent chunk retry', 'Upload 10 chunks over a lossy network. Compare <b>append</b> (naive) with <b>offset PUT</b> (idempotent). Raise <b>response loss</b> — responses are the dangerous ones.', `
<div class="ad-bar">
  <select id="ad-rmode"><option value="append-blind">POST append, server trusts client</option><option value="append-check">POST append + final checksum</option><option value="offset" selected>PUT by offset (idempotent)</option></select>
  <label class="ad-sl">request loss <input type="range" id="ad-rq" min="0" max="50" value="10"><b id="ad-rqv">10%</b></label>
  <label class="ad-sl">response loss <input type="range" id="ad-rs" min="0" max="50" value="25"><b id="ad-rsv">25%</b></label>
  <button class="btn btn-primary btn-sm" id="ad-rrun">Run upload</button>
  <button class="btn btn-ghost btn-sm" id="ad-rseed">New seed</button>
</div>
<div class="small muted">Server state (chunk ids in storage order; red = duplicate):</div>
<div class="ad-chips" id="ad-rchips"></div>
<div id="ad-rstats" class="small mono"></div>
<div id="ad-rlog" class="ad-log"></div>`)}
${c.table(['Operation', 'Idempotent?', 'How to make it so'], [
  ['PUT chunk at offset', 'Yes', 'Same offset ⇒ overwrite same bytes; verify hash'],
  ['POST :commit', 'Needs a key', '<code>Idempotency-Key</code> + request hash stored with the version row'],
  ['POST /files (create)', 'Needs a key', 'Client-generated <code>file_id</code> (UUID) or key; unique constraint turns retry into 409/replay'],
  ['PATCH rename', 'Yes if conditional', '<code>If-Match</code> + same target ⇒ same result'],
  ['DELETE', 'Yes', 'Deleting a deleted file returns 204/404 — define it as success'],
])}
${c.code(`// Go: idempotent chunk handler (blob-store gateway)
func (s *Srv) PutChunk(w http.ResponseWriter, r *http.Request) {
    up, idx := s.session(r)                       // upload_id, chunk index from the signed path
    want := r.Header.Get("X-Chunk-SHA256")
    body, _ := io.ReadAll(io.LimitReader(r.Body, up.ChunkSize+1))
    if got := sha256Hex(body); got != want {
        writeErr(w, 400, "CHECKSUM_MISMATCH", "retry the chunk"); return   // client may retry safely
    }
    key := "chunks/" + want                       // content-addressed: same bytes ⇒ same object
    if exists, _ := s.blob.Head(key); !exists {
        if err := s.blob.PutIfAbsent(key, body); err != nil { writeErr(w, 503, "RETRY", err.Error()); return }
    }
    s.redis.Do("SADD", "upl:"+up.ID, idx)         // received set; TTL 24h set at init
    w.Header().Set("ETag", "\\""+want+"\\""); w.WriteHeader(200)       // 200 whether first or tenth time
}`, { lang: 'go', title: 'chunk PUT: first time or tenth time, same answer' })}
${c.code(`SADD upl:up_5d2 0 1            # chunks received (S2+: Redis, TTL 24 h)
SMEMBERS upl:up_5d2            # -> 0 1   (GET /uploads/{id} reads this)
SET idem:42:7f3c <response-json> EX 86400 NX   # idempotency record; NX = first writer wins`, { lang: 'redis', title: 'upload session in Redis' })}

<h2>The data model: file, version, manifest, chunk</h2>
<p>Four layers separate <b>identity</b> from <b>content</b>: a <b>file</b> (stable <code>file_id</code>, name, parent) has many immutable <b>versions</b>; each version points to a <b>manifest</b> (ordered chunk ids); each chunk is stored once by <code>chunk_id = sha256(bytes)</code> with a refcount.</p>
${c.diagram(`files ─1:N─▶ file_versions ─N:1─▶ manifests ─1:N─▶ manifest_chunks ─N:1─▶ chunks (refcount)
 name,parent      version, size       manifest_id =       idx, chunk_id       chunk_id = sha256
 head_version     manifest_id         H(chunk list)                           bytes, location`, 'Identity → version → manifest → chunk')}
${c.tabs([
  { label: 'S1 (whole object)', html: c.code(`CREATE TABLE files (id UUID PRIMARY KEY, owner_id BIGINT NOT NULL, parent_id UUID, name TEXT NOT NULL,
  is_folder BOOLEAN NOT NULL DEFAULT false, head_version INT NOT NULL DEFAULT 0, size_bytes BIGINT, mime TEXT,
  trashed_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
CREATE UNIQUE INDEX files_name ON files (owner_id, parent_id, name) WHERE trashed_at IS NULL;
CREATE TABLE file_versions (file_id UUID, version INT, size_bytes BIGINT, sha256 BYTEA,
  object_key TEXT,                    -- s3://drive-blobs/{file_id}/{version}
  created_by BIGINT, created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (file_id, version));`, { lang: 'sql', title: 'S1' }) },
  { label: 'S3 (manifest + CAS)', html: c.code(`-- sharded by owner_id (64 shards)
CREATE TABLE file_versions (file_id UUID, version INT, manifest_id BYTEA, size_bytes BIGINT, created_by BIGINT,
  created_at TIMESTAMPTZ, PRIMARY KEY (file_id, version));
CREATE TABLE manifests (manifest_id BYTEA PRIMARY KEY, chunk_count INT, bytes BIGINT, refcount INT);
CREATE TABLE manifest_chunks (manifest_id BYTEA, idx INT, chunk_id BYTEA, PRIMARY KEY (manifest_id, idx));
-- chunk index (Bigtable): row key = chunk_id → refcount, bytes, storage_class, location[], created_at, last_seen`, { lang: 'sql', title: 'S3' }) },
  { label: 'Commit transaction', html: c.code(`BEGIN;
  INSERT INTO manifests (manifest_id, chunk_count, bytes, refcount) VALUES ($m, 3, 9437184, 1)
    ON CONFLICT (manifest_id) DO UPDATE SET refcount = manifests.refcount + 1;   -- identical file ⇒ same manifest
  INSERT INTO manifest_chunks SELECT $m, idx, chunk_id FROM unnest($chunks) WITH ORDINALITY AS t(chunk_id, idx)
    ON CONFLICT DO NOTHING;
  INSERT INTO file_versions (file_id, version, manifest_id, size_bytes) VALUES ($f, $v, $m, 9437184);
  UPDATE files SET head_version = $v, size_bytes = 9437184, updated_at = now()
   WHERE id = $f AND head_version = $v - 1;                 -- CAS: fail if someone else committed
  INSERT INTO changes (owner_id, file_id, kind) VALUES ($o, $f, 'update') RETURNING change_id;
  UPDATE users SET used_bytes = used_bytes + $delta WHERE id = $o;
COMMIT;`, { lang: 'sql', title: 'S3 commit' }) },
])}
${c.lab('Lab 3 — Manifest / file / version model explorer', 'Run operations in order: <b>Upload → Edit → Copy → Restore → Trash → Purge → GC</b>. Watch which rows are created, which chunk refcounts move, and when bytes can finally be freed.', `
<div class="ad-bar">
  <button class="btn btn-primary btn-sm" id="ad-m-up">Upload report.pdf (5 chunks)</button>
  <button class="btn btn-sm" id="ad-m-edit">Edit middle chunk</button>
  <button class="btn btn-sm" id="ad-m-append">Append 1 MiB</button>
  <button class="btn btn-sm" id="ad-m-copy">Copy file (same bytes)</button>
  <button class="btn btn-sm" id="ad-m-restore">Restore v1</button>
  <button class="btn btn-danger btn-sm" id="ad-m-trash">Trash newest file</button>
  <button class="btn btn-danger btn-sm" id="ad-m-purge">Purge trash</button>
  <button class="btn btn-good btn-sm" id="ad-m-gc">Run GC sweep</button>
  <button class="btn btn-ghost btn-sm" id="ad-m-reset">Reset</button>
</div>
<div id="ad-m-stats"></div>
<div class="ad-cards">
  <div class="ad-card"><h5>files</h5><table class="ad-tbl" id="ad-t-files"></table></div>
  <div class="ad-card"><h5>file_versions</h5><table class="ad-tbl" id="ad-t-vers"></table></div>
  <div class="ad-card"><h5>manifests (manifest_id = hash of chunk list)</h5><table class="ad-tbl" id="ad-t-man"></table></div>
  <div class="ad-card"><h5>chunks (chunk_id = hash of bytes) — red: refcount 0 = garbage</h5><table class="ad-tbl" id="ad-t-chunks"></table></div>
</div>
<div class="small muted" id="ad-m-chg" style="margin-top:6px"></div>
<div class="small" id="ad-m-note" style="margin-top:6px"></div>`)}
${c.callout('tip', 'What to notice', '<b>Edit</b> adds one 4 MiB chunk, not a 14 MiB copy. <b>Copy</b> and <b>Restore</b> add zero bytes: the manifest is shared. <b>Purge</b> only decrements; bytes are freed later by the <b>GC sweep</b> after a grace period (so a concurrent dedup upload never races a delete).')}

<h2>Sync: the changes API and cursor</h2>
<p>Every commit appends a row to a <b>per-owner, monotonically increasing</b> change log. A device remembers one number — its cursor — and asks "what happened after this?".</p>
${c.table(['Call', 'Purpose', 'Detail'], [
  ['<code>GET /changes?cursor=&amp;page_size=</code>', 'Pull a page', 'Returns <code>changes[]</code>, <code>next_cursor</code>, <code>has_more</code>'],
  ['<code>GET /changes:wait?cursor=&amp;timeout=30</code>', 'Long-poll', 'Parks until change or timeout; returns 204 on timeout'],
  ['<code>GET /changes:startCursor</code>', 'Bootstrap', 'Fresh cursor for a new device (take it <i>before</i> the initial listing)'],
  ['410 <code>CURSOR_EXPIRED</code>', 'Truncated log', 'Full resync + new start cursor'],
])}
${c.dialogue([
  { who: 'i', text: 'Why not use updated_at as the cursor? It is simpler.' },
  { who: 'bad', text: 'Timestamps order events, so the client asks for everything newer than the last timestamp it saw.' },
  { who: 'note', text: 'Clock skew between servers and transactions that commit out of order both create changes that appear <i>behind</i> the cursor — the client misses them forever.' },
  { who: 'c', text: 'Use a per-owner sequence assigned at commit: <code>change_id</code>. With a single writer per owner shard (or an advisory lock on the owner row) ids become visible in order. In a multi-writer sequence, a txn holding id 101 may commit after 102 — so the feed only exposes ids below a <b>safe watermark</b>, or each page re-reads a small overlap window and the client de-duplicates by <code>(file_id, version)</code>.' },
  { who: 'i', text: 'And the cursor format?' },
  { who: 'c', text: 'Opaque, versioned (<code>c1.&lt;epoch&gt;.&lt;change_id&gt;</code>). Opaque lets us change the underlying log (per-owner → region + shard) without breaking 1 B installed clients.' },
  { who: 'good', text: 'Identifies the commit-order hazard, offers two fixes, treats the cursor as an API contract.' },
], 'Why a monotonic change_id')}
${c.code(`GET /v1/changes?cursor=c1.0.9800&page_size=100
200 {"changes":[
   {"change_id":9812,"kind":"create","file_id":"f_77","version":1,"parent_id":"fld_9a1","name":"report.pdf","size":9437184,"manifest":"3fa9c1"},
   {"change_id":9813,"kind":"trash","file_id":"f_12"}],
 "next_cursor":"c1.0.9813","has_more":false}`, { lang: 'json', title: 'changes page' })}

<h2>Errors, status codes and listings</h2>
${c.table(['HTTP', 'code', 'Client action'], [
  ['400', '<code>CHECKSUM_MISMATCH</code>, <code>INVALID_RANGE</code>', 'Fix/resend the chunk (safe)'],
  ['401 / 403', '<code>AUTH_EXPIRED</code> / <code>PERMISSION_DENIED</code>, <code>QUOTA_EXCEEDED</code>', 'Refresh token / show error — do not retry'],
  ['404', '<code>NOT_FOUND</code>, <code>UPLOAD_NOT_FOUND</code>', 'Also returned for files you may not see (no existence leak)'],
  ['409', '<code>NAME_CONFLICT</code>', 'Rename or choose "keep both"'],
  ['410', '<code>CURSOR_EXPIRED</code>, <code>UPLOAD_EXPIRED</code>', 'Resync / start a new session'],
  ['412', '<code>VERSION_CONFLICT</code>', 'Fetch head; merge or create conflict copy'],
  ['413 / 416', '<code>TOO_LARGE</code>, range not satisfiable', 'Split / fix Range'],
  ['429', '<code>RATE_LIMITED</code> + <code>Retry-After</code>', 'Back off with jitter'],
  ['503', '<code>UNAVAILABLE</code> + <code>Retry-After</code>', 'Retry (reads still work in read-only mode)'],
])}
<p><b>Listings</b> use keyset pagination: <code>WHERE (owner_id,parent_id,name,id) &gt; (…) ORDER BY … LIMIT 1001</code>; <code>page_token</code> is an opaque encoding of the last key. <code>OFFSET</code> would rescan 9 000 rows for page 10 and shift while files change.</p>

<h2>How the API changes from S0 to S5</h2>
${c.table(['Stage', 'Upload', 'Sync', 'Notable API change'], [
  ['S0', 'multipart POST through the app, to local disk', 'none', 'Single request; restart from zero on failure'],
  ['S1', 'resumable session + signed URLs, whole-object per version', 'poll <code>/changes</code>', 'Idempotency-Key, If-Match, upload_sessions'],
  ['S2', 'Redis session state; async scan/thumbnail', 'long-poll <code>:wait</code>', 'Rate limits, 429/Retry-After, replica reads with <code>min_change_id</code>'],
  ['S3', 'chunk manifest + <code>chunks:missing</code> dedup', 'per-user change log in Kafka', 'Manifest in commit; chunk-level delta download'],
  ['S4', 'edge upload gateways', 'WebSocket gateway fleet', 'Batched changes, 410 resync throttling'],
  ['S5', 'regional endpoints, 307 to home region', 'cursor carries region epoch', 'Residency errors (<code>REGION_POLICY</code>)'],
])}

<h2>Failure scenarios</h2>
${c.scenario({
  title: 'Lost commit response creates version 2',
  severity: 'high',
  context: 'A phone commits an upload; the response is dropped. The client retries the commit.',
  symptoms: ['Two identical versions of every file on bad networks', 'Quota counted twice', 'Duplicate change events wake all devices'],
  rootCause: 'The commit was not idempotent: the retry opened a second transaction and inserted version N+1.',
  impact: 'Storage and notification waste; confusing version history.',
  solutions: [
    { name: 'Idempotency-Key table', how: 'Store <code>(owner_id, key, request_hash, response)</code> in the same transaction as the commit; replay on duplicate.', code: { lang: 'sql', title: 'idempotency', code: "INSERT INTO idempotency(owner_id, key, req_hash, response) VALUES (42,'7f3c','h1','{…}')\nON CONFLICT (owner_id,key) DO NOTHING;  -- 0 rows ⇒ SELECT response and return it" }, pros: ['Exactly-once effect', 'Works for any POST'], cons: ['Table needs TTL cleanup (24 h)'], when: 'All non-natural-idempotent writes.' },
    { name: 'State-based commit', how: 'Session state machine: <code>open → committed</code>; a second commit of a committed session returns its stored result.', pros: ['No extra table'], cons: ['Only covers commits'], when: 'Upload sessions.' },
  ],
  takeaway: 'Assume every response can be lost; make the effect, not the request, unique.',
})}
${c.scenario({
  title: 'Cursor skips an in-flight change',
  severity: 'critical',
  context: 'Two transactions for one owner draw change_id 101 and 102. 102 commits first; a device polls, sees 102, stores cursor=102. Then 101 commits.',
  symptoms: ['One file never appears on the laptop until a full resync', 'Impossible to reproduce locally'],
  rootCause: 'Sequence numbers are assigned at statement time but become visible in commit order. A reader can observe a gap that is filled later.',
  impact: 'Silent divergence between devices — the worst sync bug class.',
  solutions: [
    { name: 'Serialise per owner', how: 'Allocate <code>change_id</code> under a row lock on the owner/shard counter (or one writer per owner) so visibility order equals id order.', pros: ['Simple, no gaps visible'], cons: ['Per-owner write throughput limited (fine: one human)'], when: 'S1–S3 (owner-sharded).' },
    { name: 'Safe watermark', how: 'Serve only ids below the oldest in-flight transaction (<code>txid_snapshot_xmin</code>-style) or lag the feed by a few seconds.', pros: ['Works with many writers'], cons: ['Adds latency'], when: 'Shared drives with many writers.' },
    { name: 'Overlap + dedupe', how: 'Each page restarts a few hundred ids back; clients ignore already-applied <code>(file_id, version)</code>.', pros: ['Robust to any gap'], cons: ['Redundant reads'], when: 'Defence in depth.' },
  ],
  takeaway: 'A cursor is only correct if "seen up to N" means "everything ≤ N is visible".',
})}
${c.scenario({
  title: 'Stale client overwrites a newer version',
  severity: 'high',
  context: 'A laptop was offline for a week. It uploads its edited copy of <code>budget.xlsx</code> using a plain PUT.',
  symptoms: ['A teammate\'s edits from yesterday vanish', 'Version history shows the overwrite as a normal update'],
  rootCause: 'The write did not state which version it was based on, so the server applied last-writer-wins.',
  impact: 'Silent data loss.',
  solutions: [
    { name: 'If-Match / base_version', how: 'Commit includes <code>base_version=2</code>; SQL <code>WHERE head_version=2</code>; mismatch ⇒ 412.', pros: ['Detects every conflict'], cons: ['Client must handle 412'], when: 'Always.' },
    { name: 'Conflict copy', how: 'On 412 the client uploads its file as "name (conflicted copy – device)".', pros: ['No data lost, no merge logic'], cons: ['User may have to reconcile'], when: 'Binary files.' },
  ],
  takeaway: 'Optimistic concurrency on head_version is the one-line difference between sync and data loss.',
})}
${c.scenario({
  title: 'Signed URLs expire mid-upload',
  severity: 'medium',
  context: 'A 40 GB upload on slow wifi takes 5 h; the signed URLs were valid for 1 h.',
  symptoms: ['PUT returns 403 on chunk 800', 'Users restart from zero'],
  rootCause: 'URL lifetime is shorter than the upload; the client does not know it may re-ask.',
  impact: 'Large uploads never finish.',
  solutions: [
    { name: 'Refresh endpoint', how: '<code>POST /uploads/{id}:refresh</code> returns new URLs for missing chunks while the session (24 h+) is open.', pros: ['Short-lived credentials'], cons: ['One more call'], when: 'Default.' },
    { name: 'Per-chunk URLs on demand', how: 'Client requests URLs for the next 8 chunks only.', pros: ['Small blast radius'], cons: ['More control-plane calls'], when: 'Huge files.' },
  ],
  takeaway: 'Credential lifetime ≠ upload lifetime; keep the session as the source of truth.',
})}

<h2>Hard follow-ups</h2>
${c.details('"Why custom verbs like :commit instead of PATCH state=committed?"', '<p>A commit is an <b>action with side effects</b> (verification, txn, quota, change feed), not a field edit. A custom verb keeps it non-idempotent-by-default semantics explicit, lets us attach an Idempotency-Key, and keeps PATCH for simple metadata. Google APIs use the same convention (<code>:cancel</code>, <code>:batchGet</code>).</p>')}
${c.details('"Client-sent hashes — can a malicious client lie?"', '<p>Yes. The server verifies on the way in (blob gateway hashes each chunk before storing under <code>chunk_id</code>) and at commit (HEAD + manifest hash). For dedup (<code>chunks:missing</code>) it additionally needs <b>proof of possession</b> so a client cannot claim a chunk it never had and then download it.</p>')}
${c.details('"A 5 TB file means a 1.2 M-chunk manifest. How does commit work?"', '<p>Chunk lists are uploaded to the session incrementally (each chunk PUT records <code>manifest_chunks</code> rows pending); commit verifies counts and the Merkle-style root hash and flips the session to committed. The metadata txn touches O(1) rows plus a bulk-linked manifest, not 1.2 M inserts in the hot path.</p>')}
${c.details('"How do you evolve the API for 1 B installed clients?"', '<p>Versioned path (<code>/v1</code>), additive-only fields, opaque cursors/tokens, server-driven limits (<code>chunk_size</code> comes from the server), and a deprecation window measured in years for desktop clients. Unknown fields are ignored on both sides.</p>')}

${c.quiz([
  { q: 'Why is "append the chunk" a bad chunk API?', options: ['Slower', 'A retry after a lost ACK duplicates data', 'Needs HTTPS', 'Cannot be signed'], answer: 1, explain: 'Appends are not idempotent. Address chunks by offset/hash instead.' },
  { q: 'What is the commit point of an upload?', options: ['Last chunk PUT returns 200', 'The metadata transaction commits', 'Thumbnail ready', 'CDN warm'], answer: 1, explain: 'Chunks are invisible garbage until the version row + head update commit.' },
  { q: 'A client gets a timeout on :commit. What is correct?', options: ['Assume failure and create a new upload', 'Retry with the same Idempotency-Key', 'Delete the file', 'Retry with a new key'], answer: 1, explain: 'Same key ⇒ server replays the original result; no second version.' },
  { q: 'Why is updated_at a poor sync cursor?', options: ['Too long', 'Clock skew and out-of-order commits hide changes', 'Not indexed', 'Not unique to a user'], answer: 1, explain: 'A change can commit with a timestamp behind the cursor and be missed.' },
  { q: 'What does 412 VERSION_CONFLICT mean?', options: ['Bad auth', 'The file head moved since your If-Match', 'Quota', 'Chunk checksum failed'], answer: 1, explain: 'Optimistic concurrency failed; fetch head and merge or make a conflict copy.' },
  { q: 'Why 410 and not 404 for an expired cursor?', options: ['Convention only', 'It signals "existed, gone for good — resync"', 'Caching', 'Security'], answer: 1, explain: '410 tells the client the resource is permanently gone and a full resync is needed.' },
  { q: 'After "Restore v1", how many new chunk bytes are stored?', options: ['The whole file', 'One chunk', 'Zero — new version points to the old manifest', 'Half'], answer: 2, explain: 'Manifests are immutable and shareable; restore is a pointer change.' },
  { q: 'Why keyset pagination for listings?', options: ['Looks nicer', 'OFFSET rescans rows and shifts under concurrent writes', 'Required by REST', 'Smaller JSON'], answer: 1, explain: 'Keyset is O(page) and stable.' },
])}
${c.takeaways([
  'Two planes: metadata calls are small and strongly consistent; bytes go direct to storage via signed URLs.',
  'Resumable upload = init → chunk PUTs → status → commit; the commit is one metadata transaction.',
  'Make every write safe to retry: offsets not appends, Idempotency-Key + request hash, client-generated ids.',
  'File → versions → manifest → chunks; manifests are immutable so copy/restore are free and GC is refcount-based.',
  'Sync = per-owner monotonic change_id + opaque cursor; 410 forces a safe full resync.',
  'Use If-Match on head_version: conflicts become conflict copies, never silent overwrites.',
])}
<p class="muted"><a href="#/requirements-estimation">← Requirements</a> · Next: <a href="#/high-level-architecture">High-level architecture →</a></p>`;
  }

  /* ---------- wiring ---------- */
  CA.register({
    id: 'api-data-model',
    section: 'framing',
    order: 20,
    title: 'API & Data Model',
    level: 'Intermediate',
    minutes: 30,
    labs: 3,
    tags: ['api', 'resumable-upload', 'idempotency', 'manifest', 'changes-api'],
    summary: 'The Drive REST API, the resumable-upload and sync protocols message by message, idempotent retries, and the file → version → manifest → chunk model.',
    render(root, ctx) {
      root.innerHTML = html();
      const q = (s) => root.querySelector(s);

      /* ---- Lab 1: sequence player ---- */
      const X = [70, 205, 340, 475, 610];
      let cur = 'happy', pos = 0, playing = null;
      const svg = q('#ad-svg'), msg = q('#ad-msg'), posEl = q('#ad-pos');
      const NS = 'http://www.w3.org/2000/svg';
      function drawSeq() {
        const steps = SCEN[cur].steps, rowH = 36, top = 62, H = top + steps.length * rowH + 20;
        svg.setAttribute('viewBox', `0 0 680 ${H}`);
        let s = '<defs><marker id="ad-ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>';
        ACT.forEach((a, i) => {
          s += `<rect x="${X[i] - 52}" y="8" width="104" height="30" rx="7" fill="#12306a" stroke="#2f5bb7"/><text x="${X[i]}" y="28" text-anchor="middle" font-size="12" fill="#dbeafe">${a}</text>`;
          s += `<line x1="${X[i]}" y1="40" x2="${X[i]}" y2="${H - 8}" stroke="#334155" stroke-dasharray="3 4"/>`;
        });
        steps.forEach((st, i) => {
          if (i >= pos) return;
          const y = top + i * rowH, isCur = i === pos - 1;
          const col = st.k === 'fail' ? '#f87171' : st.k === 'res' ? '#4ade80' : st.k === 'int' ? '#fbbf24' : '#60a5fa';
          const op = isCur ? 1 : 0.55;
          const dash = st.k === 'res' ? '5 3' : st.k === 'int' ? '2 3' : '';
          if (st.f === st.t) return;
          const x1 = X[st.f], x2 = X[st.t];
          s += `<line x1="${x1}" y1="${y}" x2="${x2 + (x2 > x1 ? -3 : 3)}" y2="${y}" stroke="${col}" stroke-width="${isCur ? 2.5 : 1.5}" opacity="${op}" stroke-dasharray="${dash}" marker-end="url(#ad-ah)" style="color:${col}"/>`;
          const mx = (x1 + x2) / 2;
          s += `<text x="${mx}" y="${y - 6}" text-anchor="middle" font-size="10.5" fill="${col}" opacity="${op}">${CA.c.esc(st.l)}</text>`;
          if (isCur) s += `<circle r="5" fill="${col}"><animate attributeName="cx" from="${x1}" to="${x2}" dur="0.6s" fill="freeze"/><animate attributeName="cy" values="${y};${y}" dur="0.6s" fill="freeze"/></circle>`;
        });
        svg.innerHTML = s;
        posEl.textContent = `${pos} / ${steps.length}`;
        const st = pos ? steps[pos - 1] : null;
        if (!st) msg.innerHTML = '<span class="n">Press <b>Next ▶</b> to send the first message. Colours: <span style="color:#60a5fa">request</span> · <span style="color:#4ade80">response</span> · <span style="color:#fbbf24">internal</span> · <span style="color:#f87171">failure</span></span>';
        else msg.innerHTML = `<span class="h">${ACT[st.f]} → ${ACT[st.t]}</span>\n\n${CA.c.esc(st.m)}\n\n<span class="n">💡 ${CA.c.esc(st.n || '')}</span>`;
      }
      const step = (d) => { pos = Math.max(0, Math.min(SCEN[cur].steps.length, pos + d)); drawSeq(); };
      const stop = () => { if (playing) { clearInterval(playing); playing = null; q('#ad-play').textContent = '▶ Play'; } };
      q('#ad-sel').addEventListener('change', (e) => { stop(); cur = e.target.value; pos = 0; drawSeq(); });
      q('#ad-next').addEventListener('click', () => { stop(); step(1); });
      q('#ad-prev').addEventListener('click', () => { stop(); step(-1); });
      q('#ad-reset').addEventListener('click', () => { stop(); pos = 0; drawSeq(); });
      q('#ad-play').addEventListener('click', () => {
        if (playing) { stop(); return; }
        if (pos >= SCEN[cur].steps.length) pos = 0;
        q('#ad-play').textContent = '⏸ Pause';
        playing = ctx.interval(() => { if (pos >= SCEN[cur].steps.length) { stop(); return; } step(1); }, 1300);
      });
      drawSeq();

      /* ---- Lab 2: idempotent retry ---- */
      let seed = 7, ev = [], ei = 0, timer = null;
      const chips = q('#ad-rchips'), rlog = sim.logger(q('#ad-rlog')), rstats = q('#ad-rstats');
      q('#ad-rq').addEventListener('input', (e) => { q('#ad-rqv').textContent = e.target.value + '%'; });
      q('#ad-rs').addEventListener('input', (e) => { q('#ad-rsv').textContent = e.target.value + '%'; });
      function showSnap(e) {
        const seen = new Set();
        const mode = q('#ad-rmode').value;
        let h = '';
        if (mode === 'offset') {
          for (let i = 0; i < N_CH; i++) h += e.server[i] === undefined ? `<span class="ad-chip hole">#${i}</span>` : `<span class="ad-chip">#${e.server[i]}</span>`;
        } else {
          e.server.forEach((v) => { h += `<span class="ad-chip ${seen.has(v) ? 'dup' : ''}">#${v}</span>`; seen.add(v); });
          if (!e.server.length) h = '<span class="muted small">(empty)</span>';
        }
        chips.innerHTML = h;
        rstats.innerHTML = `sends: <b>${e.attempts}</b> · duplicate deliveries: <b class="${e.dupes ? 'bad' : ''}">${e.dupes}</b> · restarts: <b>${e.restarts}</b> · stored chunks: <b>${e.server.filter((x) => x !== undefined).length}</b> / ${N_CH}`;
      }
      function runRetry() {
        if (timer) { clearInterval(timer); timer = null; }
        rlog.clear(); chips.innerHTML = '';
        ev = simulateRetry(q('#ad-rmode').value, +q('#ad-rq').value / 100, +q('#ad-rs').value / 100, seed);
        ei = 0;
        timer = ctx.interval(() => {
          if (ei >= ev.length) { clearInterval(timer); timer = null; return; }
          const e = ev[ei++];
          rlog.log(CA.c.esc(e.txt), e.kind);
          showSnap(e);
        }, 70);
      }
      q('#ad-rrun').addEventListener('click', runRetry);
      q('#ad-rseed').addEventListener('click', () => { seed = (seed * 31 + 17) % 9973; runRetry(); });

      /* ---- Lab 3: model explorer ---- */
      let M = newModel();
      const nm = (id) => id.slice(0, 6);
      function drawModel() {
        const fr = (k) => (M.fresh.has(k) ? 'new' : '');
        q('#ad-t-files').innerHTML = '<tr><th>id</th><th>name</th><th>head</th><th>state</th></tr>' +
          M.files.map((f) => `<tr class="${fr('f' + f.id)} ${f.trashed ? 'trash' : ''}"><td>${f.id}</td><td>${f.name}</td><td>${f.head}</td><td>${f.trashed ? 'trashed' : 'live'}</td></tr>`).join('');
        q('#ad-t-vers').innerHTML = '<tr><th>file</th><th>ver</th><th>manifest</th><th>size</th></tr>' +
          M.versions.map((v) => `<tr class="${fr('v' + v.file + v.v)}"><td>${v.file}</td><td>${v.v}</td><td>${v.mid}</td><td>${sim.fmtBytes(mSize(M, v.mid))}</td></tr>`).join('');
        q('#ad-t-man').innerHTML = '<tr><th>manifest</th><th>chunks (idx order)</th><th>refs</th></tr>' +
          Object.values(M.manifests).map((m) => `<tr class="${fr('m' + m.id)}"><td>${m.id}</td><td>${m.chunks.map(nm).join(' ')}</td><td>${m.ref}</td></tr>`).join('');
        const chunks = Object.values(M.chunks);
        q('#ad-t-chunks').innerHTML = '<tr><th>chunk_id</th><th>bytes</th><th>refcount</th></tr>' +
          chunks.map((k) => `<tr class="${fr('c' + k.id)} ${k.ref <= 0 ? 'zero' : ''}"><td>${nm(k.id)}</td><td>${sim.fmtBytes(k.bytes)}</td><td>${k.ref}</td></tr>`).join('');
        const logical = M.versions.reduce((a, v) => a + mSize(M, v.mid), 0);
        const physical = chunks.reduce((a, k) => a + k.bytes, 0);
        const garbage = chunks.filter((k) => k.ref <= 0).reduce((a, k) => a + k.bytes, 0);
        q('#ad-m-stats').innerHTML = c.stats([
          { label: 'Logical (sum of all versions)', value: sim.fmtBytes(logical) },
          { label: 'Physical (unique chunks)', value: sim.fmtBytes(physical), tone: 'good' },
          { label: 'Savings', value: logical ? Math.round((1 - physical / logical) * 100) + ' %' : '—' },
          { label: 'Garbage awaiting GC', value: sim.fmtBytes(garbage), tone: garbage ? 'warn' : '' },
        ]);
        q('#ad-m-chg').innerHTML = 'changes: ' + (M.changes.slice(-6).map((x) => `<span class="pill">${x.id} ${x.kind} ${x.file}</span>`).join(' ') || '—');
      }
      const NOTES = {
        up: 'Created file f1, version 1, manifest of 5 new chunks (18 MiB).',
        edit: 'New version, new manifest: chunk 3 replaced (1 new chunk); the other 4 chunk refcounts are unchanged because refs count manifests.',
        append: 'New manifest = old chunks + 1 new chunk. Only 1 MiB is written.',
        copy: 'New file row + version row point at the SAME manifest: zero new bytes (dedup).',
        restore: 'New head version pointing at v1’s manifest (shared). History stays linear and immutable.',
        trash: 'Tombstone only: versions, manifests and chunks are untouched until retention expires.',
        purge: 'Versions deleted → manifest refs decrement → chunks with 0 refs become garbage (red) — but are NOT deleted yet.',
        gc: 'Sweep removes ref=0 chunks (after a grace period in production, so concurrent uploads that dedup against them are safe).',
      };
      ['up', 'edit', 'append', 'copy', 'restore', 'trash', 'purge', 'gc'].forEach((op) => {
        q('#ad-m-' + op).addEventListener('click', () => {
          modelOp(M, op);
          drawModel();
          q('#ad-m-note').innerHTML = '➡ ' + NOTES[op] + (op !== 'up' && !M.files.length && op !== 'purge' ? ' (Upload first.)' : '');
        });
      });
      q('#ad-m-reset').addEventListener('click', () => { M = newModel(); drawModel(); q('#ad-m-note').textContent = ''; });
      drawModel();
      ctx.onCleanup(() => { stop(); if (timer) clearInterval(timer); });
    },
  });
})();
