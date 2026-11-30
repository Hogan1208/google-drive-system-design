/* Module 18 — Live Lab: run a real mini-Drive (resumable uploads, dedup, replication + EC, GC, change feed) and break it */
(function () {
  const { c, sim } = CA;

  /* ───────────────────────── in-browser mini-Drive pieces (same algorithms as server/lib/*) ───────────────────────── */
  const NODES = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'];
  const KiB = 1024;
  function h32(s, seed) {
    let h = (0x811c9dc5 ^ (seed || 0)) >>> 0;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
    return h;
  }
  const hex8 = (n) => n.toString(16).padStart(8, '0');
  function bytesHash(a, from, to) {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = from; i < to; i++) {
      h1 = Math.imul(h1 ^ a[i], 0x01000193) >>> 0;
      h2 = Math.imul(h2 + a[i] + i - from, 0x85ebca6b) >>> 0;
    }
    return hex8(h1) + hex8(h2).slice(0, 4);
  }
  function makeFile(seed, size) {
    const r = sim.rng(seed);
    const a = new Uint8Array(size);
    for (let i = 0; i < size; i++) a[i] = (r() * 256) | 0;
    return a;
  }
  const GEAR = (() => { const r = sim.rng(1234); return Array.from({ length: 256 }, () => (r() * 0x100000000) >>> 0); })();
  // fixed-size or gear-hash content-defined chunking; returns [{off, len, id}]
  function chunkBytes(a, mode, avg) {
    const out = [];
    if (mode === 'fixed') {
      for (let o = 0; o < a.length; o += avg) out.push({ off: o, len: Math.min(avg, a.length - o) });
    } else {
      const min = avg >> 2, max = avg * 4;
      let bits = 1;
      while ((1 << bits) < avg - min) bits++;
      const mask = (1 << bits) - 1;
      let start = 0, h = 0;
      for (let i = 0; i < a.length; i++) {
        h = (((h << 1) >>> 0) + GEAR[a[i]]) >>> 0;
        const len = i - start + 1;
        if ((len >= min && (h & mask) === 0) || len >= max) { out.push({ off: start, len }); start = i + 1; h = 0; }
      }
      if (start < a.length) out.push({ off: start, len: a.length - start });
    }
    out.forEach((ch) => (ch.id = bytesHash(a, ch.off, ch.off + ch.len)));
    return out;
  }
  const hue = (id) => h32(id) % 360;
  const rendezvous = (id, nodes) => nodes.slice().sort((x, y) => h32(id + y) - h32(id + x));

  /* durability sim: 6 nodes, 3x replication or EC 4+1 */
  function makeStore() {
    return { up: Object.fromEntries(NODES.map((n) => [n, true])), chunks: [], seq: 0, stats: { degraded: 0, lost: 0 } };
  }
  const upNodes = (s) => NODES.filter((n) => s.up[n]);
  function storeChunks(s, scheme, count) {
    for (let i = 0; i < count; i++) {
      const id = 'c' + String(++s.seq).padStart(3, '0');
      const slots = scheme === '3x' ? 3 : 5;
      const locs = rendezvous(id, upNodes(s)).slice(0, slots);
      s.chunks.push({ id, scheme, locs, bad: {}, mb: 4 });
    }
  }
  const need = (ch) => (ch.scheme === '3x' ? 1 : 4);
  const goodCount = (s, ch) => ch.locs.filter((n) => n && s.up[n] && !ch.bad[n]).length;
  function status(s, ch) {
    const g = goodCount(s, ch);
    if (g >= ch.locs.length) return 'ok';
    return g >= need(ch) ? 'degraded' : 'lost';
  }
  function repair(s) {
    let fixed = 0, stuck = 0;
    for (const ch of s.chunks) {
      if (goodCount(s, ch) < need(ch)) { stuck++; continue; }
      for (let i = 0; i < ch.locs.length; i++) {
        const n = ch.locs[i];
        if (n && s.up[n] && !ch.bad[n]) continue;
        const free = rendezvous(ch.id, upNodes(s).filter((x) => !ch.locs.includes(x)));
        if (!free.length) { stuck++; continue; }
        delete ch.bad[n];
        ch.locs[i] = free[0];
        fixed++;
      }
    }
    return { fixed, stuck };
  }
  function scrub(s) {
    let found = 0, healed = 0, unrec = 0;
    for (const ch of s.chunks) {
      const bad = ch.locs.filter((n) => ch.bad[n] && s.up[n]);
      if (!bad.length) continue;
      found += bad.length;
      if (goodCount(s, ch) >= need(ch)) { bad.forEach((n) => delete ch.bad[n]); healed += bad.length; } else unrec += bad.length;
    }
    return { found, healed, unrec };
  }

  /* ───────────────────────── page ───────────────────────── */
  const ARCH = String.raw`
 browser (server/app.html)                            node server/index.js   (:7272, zero npm deps, one process)
┌───────────────────────────┐   HTTP/JSON + PUT   ┌──────────────────────────────────────────────────────────────┐
│ chunk (fixed | CDC)        │ ──────────────────▶ │ api.js router → Drive (lib/drive.js)                         │
│ SHA-256 per chunk (crypto) │  POST /api/uploads  │   upload sessions · dedup hit · atomic commit · versions     │
│ send only MISSING chunks   │  PUT  …/chunks/:h   │   ACL inheritance · change feed (per-owner cursor) · GC      │
│ resume after a drop        │ ◀────────────────── │ ───────────────┬────────────────────────────────────────────│
│ 2 devices: SSE + long-poll │  bitmap · changes   │                │ chunk_id → rendezvous placement             │
└───────────────────────────┘                     │  lib/chunkstore.js:  n1   n2   n3   n4   n5   n6 (directories)│
                                                    │   hot: 3 replicas   warm: EC 4+1 (XOR)   scrub · repair · tier │
                                                    │  lib/db.js: SQLite WAL — files, versions, manifests, chunks,   │
                                                    │             stripes, changes, ACL, gc_candidates (read-only SQL)│
 dashboard.html: nodes · placement matrix · chaos · jobs · SQL        └──────────────────────────────────────────────┘
`;

  const PRESETS = [
    { name: 'Chunk index (refcounts, scheme, nodes)', sql: 'SELECT substr(chunk_id,1,10) AS chunk, bytes, refcount, storage_class, scheme, locations FROM chunks ORDER BY refcount DESC, bytes DESC LIMIT 25' },
    { name: 'Most shared chunks (refcount > 1)', sql: 'SELECT substr(chunk_id,1,12) AS chunk, bytes, refcount FROM chunks WHERE refcount > 1 ORDER BY refcount DESC LIMIT 20' },
    { name: 'EC stripes', sql: 'SELECT stripe_id, scheme, k, state, shards FROM stripes LIMIT 10' },
    { name: 'GC candidates', sql: "SELECT substr(chunk_id,1,12) AS chunk, (strftime('%s','now')*1000 - first_zero_ref_at)/1000 AS zero_ref_for_s FROM gc_candidates" },
    { name: 'Orphan check (must be 0 rows)', sql: 'SELECT m.chunk_id FROM manifest_chunks m LEFT JOIN chunks c USING(chunk_id) WHERE c.chunk_id IS NULL' },
    { name: 'Refcount drift (must be 0 rows)', sql: 'SELECT c.chunk_id, c.refcount, COUNT(m.chunk_id) AS actual FROM chunks c LEFT JOIN manifest_chunks m USING(chunk_id) GROUP BY c.chunk_id HAVING c.refcount != actual' },
  ];

  CA.register({
    id: 'live-system-lab',
    section: 'lab',
    order: 180,
    title: 'Live Lab: Run a Mini-Drive & Break It',
    level: 'Advanced',
    minutes: 40,
    labs: 5,
    tags: ['hands-on', 'chunking', 'dedup', 'erasure-coding', 'gc', 'sqlite', 'chaos', 'sync'],
    summary: 'Run a real mini Google Drive (resumable chunked uploads, dedup, 3× replication + EC 4+1, a change feed, mark-and-sweep GC), kill storage nodes, corrupt chunks, race the garbage collector — and see the database prove nothing was lost. Everything also works in your browser without the server.',
    render(root, ctx) {
      root.innerHTML = template();
      wire(root, ctx);
    },
  });

  function template() {
    return `
<style>
  .m-live-system-lab .gl-status { display:flex; align-items:center; gap:.55rem; flex-wrap:wrap; margin:.2rem 0 .5rem; }
  .m-live-system-lab .gl-dot { width:.7rem; height:.7rem; border-radius:50%; background:#64748b; display:inline-block; }
  .m-live-system-lab .gl-dot.on { background:#22c55e; box-shadow:0 0 8px #22c55e; }
  .m-live-system-lab .gl-dot.off { background:#f59e0b; }
  .m-live-system-lab .gl-box { border:1px dashed #f59e0b; border-radius:8px; padding:.45rem .7rem; margin:.4rem 0; font-size:.88rem; }
  .m-live-system-lab .gl-btns { display:flex; flex-wrap:wrap; gap:.35rem; margin:.4rem 0; align-items:center; }
  .m-live-system-lab .gl-nodes { display:grid; grid-template-columns:repeat(6, minmax(0,1fr)); gap:.45rem; margin:.4rem 0; }
  @media (max-width: 980px) { .m-live-system-lab .gl-nodes { grid-template-columns:repeat(3, minmax(0,1fr)); } }
  .m-live-system-lab .gl-node { border:2px solid #166534; border-radius:10px; padding:.4rem .55rem; background:var(--bg2); font-size:.8rem; transition:border-color .2s, background .2s; }
  .m-live-system-lab .gl-node.down { border-color:#7f1d1d; background:#1c0d12; opacity:.8; }
  .m-live-system-lab .gl-node b { font-size:.9rem; }
  .m-live-system-lab .gl-node .gl-tag { float:right; font-size:.7rem; padding:0 .35rem; border-radius:999px; border:1px solid var(--border); }
  .m-live-system-lab .gl-src { font-size:.72rem; border-radius:999px; padding:0 .45rem; border:1px solid #a16207; color:#fde68a; }
  .m-live-system-lab .gl-src.live { border-color:#166534; color:#86efac; }
  .m-live-system-lab .gl-strip { display:flex; gap:2px; height:34px; margin:.25rem 0; }
  .m-live-system-lab .gl-ch { border-radius:4px; min-width:3px; border:2px solid transparent; box-sizing:border-box; cursor:default; }
  .m-live-system-lab .gl-ch.shared { border-color:#fff; }
  .m-live-system-lab .gl-row { display:flex; align-items:center; gap:.6rem; flex-wrap:wrap; font-size:.82rem; margin:.3rem 0; }
  .m-live-system-lab .gl-row label { display:inline-flex; align-items:center; gap:.3rem; }
  .m-live-system-lab .gl-mx { border:1px solid var(--border); border-radius:8px; overflow:auto; max-height:300px; margin:.4rem 0; }
  .m-live-system-lab .gl-mx table { border-collapse:collapse; width:100%; font:11.5px var(--mono); }
  .m-live-system-lab .gl-mx th { position:sticky; top:0; background:var(--panel2); padding:3px 7px; text-align:left; color:var(--muted); }
  .m-live-system-lab .gl-mx td { padding:2px 7px; border-top:1px dashed #1c2740; text-align:center; }
  .m-live-system-lab .gl-mx td.l { text-align:left; }
  .m-live-system-lab .gl-c-ok { color:#86efac; } .m-live-system-lab .gl-c-down { color:#f87171; background:#2a1015; }
  .m-live-system-lab .gl-c-bad { color:#fdba74; background:#2a1a0b; } .m-live-system-lab .gl-c-none { color:#334155; }
  .m-live-system-lab .gl-s-ok { color:#86efac; } .m-live-system-lab .gl-s-degraded { color:#fde68a; } .m-live-system-lab .gl-s-lost { color:#f87171; font-weight:700; }
  .m-live-system-lab .gl-sql { width:100%; height:60px; font:12px var(--mono); background:#070b16; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:.35rem; box-sizing:border-box; }
  .m-live-system-lab .gl-tbl { max-height:240px; overflow:auto; border:1px solid var(--border); border-radius:8px; margin-top:.4rem; }
  .m-live-system-lab .gl-tbl table { width:100%; border-collapse:collapse; font:11.5px var(--mono); }
  .m-live-system-lab .gl-tbl th { position:sticky; top:0; background:var(--panel2); text-align:left; padding:3px 6px; color:var(--muted); }
  .m-live-system-lab .gl-tbl td { padding:2px 6px; border-top:1px dashed #1c2740; white-space:nowrap; max-width:380px; overflow:hidden; text-overflow:ellipsis; }
  .m-live-system-lab .gl-race { display:grid; grid-template-columns:repeat(3, minmax(0,1fr)); gap:.5rem; margin:.5rem 0; }
  .m-live-system-lab .gl-rs { border:2px solid var(--border); border-radius:10px; padding:.5rem .6rem; background:var(--bg2); font-size:.84rem; min-height:68px; }
  .m-live-system-lab .gl-rs.act { border-color:#3b82f6; } .m-live-system-lab .gl-rs.good { border-color:#22c55e; } .m-live-system-lab .gl-rs.bad { border-color:#ef4444; background:#1c0d12; }
  .m-live-system-lab .gl-flash { animation: glpulse 1s ease-out 2; }
  @keyframes glpulse { 50% { box-shadow:0 0 0 4px #ef444466; } }
</style>

<h2>Why run a real one</h2>
<p>The other pages explain one piece of Google Drive at a time. This page lets you <b>run</b> the Stage&nbsp;1&nbsp;→&nbsp;4 slice of the design from
<a href="#/scaling-journey">the scaling journey</a>: <a href="#/upload-download-pipeline">resumable chunked uploads</a>, a
<a href="#/chunking-dedup-blobstore">content-addressed chunk store with dedup</a>, hot data on 3 replicas and warm data in
<a href="#/multi-region-durability">erasure-coded stripes</a>, a per-user <a href="#/sync-engine">change feed</a> with two simulated devices,
and a mark-and-sweep garbage collector — all on top of the <a href="#/database-at-every-stage">SQLite schema</a> you studied. Then you break it. Numbers measured on a laptop while building it:</p>
${c.stats([
  { label: 'metadata commit (one SQLite transaction, WAL)', value: '≈ 0.4 ms', tone: 'good' },
  { label: 'loadgen: 8 uploaders × 6 files', value: '48 / 48 hash-identical', tone: 'good' },
  { label: 'physical ÷ logical, 3× hot + EC 4+1 warm + dedup', value: '≈ 1.7×', tone: 'warn' },
  { label: 'one node dead: reads that still succeed', value: '100 % (degraded)', tone: 'good' },
  { label: 'two nodes dead: warm EC 4+1 stripes', value: 'unreadable', tone: 'bad' },
  { label: 'npm dependencies', value: '0' },
])}
<p class="small muted">The 1.7× is the demo's honest cost: hot data pays 3×, warm EC pays 1.25× (4 data + 1 XOR parity). Production Drive-class systems use Reed–Solomon like RS(10,4) = 1.4× and survive <i>four</i> losses per stripe — the mini-server is the same idea at toy scale, see <a href="#/real-world-architectures">real-world architectures</a>.</p>

<h2>Start it (one command)</h2>
${c.tabs([
  {
    label: 'Run the server',
    html: c.code(
      `# from the repo root — Node 22.5+ (uses node:sqlite), no npm install
node server/index.js --reset        # wipe + seed server/data/drive.db, 6 storage nodes, listen on :7272

# then open
http://localhost:7272/#/live-system-lab        # this page, connected to the live server
http://localhost:7272/server/app.html          # the Drive app: upload, versions, 2-device sync
http://localhost:7272/server/dashboard.html    # nodes, placement matrix, chaos, jobs, SQL

# knobs
node server/index.js --nodes 8 --gc-grace 0 --repair-after 3000 --cold-after 60000 --port 7272`,
      { lang: 'bash', title: 'start mini-Drive' }
    ),
  },
  {
    label: 'Tests & load',
    html: c.code(
      `node --test server/test/        # 19 tests: resumable upload, dedup, atomic commit, GC race, EC degraded read, ACL, change feed…
node server/loadgen.js --clients 8 --files 6
#   ✓ 48/48 files hash-identical   commit p50 ≈ 6 ms
# kill a node from the dashboard while it runs: reads turn degraded, nothing fails`,
      { lang: 'bash', title: 'tests and load generator' }
    ),
  },
  {
    label: 'What is inside',
    html: c.table(
      ['File', 'What it is', 'Course concept'],
      [
        ['<span class="mono">lib/chunker.js</span>', 'fixed-size and gear-hash content-defined chunking, SHA-256', '<a href="#/chunking-dedup-blobstore">chunking &amp; dedup</a>'],
        ['<span class="mono">lib/chunkstore.js</span>', '6 storage "nodes" (directories), rendezvous placement, 3× and EC 4+1, degraded reads, repair, scrub, tiering', '<a href="#/multi-region-durability">durability</a>'],
        ['<span class="mono">lib/drive.js</span>', 'upload sessions, atomic commit, versions, trash, ACL inheritance, change feed with long-poll, mark-and-sweep GC', '<a href="#/upload-download-pipeline">upload pipeline</a>, <a href="#/permissions-sharing">sharing</a>'],
        ['<span class="mono">lib/db.js</span>', 'SQLite WAL schema and a read-only SQL guard', '<a href="#/database-at-every-stage">DB at every stage</a>'],
        ['<span class="mono">app.html</span>', 'browser chunking + SHA-256, per-chunk grid, resume, two-device sync, offline conflict demo', '<a href="#/sync-engine">sync engine</a>'],
        ['<span class="mono">dashboard.html</span>', 'nodes, placement matrix, chaos, background jobs, GC race demo, SQL console', '<a href="#/reliability-security-observability">observability</a>'],
      ]
    ),
  },
])}
${c.diagram(ARCH, 'One Node process plays the API tier, the chunk fleet and the metadata database. Everything a learner clicks goes through the same code path a real client uses.')}

