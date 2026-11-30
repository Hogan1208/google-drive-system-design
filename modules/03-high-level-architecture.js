(function () {
  const { c, sim } = CA;

  const STYLE = `<style>
    @M .ha-wrap { display: grid; grid-template-columns: 1.4fr 1fr; gap: 12px; }
    @media (max-width: 1100px) { @M .ha-wrap { grid-template-columns: 1fr; } }
    @M .ha-svgbox { background: #050913; border: 1px solid var(--border); border-radius: 10px; padding: 4px; }
    @M .ha-svgbox svg { width: 100%; display: block; }
    @M .ha-bar { display: flex; flex-wrap: wrap; gap: 6px 10px; margin: 8px 0; align-items: center; }
    @M .ha-bar .btn.sel { outline: 2px solid var(--accent); background: #1e3a8a; }
    @M .ha-bar label { font-size: 0.82em; display: inline-flex; gap: 4px; align-items: center; }
    @M .ha-hops { font-size: 0.78em; max-height: 400px; overflow: auto; }
    @M .ha-hop { display: grid; grid-template-columns: 22px 1fr 64px; gap: 6px; align-items: center; padding: 3px 6px; border-radius: 6px; opacity: 0.35; border: 1px solid transparent; }
    @M .ha-hop.done { opacity: 1; } @M .ha-hop.cur { opacity: 1; border-color: var(--accent); background: #0d1b3a; }
    @M .ha-hop .bar { height: 5px; border-radius: 3px; margin-top: 3px; background: #2563eb; }
    @M .ha-hop.k-xfer .bar { background: #f59e0b; } @M .ha-hop.k-async .bar { background: #8b5cf6; } @M .ha-hop.k-pre .bar { background: #64748b; }
    @M .ha-hop b { font-family: var(--mono); text-align: right; }
    @M .ha-k { font-size: 0.8em; color: var(--muted); }
    @M .ha-tot { margin-top: 8px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg2); font-size: 0.86em; }
    @M .ha-tot.ok { border-color: #166534; background: #0b2a1c; } @M .ha-tot.bad { border-color: #991b1b; background: #2c0d0d; }
    @M .ha-act { display: grid; grid-template-columns: repeat(auto-fit, minmax(112px, 1fr)); gap: 6px; margin: 8px 0; }
    @M .ha-act div { border-radius: 8px; padding: 6px 8px; font-size: 0.78em; border: 1px solid var(--border); text-align: center; }
    @M .ha-act .o { background: #0b2a1c; border-color: #166534; } @M .ha-act .d { background: #2a2108; border-color: #854d0e; } @M .ha-act .x { background: #2c0d0d; border-color: #991b1b; }
    @M .ha-info { background: var(--bg2); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; font-size: 0.86em; min-height: 220px; }
    @M .ha-info h4 { margin: 0 0 6px; } @M .ha-info p { margin: 4px 0; }
    @M .ha-split { display: grid; grid-template-columns: 90px 1fr 100px; gap: 6px 10px; align-items: center; font-size: 0.82em; margin: 6px 0; }
    @M .ha-split .meter { height: 14px; } @M .ha-split .meter > div { height: 100%; border-radius: 4px; }
    @M svg .nd { cursor: pointer; }
  </style>`.replace(/@M/g, '.m-high-level-architecture');

  /* plane: c = control, d = data, a = async/derived, e = edge */
  const N = {
    client: { x: 62, y: 180, t: 'Client', plane: 'e', min: 1, resp: 'Chunking (CDC), hashing, local sync DB, resumable queue, conflict handling.', state: 'Local SQLite + chunk cache', scale: 'DAU (≈ 500 M devices at S5)', fail: 'ooooooo', note: 'Only that user\'s device — the system is unaffected.' },
    lb: { x: 190, y: 110, t: 'L7 LB / API GW', plane: 'c', min: 2, resp: 'TLS termination, routing, rate limits, auth token check, region routing.', state: 'Stateless', scale: 'Requests/s (≈ 8 M/s at S5, across regions)', fail: 'xoxxxdo', note: 'No new control-plane calls. In-flight chunk PUTs keep working until their signed URLs expire; pushes still arrive but clients cannot fetch.' },
    api: { x: 330, y: 110, t: 'Drive API', plane: 'c', min: 1, resp: 'Files/folders/versions CRUD, upload sessions, commit, signed-URL minting, changes API. Never touches file bytes.', state: 'Stateless (sessions in Redis/DB)', scale: 'Metadata ops/s; ≈ 2 K ops per node', fail: 'xoxxxdo', note: 'Same as LB: control plane down, data plane keeps draining in-flight transfers.' },
    authz: { x: 330, y: 40, t: 'Authz (Zanzibar)', plane: 'c', min: 3, resp: 'check(user, relation, object) with zookies; group expansion; inheritance.', state: 'Relation tuples (Spanner-like), heavy caching', scale: 'Checks/s (> metadata ops: every item touched)', fail: 'doddddo', note: 'Cached recent decisions serve reads; new shares/revocations are delayed; fail closed for writes after cache TTL.' },
    cache: { x: 470, y: 40, t: 'Redis cache', plane: 'c', min: 2, resp: 'Hot metadata (5 min TTL), upload session sets, rate-limit counters, idempotency keys.', state: 'In-memory, rebuildable', scale: 'Working set (hot 5 % of metadata)', fail: 'doddddo', note: 'Everything still works but hits the DB: a cache outage is a latency/overload incident, not data loss. Protect the DB with load shedding.' },
    mdb: { x: 470, y: 110, t: 'Metadata DB', plane: 'c', min: 1, resp: 'Source of truth for files, versions, manifests, ACL, change log. The commit point lives here.', state: 'Postgres → sharded SQL → Spanner', scale: 'Ops/s and rows (500 B files at S5)', fail: 'xoxdddd', note: 'Read-only mode: replicas serve stale listings and cached downloads; no commits. Existing uploaded chunks wait (orphans) until the DB returns.' },
    feed: { x: 610, y: 110, t: 'Change feed (Kafka)', plane: 'a', min: 2, resp: 'Ordered per-user change log fanned out to notify, search, thumbnails, activity.', state: 'Log, replayable', scale: 'Changes/s (≈ 150 K/s at S5)', fail: 'ooooodd', note: 'Commits continue via the transactional outbox; devices fall back to polling; derived data lags until the feed is back.' },
    notify: { x: 610, y: 40, t: 'Notify gateway', plane: 'a', min: 2, resp: 'Holds long-lived connections (long-poll/WebSocket), maps user → device sockets, pushes "something changed".', state: 'Presence store (device → gateway, last cursor)', scale: 'Concurrent sockets (≈ 19 M at S4)', fail: 'ooooodo', note: 'Clients reconnect to another gateway; worst case they poll every 30 s — sync latency degrades from seconds to ~30 s.' },
    workers: { x: 610, y: 180, t: 'Async workers', plane: 'a', min: 2, resp: 'Thumbnails, previews, malware scan, content extraction, indexing, activity, GC.', state: 'Queue backlog', scale: 'Uploads/s × work per file', fail: 'ooooood', note: 'Uploads still succeed; thumbnails/search lag; queue depth is the alert.' },
    cdn: { x: 190, y: 280, t: 'CDN / edge cache', plane: 'd', min: 2, resp: 'Caches hot chunks near users, terminates Range requests, absorbs read bursts.', state: 'Cache (SSD at the edge)', scale: 'Egress Gbps (75 % hit ratio at S5)', fail: 'ooodooo', note: 'All reads fall through to the blob store: egress ×4. Survivable only with headroom or rate limits.' },
    cidx: { x: 330, y: 280, t: 'Chunk index', plane: 'd', min: 3, resp: 'chunk_id → refcount, location, storage class. Dedup check, GC candidates.', state: 'Bigtable/Cassandra, row key = chunk_id', scale: 'Chunk rows (≈ 10¹¹)', fail: 'odxdooo', note: 'Dedup probe fails (clients upload everything) and commits cannot take refcounts; reads still work because location is derivable from chunk_id.' },
    blob: { x: 470, y: 280, t: 'Blob / chunk store', plane: 'd', min: 1, resp: 'Durable immutable chunks: replicated (hot) or erasure coded (warm/cold); scrubbing and repair.', state: 'Bytes on disks (≈ 1.7 EB raw at S5)', scale: 'Bytes and IOPS; 11-nines durability', fail: 'oxxdodx', note: 'No new bytes in or out: uploads stall (client retries), CDN-cached data still serves, and a loss of a zone is covered by EC.' },
  };
  const EDGES = [['client', 'lb'], ['client', 'cdn'], ['client', 'blob'], ['lb', 'api'], ['api', 'authz'], ['api', 'cache'], ['api', 'mdb'], ['api', 'blob'], ['api', 'cidx'], ['mdb', 'feed'], ['feed', 'notify'], ['feed', 'workers'], ['notify', 'client'], ['cdn', 'blob'], ['blob', 'cidx'], ['workers', 'blob']];
  const PCOL = { c: ['#12306a', '#2f5bb7'], d: ['#4a2a07', '#c2750a'], a: ['#2e1a5b', '#7c4fd6'], e: ['#1f2937', '#64748b'] };
  const ACTIONS = ['Start upload', 'Send chunks', 'Commit', 'Download', 'Browse folders', 'Sync push', 'Thumbs / search'];

  function archSvg(svg, o) {
    const st = o.stage || 5, hl = o.hl || {}, w = 118, h = 34;
    let s = '<defs><marker id="' + o.id + 'ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="context-stroke"/></marker></defs>';
    s += '<rect x="4" y="4" width="692" height="206" rx="10" fill="#0b1630" opacity=".55"/><text x="12" y="20" font-size="10" fill="#60a5fa">CONTROL PLANE — metadata, KBs per call</text>';
    s += '<rect x="4" y="222" width="692" height="124" rx="10" fill="#2a1a05" opacity=".55"/><text x="12" y="238" font-size="10" fill="#f59e0b">DATA PLANE — bytes, MBs per call</text>';
    EDGES.forEach(([a, b]) => {
      const A = N[a], B = N[b];
      const on = hl.edge && ((hl.edge[0] === a && hl.edge[1] === b) || (hl.edge[0] === b && hl.edge[1] === a));
      const dim = A.min > st || B.min > st;
      s += `<line x1="${A.x}" y1="${A.y}" x2="${B.x}" y2="${B.y}" stroke="${on ? hl.col : '#334155'}" stroke-width="${on ? 3 : 1}" opacity="${dim ? 0.12 : on ? 1 : 0.7}" ${on ? '' : 'stroke-dasharray="3 3"'}/>`;
    });
    if (hl.edge) {
      const A = N[hl.edge[0]], B = N[hl.edge[1]];
      s += `<circle r="6" fill="${hl.col}"><animate attributeName="cx" from="${A.x}" to="${B.x}" dur="0.7s" fill="freeze"/><animate attributeName="cy" from="${A.y}" to="${B.y}" dur="0.7s" fill="freeze"/></circle>`;
    }
    Object.keys(N).forEach((k) => {
      const n = N[k], off = n.min > st, p = PCOL[n.plane];
      const sel = o.sel === k, lit = hl.edge && (hl.edge[0] === k || hl.edge[1] === k);
      s += `<g class="nd" data-n="${k}" opacity="${off ? 0.25 : 1}"><rect x="${n.x - w / 2}" y="${n.y - h / 2}" width="${w}" height="${h}" rx="8" fill="${p[0]}" stroke="${sel || lit ? '#fff' : p[1]}" stroke-width="${sel || lit ? 2.5 : 1.2}" ${off ? 'stroke-dasharray="4 3"' : ''}/>` +
        `<text x="${n.x}" y="${n.y + 4}" text-anchor="middle" font-size="11" fill="#e2e8f0">${n.t}</text></g>`;
    });
    svg.setAttribute('viewBox', '0 0 700 350');
    svg.innerHTML = s;
  }

  /* ---------- hop model ---------- */
  // k: pre (before bytes) | xfer | ack (after last byte / TTFB / sync path) | async (excluded)
  const H = (a, b, l, ms, k, opt) => Object.assign({ a, b, l, ms, k }, opt || {});
  function hops(sc, o) {
    const st = o.stage, p = o.p99 ? 4 : 1;
    const gw = st >= 2 ? [H('client', 'lb', '', 0, 'x')] : [];
    const first = (label, ms, k) => (st >= 2 ? [H('client', 'lb', label, ms, k), H('lb', 'api', 'route to API node', 1, k)] : [H('client', 'api', label, ms, k)]);
    let L = [];
    if (sc === 'up') {
      L = L.concat(first('init upload (TLS+RTT)', 25 * p, 'pre'));
      if (st >= 3) L.push(H('api', 'authz', 'can_write(folder)? check', 4 * p, 'pre'));
      L.push(H('api', 'mdb', 'INSERT upload_session + quota', 6 * p, 'pre'));
      if (st >= 3) L.push(H('api', 'cidx', 'chunks:missing dedup lookup', 5 * p, 'pre'));
      const xfer = o.mb * 8 / o.mbps * 1000 * (st >= 3 ? 0.7 : 1);
      L.push(H('client', 'blob', `PUT chunks direct (${o.mb} MB @ ${o.mbps} Mbps${st >= 3 ? ', 30 % deduped' : ''})`, xfer, 'xfer', { fixed: true }));
      L = L.concat(first('POST :commit (RTT)', 25 * p, 'ack'));
      L.push(H('api', 'blob', 'HEAD-verify chunks', 8 * p, 'ack'));
      if (st >= 3) L.push(H('api', 'cidx', 'refcount++ for new chunks', 6 * p, 'ack'));
      L.push(H('api', 'mdb', 'commit txn (sync-replicated)', 12 * p, 'ack'));
      if (st >= 2) {
        L.push(H('mdb', 'feed', 'outbox relay → change feed', 150, 'async', { fixed: true }));
        L.push(H('feed', 'notify', 'fan-out push to other devices', 90, 'async', { fixed: true }));
        L.push(H('feed', 'workers', 'thumbnail / scan / index', 2500, 'async', { fixed: true }));
      }
    } else if (sc === 'down') {
      L = L.concat(first('GET /content (TLS+RTT)', 25 * p, 'ack'));
      if (st >= 3) L.push(H('api', 'authz', 'can_read(file)? check', o.cache ? 1 * p : 4 * p, 'ack'));
      if (st >= 2 && o.cache) L.push(H('api', 'cache', 'manifest/metadata from Redis (hit)', 1 * p, 'ack'));
      else L.push(H('api', 'mdb', 'read manifest/metadata (replica)', 6 * p, 'ack'));
      if (st >= 2) {
        L.push(H('client', 'cdn', o.cdn ? 'GET chunk 0 via signed URL (CDN hit)' : 'GET chunk 0 via signed URL (CDN miss)', (o.cdn ? 15 : 25) * p, 'ack'));
        if (!o.cdn) {
          if (st >= 3) L.push(H('blob', 'cidx', 'locate chunk replicas', 3 * p, 'ack'));
          const cold = o.cold && st >= 4;
          L.push(H('cdn', 'blob', cold ? 'origin fetch — COLD tier (EC reconstruct)' : 'origin fetch — hot replica', cold ? 900 : 35 * p, 'ack', { fixed: cold }));
        }
      } else L.push(H('client', 'blob', 'GET chunk 0 via signed URL (direct)', 40 * p, 'ack'));
    } else {
      L.push(H('api', 'mdb', 'A: commit (see upload)', 100, 'pre', { fixed: true }));
      if (st >= 2) {
        L.push(H('mdb', 'feed', 'outbox relay → change feed', 150, 'ack', { fixed: true }));
        L.push(H('feed', 'notify', 'fan-out to gateway', 40 * p, 'ack'));
        if (st >= 4) L.push(H('feed', 'notify', 'batch/coalesce window', 500, 'ack', { fixed: true }));
        L.push(H('notify', 'client', 'push to device B (WebSocket)', 40 * p, 'ack'));
      } else L.push(H('client', 'api', 'B polls every 30 s → wait', o.p99 ? 30000 : 15000, 'ack', { fixed: true }));
      L = L.concat(first('B: GET /changes?cursor', 25 * p, 'ack'));
      L.push(H('api', 'mdb', 'range scan changes > cursor', 6 * p, 'ack'));
      L.push(H('client', st >= 2 ? 'cdn' : 'blob', 'B: fetch changed chunks (delta)', (st >= 2 && o.cdn ? 20 : 60) * p, 'ack'));
    }
    return L.filter((x) => x.k !== 'x');
  }

  /* ---------- page ---------- */
  function html() {
    return STYLE + `
<h2>The component map</h2>
<p>Everything in Drive is built from eleven boxes. The trick is knowing which side of the line each lives on: <b>control plane</b> (small, strongly consistent, request-heavy) or <b>data plane</b> (huge, immutable, byte-heavy).</p>
${c.diagram(`            CONTROL PLANE (KBs)                                  ASYNC / DERIVED
 Client ─▶ L7 LB ─▶ Drive API ─▶ Authz ──┐                 ┌─▶ Notify gateway ─▶ devices
   │                   │   ├──▶ Redis     │   outbox        ├─▶ Workers (thumb/scan/index)
   │                   │   └──▶ Metadata DB ─▶ Change feed ─┘
   │ signed URL        │ (verify, refcount)
   ▼                   ▼
 CDN / edge ─▶ Blob (chunk) store ◀── Chunk index                    DATA PLANE (MBs)`, 'Who talks to whom')}
${c.table(['Component', 'Responsibility', 'Scales by', 'Stage added'], Object.keys(N).map((k) => {
  const n = N[k];
  return [`<b>${n.t}</b> <span class="pill">${n.plane === 'c' ? 'control' : n.plane === 'd' ? 'data' : n.plane === 'a' ? 'async' : 'edge'}</span>`, n.resp, n.scale, 'S' + n.min + (n.min === 1 && k !== 'client' ? '' : '')];
}))}

<h2>Life of an upload</h2>
${c.dialogue([
  { who: 'i', text: 'Walk me through what happens when I drag a 12 MB file into Drive.' },
  { who: 'bad', text: 'The browser POSTs the file to our API, which saves it to storage and writes a row in the database.' },
  { who: 'note', text: 'Every byte flows through the API tier, there is no resume, and "saves it, then writes a row" has no defined commit point.' },
  { who: 'c', text: 'Three phases. <b>Init</b>: a small call to the API checks authz and quota and creates an upload session. <b>Transfer</b>: the client chunks the file (~4 MiB), asks <code>chunks:missing</code> to skip chunks that already exist, and PUTs the rest in parallel straight to the blob store via signed URLs. <b>Commit</b>: one metadata transaction — version row, head pointer, change-feed row, quota. The file exists only after that commit.' },
  { who: 'i', text: 'What is on the critical path for "visible within one second"?' },
  { who: 'c', text: 'Only the commit tail after the last byte: verify chunks (~8 ms), refcounts (~6 ms), the replicated txn (~12 ms) plus two RTTs — ~100 ms at p50. Thumbnails, virus scan, search and notifications are asynchronous, driven by the outbox, so they cannot slow the ack.' },
  { who: 'good', text: 'Separates control and data plane, names the commit point and distinguishes critical-path from async work.' },
], 'Upload, weak vs staff')}
${c.steps([
  { title: 'Init (control plane)', html: 'LB → API → authz + quota → <code>INSERT upload_session</code>. Returns signed URLs.' },
  { title: 'Dedup probe (S3+)', html: 'Client hashes chunks; <code>chunks:missing</code> → only new chunks are uploaded (≈ 30 % saved).' },
  { title: 'Transfer (data plane)', html: 'Parallel PUTs direct to the blob store; each chunk acked only when durable.' },
  { title: 'Commit (control plane)', html: 'Verify chunks, take refcounts, one metadata txn, write outbox row. <b>This is the ack.</b>' },
  { title: 'Fan-out (async)', html: 'Outbox → change feed → notify gateway, thumbnails, malware scan, search index, activity.' },
])}

<h2>Life of a download</h2>
<p>The API never serves bytes: it checks permission, reads the manifest, and redirects the client to a <b>signed, CDN-cacheable URL</b>. Hot chunks come from the edge, cold ones from the blob store.</p>
${c.steps([
  { title: 'Authorize', html: 'LB → API → Zanzibar check (cached, ~1–4 ms) → metadata from Redis (hit) or replica.' },
  { title: 'Redirect', html: '<code>302</code> to <code>https://cdn/…?sig=…&amp;exp=…</code>; the signature binds file, chunks, expiry, optionally IP.' },
  { title: 'Fetch', html: 'CDN hit ≈ 15 ms; miss → blob store: hot replica ≈ 35 ms, cold EC reconstruct ≈ 900 ms.' },
  { title: 'Range & parallelism', html: 'Large files: parallel <code>Range</code> reads, one per chunk; the client verifies each SHA-256.' },
])}

<h2>Life of a sync</h2>
<p>Device A commits a change. Device B must learn about it in ≈ 3 s p50 without polling 500 M devices. The commit writes a change row; a feed pushes a tiny "something changed" message; B then pulls the actual changes.</p>
${c.steps([
  { title: 'Commit on A', html: 'Change row <code>(owner, change_id)</code> lands in the same txn as the version.' },
  { title: 'Outbox → feed (≈ 150 ms)', html: 'Relay publishes to Kafka keyed by owner; ordering per user preserved.' },
  { title: 'Notify gateway', html: 'Looks up which sockets belong to the owner and pushes a wake-up (S4: coalesced for 500 ms).' },
  { title: 'B pulls', html: '<code>GET /changes?cursor</code> → applies in order → downloads only changed chunks.' },
])}

<h2>Lab 1 — Latency budget per hop</h2>
${c.lab('Animated life of an upload / download / sync', 'Pick a flow and a stage, then <b>Play</b>: a dot travels through the components while the hop list builds a latency budget. Try S1 vs S5, p50 vs p99, a CDN miss or a cold blob.', `
<div class="ha-bar">
  <button class="btn btn-sm sel" id="ha-sc-up">⬆ Upload</button><button class="btn btn-sm" id="ha-sc-down">⬇ Download</button><button class="btn btn-sm" id="ha-sc-sync">🔄 Sync A→B</button>
  <label>Stage <select id="ha-stage"><option value="1">S1</option><option value="2">S2</option><option value="3">S3</option><option value="4">S4</option><option value="5" selected>S5</option></select></label>
  <label>Percentile <select id="ha-pct"><option value="p50">p50</option><option value="p99">p99 (×4 tails)</option></select></label>
  <label><input type="checkbox" id="ha-cdn" checked> CDN hit</label>
  <label><input type="checkbox" id="ha-cache" checked> metadata cache hit</label>
  <label><input type="checkbox" id="ha-cold"> cold blob (S4+)</label>
</div>
<div class="ha-bar">
  <label>File <input type="range" id="ha-mb" min="1" max="500" value="12"> <b id="ha-mbv">12 MB</b></label>
  <label>Uplink <input type="range" id="ha-mbps" min="5" max="1000" value="50"> <b id="ha-mbpsv">50 Mbps</b></label>
  <button class="btn btn-primary btn-sm" id="ha-play">▶ Play</button><button class="btn btn-sm" id="ha-step">Step ▶</button><button class="btn btn-ghost btn-sm" id="ha-reset">Reset</button>
</div>
<div class="ha-wrap"><div class="ha-svgbox"><svg id="ha-svg" xmlns="http://www.w3.org/2000/svg"></svg></div>
<div><div class="ha-hops" id="ha-hops"></div><div class="ha-tot" id="ha-tot"></div></div></div>`)}
${c.table(['Flow', 'SLO', 'What the budget is made of', 'Typical p50 at S5'], [
  ['Upload ack', '≤ 1 s after last byte (p99 3 s)', 'commit RTT + verify + refcount + replicated txn', '≈ 100 ms'],
  ['Download TTFB', 'p50 &lt; 150 ms, p99 &lt; 600 ms (cold 1.5 s)', 'authz + metadata + redirect + CDN hit', '≈ 45 ms (hit) / 120 ms (miss)'],
  ['Sync A→B', 'p50 &lt; 3 s, p99 &lt; 15 s', 'outbox + push + changes pull + delta fetch', '≈ 0.9 s (with 500 ms batching)'],
])}

<h2>Control plane vs data plane</h2>
<p>At S5 the control plane makes ~8 M requests/s but moves only gigabytes; the data plane makes fewer requests but moves terabytes per second. They scale on different axes, fail differently and are owned by different teams.</p>
${c.lab('Control plane vs data plane explorer', 'Click any component. Press <b>Fail it</b> to see which user actions survive. Pick a stage to see how the bytes split between planes.', `
<div class="ha-bar"><span class="ha-k">Click a component →</span><button class="btn btn-danger btn-sm" id="ha-fail">💥 Fail it</button><button class="btn btn-ghost btn-sm" id="ha-heal">Heal</button></div>
<div class="ha-wrap"><div class="ha-svgbox"><svg id="ha2-svg" xmlns="http://www.w3.org/2000/svg"></svg></div>
<div class="ha-info" id="ha-info"></div></div>
<div class="ha-act" id="ha-act"></div>
<h4>Traffic split by stage</h4>
<div class="ha-bar">${[0, 1, 2, 3, 4, 5].map((i) => `<button class="btn btn-sm ${i === 5 ? 'sel' : ''}" id="ha-sp${i}">S${i}</button>`).join('')}</div>
<div id="ha-split"></div>`)}
${c.table(['Property', 'Control plane', 'Data plane'], [
  ['Payload', 'KBs of JSON/protobuf', 'MBs of immutable bytes'],
  ['Consistency', 'Strong (commit, names, ACL)', 'None needed: content-addressed, immutable'],
  ['State', 'Relational / Spanner, hot caches', 'Chunks on disks, erasure coded'],
  ['Scales by', 'Shards (owner_id), cells', 'Disks, nodes, network, CDN'],
  ['Failure mode', 'Read-only mode, 503 + Retry-After', 'Retry elsewhere, repair from parity'],
  ['Cost driver', 'IOPS and CPU', 'Bytes stored and egress'],
])}

<h2>What changes at each stage</h2>
${c.table(['Stage', 'Upload path', 'Download path', 'Sync path'], [
  ['S0', 'Browser → app → local disk', 'App serves file', 'None'],
  ['S1', 'Signed URL → object store; commit txn', 'Signed URL, no CDN', 'Poll /changes (15 s mean wait)'],
  ['S2', '+ LB, Redis sessions, workers', '+ CDN, metadata cache', 'Long-poll notify service'],
  ['S3', '+ chunks:missing, manifests, chunk index', '+ Zanzibar check; locate via chunk index', 'Per-user change log in Kafka'],
  ['S4', 'Edge upload gateways, tiering', 'Cold tier reads (EC) 0.9 s', 'WebSocket fleet, 500 ms batching'],
  ['S5', 'Regional endpoints, home-region commit', 'Worldwide edge; geo-replica reads', 'Region-aware cursors'],
])}

<h2>Failure scenarios</h2>
${c.scenario({
  title: 'API tier carries the bytes',
  severity: 'critical',
  context: 'An early design streams uploads and downloads through the Drive API. Release day: a company migrates 40 TB.',
  symptoms: ['API NICs saturated; listing latency 10×', 'Health checks fail, autoscaler adds nodes that also saturate', 'Metadata DB idle while users see errors'],
  rootCause: 'Data-plane bytes share a fleet with the control plane; one bulky request starves thousands of tiny ones.',
  impact: 'Total outage of both planes from a bulk transfer.',
  solutions: [
    { name: 'Signed-URL direct transfer', how: 'API mints short-lived URLs bound to chunk, size and expiry; blob store/CDN serve bytes.', pros: ['Planes scale independently', 'API cost independent of file size'], cons: ['Must authz at mint time; URL leakage window'], when: 'Always (S1+).' },
    { name: 'Separate gateway fleets', how: 'If bytes must be proxied (virus scan inline, regional ingress), use dedicated gateways with their own limits.', pros: ['Isolation'], cons: ['More fleets'], when: 'S4–S5 edge ingress.' },
  ],
  takeaway: 'Never share a failure domain between KB requests and MB streams.',
})}
${c.scenario({
  title: 'Commit visible but bytes missing',
  severity: 'critical',
  context: 'Metadata commit succeeded, but one chunk had only reached a single replica that then failed.',
  symptoms: ['Download returns 404/500 for a file listed in the folder', 'Scrubber reports under-replicated chunk with no copies'],
  rootCause: 'The commit point was before the chunks were durable, or the verify step trusted the client.',
  impact: 'Acknowledged data loss — violates 11 nines.',
  solutions: [
    { name: 'Durable-then-commit ordering', how: 'Blob store acks a chunk only after replication/EC write quorum; commit HEAD-verifies each chunk before the txn.', pros: ['Commit ⇒ bytes durable'], cons: ['~8 ms verify'], when: 'Always.' },
    { name: 'Orphan GC for the reverse case', how: 'Chunks without a committed manifest are deleted after a 24 h grace period.', pros: ['No leaks from abandoned sessions'], cons: ['Needs a mark-sweep'], when: 'Always.' },
  ],
  takeaway: 'Order of operations is the design: bytes durable → verify → metadata commit.',
})}
${c.scenario({
  title: 'Notification gateway outage = sync stalls for minutes',
  severity: 'high',
  context: 'A deploy bug drops all 19 M sockets; clients reconnect at once.',
  symptoms: ['Changes take minutes to appear', 'Reconnect storm hits the LB and the changes endpoint'],
  rootCause: 'Synchronized reconnects and no polling fallback tuning.',
  impact: 'Sync SLO breach; metadata DB overload from catch-up polls.',
  solutions: [
    { name: 'Jittered reconnect + fallback poll', how: 'Clients reconnect with exponential backoff and full jitter; fallback to a 30 s poll with random offset.', pros: ['Smooths the storm'], cons: ['Slower recovery for some'], when: 'Always.' },
    { name: 'Cursor-based catch-up', how: 'Because push is only a wake-up, clients lose nothing: they pull <code>changes?cursor</code> after reconnect.', pros: ['Correctness independent of push'], cons: ['Catch-up load'], when: 'By design.' },
  ],
  takeaway: 'Push is an optimisation; the cursor is the source of truth.',
})}
${c.scenario({
  title: 'Cache stampede on a viral file',
  severity: 'medium',
  context: 'A shared link goes viral: 2 M downloads/min of one 80 MB file just after the CDN entry expires.',
  symptoms: ['Origin egress spikes', 'Blob node holding the chunks hits 100 % disk IO'],
  rootCause: 'Thousands of simultaneous CDN misses all fetch from origin.',
  impact: 'Slow downloads for everyone on that blob node.',
  solutions: [
    { name: 'Request coalescing (collapsed forwarding)', how: 'CDN lets one request fetch from origin while others wait.', pros: ['1 origin fetch instead of N'], cons: ['Waiters see slightly higher TTFB'], when: 'Always at the edge.' },
    { name: 'Hot-chunk replication', how: 'Chunk index tracks read heat and adds replicas (or promotes to the hot tier).', pros: ['Spreads disk IO'], cons: ['More storage briefly'], when: 'Persistent hot content.' },
  ],
  takeaway: 'Reads scale with caches and replicas, not with bigger origins.',
})}

<h2>Hard follow-ups</h2>
${c.details('"Why not let the blob store verify permissions itself?"', '<p>The blob store holds content-addressed chunks with no notion of users or files. Permission lives in metadata. The API converts "can user X read file F" into a <b>capability</b> — a signed URL for specific chunks with an expiry. That keeps the blob tier simple, dedup-friendly and horizontally scalable.</p>')}
${c.details('"Signed URLs leak. What is the damage?"', '<p>Bounded by <b>expiry</b> (minutes), <b>scope</b> (specific chunks/range), and optional IP/token binding. Revocation of a share does not recall already-issued URLs, so sensitive tenants use shorter TTLs (60 s) or token-bound URLs, accepting a few more control-plane calls.</p>')}
${c.details('"Where does Drive need strong consistency, concretely?"', '<p>Only in the metadata commit: name uniqueness per folder, atomic move, <code>head_version</code> CAS, and ACL changes. Chunks are immutable, search/thumbnails are derived, usage counters are approximate. Isolating the strongly consistent part to a small, sharded transactional store is the core scalability insight.</p>')}
${c.details('"Where would you put the dedup check — API or client?"', '<p>Both: the client hashes and asks <code>chunks:missing</code> (saves bandwidth), and the server re-checks at commit by HEAD/refcount (trust nothing). Cross-user dedup needs proof of possession to avoid the confirmation-of-file side channel.</p>')}

${c.quiz([
  { q: 'Which component must NOT handle file bytes?', options: ['Blob store', 'CDN', 'Drive API', 'Client'], answer: 2, explain: 'The Drive API is control plane: metadata and signed URLs only.' },
  { q: 'What is the upload commit point?', options: ['Last chunk acked', 'Metadata transaction committed', 'Thumbnail created', 'CDN purge'], answer: 1, explain: 'File exists iff the version/head/change txn commits.' },
  { q: 'Which work is NOT on the upload ack path?', options: ['Chunk verification', 'Refcount update', 'Thumbnail generation', 'Metadata commit'], answer: 2, explain: 'Thumbnails/scans/indexing are async via the outbox.' },
  { q: 'Why is the change feed fed from an outbox?', options: ['Speed', 'Atomic with the commit; no lost or phantom events', 'Cheaper', 'Required by Kafka'], answer: 1, explain: 'Writing the event in the same txn guarantees feed ⇔ commit.' },
  { q: 'Blob store down: which action still works?', options: ['Upload chunks', 'Commit', 'Downloading CDN-cached hot files', 'Thumbnails'], answer: 2, explain: 'The CDN can serve cached chunks; everything else needs the store.' },
  { q: 'Why is S1 sync > 3 s p50?', options: ['Slow DB', 'Polling: mean wait is half the interval (15 s)', 'Big chunks', 'No CDN'], answer: 1, explain: 'A 30 s poll has a 15 s mean wait; hence notify gateways at S2.' },
  { q: 'What does a signed URL encode?', options: ['The user\'s password', 'Chunk(s), expiry and signature granting temporary access', 'The whole manifest', 'Nothing'], answer: 1, explain: 'A scoped, expiring capability minted after the authz check.' },
  { q: 'Which plane scales with shards by owner_id?', options: ['Data plane', 'Control plane (metadata)', 'CDN', 'Scrubber'], answer: 1, explain: 'Metadata is sharded; chunks scale by content hash across nodes.' },
])}
${c.takeaways([
  'Two planes: the control plane (KBs, strong consistency, shards) and the data plane (MBs, immutable, EC) — never share a failure domain.',
  'Upload = init → direct chunk PUTs → commit; the metadata transaction is the commit point and the only part on the ack path.',
  'Download = authorize, redirect to a signed CDN URL; TTFB is dominated by cache hit vs cold tier.',
  'Sync = commit → outbox → feed → push wake-up → cursor pull → delta download; push is an optimisation, the cursor is truth.',
  'Order of operations is the design: bytes durable → verify → commit → async fan-out.',
  'Each box scales on its own axis: requests, bytes, sockets, rows.',
])}
<p class="muted"><a href="#/api-data-model">← API &amp; data model</a> · Next: <a href="#/hld-whiteboard">HLD whiteboard →</a></p>`;
  }

  /* ---------- wiring ---------- */
  const SPLIT = [[0.1, 1.5], [3, 1.5], [150, 1.5], [3000, 1], [30000, 1], [150000, 2]];
  CA.register({
    id: 'high-level-architecture',
    section: 'framing',
    order: 30,
    title: 'High-Level Architecture',
    level: 'Intermediate',
    minutes: 25,
    labs: 2,
    tags: ['architecture', 'control-plane', 'data-plane', 'latency-budget'],
    summary: 'Follow one upload, one download and one sync through every component with a latency budget per hop — and see which plane each box lives on and what breaks when it fails.',
    render(root, ctx) {
      root.innerHTML = html();
      const q = (s) => root.querySelector(s);
      const svg1 = q('#ha-svg'), hopsEl = q('#ha-hops'), totEl = q('#ha-tot');
      let sc = 'up', idx = -1, timer = null;
      const opts = () => ({ stage: +q('#ha-stage').value, p99: q('#ha-pct').value === 'p99', cdn: q('#ha-cdn').checked, cache: q('#ha-cache').checked, cold: q('#ha-cold').checked, mb: +q('#ha-mb').value, mbps: +q('#ha-mbps').value });
      const KCOL = { pre: '#94a3b8', xfer: '#f59e0b', ack: '#60a5fa', async: '#a78bfa' };
      function draw() {
        const o = opts(), L = hops(sc, o);
        q('#ha-mbv').textContent = o.mb + ' MB'; q('#ha-mbpsv').textContent = o.mbps + ' Mbps';
        const cur = idx >= 0 && idx < L.length ? L[idx] : null;
        archSvg(svg1, { id: 'ha1', stage: o.stage, hl: cur ? { edge: [cur.a, cur.b], col: KCOL[cur.k] } : {} });
        const max = Math.max.apply(null, L.map((x) => x.ms).concat([1]));
        hopsEl.innerHTML = L.map((x, i) => `<div class="ha-hop k-${x.k} ${i < idx ? 'done' : i === idx ? 'cur' : ''}"><span class="ha-k">${i + 1}</span><div>${x.l}<div class="bar" style="width:${Math.max(2, Math.sqrt(x.ms / max) * 100)}%"></div></div><b>${sim.fmtMs ? sim.fmtMs(x.ms) : Math.round(x.ms) + ' ms'}</b></div>`).join('');
        const sum = (k) => L.filter((x) => x.k === k).reduce((a, x) => a + x.ms, 0);
        const budget = sum('ack');
        let lim, name, extra = '';
        if (sc === 'up') { lim = o.p99 ? 3000 : 1000; name = 'Ack after last byte'; extra = ` · time to start ${Math.round(sum('pre'))} ms · transfer ${sim.fmtMs(sum('xfer'))} (not in budget) · async ${sim.fmtMs(sum('async'))}`; }
        else if (sc === 'down') { lim = o.p99 ? (o.cold && o.stage >= 4 ? 1500 : 600) : 150; name = 'Download TTFB'; }
        else { lim = o.p99 ? 15000 : 3000; name = 'Sync A→B latency'; }
        const ok = budget <= lim;
        totEl.className = 'ha-tot ' + (ok ? 'ok' : 'bad');
        totEl.innerHTML = `<b>${name}: ${sim.fmtMs(budget)}</b> vs SLO ${sim.fmtMs(lim)} — ${ok ? '✅ within budget' : '❌ over budget'}${extra}`;
      }
      const stop = () => { if (timer) { clearInterval(timer); timer = null; q('#ha-play').textContent = '▶ Play'; } };
      const tick = () => { const n = hops(sc, opts()).length; if (idx >= n) { stop(); return; } idx++; draw(); if (idx >= n) stop(); };
      ['up', 'down', 'sync'].forEach((k) => {
        q('#ha-sc-' + k).addEventListener('click', () => { stop(); sc = k; idx = -1; ['up', 'down', 'sync'].forEach((j) => q('#ha-sc-' + j).classList.toggle('sel', j === k)); draw(); });
      });
      ['#ha-stage', '#ha-pct', '#ha-cdn', '#ha-cache', '#ha-cold', '#ha-mb', '#ha-mbps'].forEach((s) => q(s).addEventListener('input', () => { draw(); }));
      q('#ha-play').addEventListener('click', () => {
        if (timer) { stop(); return; }
        if (idx >= hops(sc, opts()).length - 1) idx = -1;
        q('#ha-play').textContent = '⏸ Pause';
        timer = ctx.interval(tick, 800);
      });
      q('#ha-step').addEventListener('click', () => { stop(); tick(); });
      q('#ha-reset').addEventListener('click', () => { stop(); idx = -1; draw(); });
      draw();

      /* ---- plane explorer ---- */
      const svg2 = q('#ha2-svg'), info = q('#ha-info'), act = q('#ha-act');
      let sel = 'api', failed = false, spStage = 5;
      function drawExp() {
        archSvg(svg2, { id: 'ha2', stage: 5, sel });
        const n = N[sel];
        const pl = { c: 'Control plane', d: 'Data plane', a: 'Async / derived', e: 'Edge (client)' }[n.plane];
        info.innerHTML = `<h4>${n.t} <span class="pill">${pl}</span></h4><p><b>Does:</b> ${n.resp}</p><p><b>State:</b> ${n.state}</p><p><b>Scales by:</b> ${n.scale}</p>` +
          (failed ? `<p class="bad"><b>💥 If it fails:</b> ${n.note}</p>` : '<p class="muted">Press “Fail it” to see the blast radius.</p>');
        act.innerHTML = ACTIONS.map((a, i) => `<div class="${failed ? n.fail[i] : 'o'}">${a}<br><b>${failed ? { o: '✔ works', d: '~ degraded', x: '✘ down' }[n.fail[i]] : '✔ works'}</b></div>`).join('');
      }
      svg2.addEventListener('click', (e) => { const g = e.target.closest('g.nd'); if (g) { sel = g.dataset.n; drawExp(); } });
      q('#ha-fail').addEventListener('click', () => { failed = true; drawExp(); });
      q('#ha-heal').addEventListener('click', () => { failed = false; drawExp(); });
      function drawSplit() {
        const [up, mb] = SPLIT[spStage];
        const ctrl = up * 60 * 2048, data = up * mb * 1e6 * 4;
        const mx = Math.max(ctrl, data);
        const bar = (v, col) => `<div class="meter"><div style="width:${Math.max(1, v / mx * 100)}%;background:${col}"></div></div>`;
        q('#ha-split').innerHTML = `<div class="ha-split"><span>Control</span>${bar(ctrl, '#2563eb')}<b class="mono">${sim.fmtBytes(ctrl)}/s</b></div>` +
          `<div class="ha-split"><span>Data</span>${bar(data, '#f59e0b')}<b class="mono">${sim.fmtBytes(data)}/s</b></div>` +
          `<p class="small muted">${sim.fmt(up * 60)} control requests/s (≈ 60 per upload: 50 metadata + 10 download redirects) × 2 KB vs ${sim.fmt(up)} uploads/s × ${mb} MB × 4 (1 in + 3 out). Data moves <b>${Math.round(data / ctrl)}×</b> more bytes.</p>`;
        for (let i = 0; i < 6; i++) q('#ha-sp' + i).classList.toggle('sel', i === spStage);
      }
      for (let i = 0; i < 6; i++) q('#ha-sp' + i).addEventListener('click', () => { spStage = i; drawSplit(); });
      drawExp(); drawSplit();
      ctx.onCleanup(stop);
    },
  });
})();