<h2>Live connection &amp; control panel</h2>
<p>If the server is running this panel talks to it (same origin when you opened this page from <span class="mono">:7272</span>, otherwise
<span class="mono">http://localhost:7272</span> with CORS). If not, every button drives the <b>in-browser cluster</b> of the durability lab below — so you can always kill a node and watch.</p>
${c.lab(
  'Mini-Drive control panel',
  'Kill a node, corrupt a chunk, run the scrubber or repair. Live mode hits the real server; offline mode drives the simulated six-node cluster from lab 3.',
  `<div class="gl-status"><span class="gl-dot" id="gl-dot"></span><b id="gl-mode">checking…</b><span class="gl-src" id="gl-src">simulated</span>
     <span class="small muted" id="gl-meta"></span><span style="flex:1"></span>
     <button class="btn btn-sm" id="gl-connect">🔌 Connect to localhost:7272</button></div>
   <div class="gl-box" id="gl-offbox">Server not detected — buttons below drive the <b>in-browser cluster</b>. To go live run <span class="mono">node server/index.js</span> and press <b>Connect</b>, or open <span class="mono">http://localhost:7272/#/live-system-lab</span>.</div>
   <div class="gl-btns">
     <button class="btn btn-sm" id="gl-open-app">📁 Open the Drive app</button>
     <button class="btn btn-sm" id="gl-open-dash">🛰️ Open the dashboard</button>
     <span class="small muted">then come back here and break things:</span>
   </div>
   <div class="gl-btns">
     <button class="btn btn-sm btn-danger" data-gl="kill">💥 Kill a node</button>
     <button class="btn btn-sm btn-good" data-gl="revive">🧯 Revive all</button>
     <button class="btn btn-sm btn-danger" data-gl="corrupt">🧬 Corrupt a chunk</button>
     <button class="btn btn-sm" data-gl="scrub">🔍 Run scrubber</button>
     <button class="btn btn-sm" data-gl="repair">🛠 Run repair</button>
   </div>
   <div class="gl-nodes" id="gl-nodes"></div>
   <div class="gl-row"><span class="small muted">events</span></div><div id="gl-log" style="max-height:150px"></div>`
)}

<h2>Chunking &amp; dedup workbench</h2>
<p>Fixed-size chunking is simple and wrecks dedup the moment someone inserts a byte at the front: every later boundary shifts, every chunk hash changes.
Content-defined chunking (CDC) cuts where a rolling hash of the last few bytes hits a pattern, so boundaries move <i>with</i> the content. This lab uses the same gear-hash algorithm as
<span class="mono">server/lib/chunker.js</span> on a 128 KiB file. White outlines mark chunks already stored by file A.</p>
${c.lab(
  'Fixed vs content-defined chunking',
  'Chunk file A, then make B from it (copy, insert at the start, edit in the middle) and see how many chunks B must actually upload. Switch fixed ↔ CDC and compare.',
  `<div class="gl-row">
     <label>mode <select id="gl-mode-sel"><option value="fixed">fixed</option><option value="cdc" selected>content-defined (CDC)</option></select></label>
     <label>avg chunk <select id="gl-avg"><option value="4096">4 KiB</option><option value="8192" selected>8 KiB</option><option value="16384">16 KiB</option></select></label>
     <button class="btn btn-sm" id="gl-b-copy">B = copy of A</button>
     <button class="btn btn-sm btn-primary" id="gl-b-front">B = A with 1 byte inserted at the start</button>
     <button class="btn btn-sm" id="gl-b-mid">B = A with 200 bytes changed in the middle</button>
     <button class="btn btn-sm btn-ghost" id="gl-b-new">B = unrelated file</button>
   </div>
   <div class="small muted">file A</div><div class="gl-strip" id="gl-strip-a"></div>
   <div class="small muted">file B</div><div class="gl-strip" id="gl-strip-b"></div>
   ${c.stats([
     { label: 'chunks in A', value: '0', id: 'gl-s-a' },
     { label: 'chunks in B', value: '0', id: 'gl-s-b' },
     { label: 'B chunks already stored (dedup hits)', value: '0', id: 'gl-s-hit', tone: 'good' },
     { label: 'bytes B must upload', value: '0', id: 'gl-s-up', tone: 'warn' },
     { label: 'dedup saving for B', value: '0 %', id: 'gl-s-pct', tone: 'good' },
   ])}`
)}

<h2>Kill nodes: replication vs erasure coding</h2>
<p>Hot chunks live on <b>3 replicas</b> (3× storage, survives 2 losses, reads need one copy). Warm chunks are cut into <b>4 data shards + 1 XOR parity</b> (1.25× storage, survives 1 loss, a read of a lost shard
means reading the other four and XOR-ing). Placement is rendezvous hashing over live nodes. Store a hot file and a warm file, then kill nodes and press <b>Read all</b>.</p>
${c.lab(
  'Six nodes, two redundancy schemes',
  'Kill one node: every chunk stays readable (degraded). Kill a second one before repair: warm EC chunks that lost two shards are gone while 3× chunks survive. Repair only fills slots with live nodes it does not already use.',
  `<div class="gl-btns">
     <button class="btn btn-sm btn-primary" id="gl-d-hot">Store hot file (8 chunks, 3×)</button>
     <button class="btn btn-sm btn-primary" id="gl-d-warm">Store warm file (8 chunks, EC 4+1)</button>
     <button class="btn btn-sm btn-danger" id="gl-d-kill">💥 Kill a random node</button>
     <button class="btn btn-sm btn-danger" id="gl-d-corrupt">🧬 Corrupt one copy</button>
     <button class="btn btn-sm" id="gl-d-scrub">🔍 Scrub</button>
     <button class="btn btn-sm" id="gl-d-repair">🛠 Repair</button>
     <button class="btn btn-sm" id="gl-d-read">📥 Read all</button>
     <button class="btn btn-sm btn-good" id="gl-d-revive">🧯 Revive all</button>
     <button class="btn btn-sm btn-ghost" id="gl-d-reset">↺ Reset</button>
   </div>
   <div class="gl-nodes" id="gl-d-nodes"></div>
   <div class="gl-mx"><table><thead><tr><th>chunk</th><th>scheme</th>${NODES.map((n) => `<th>${n}</th>`).join('')}<th>state</th></tr></thead><tbody id="gl-d-mx"></tbody></table></div>
   ${c.stats([
     { label: 'chunks ok / degraded / lost', value: '0 / 0 / 0', id: 'gl-d-s-st' },
     { label: 'storage overhead (physical ÷ logical)', value: '—', id: 'gl-d-s-ov', tone: 'warn' },
     { label: 'last read-all', value: '—', id: 'gl-d-s-read' },
     { label: 'last repair', value: '—', id: 'gl-d-s-rep' },
   ])}
   <div id="gl-d-log" style="max-height:140px"></div>`
)}

<h2>The dedup / GC race</h2>
<p>Dedup makes garbage collection dangerous. Alice deletes a file; its chunk X drops to refcount 0 but still sits on disk. Bob uploads a file that contains the same chunk:
the server answers “already stored, skip it”. If the garbage collector sweeps X <i>between</i> that answer and Bob's commit, Bob's manifest points at nothing. The cure is a
<b>grace period</b> (and refreshing <span class="mono">last_seen_at</span> on every dedup hit) plus optionally pinning the chunks of open upload sessions.</p>
${c.lab(
  'Sweep vs commit: who wins?',
  'Run the same three-step story with grace 0 and grace 60 s. Then tick “pin open sessions” and run grace 0 again.',
  `<div class="gl-btns">
     <button class="btn btn-sm btn-danger" id="gl-r-0">▶ grace = 0 (naive GC)</button>
     <button class="btn btn-sm btn-good" id="gl-r-60">▶ grace = 60 s</button>
     <label class="small"><input type="checkbox" id="gl-r-pin" /> pin chunks of open upload sessions</label>
     <span style="flex:1"></span><b id="gl-r-res">…</b>
   </div>
   <div class="gl-race">
     <div class="gl-rs" id="gl-rs-1"><b>1 · dedup hit</b><div class="small muted" id="gl-rs-1t">chunk X is garbage (refcount 0 for 12 s)</div></div>
     <div class="gl-rs" id="gl-rs-2"><b>2 · GC runs</b><div class="small muted" id="gl-rs-2t">waiting</div></div>
     <div class="gl-rs" id="gl-rs-3"><b>3 · commit</b><div class="small muted" id="gl-rs-3t">waiting</div></div>
   </div>
   <div id="gl-r-log" style="max-height:150px"></div>`
)}

<h2>Look inside the database</h2>
<p>Trust the database, not the UI. These read-only queries run on a <span class="mono">readOnly</span> SQLite connection (SELECT / EXPLAIN / a PRAGMA safelist). The two “must be 0 rows” presets are your invariants:
a chunk referenced by a manifest must exist in the index, and <span class="mono">refcount</span> must equal the number of manifest references.</p>
${c.lab(
  'Read-only SQL console',
  'Pick a preset and run it. Live: sent to POST /api/sql. Offline: the chunk index is answered from the simulated cluster of lab 3; other presets need the server.',
  `<div class="gl-row"><select id="gl-q-sel">${PRESETS.map((p, i) => `<option value="${i}">${c.esc(p.name)}</option>`).join('')}</select>
     <button class="btn btn-sm btn-primary" id="gl-q-run">▶ Run</button><span class="small muted" id="gl-q-meta"></span><span class="gl-src" id="gl-q-src">simulated</span></div>
   <textarea class="gl-sql" id="gl-q-sql" spellcheck="false" aria-label="SQL"></textarea>
   <div class="gl-tbl"><table><thead id="gl-q-head"></thead><tbody id="gl-q-body"></tbody></table></div>`
)}

<h2>Guided experiments</h2>
<p>Run these against the real server (⭐ = start here). The last column is the query that proves the claim.</p>
${c.table(
  ['#', 'Do', 'Watch', 'What it proves', 'Query'],
  [
    ['1 ★', 'In the app, press <b>Generate 6 MiB random file</b>', 'per-chunk grid fills blue → green; the commit line “v1, 6 chunks, N ms”', 'chunk → PUT only what is missing → one atomic commit; the file does not exist until commit', '<span class="mono">Open upload sessions</span> (dashboard)'],
    ['2 ★', 'Press <b>Generate duplicate of last</b>', 'every chunk purple (dedup hit), 0 bytes sent, refcounts become 2', 'content addressing: identical bytes are stored once', '<span class="mono">Most shared chunks</span>'],
    ['3 ★', 'Set “drop connection after 3 chunk PUTs”, press <b>Arm failure</b>, upload, then <b>Resume</b>', 'task turns “connection lost”; resume says “server already had 3/6 chunks”', 'resumable sessions: the server keeps a received-bitmap; the client only sends the rest', '<span class="mono">Open upload sessions</span>: received &lt; declared'],
    ['4 ★', 'Dashboard: kill the node holding a chunk, download the file in the app, press <b>✓ hash</b>', '“degraded” badge, hash still matches', 'replicated reads fall back; EC reads rebuild a shard by XOR', '<span class="mono">Chunk index</span>: locations'],
    ['5', 'Kill a second node on a warm (EC) photo', 'HTTP 503 <span class="mono">chunk_unavailable</span> for that file, 3× files fine', 'EC 4+1 tolerates one loss; RS(10,4) would tolerate four', '<span class="mono">EC stripes</span>'],
    ['6', 'Corrupt a chunk, then run the scrubber', 'dashboard: corrupt found 1 / repaired 1', 'background checksum scrub heals bit-rot before a second failure makes it fatal', '<span class="mono">EC stripes</span>: shard sha'],
    ['7', 'App: <b>Run offline-conflict demo</b>', 'Device B gets “(conflict copy Device B)”, both edits survive', 'optimistic concurrency on base_version → 409 → conflict copy, never silent overwrite', '<span class="mono">Change feed</span>'],
    ['8', 'Dashboard: set GC grace to 0, press <b>dedup/GC race demo</b>', 'commit fails with <span class="mono">chunks_missing</span>', 'why the grace period exists', '<span class="mono">GC candidates</span>, <span class="mono">Orphan check</span>'],
  ]
)}

<h2>Real vs simulated</h2>
${c.table(
  ['Piece', 'In mini-Drive', 'In production (stage)'],
  [
    ['Blob store', '6 directories, rendezvous placement', 'Colossus / S3-class fleet with racks and zones (S3–S4)'],
    ['Erasure code', 'k = 4 data + 1 XOR parity (1.25×)', 'Reed–Solomon / LRC such as RS(10,4) = 1.4× (S4)'],
    ['Metadata DB', 'one SQLite file, one writer', 'Postgres → Vitess/Citus shards (S3) → Spanner (S5)'],
    ['Upload sessions', 'rows in <span class="mono">upload_sessions</span>, received bitmap', 'sessions in Redis + DB, chunk PUTs straight to the blob tier (S1–S3)'],
    ['Change feed', 'per-owner monotonically increasing <span class="mono">change_id</span>, long-poll + SSE', 'sharded journal + pub/sub notification fleet (S4)'],
    ['GC', 'mark-and-sweep with grace + optional session pinning', 'same idea; sweeps are lazy, throttled and batched across a fleet'],
    ['Placement metadata', 'JSON <span class="mono">locations</span> on the chunk row', 'chunk-location service + stripe catalogue; repair queue by priority'],
    ['Time', 'repair waits 15 s so degraded reads are visible', 'minutes, rate-limited to protect disks and network'],
  ]
)}
${c.callout('key', 'What to say in an interview', 'Name the invariant, then the mechanism: <b>no file visible until all chunks exist</b> (atomic commit), <b>no chunk deleted while any manifest or in-flight upload can reference it</b> (refcount + grace + pinning), <b>no single loss makes data unreadable</b> (replicas or EC) and <b>the sync cursor never moves backwards</b> (per-owner change_id).')}

<h2>Interview: defend your design with a running system</h2>
${c.dialogue(
  [
    { who: 'i', text: 'A user uploads a 2 GB video on hotel Wi-Fi and the connection drops at 70 %. What happens, and what does your server remember?' },
    { who: 'c', text: 'The upload is an <b>upload session</b>: the client declares the ordered list of chunk hashes, the server returns the ones it is missing, and each chunk PUT is idempotent and recorded in a received bitmap. After the drop the client asks the session for its bitmap — in the lab it says “server already had 4/6 chunks” — and sends only the rest. Nothing is visible to other users until commit, which is one transaction that creates the manifest and bumps refcounts.' },
    { who: 'i', text: 'Why not just stream the file as one request and restart on failure?' },
    { who: 'bad', text: 'Retries are cheap, we can just restart from zero.' },
    { who: 'c', text: 'At 2 GB and 3 Mbit/s one attempt is almost an hour, and a mobile network drops that often. Whole-file restarts never converge. Chunking also gives dedup, parallel PUTs, per-chunk retries and per-chunk checksums as a side effect.' },
    { who: 'i', text: 'You dedup across users. Someone deletes a file; a minute later another user uploads the same content. Walk me through what can go wrong.' },
    { who: 'c', text: 'The classic race: GC saw refcount 0 and is about to sweep, the new upload gets a dedup hit and skips the PUT, GC deletes, commit references a chunk that is gone. Mitigations: sweep only chunks that have been unreferenced for a grace period, refresh <span class="mono">last_seen_at</span> on every dedup hit, re-check refcount inside the delete transaction, optionally pin the chunks of open sessions, and verify chunk existence again at commit. The dashboard has a button that turns the grace period off so you can watch commit fail with <span class="mono">chunks_missing</span>.' },
    { who: 'note', text: 'Strong answers describe the race as an interleaving of three actors (dedup answer, GC, commit) and give two independent defences, not one.' },
    { who: 'i', text: 'You said EC. One node dies: what does a read cost? And what if a second dies an hour later?' },
    { who: 'c', text: 'Replicated chunk: read another copy, no extra cost. EC 4+1: if the dead node held a data shard, read the other three data shards and the parity and XOR — five reads instead of four, and CPU. Repair rebuilds the lost shard onto a live node that does not already hold a shard of that stripe. If the second failure lands before repair finishes, a 4+1 stripe is unreadable — which is exactly why production uses RS(10,4)+ with faster repair of the <i>most-degraded stripes first</i>.' },
    { who: 'good', text: 'Quantifies the read amplification, names the repair prioritisation, and ties code parameters to the failure window.' },
    { who: 'i', text: 'Two devices edit the same file offline. Who wins?' },
    { who: 'c', text: 'Neither silently. Each commit carries <span class="mono">base_version</span>; the second device gets 409 <span class="mono">version_conflict</span>, uploads its bytes as a new file “name (conflict copy Device B)”, and both changes flow through the change feed. Merging is only attempted for formats we understand (Docs); for opaque files you keep both.' },
  ],
  'Upload, dedup, GC and failure (what this lab lets you demonstrate)'
)}

<h2>Failure scenarios you can reproduce</h2>
${c.scenario({
  title: 'Garbage collector deletes a chunk that a live upload just deduped',
  severity: 'critical',
  context: 'Dedup is on. A chunk has refcount 0 for 12 s. Another user starts uploading a file containing it; the server says “already stored”.',
  symptoms: ['Commit fails with chunks_missing (best case)', 'Or: commit succeeds and the file later 500s on download (no existence check at commit)', 'Orphan-check query returns rows'],
  rootCause: 'Existence answer and refcount increment are not atomic with respect to the sweeper. Zero-ref chunks are only “probably garbage”.',
  impact: 'A user’s file is irrecoverably corrupt although every upload “succeeded”. This is the dedup tax: correctness work lands on the delete path.',
  solutions: [
    {
      name: 'Grace period + last_seen refresh (what mini-Drive does by default)',
      how: 'GC only deletes if <span class="mono">first_zero_ref_at</span> <i>and</i> <span class="mono">last_seen_at</span> are older than the grace period, and re-checks refcount inside the delete transaction. Dedup hits bump <span class="mono">last_seen_at</span>.',
      code: { lang: 'sql', title: 'sweep candidate (simplified)', code: `SELECT chunk_id FROM chunks
 WHERE refcount = 0
   AND first_zero_ref_at < :now - :grace
   AND last_seen_at     < :now - :grace;   -- re-validated inside the DELETE transaction` },
      pros: ['Cheap, no coordination', 'Fails safe: worst case is a bit of wasted space'],
      cons: ['A very slow upload can outlive the grace period', 'Garbage lingers for the grace period'],
      when: 'Always as the baseline.',
    },
    {
      name: 'Pin chunks of open upload sessions',
      how: 'GC skips any chunk listed in a non-expired session; sessions expire after a TTL.',
      pros: ['Covers slow uploads exactly', 'No time arithmetic'],
      cons: ['Needs a scan of live sessions', 'A leaked session pins garbage until its TTL'],
      when: 'On top of the grace period for large, slow uploads.',
    },
  ],
  takeaway: 'Refcounting with dedup is a distributed protocol, not a counter. Give GC a grace period, make dedup hits refresh it, and verify at commit.',
})}
${c.scenario({
  title: 'Second node failure before repair completes',
  severity: 'high',
  context: 'Warm data is EC 4+1. One node dies. Repair is rate-limited and waits before starting. A second node fails.',
  symptoms: ['Reads of stripes that lost two shards return 503 chunk_unavailable', '3× replicated chunks are still fine', 'Dashboard under-replicated count climbs'],
  rootCause: 'The failure tolerance of the code (1 for 4+1) is smaller than the failures that happen within the repair window.',
  impact: 'Files become unreadable (not lost, if the nodes come back), and the on-call page is about the repair backlog, not the failed disk.',
  solutions: [
    {
      name: 'Wider parity and most-degraded-first repair',
      how: 'RS(10,4) or LRC tolerates 3–4 losses; the repair queue is ordered by remaining redundancy so a stripe with one spare shard is fixed before one with three.',
      pros: ['Survives realistic correlated failures', 'Better overhead than 3×'],
      cons: ['Repair reads 10 shards to rebuild 1 (LRC reduces this)', 'More CPU for encode/decode'],
      when: 'Any fleet where disk failures overlap in time — i.e. all of them.',
    },
    {
      name: 'Spread shards over failure domains',
      how: 'Place a stripe’s shards on different racks/zones so one rack failure costs at most one shard.',
      pros: ['Correlated failures become single failures'],
      cons: ['Cross-rack repair traffic', 'Placement constraints reduce balance'],
      when: 'From S4 on.',
    },
  ],
  takeaway: 'Durability is a race between failures and repair. Shrink the repair window and widen the code.',
})}
${c.scenario({
  title: 'Silent bit-rot found only when you need the data',
  severity: 'high',
  context: 'A disk flips bits in one replica. Nobody reads that chunk for months. Later a node dies and the only other copy is read.',
  symptoms: ['Checksum mismatch on read of a “healthy” chunk', 'Scrubber reports corrupt found > 0', 'Two bad copies of one chunk'],
  rootCause: 'Redundancy only helps if copies are verified; unread data has unknown health.',
  impact: 'Both copies bad ⇒ real data loss at the moment of a routine node failure.',
  solutions: [
    {
      name: 'Checksum on every read + background scrub',
      how: 'Each chunk/shard has a stored SHA-256; reads verify and fall back; the scrubber walks everything on a schedule and rewrites bad copies from good ones.',
      pros: ['Finds rot early', 'Self-healing'],
      cons: ['Scrub I/O competes with user traffic', 'Needs throttling'],
      when: 'Always.',
    },
  ],
  takeaway: 'Unverified redundancy is a hope, not a guarantee. Scrub.',
})}

<h2>Hard follow-ups</h2>
${c.details('Why is the metadata commit one SQLite transaction and what breaks at S3 scale?', '<p>Commit inserts the manifest rows, bumps chunk refcounts, adds the file version, updates the head pointer, charges quota and writes the change-feed row — all or nothing. SQLite is one writer; at S3 metadata is sharded by <span class="mono">owner_id</span> and a commit stays single-shard (all of an owner’s tree lives on one shard). Chunk refcounts are global, so they move to a separate content index sharded by hash, and the commit becomes a saga with idempotent refcount increments plus a reconciler — mini-Drive hides that by having everything in one file.</p>')}
${c.details('Why not store the received-chunk bitmap only on the client?', '<p>After a crash or a device switch the client has lost it, and the server must remain the source of truth for “what do you already have”. The client may also be lying or stale. The bitmap is tiny (one bit per chunk) so keeping it server-side is cheap.</p>')}
${c.details('Cross-user dedup leaks information. How is it handled?', '<p>If “already stored” is visible to the uploader, an attacker can probe whether someone has a given file (the 2011 Dropbox research). Mitigations: dedup only inside an account or organisation, require proof of possession (hash of a server-chosen byte range), or always accept the upload and dedup later server-side. mini-Drive dedups globally on purpose so you can see the effect; the trade-off is discussed in <a href="#/real-world-architectures">real-world architectures</a>.</p>')}
${c.details('Why does the change feed need a per-user cursor and not a timestamp?', '<p>Timestamps can collide or go backwards across servers; a monotonically increasing <span class="mono">change_id</span> per owner gives a gap-free total order, so “give me everything after cursor 14” is exact. Long-poll and SSE only tell the client <i>something</i> changed — it always re-reads from its cursor. The app also tags each change with the device <span class="mono">origin</span> to suppress echoes of your own edits.</p>')}
${c.details('How would you test the GC race without waiting for it to happen?', '<p>Inject a hook between “dedup answer” and “commit” (the server has <span class="mono">hooks.afterRefcount</span> and a race-demo endpoint), run GC deterministically inside it, and assert on <span class="mono">chunks_missing</span> with grace 0 and success with grace &gt; 0. Randomised simulation (like Dropbox Nucleus) runs thousands of such interleavings.</p>')}
${c.details('Where would the CDN and the download path show up here?', '<p>Downloads stream chunks in manifest order with Range support and a degraded-read header. At S2+ a CDN fronts the content path with signed URLs; the manifest still comes from the metadata tier so permission checks happen on every fresh request. See <a href="#/deep-dive-interviews">deep-dive interviews</a> for the full download walk-through.</p>')}

<h2>Quiz</h2>
${c.quiz([
  { q: 'An upload drops after 3 of 6 chunks. On resume, what does the client send?', options: ['All 6 chunks again', 'Only the 3 chunks the session’s received bitmap says are missing', 'Nothing, the server finishes it', 'A new session with a new file name'], answer: 1, explain: 'Sessions persist the received bitmap; chunk PUTs are idempotent so resume is just “send the rest, then commit”.' },
  { q: 'B is A with one byte inserted at the very start. Which chunking keeps most of B’s chunks identical to A’s?', options: ['Fixed-size', 'Content-defined (gear hash)', 'Both equally', 'Neither'], answer: 1, explain: 'Fixed boundaries all shift by one byte; CDC cuts at content-derived points so only the first chunk changes.' },
  { q: 'With a grace period of 0 the dedup/GC race ends with…', options: ['A successful commit', 'A commit that fails with chunks_missing (or worse, a corrupt file)', 'A duplicated chunk', 'A deadlock'], answer: 1, explain: 'GC sweeps the refcount-0 chunk after the dedup answer and before the commit.' },
  { q: 'EC 4+1 vs 3× replication — which statement is right?', options: ['EC uses 3× the space', 'EC uses 1.25× space but tolerates only one loss; 3× tolerates two', 'Both tolerate two losses', '3× needs XOR to read'], answer: 1, explain: 'That is the trade-off; RS(10,4) gets 1.4× with four tolerated losses.' },
  { q: 'A node holding a data shard of a warm chunk is down. How is the read served?', options: ['503 immediately', 'Read the other data shards and the parity and XOR the missing shard (degraded read)', 'From the CDN only', 'It waits for the node to return'], answer: 1, explain: 'That is why degraded reads cost more I/O and CPU, and why repair matters.' },
  { q: 'Which query must always return 0 rows if refcounting is correct?', options: ['SELECT * FROM chunks', 'chunks whose refcount differs from the number of manifest_chunks rows referencing them', 'SELECT * FROM stripes', 'PRAGMA table_info(files)'], answer: 1, explain: 'refcount is derived data; the drift query is the invariant checker.' },
  { q: 'Two devices edit the same file offline. The second to reconnect gets a 409. What should the client do?', options: ['Retry until it wins', 'Overwrite the server copy', 'Upload its version as a conflict copy and keep both', 'Delete its local edit'], answer: 2, explain: 'Optimistic concurrency + conflict copy: no silent data loss.' },
])}
${c.takeaways([
  'Run it: <span class="mono">node server/index.js --reset</span>, the app, the dashboard and this page — every claim in the course becomes something you can watch.',
  '<b>Chunk → hash → ask what is missing → PUT only that → atomic commit</b>: resumable, parallel, dedup-friendly uploads from one design.',
  'Content-defined chunking keeps dedup alive across inserts; fixed chunking does not.',
  'Redundancy is a trade: 3× is simple and fast to read, EC 4+1 is cheap but fragile during the repair window — production widens the code (RS(10,4)) and repairs the most degraded stripes first.',
  'Dedup + GC is a race by construction: grace period, last_seen refresh, session pinning and a commit-time existence check each close part of it.',
  'Trust the database: orphan check and refcount drift must return 0 rows; sync works from a gap-free per-owner cursor.',
  'Next: <a href="#/real-world-architectures">real-world architectures</a> and <a href="#/deep-dive-interviews">deep-dive interviews</a>.',
])}`;
  }

  /* ───────────────────────── wiring ───────────────────────── */
  function wire(root, ctx) {
    const $ = (q) => root.querySelector(q);
    const esc = c.esc;
    const later = (fn, ms) => ctx.timeout(() => { if (!ctx.dead) fn(); }, Math.max(0, ms));
    const setStat = (id, v) => { const el = $('#' + id + ' .stat-value'); if (el) el.textContent = v; };
    const logs = { panel: sim.logger($('#gl-log'), { max: 100 }), dur: sim.logger($('#gl-d-log'), { max: 100 }), race: sim.logger($('#gl-r-log'), { max: 60 }) };
    const BASE = location.port === '7272' ? '' : 'http://localhost:7272';
    let live = null;
    let liveStatus = null;

    /* ---- shared durability store (lab 3) is also what offline mode of the control panel drives ---- */
    let store = makeStore();
    const dlog = (html, kind) => { logs.dur.log(html, kind); logs.panel.log(html, kind); };

    function nodeCards(el, nodes) {
      el.innerHTML = nodes.map((n) => `<div class="gl-node ${n.up ? '' : 'down'}"><span class="gl-tag">${n.up ? 'up' : 'DOWN'}</span><b>${n.id}</b>
        <div class="small muted">${n.chunks} chunk/shard(s)${n.bytes != null ? ' · ' + sim.fmtBytes(n.bytes) : ''}</div></div>`).join('');
    }
    function simNodes() {
      return NODES.map((id) => ({ id, up: store.up[id], chunks: store.chunks.reduce((a, ch) => a + ch.locs.filter((n) => n === id).length, 0), bytes: null }));
    }
    function renderPanelNodes() {
      if (live && liveStatus) nodeCards($('#gl-nodes'), liveStatus.nodes);
      else nodeCards($('#gl-nodes'), simNodes());
    }

    /* ---- live connection ---- */
    async function api(method, path, body) {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2500);
      try {
        const r = await fetch(BASE + path, { method, signal: ctl.signal, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
        return await r.json();
      } finally { clearTimeout(t); }
    }
    async function probe() {
      try {
        const s = await api('GET', '/api/status');
        if (!s || s.app !== 'mini-drive') throw new Error('not mini-drive');
        live = { base: BASE }; liveStatus = s;
      } catch (e) { live = null; liveStatus = null; }
      paintStatus();
    }
    function paintStatus() {
      const on = !!live;
      $('#gl-dot').className = 'gl-dot ' + (on ? 'on' : 'off');
      $('#gl-mode').textContent = on ? 'live server connected' : 'server not detected — in-browser mode';
      $('#gl-src').textContent = on ? 'live' : 'simulated';
      $('#gl-src').className = 'gl-src' + (on ? ' live' : '');
      $('#gl-q-src').textContent = on ? 'live' : 'simulated';
      $('#gl-q-src').className = 'gl-src' + (on ? ' live' : '');
      $('#gl-offbox').style.display = on ? 'none' : '';
      if (on) {
        const s = liveStatus;
        $('#gl-meta').textContent = `${s.nodes.filter((n) => n.up).length}/${s.nodes.length} nodes up · ${s.counts.files} files · ${s.counts.chunks} chunks · dedup ${s.dedup.dedup_ratio}× · degraded reads ${s.counters.degradedReads}`;
      } else $('#gl-meta').textContent = '';
      renderPanelNodes();
    }
    $('#gl-connect').addEventListener('click', probe);
    const openTo = (p) => window.open(BASE + p, '_blank');
    $('#gl-open-app').addEventListener('click', () => openTo('/server/app.html'));
    $('#gl-open-dash').addEventListener('click', () => openTo('/server/dashboard.html'));
    probe();
    ctx.interval(async () => { if (live) { try { liveStatus = await api('GET', '/api/status'); paintStatus(); } catch (e) { live = null; paintStatus(); } } }, 2000);

    root.querySelectorAll('[data-gl]').forEach((b) => b.addEventListener('click', async () => {
      const act = b.dataset.gl;
      if (live) {
        try {
          const ups = liveStatus.nodes.filter((n) => n.up);
          if (act === 'kill' && ups.length) { const n = ups[Math.floor(Math.random() * ups.length)]; await api('POST', '/api/chaos/kill', { node: n.id }); logs.panel.log(`💥 killed <b>${n.id}</b> on the server`, 'warn'); }
          if (act === 'revive') { for (const n of liveStatus.nodes.filter((x) => !x.up)) await api('POST', '/api/chaos/revive', { node: n.id }); logs.panel.log('🧯 all nodes revived', 'ok'); }
          if (act === 'corrupt') { const r = await api('POST', '/api/chaos/corrupt', {}); logs.panel.log(`🧬 corrupted a copy on ${esc(r.node || '?')}`, 'warn'); }
          if (act === 'scrub') { const r = await api('POST', '/api/jobs/scrubber/run'); logs.panel.log('🔍 scrubber: ' + esc(JSON.stringify(r)), 'ok'); }
          if (act === 'repair') { const r = await api('POST', '/api/jobs/repair/run'); logs.panel.log('🛠 repair: ' + esc(JSON.stringify(r)), 'ok'); }
          liveStatus = await api('GET', '/api/status'); paintStatus();
        } catch (e) { logs.panel.log('request failed: ' + esc(e.message), 'err'); }
        return;
      }
      if (!store.chunks.length) { storeChunks(store, '3x', 6); storeChunks(store, 'ec4_1', 4); }
      simAction(act);
    }));

    /* ---- lab 3: durability ---- */
    function simAction(act) {
      if (act === 'kill') {
        const ups = upNodes(store);
        if (ups.length <= 1) return;
        const n = ups[Math.floor(sim.rng(Date.now() & 0xffff)() * ups.length)];
        store.up[n] = false; dlog(`💥 node <b>${n}</b> killed`, 'warn');
      } else if (act === 'revive') { NODES.forEach((n) => (store.up[n] = true)); dlog('🧯 all nodes revived (their data is intact)', 'ok'); }
      else if (act === 'corrupt') {
        const ok = store.chunks.filter((ch) => goodCount(store, ch) > 0);
        if (!ok.length) return;
        const ch = ok[Math.floor(Math.random() * ok.length)];
        const n = ch.locs.find((x) => x && store.up[x] && !ch.bad[x]);
        if (n) { ch.bad[n] = true; dlog(`🧬 flipped bits of <b>${ch.id}</b> on ${n}`, 'warn'); }
      } else if (act === 'scrub') { const r = scrub(store); dlog(`🔍 scrub: corrupt found ${r.found}, healed ${r.healed}, unrecoverable ${r.unrec}`, r.unrec ? 'err' : 'ok'); setStat('gl-d-s-rep', `scrub ${r.healed}/${r.found}`); }
      else if (act === 'repair') { const r = repair(store); dlog(`🛠 repair: rebuilt ${r.fixed} copy/shard(s), ${r.stuck} chunk(s) cannot be fixed yet`, r.stuck ? 'warn' : 'ok'); setStat('gl-d-s-rep', `${r.fixed} rebuilt · ${r.stuck} stuck`); }
      paintDur();
    }
    function paintDur() {
      nodeCards($('#gl-d-nodes'), simNodes());
      const cnt = { ok: 0, degraded: 0, lost: 0 };
      $('#gl-d-mx').innerHTML = store.chunks.map((ch) => {
        const st = status(store, ch); cnt[st]++;
        const cells = NODES.map((n) => {
          const i = ch.locs.indexOf(n);
          if (i < 0) return '<td class="gl-c-none">·</td>';
          const label = ch.scheme === '3x' ? '●' : i === 4 ? 'P' : 'D' + i;
          if (!store.up[n]) return `<td class="gl-c-down">${label}✕</td>`;
          if (ch.bad[n]) return `<td class="gl-c-bad">${label}!</td>`;
          return `<td class="gl-c-ok">${label}</td>`;
        }).join('');
        return `<tr><td class="l">${ch.id}</td><td>${ch.scheme === '3x' ? '3×' : 'EC 4+1'}</td>${cells}<td class="gl-s-${st}">${st}</td></tr>`;
      }).join('') || `<tr><td class="l" colspan="${NODES.length + 3}">no chunks yet — store a hot or warm file</td></tr>`;
      setStat('gl-d-s-st', `${cnt.ok} / ${cnt.degraded} / ${cnt.lost}`);
      const phys = store.chunks.reduce((a, ch) => a + (ch.scheme === '3x' ? 3 : 1.25), 0);
      setStat('gl-d-s-ov', store.chunks.length ? (phys / store.chunks.length).toFixed(2) + '×' : '—');
      if (!live) renderPanelNodes();
    }
    function storeFile(scheme) {
      if (upNodes(store).length < (scheme === '3x' ? 3 : 5)) { dlog(`need ${scheme === '3x' ? 3 : 5} live nodes to place a ${scheme === '3x' ? '3×' : 'EC 4+1'} chunk`, 'err'); return; }
      storeChunks(store, scheme, 8);
      dlog(`stored 8 ${scheme === '3x' ? '3× replicated' : 'EC 4+1'} chunks — placement by rendezvous hash over live nodes`, 'ok');
      paintDur();
    }
    $('#gl-d-hot').addEventListener('click', () => storeFile('3x'));
    $('#gl-d-warm').addEventListener('click', () => storeFile('ec4_1'));
    $('#gl-d-kill').addEventListener('click', () => simAction('kill'));
    $('#gl-d-corrupt').addEventListener('click', () => simAction('corrupt'));
    $('#gl-d-scrub').addEventListener('click', () => simAction('scrub'));
    $('#gl-d-repair').addEventListener('click', () => simAction('repair'));
    $('#gl-d-revive').addEventListener('click', () => simAction('revive'));
    $('#gl-d-reset').addEventListener('click', () => { store = makeStore(); dlog('reset', 'ok'); paintDur(); });
    $('#gl-d-read').addEventListener('click', () => {
      const r = { ok: 0, degraded: 0, lost: 0 };
      store.chunks.forEach((ch) => r[status(store, ch)]++);
      setStat('gl-d-s-read', `${r.ok} ok · ${r.degraded} degraded · ${r.lost} lost`);
      dlog(r.lost ? `📥 read-all: <b>${r.lost}</b> chunk(s) UNAVAILABLE (503), ${r.degraded} served degraded` : `📥 read-all: every chunk readable (${r.degraded} degraded: replica fallback or XOR rebuild)`, r.lost ? 'err' : 'ok');
    });
    paintDur();

    /* ---- lab 2: chunk workbench ---- */
    let fileA = makeFile(11, 128 * KiB), fileB = fileA, kindB = 'copy';
    function makeB(kind) {
      kindB = kind;
      if (kind === 'copy') fileB = fileA.slice();
      else if (kind === 'front') { fileB = new Uint8Array(fileA.length + 1); fileB[0] = 0x58; fileB.set(fileA, 1); }
      else if (kind === 'mid') { fileB = fileA.slice(); const r = sim.rng(99); for (let i = 0; i < 200; i++) fileB[fileA.length / 2 + i] = (r() * 256) | 0; }
      else fileB = makeFile(77, 128 * KiB);
      paintChunks();
    }
    function strip(el, chunks, total, other) {
      el.innerHTML = chunks.map((ch) => `<div class="gl-ch ${other && other.has(ch.id) ? 'shared' : ''}" title="${ch.id} · ${ch.len} B" style="flex:${ch.len} 1 0;background:hsl(${hue(ch.id)} 65% 45%)"></div>`).join('');
    }
    function paintChunks() {
      const mode = $('#gl-mode-sel').value, avg = Number($('#gl-avg').value);
      const ca = chunkBytes(fileA, mode, avg), cb = chunkBytes(fileB, mode, avg);
      const idsA = new Set(ca.map((x) => x.id));
      strip($('#gl-strip-a'), ca, fileA.length, null);
      strip($('#gl-strip-b'), cb, fileB.length, idsA);
      const hits = cb.filter((x) => idsA.has(x.id));
      const up = cb.filter((x) => !idsA.has(x.id)).reduce((a, x) => a + x.len, 0);
      setStat('gl-s-a', String(ca.length)); setStat('gl-s-b', String(cb.length)); setStat('gl-s-hit', `${hits.length} / ${cb.length}`);
      setStat('gl-s-up', sim.fmtBytes(up)); setStat('gl-s-pct', Math.round((1 - up / fileB.length) * 100) + ' %');
    }
    $('#gl-b-copy').addEventListener('click', () => makeB('copy'));
    $('#gl-b-front').addEventListener('click', () => makeB('front'));
    $('#gl-b-mid').addEventListener('click', () => makeB('mid'));
    $('#gl-b-new').addEventListener('click', () => makeB('new'));
    $('#gl-mode-sel').addEventListener('change', paintChunks);
    $('#gl-avg').addEventListener('change', paintChunks);
    paintChunks();

    /* ---- lab 4: GC race ---- */
    let raceRun = 0;
    function resetRace() {
      ['1', '2', '3'].forEach((i) => { $('#gl-rs-' + i).className = 'gl-rs'; });
      $('#gl-rs-2t').textContent = 'waiting'; $('#gl-rs-3t').textContent = 'waiting';
      $('#gl-rs-1t').textContent = 'chunk X is garbage (refcount 0 for 12 s)';
      $('#gl-r-res').textContent = '…';
    }
    function runRace(grace) {
      const my = ++raceRun, pinned = $('#gl-r-pin').checked;
      resetRace();
      const step = (ms, fn) => later(() => { if (my === raceRun) fn(); }, ms);
      const L = (h, k) => logs.race.log(h, k);
      L(`<b>── race: grace ${grace} s, pin open sessions ${pinned ? 'ON' : 'off'} ──</b>`);
      step(100, () => { $('#gl-rs-1').className = 'gl-rs act'; L('Bob: POST /api/uploads declares X → server: <b>already stored</b>, last_seen_at refreshed, 0 bytes to send'); $('#gl-rs-1t').textContent = 'dedup hit — client skips PUT of X'; });
      step(1100, () => {
        const survives = grace * 1000 > 12000 || pinned;
        $('#gl-rs-1').className = 'gl-rs good';
        $('#gl-rs-2').className = 'gl-rs act';
        L(`GC job: X refcount = 0, zero-ref age 12 s, grace ${grace} s${pinned ? ', session pin' : ''} → <b>${survives ? 'KEEP' : 'SWEEP'}</b>`, survives ? 'ok' : 'warn');
        $('#gl-rs-2t').textContent = survives ? (pinned && grace * 1000 <= 12000 ? 'kept: pinned by Bob’s open session' : `kept: younger than the ${grace} s grace`) : 'X deleted from all 3 nodes';
        $('#gl-rs-2').className = 'gl-rs ' + (survives ? 'good' : 'bad');
        step(1100, () => {
          $('#gl-rs-3').className = 'gl-rs act';
          if (survives) {
            L('Bob: POST …/commit → manifest references X → refcount 0→1, gc_candidates row cleared → <b>committed v1</b>', 'ok');
            $('#gl-rs-3t').textContent = 'committed ✓ X rescued'; $('#gl-rs-3').className = 'gl-rs good';
            $('#gl-r-res').textContent = '✅ file intact'; $('#gl-r-res').style.color = '#86efac';
          } else {
            L('Bob: POST …/commit → verify chunks exist → X missing → <b>409 chunks_missing</b>. Without that check the file would be silently corrupt.', 'err');
            $('#gl-rs-3t').textContent = '409 chunks_missing ✗'; $('#gl-rs-3').className = 'gl-rs bad gl-flash';
            $('#gl-r-res').textContent = '💥 upload failed — data raced away'; $('#gl-r-res').style.color = '#f87171';
          }
        });
      });
    }
    $('#gl-r-0').addEventListener('click', () => runRace(0));
    $('#gl-r-60').addEventListener('click', () => runRace(60));

    /* ---- lab 5: SQL ---- */
    const sel = $('#gl-q-sel'), box = $('#gl-q-sql');
    const loadPreset = () => { box.value = PRESETS[Number(sel.value)].sql; };
    sel.addEventListener('change', loadPreset); loadPreset();
    function showTable(cols, rows) {
      $('#gl-q-head').innerHTML = `<tr>${cols.map((x) => `<th>${esc(x)}</th>`).join('')}</tr>`;
      $('#gl-q-body').innerHTML = rows.map((r) => `<tr>${r.map((v) => `<td>${esc(typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? ''))}</td>`).join('')}</tr>`).join('') || `<tr><td>0 rows</td></tr>`;
    }
    async function runSql() {
      if (live) {
        try {
          const r = await api('POST', '/api/sql', { sql: box.value });
          if (r.error) { $('#gl-q-meta').textContent = r.error.message || JSON.stringify(r.error); showTable(['error'], [[r.error.message || JSON.stringify(r.error)]]); return; }
          $('#gl-q-meta').textContent = `${r.count} row(s) · ${r.ms} ms`;
          showTable(r.columns, r.rows);
        } catch (e) { $('#gl-q-meta').textContent = 'request failed: ' + e.message; }
        return;
      }
      if (Number(sel.value) === 0) {
        if (!store.chunks.length) { storeChunks(store, '3x', 6); storeChunks(store, 'ec4_1', 3); paintDur(); }
        $('#gl-q-meta').textContent = `${store.chunks.length} row(s) · simulated`;
        showTable(['chunk', 'bytes', 'refcount', 'storage_class', 'scheme', 'locations'], store.chunks.map((ch) => [ch.id, ch.mb * 1048576, 1, ch.scheme === '3x' ? 'hot' : 'warm', ch.scheme, ch.locs]));
      } else {
        $('#gl-q-meta').textContent = 'offline';
        showTable(['note'], [['Start the server (node server/index.js) and press Connect to run this query on the real database. Offline only the chunk-index preset is simulated.']]);
      }
    }
    $('#gl-q-run').addEventListener('click', runSql);
  }
})();
