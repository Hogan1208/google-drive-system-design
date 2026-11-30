(function () {
  const { c, sim } = CA;

  const STYLE = `<style>
    @M .re-presets { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0 10px; }
    @M .re-presets .btn.sel { outline: 2px solid var(--accent); background: #1e3a8a; }
    @M .re-ctl { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 22px; }
    @media (max-width: 900px) { @M .re-ctl { grid-template-columns: 1fr; } }
    @M .re-sl { display: grid; grid-template-columns: 170px 1fr 78px; gap: 8px; align-items: center; margin: 3px 0; font-size: 0.84em; }
    @M .re-sl input { width: 100%; }
    @M .re-sl .control-val { text-align: right; color: #93c5fd; font-family: var(--mono); }
    @M .re-out { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; margin-top: 10px; }
    @M .re-tile { background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; }
    @M .re-tile b { display: block; font-family: var(--mono); font-size: 1.2em; color: #e2e8f0; }
    @M .re-tile span { font-size: 0.76em; color: var(--muted); }
    @M .re-tile.hot { border-color: #b45309; } @M .re-tile.crit { border-color: #b91c1c; }
    @M .re-deriv { font-family: var(--mono); font-size: 0.78em; background: #050913; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; margin-top: 10px; line-height: 1.7; white-space: pre-wrap; }
    @M .re-deriv i { color: #64748b; font-style: normal; } @M .re-deriv em { color: #fbbf24; font-style: normal; }
    @M .re-impl { list-style: none; padding: 0; margin: 8px 0; }
    @M .re-impl li { padding: 6px 10px; margin: 5px 0; border-radius: 8px; border: 1px solid var(--border); font-size: 0.86em; background: var(--bg2); }
    @M .re-impl li.lvl-crit { border-color: #991b1b; background: #2c0d0d; }
    @M .re-impl li.lvl-warn { border-color: #854d0e; background: #2a2108; }
    @M .re-impl li.lvl-ok { border-color: #166534; background: #0b2a1c; }
    @M .re-badge { display: inline-block; font-family: var(--mono); font-weight: 800; padding: 2px 10px; border-radius: 6px; background: #1e3a8a; color: #dbeafe; }
    @M .re-q { display: grid; grid-template-columns: 1fr auto; gap: 6px 10px; align-items: center; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; margin: 6px 0; background: var(--bg2); font-size: 0.9em; }
    @M .re-q.ok { border-color: #166534; background: #0b2a1c; } @M .re-q.no { border-color: #991b1b; background: #2c0d0d; }
    @M .re-q .re-why { grid-column: 1 / -1; font-size: 0.85em; color: #cbd5e1; display: none; }
    @M .re-q.ok .re-why, @M .re-q.no .re-why { display: block; }
    @M .re-q .btn.sel { outline: 2px solid var(--accent); }
    @M .re-flow { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 10px 0; font-size: 0.85em; }
    @M .re-flow .n { background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; text-align: center; }
    @M .re-flow .n b { display: block; font-family: var(--mono); color: #93c5fd; }
    @M .re-flow .ar { color: var(--muted); }
  </style>`.replace(/@M/g, '.m-requirements-estimation');

  /* ---------------- number helpers ---------------- */
  const H = (n) => {
    if (n >= 1e12) return +(n / 1e12).toPrecision(3) + ' T';
    if (n >= 1e9) return +(n / 1e9).toPrecision(3) + ' B';
    if (n >= 1e6) return +(n / 1e6).toPrecision(3) + ' M';
    if (n >= 1e3) return +(n / 1e3).toPrecision(3) + ' K';
    return n >= 10 ? Math.round(n) + '' : +n.toPrecision(2) + '';
  };
  const BY = (b) => {
    const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB'];
    let i = 0;
    while (b >= 1000 && i < u.length - 1) { b /= 1000; i++; }
    return +b.toPrecision(3) + ' ' + u[i];
  };
  const USD = (x) => (x >= 1e6 ? '$' + +(x / 1e6).toPrecision(3) + ' M' : x >= 1e3 ? '$' + +(x / 1e3).toPrecision(3) + ' K' : '$' + +x.toPrecision(3));

  /* ---------------- calculator model ---------------- */
  const SL = [
    { k: 'mau', label: 'MAU (users)', min: 2, max: 9.3, step: 0.05, log: true, fmt: H },
    { k: 'dauPct', label: 'DAU / MAU', min: 5, max: 60, step: 1, fmt: (v) => v + ' %' },
    { k: 'upd', label: 'Uploads per DAU per day', min: 2, max: 60, step: 1, fmt: (v) => v + '' },
    { k: 'peak', label: 'Peak ÷ average', min: 1.5, max: 12, step: 0.5, fmt: (v) => v + '×' },
    { k: 'rw', label: 'Downloads per upload', min: 3, max: 20, step: 1, fmt: (v) => v + ' : 1' },
    { k: 'fpm', label: 'Files per MAU', min: 20, max: 800, step: 10, fmt: (v) => v + '' },
    { k: 'mb', label: 'Avg file size (MB)', min: 0.2, max: 4, step: 0.1, fmt: (v) => v.toFixed(1) },
    { k: 'dedup', label: 'Dedup savings', min: 0, max: 50, step: 1, fmt: (v) => v + ' %' },
    { k: 'ver', label: 'Version overhead', min: 0, max: 50, step: 1, fmt: (v) => v + ' %' },
    { k: 'over', label: 'Raw ÷ stored (3× rep / EC)', min: 1, max: 3, step: 0.1, fmt: (v) => v.toFixed(1) + '×' },
    { k: 'cdn', label: 'CDN hit ratio', min: 0, max: 95, step: 1, fmt: (v) => v + ' %' },
    { k: 'price', label: '$ per raw GB-month', min: 0.004, max: 0.12, step: 0.002, fmt: (v) => '$' + v.toFixed(3) },
  ];
  const PRESETS = [
    { id: 'S0', name: 'One server, local disk', mau: 100, dauPct: 50, upd: 17, peak: 10, rw: 10, fpm: 100, mb: 1.5, dedup: 0, ver: 0, over: 1, cdn: 0, price: 0.1 },
    { id: 'S1', name: 'App + DB + object store', mau: 1e4, dauPct: 30, upd: 17, peak: 5, rw: 10, fpm: 100, mb: 1.5, dedup: 0, ver: 15, over: 3, cdn: 0, price: 0.023 },
    { id: 'S2', name: 'Stateless API + CDN + workers', mau: 1e6, dauPct: 20, upd: 17, peak: 4, rw: 10, fpm: 100, mb: 1.5, dedup: 0, ver: 15, over: 3, cdn: 60, price: 0.023 },
    { id: 'S3', name: 'Sharded metadata + CAS dedup', mau: 2e7, dauPct: 25, upd: 17, peak: 3, rw: 10, fpm: 250, mb: 1.0, dedup: 30, ver: 15, over: 3, cdn: 65, price: 0.02 },
    { id: 'S4', name: 'Tiers + erasure coding + sync fleet', mau: 2e8, dauPct: 25, upd: 17, peak: 3, rw: 10, fpm: 400, mb: 1.0, dedup: 30, ver: 15, over: 1.6, cdn: 70, price: 0.01 },
    { id: 'S5', name: 'Global: regions, Spanner, geo-EC', mau: 1e9, dauPct: 25, upd: 17, peak: 3, rw: 10, fpm: 500, mb: 2.0, dedup: 30, ver: 15, over: 2.1, cdn: 75, price: 0.008 },
  ];

  function model(p) {
    const dau = p.mau * p.dauPct / 100;
    const upAvg = dau * p.upd / 86400;
    const upPeak = upAvg * p.peak;
    const dl = upPeak * p.rw;
    const meta = upPeak * 50;
    const bytes = p.mb * 1e6;
    const ingressBps = upPeak * bytes;
    const sentBps = ingressBps * (1 - p.dedup / 100);
    const egressBps = ingressBps * 3;
    const originBps = egressBps * (1 - p.cdn / 100);
    const files = p.mau * p.fpm;
    const logical = files * bytes;
    const stored = logical * (1 - p.dedup / 100) * (1 + p.ver / 100);
    const raw = stored * p.over;
    const cost = raw / 1e9 * p.price;
    const chunksPerFile = Math.max(1, bytes / 4194304);
    const chunkRate = upPeak * chunksPerFile * (1 - p.dedup / 100);
    const chunksTotal = files * chunksPerFile * (1 - p.dedup / 100);
    const sockets = dau * 1.5 * 0.2;
    const metaDb = files * 400 * 2.5 + chunksTotal * 64;
    const shardsRaw = meta / 5000 * 2;
    const shards = shardsRaw <= 1 ? 1 : Math.pow(2, Math.ceil(Math.log2(shardsRaw)));
    const api = Math.max(1, Math.ceil(meta / 2000 * 1.5));
    const hdd = raw / 20e12;
    return { dau, upAvg, upPeak, dl, meta, ingressBps, sentBps, egressBps, originBps, files, logical, stored, raw, cost, chunkRate, chunksTotal, sockets, metaDb, shards, api, hdd, bytes };
  }

  function implications(p, m) {
    const out = [];
    const add = (lvl, t) => out.push({ lvl, t });
    if (m.sentBps * 8 > 1e9) add('crit', `Ingest ≈ <b>${BY(m.sentBps * 8).replace('B', 'b')}/s</b> at peak — the API tier cannot proxy bytes. Use <b>signed URLs / direct-to-storage</b> uploads; API only sees metadata.`);
    else if (m.sentBps * 8 > 5e7) add('warn', `Ingest ≈ ${BY(m.sentBps * 8).replace('B', 'b')}/s — one VM NIC is fine, but start planning direct-to-storage uploads.`);
    else add('ok', 'Ingest fits one box: bytes can flow through the app server (S0 style).');
    if (m.meta > 1e6) add('crit', `<b>${H(m.meta)} metadata ops/s</b> — only a horizontally-scaled, globally-consistent store (Spanner-class) works; ${H(m.shards)} shards at 5 K ops/shard.`);
    else if (m.meta > 2e4) add('crit', `<b>${H(m.meta)} metadata ops/s</b> exceeds one Postgres primary (~20 K) → <b>shard</b> (≈ ${m.shards} shards at 5 K ops/shard, 50 % headroom).`);
    else if (m.meta > 1500) add('warn', `${H(m.meta)} metadata ops/s — primary + replicas + Redis hot cache; ${m.api} stateless API nodes.`);
    else add('ok', `${H(m.meta)} metadata ops/s — one Postgres handles it.`);
    if (m.logical > 1e15 && p.dedup === 0) add('crit', `${BY(m.logical)} logical with no dedup — a 30 % saving is worth ${USD(m.logical * 0.3 * p.over / 1e9 * p.price)} per month. Add <b>content-addressed chunks</b>.`);
    if (m.raw > 1e16 && p.over >= 2.5) add('crit', `${BY(m.raw)} raw at ${p.over.toFixed(1)}× overhead = ${USD(m.cost)}/mo. Move warm/cold data to <b>erasure coding RS(10,4)</b> (1.4×).`);
    else if (m.raw > 1e14 && p.over >= 2.5) add('warn', `${BY(m.raw)} raw at 3× — replication cost is starting to matter; plan tiering.`);
    if (m.originBps * 8 > 2e11) add('crit', `Origin egress ${BY(m.originBps * 8).replace('B', 'b')}/s after ${p.cdn} % CDN hits — needs edge caches in every region and peering.`);
    else if (m.originBps * 8 > 1e10 && p.cdn < 50) add('warn', `Origin egress ${BY(m.originBps * 8).replace('B', 'b')}/s with a weak CDN — raise hit ratio or add a CDN.`);
    if (m.sockets > 1e6) add('crit', `${H(m.sockets)} concurrent sync sockets → dedicated <b>edge notification gateways</b> (~50 K sockets/box ⇒ ${H(m.sockets / 5e4)} boxes).`);
    else if (m.sockets > 5e4) add('warn', `${H(m.sockets)} sockets — long-poll/WebSocket notification service needed (not polling).`);
    if (p.mau >= 2e8) add('crit', 'Users are global: a single region fails the latency (cross-continent RTT ≈ 150 ms) and availability (region outage) targets → <b>home regions + cells + geo-replication</b>.');
    if (m.files > 1e9) add('warn', `${H(m.files)} files, ${H(m.chunksTotal)} chunk rows ≈ ${BY(m.metaDb)} of metadata — folder-tree & manifest tables must be sharded by owner.`);
    return out;
  }

  /* ---------------- clarifying questions ---------------- */
  const QUESTIONS = [
    { t: 'What is the maximum file size?', a: 'ask', why: 'Changes the protocol: 5 TB means resumable chunked upload, manifests, and no single-request uploads.' },
    { t: 'Do desktop/mobile clients need to <b>sync</b> folders (offline, conflicts)?', a: 'ask', why: 'Sync adds a change feed, cursors, notification fleet and conflict policy — a whole second system.' },
    { t: 'What durability must an <b>acknowledged</b> upload have?', a: 'ask', why: '11 nines forces erasure coding/geo-replication and defines the commit point.' },
    { t: 'What colour is the folder icon?', a: 'skip', why: 'Zero design impact.' },
    { t: 'Which browsers must we support?', a: 'assume', why: 'Assume evergreen browsers; it does not alter the backend design.' },
    { t: 'Sharing: users, groups, domains, public links, shared drives?', a: 'ask', why: 'ACL inheritance and "Shared with me" drive the authz service and indexing design.' },
    { t: 'Do we keep version history, and for how long?', a: 'ask', why: 'Versions multiply storage (~15 % with dedup+delta) and shape the manifest model and GC.' },
    { t: 'May identical content be deduplicated <b>across users</b>?', a: 'ask', why: 'Saves ~30 % but opens a privacy side channel (confirmation-of-file attacks) — a product decision.' },
    { t: 'Is real-time co-editing of Docs/Sheets in scope?', a: 'assume', why: 'Assume out of scope (the Docs course covers it); Drive just stores the file.' },
    { t: 'What is the conflict policy for two offline edits of one file?', a: 'ask', why: 'Last-writer-wins loses data; conflict copies are safe. It decides the commit protocol (If-Match / base version).' },
    { t: 'Is full-text content search required on day one?', a: 'assume', why: 'Assume name search P0, content search P1 as an async indexing pipeline.' },
    { t: 'Which UI languages?', a: 'skip', why: 'Localisation is frontend work.' },
    { t: 'Is there data residency (EU-only orgs)?', a: 'ask', why: 'Forces home regions and region-pinned metadata/blobs at S5.' },
    { t: 'What are the average file size and read:write ratio?', a: 'ask', why: 'Estimation inputs: 1.5 MB avg and ~10:1 requests set bytes, QPS and cost.' },
    { t: 'Do we handle billing / subscription plans?', a: 'skip', why: 'Quota enforcement yes, payments no — declare it out of scope.' },
    { t: 'How long do trashed files stay recoverable?', a: 'assume', why: 'Assume 30 days (Drive default); it only sets GC grace and storage overhead.' },
  ];

  /* ---------------- HTML ---------------- */
  function html() {
    return STYLE + `
<h2>Why the first ten minutes decide the interview</h2>
<p>"Design Google Drive" sounds like one feature. It is really <b>four systems</b>: a byte store (blobs), a metadata/folder tree, a sync engine, and sharing/authz. The first ten minutes produce three artifacts:</p>
${c.stats([
  { label: 'Scope list', value: 'P0 / P1 / out' },
  { label: 'NFRs as numbers', value: '11 nines · 99.99 %' },
  { label: 'Capacity sheet', value: 'uploads/s → PB' },
  { label: 'Decisions', value: 'number → design' },
])}
${c.callout('key', 'The trap', 'Drive is <b>not</b> a file server with a bigger disk. The hard parts — resumable 5 TB uploads, dedup, sync convergence, 11-nines durability — only show up if you ask the right questions and do the arithmetic.')}

<h2>The opening conversation</h2>
${c.dialogue([
  { who: 'i', text: 'Design Google Drive.' },
  { who: 'bad', text: 'Sure — a web server, a database with a files table, and we store files on disk or S3. Users upload via POST and download via GET.' },
  { who: 'note', text: 'Boxes in minute one, no numbers. Cannot answer "what about a 2 GB upload on hotel wifi?" or "your disk holds how many users?".' },
  { who: 'c', text: 'Before drawing: is sync with desktop/mobile clients in scope, what is the max file size, and what durability must an acknowledged upload have? I would also like average file size and read:write so I can size it.' },
  { who: 'i', text: 'Sync is in scope, files up to 5 TB, never lose an acked upload. Assume 1 B users, 250 M daily.' },
  { who: 'good', text: 'Questions that each fork the design: sync ⇒ change feed; 5 TB ⇒ chunked resumable; "never lose" ⇒ erasure coding + a defined commit point. Then it converts users into numbers.' },
  { who: 'c', text: 'So: 250 M DAU × ~17 uploads/day ≈ 49 K/s average, ×3 peak ≈ 150 K uploads/s; ~10 downloads per upload ⇒ 1.5 M/s; 1 EB+ stored. Those numbers say: sharded metadata, content-addressed chunk store, tiering and EC, regions. I will start at S0 and show where each breaks.' },
], 'Weak vs staff opening')}

<h2>Clarifying questions that fork the design</h2>
${c.table(['Question', 'Typical answer', 'Design fork'], [
  ['Max file size', '5 TB', 'Chunked resumable upload + manifest (not single PUT)'],
  ['Sync clients?', 'Yes, offline', 'Change feed + cursors + notifications + conflict copies'],
  ['Durability of ack', '11 nines', 'Commit = replicated metadata txn after blobs durable; EC + geo'],
  ['Versions', '100 / 30 d', 'Manifest per version; GC with refcounts'],
  ['Cross-user dedup', 'Yes (with care)', 'Content addressing, privacy side channel'],
  ['Sharing', 'user/group/link/drive', 'Zanzibar tuples, inheritance, "Shared with me" index'],
  ['Residency', 'EU org pinned', 'Home region, cell, geo-pair constraints'],
])}
${c.lab('Lab 1 — The clarifying-questions drill', 'For each question decide: <b>Ask</b> (it forks the design), <b>Assume</b> (state a default), or <b>Skip</b> (no impact). Wrong answers explain why. Aim for 14+.', `
<div class="controls"><button class="btn btn-ghost btn-sm" id="re-qreset">Reset</button> <span class="pill" id="re-qscore">0 / ${QUESTIONS.length} answered</span></div>
<div id="re-qlist"></div>`)}

<h2>Functional requirements</h2>
${c.table(['Priority', 'Feature', 'Hidden requirement'], [
  ['P0', 'Upload / download any size', 'Resumable, parallel chunks, checksum end-to-end'],
  ['P0', 'Folders, move, rename, delete', 'Tree consistency; atomic move; unique names per folder'],
  ['P0', 'Desktop/mobile sync', 'Cursor-based change feed; conflict copies; echo suppression'],
  ['P0', 'Sharing (viewer/commenter/editor, link)', 'Permission check on every read; revocation fast'],
  ['P1', 'Versions + trash + restore', 'Immutable manifests; retention; GC'],
  ['P1', 'Search + previews', 'Async pipelines; ACL-aware index'],
  ['P1', 'Activity + notifications', 'Fan-out with dedupe'],
  ['Out', 'Docs/Sheets editing, billing', 'See the Docs course; quotas only'],
])}

<h2>Non-functional requirements</h2>
${c.stats([
  { label: 'Durability', value: '11 nines', tone: 'good' },
  { label: 'Availability', value: '99.99 %', tone: 'good' },
  { label: 'Upload visible', value: '≤ 1 s (p99 3 s)' },
  { label: 'Download TTFB p50', value: '< 150 ms' },
  { label: 'Sync A→B p50', value: '< 3 s' },
  { label: 'Listing 10 K', value: 'p99 < 300 ms' },
])}
${c.table(['Data', 'Consistency needed', 'Why'], [
  ['File bytes (chunks)', 'Immutable, content-addressed', 'No update problem; verify by SHA-256'],
  ['Metadata commit', 'Strong (per owner / per folder tree)', 'Name uniqueness, atomic move, read-your-writes'],
  ['ACL / permissions', 'Strong-ish; revocation within seconds', 'Security; Zanzibar zookies'],
  ['Search, thumbnails, activity', 'Eventual', 'Derived data from the change feed'],
  ['Usage counters / quotas', 'Eventually exact, hard limit approximate', 'Avoid a global hot row'],
])}
${c.callout('info', 'Degrade, do not fail', '99.99 % availability means we prefer <b>read-only</b> mode (downloads + listing work, uploads rejected with 503) over a full outage when the metadata leader is unavailable.')}

<h2>Unit facts that drive every estimate</h2>
${c.table(['Fact', 'Value', 'Consequence'], [
  ['Average file', '≈ 1.5 MB (median 200 KB, p99 200 MB)', 'Most files are 1 chunk; bytes dominated by the tail'],
  ['Chunk size', '≈ 4 MiB (CDC avg; min 1, max 16)', 'Chunk rows ≈ files for small files; large files have 1 000s'],
  ['Dedup', '30 % of bytes identical', 'Stored = logical × 0.7 × 1.15 (versions)'],
  ['Read : write', '10 : 1 by requests, 3 : 1 by bytes', 'Downloads/s = 10 × uploads/s; egress = 3 × ingress'],
  ['Metadata per upload', '≈ 50 ops (list, stat, ACL, poll, commit)', 'Metadata QPS = 50 × uploads/s'],
  ['Hot / cold', '70 % reads on < 30-day blobs; 90 % bytes > 90 days cold', 'Tiering saves most of the bill'],
])}
<div class="re-flow">
  <div class="n"><b>250 M</b>DAU</div><span class="ar">× 17 uploads/day ÷ 86 400</span>
  <div class="n"><b>49 K/s</b>avg uploads</div><span class="ar">× 3 peak</span>
  <div class="n"><b>150 K/s</b>peak uploads</div><span class="ar">× 10 / × 50</span>
  <div class="n"><b>1.5 M/s</b>downloads<br><b>8 M/s</b>metadata ops</div>
</div>

<h2>Back-of-the-envelope: the conversation</h2>
${c.dialogue([
  { who: 'i', text: 'How much storage does 1 B users need?' },
  { who: 'bad', text: 'Everyone gets 15 GB free: 1 B × 15 GB = 15 EB.' },
  { who: 'note', text: 'Quota is a ceiling, not usage. This overstates by ~2.5× and ignores dedup, versions and replication.' },
  { who: 'c', text: 'Use actual usage: 1 B MAU × 500 files × 2 MB ≈ 1 EB logical. Dedup removes 30 %, versions add 15 % ⇒ ≈ 0.8 EB unique. Then overhead: EC RS(10,4) is 1.4×, geo-replica pushes it to ~2.1× ⇒ ≈ 1.7 EB raw ≈ 85 000 × 20 TB drives, ≈ $14 M/month at $0.008/GB-month.' },
  { who: 'i', text: 'And bandwidth?' },
  { who: 'c', text: 'Peak 150 K uploads/s × 2 MB = 300 GB/s ≈ 2.4 Tbps ingest (client-side dedup trims 30 %). Egress is 3× ⇒ 7 Tbps user-facing; a 75 % CDN hit ratio leaves ≈ 1.8 Tbps at origin. These are why we need direct-to-storage and edge caches.' },
  { who: 'good', text: 'Derives from users → actions → bytes, uses peak for bandwidth and average for storage, applies overhead factors and ends with a design consequence.' },
], 'Estimation, weak vs staff')}

<h2>Estimation step by step</h2>
${c.steps([
  { title: 'Users → actors', html: 'MAU × DAU % = DAU. Example S5: 1 B × 25 % = 250 M.' },
  { title: 'Actors → uploads/s', html: 'DAU × 17 uploads/day ÷ 86 400 = 49 K/s average; × peak factor (3) = <b>150 K/s</b>. Small systems are burstier (S0 uses 10×).' },
  { title: 'Uploads → downloads and metadata', html: '× 10 downloads = 1.5 M/s; × 50 metadata ops = <b>8 M/s</b>.' },
  { title: 'Uploads → bytes per second', html: 'Peak uploads × avg size = ingress; × 3 = egress; × (1 − CDN hit) = origin egress.' },
  { title: 'Files → storage', html: 'MAU × files/user × avg size = logical; × (1 − dedup) × (1 + versions) × (raw ÷ stored) = raw bytes.' },
  { title: 'Storage → money & machines', html: 'Raw ÷ 20 TB = drives; raw GB × $/GB-month = bill.' },
  { title: 'Metadata and connections', html: 'Files × ~1 KB (incl. versions) + chunk rows × 64 B; shards = metadata ops ÷ 5 K × 2; sockets = DAU × 1.5 devices × 20 % online.' },
  { title: 'Say the consequence', html: '"…so one Postgres cannot hold it; we shard by <code>owner_id</code>."' },
])}

<h2>Lab 2 — The capacity calculator</h2>
${c.lab('Derive every DESIGN.md number', 'Click a stage preset (S0–S5) to load the canonical assumptions, then drag any slider. The tiles, derivation and "what breaks" list recompute live.', `
<div class="re-presets" id="re-presets">${PRESETS.map((p, i) => `<button class="btn btn-sm" id="re-p${i}">${p.id} · ${p.name}</button>`).join('')}</div>
<div class="re-ctl" id="re-ctl">${SL.map((s) => `<div class="re-sl"><label for="re-s-${s.k}">${s.label}</label><input type="range" id="re-s-${s.k}" min="${s.min}" max="${s.max}" step="${s.step}"><span class="control-val" id="re-v-${s.k}"></span></div>`).join('')}</div>
<div class="re-out" id="re-out"></div>
<div class="re-deriv" id="re-deriv"></div>
<h4>What breaks / what you must add at this scale</h4>
<ul class="re-impl" id="re-impl"></ul>`)}

<h2>Scale lens: the canonical table</h2>
${c.table(['Stage', 'MAU / DAU', 'Uploads/s', 'Downloads/s', 'Meta ops/s', 'Files', 'Logical'], [
  ['S0', '100 / 50', '0.1', '1', '5', '10 K', '15 GB'],
  ['S1', '10 K / 3 K', '3', '30', '150', '1 M', '1.5 TB'],
  ['S2', '1 M / 200 K', '150', '1.5 K', '8 K', '100 M', '150 TB'],
  ['S3', '20 M / 5 M', '3 K', '30 K', '150 K', '5 B', '5 PB'],
  ['S4', '200 M / 50 M', '30 K', '300 K', '1.5 M', '80 B', '80 PB'],
  ['S5', '1 B / 250 M', '150 K', '1.5 M', '8 M', '500 B+', '1 EB+'],
])}
<p>Uploads grow 1.5 million× from S0 to S5; metadata ops grow the same. Press the <b>S0–S5</b> buttons in the calculator to reproduce every row.</p>

<h2>How the numbers drive the design</h2>
${c.table(['Number', 'Reading', 'Decision'], [
  ['Ingest > 1 Gbps', 'API cannot proxy bytes', 'Signed URLs, direct-to-storage chunk PUTs'],
  ['Meta ops 8 K → 150 K', 'Postgres primary tops out ~20 K', 'Shard by <code>owner_id</code> (64 shards)'],
  ['Logical 5 PB, 30 % dupes', 'Savings ≈ 1.5 PB', 'Content-addressed chunks + refcounts'],
  ['Raw 80 PB at 3×', '240 PB of drives', 'Tier + RS(10,4): 1.4×'],
  ['Sockets ≈ 19 M (S4)', '~380 boxes at 50 K/box', 'Dedicated notification gateways'],
  ['Region latency 150 ms', 'Plus region outages', 'Home regions, cells, geo-replica'],
])}
${c.callout('tip', 'Rule of thumb', 'Storage uses the <b>average</b>, servers and bandwidth use the <b>peak</b>, durability uses the <b>tail</b> (one lost chunk in 10<sup>11</sup>).')}

<h2>When requirements and estimates go wrong</h2>
${c.scenario({
  title: 'Sized from the quota, not from usage',
  severity: 'high',
  context: 'The capacity plan says "1 B users × 15 GB = 15 EB" and the CFO cancels the project. A rival builds for the real number.',
  symptoms: ['Cost model 2–3× too high', 'No mention of dedup, tiering or EC', 'Design decisions made to defend an imaginary number'],
  rootCause: 'Quota is a ceiling; average stored per active user ≈ 6 GB and most accounts are nowhere near it. Also ignored: 30 % dedup, 15 % version overhead, EC overhead.',
  impact: 'Wrong cost, wrong architecture priority (e.g. skipping dedup).',
  solutions: [
    { name: 'Derive from files', how: 'users × files × avg size, then multiply by dedup, version and raw overhead factors.', pros: ['Defensible', 'Shows sensitivity'], cons: ['Needs assumptions stated aloud'], when: 'Always.' },
    { name: 'Calibrate with a cohort', how: 'Sample real usage percentiles: median 200 KB files, p99 200 MB, 80 % of users &lt; 2 GB.', pros: ['Heavy tails handled'], cons: ['Needs data'], when: 'Once the product exists.' },
  ],
  takeaway: 'Never multiply users by a quota. Multiply by observed usage and then by overhead factors.',
})}
${c.scenario({
  title: 'Estimated the average, melted on Monday 9 am',
  severity: 'high',
  context: 'Upload capacity was sized for 49 K/s average. Offices in one region all sync new weekly files at 9 am.',
  symptoms: ['p99 commit latency 1 s → 20 s', 'Upload sessions expire; clients retry and double the load', 'Metadata primary at 100 % CPU'],
  rootCause: 'No peak factor, and retries amplify overload. The 3× peak/avg ratio is a requirement, not a guess.',
  impact: 'A weekly brown-out of uploads and sync.',
  solutions: [
    { name: 'Capacity = peak × headroom', how: 'Peak ÷ per-node capacity × 1.3, autoscaling the stateless tier before known peaks.', pros: ['Predictable'], cons: ['Idle capacity off-peak'], when: 'Stateless tiers.' },
    { name: 'Backpressure + jittered backoff', how: 'Return 429/503 with Retry-After; clients use exponential backoff with full jitter; widen sync polling intervals.', pros: ['Stops retry storms'], cons: ['Slower under load'], when: 'Always.' },
    { name: 'Queue the non-critical', how: 'Defer thumbnails, scans and indexing to workers; only the commit is on the hot path.', pros: ['Protects the critical path'], cons: ['Derived data lags'], when: 'S2+.' },
  ],
  takeaway: 'State peak/average aloud; storage uses the average, servers the peak.',
})}
${c.scenario({
  title: 'Forgot the bytes: API proxies uploads',
  severity: 'critical',
  context: 'Requirements said "upload files". The S1 prototype streams every byte through the app server to the object store.',
  symptoms: ['App servers saturate NICs at 1 Gbps', 'A 2 GB upload pins a worker for minutes', 'Autoscaling adds boxes but cost per upload grows'],
  rootCause: 'Ingest bytes (not requests) were never estimated: 150 K uploads/s × 2 MB = 300 GB/s cannot pass through API servers.',
  impact: 'Unscalable cost and latency; metadata outages triggered by byte traffic.',
  solutions: [
    { name: 'Signed URLs', how: 'API issues short-lived pre-signed chunk URLs; clients PUT directly to the blob store; API sees only metadata.', code: { lang: 'text', title: 'Control plane vs data plane', code: 'POST /v1/uploads            -> {upload_id, chunk_urls[]}   (control plane, KBs)\nPUT  <signed chunk url>      -> 200 ETag                    (data plane, MBs)\nPOST /v1/uploads/{id}:commit -> {file_id, version}          (control plane)' }, pros: ['API stays small', 'Scales with the blob store'], cons: ['Auth and quota checks must happen at session creation'], when: 'S1 onward.' },
    { name: 'Dedicated upload gateways', how: 'Edge proxies terminate TLS near the user and stream into the store, still outside the metadata path.', pros: ['Lower RTT, resumable at edge'], cons: ['Another fleet to run'], when: 'S4–S5 for global users.' },
  ],
  takeaway: 'Estimate bytes as well as requests — it is what separates the control plane from the data plane.',
})}
${c.scenario({
  title: 'Dedup assumed, privacy ignored',
  severity: 'medium',
  context: 'The estimate assumes 30 % cross-user dedup. Security later points out that the "already exists" response reveals whether anyone else has a file.',
  symptoms: ['A client can probe the existence of a leaked document by hash', 'Legal flags the side channel'],
  rootCause: 'A clarifying question about cross-user dedup was never asked; the estimate depended on its answer.',
  impact: 'Either give up the 30 % saving or ship a privacy hole.',
  solutions: [
    { name: 'Proof-of-possession', how: 'Server asks the client for the hash of a random byte range of the file before trusting "I have it".', pros: ['Blocks hash-only probing'], cons: ['Client must hold the data'], when: 'Cross-user dedup.' },
    { name: 'Per-user / per-org dedup only', how: 'Scope content addressing by tenant: <code>chunk_id = H(tenant || content)</code>.', pros: ['No side channel'], cons: ['Lose most of the cross-user savings (~30 % → ~10 %)'], when: 'Enterprise tenants.' },
  ],
  takeaway: 'Every estimate factor needs a requirement behind it — ask before you rely on it.',
})}

<h2>Hard follow-ups</h2>
${c.details('"Your 17 uploads per DAU per day is a guess. What if it is 5 or 50?"', '<p>Everything linear in it: peak uploads/s, bytes and metadata ops scale ×0.3 – ×3, so S5 uploads are 45 K – 450 K/s. The <b>architecture is unchanged</b> (sharded metadata, CAS, EC); only fleet sizes move. What would change the design is the file-size distribution or the read:write ratio, because those change bytes per request.</p>')}
${c.details('"Why 50 metadata ops per upload?"', '<p>A sync client does: <code>changes?cursor</code> polls, folder listing, <code>stat</code>/ETag checks, a permission check per touched item, the upload session create/commit (2–3 txns), plus change-feed and quota writes. The ratio matters because metadata, not bytes, is the part that must be <b>strongly consistent</b> and therefore hardest to scale.</p>')}
${c.details('"How many drives for S5 and what does losing one chunk mean?"', '<p>1 EB logical × 0.7 × 1.15 × 2.1 ≈ 1.7 EB raw ≈ 85 000 drives of 20 TB. At 1–2 % AFR ≈ 1 000–1 700 failures per year ≈ 3–5 per day, so repair bandwidth and scrubbing are first-class services (see the durability module). 11 nines means ≈ 1 chunk lost per 10<sup>11</sup> per year; with ~10<sup>11</sup> chunks stored that is ≈ 1 lost chunk per year across the whole system — hence EC <em>and</em> geo-redundancy.</p>')}
${c.details('"Why does sync dominate metadata QPS but not bytes?"', '<p>An idle desktop client polls or holds a socket continuously; most changes are tiny (rename, small doc). Bytes are bursty and dominated by a minority of big files. That is why the sync/notification fleet is sized in <b>connections</b>, the blob store in <b>bytes</b> and the metadata DB in <b>ops</b> — three different scaling axes.</p>')}
${c.details('"Is 5 TB max file size realistic for the model?"', '<p>A 5 TB file at 4 MiB chunks is ≈ 1.2 million chunks and a manifest of ≈ 38 MB of ids (32 B each). That is why manifests are stored as chunked/paged rows (<code>manifest_chunks</code>) and why commit never rewrites the whole manifest in one row.</p>')}

${c.quiz([
  { q: 'S5 peak uploads/s given 250 M DAU, 17 uploads/day, 3× peak?', options: ['≈ 49 K/s', '≈ 150 K/s', '≈ 1.5 M/s', '≈ 8 M/s'], answer: 1, explain: '250 M × 17 ÷ 86 400 ≈ 49 K avg; × 3 ≈ 150 K peak.' },
  { q: 'Which question most changes the upload protocol?', options: ['Which browsers?', 'Max file size', 'UI languages', 'Folder colours'], answer: 1, explain: '5 TB requires resumable chunked uploads and manifests.' },
  { q: 'Why use average rate for storage but peak for servers?', options: ['Servers are cheaper', 'Bytes accumulate over the day; capacity must survive the peak', 'Peak is more accurate', 'Average is a lower bound'], answer: 1, explain: 'Storage grows with total bytes; latency SLOs break at peak.' },
  { q: 'Egress vs ingress by bytes?', options: ['1 : 1', '3 : 1 (egress higher)', '1 : 10', '10 : 1 (ingress higher)'], answer: 1, explain: 'Read:write ≈ 10:1 by requests, ≈ 3:1 by bytes.' },
  { q: 'Why shard metadata at S3 (150 K ops/s)?', options: ['Disks are full', 'One Postgres primary tops out around 20 K ops/s', 'Chunks are too big', 'CDN misses'], answer: 1, explain: 'Metadata is strongly consistent and write-heavy; shard by owner.' },
  { q: 'What does EC RS(10,4) cost vs 3× replication?', options: ['1.4× vs 3×', '4× vs 3×', '10× vs 3×', 'Same'], answer: 0, explain: '14 shards stored for 10 data shards = 1.4×; tolerates any 4 losses.' },
  { q: 'Which assumption needs a privacy discussion?', options: ['Chunk size', 'Cross-user dedup', 'CDN hit ratio', 'Peak ratio'], answer: 1, explain: 'Existence responses leak whether others hold the file.' },
  { q: 'Why do API servers not carry upload bytes at S1+?', options: ['TLS is expensive', 'Ingest bandwidth would require thousands of API boxes; use direct-to-storage signed URLs', 'The DB forbids it', 'CDN cannot cache'], answer: 1, explain: 'Separate the control plane (metadata) from the data plane (bytes).' },
])}
${c.takeaways([
  'Drive = four systems: blobs, metadata/tree, sync, authz. Ask questions that fork these.',
  'Write NFRs as numbers: 11 nines, 99.99 %, upload visible ≤ 1 s, sync p50 &lt; 3 s, listing p99 &lt; 300 ms.',
  'Chain: DAU → uploads/s (×peak) → downloads (×10) → metadata (×50) → bytes (×size) → storage (dedup, versions, overhead).',
  'Storage uses the average; servers/bandwidth use the peak; durability uses the tail.',
  'Estimate bytes, not just requests: that is why the control plane and data plane are separate.',
  'End every number with a design consequence: shard, dedup, tier, EC, regions.',
])}
<p class="muted">Next: <a href="#/api-data-model">API &amp; data model →</a></p>`;
  }

  /* ---------------- wiring ---------------- */
  CA.register({
    id: 'requirements-estimation',
    section: 'framing',
    order: 10,
    title: 'Requirements & Estimation',
    level: 'Intermediate',
    minutes: 25,
    labs: 2,
    tags: ['requirements', 'estimation', 'capacity', 'back-of-envelope'],
    summary: 'Scope Drive with the questions that fork the design, then derive every number of the course — uploads/s, bytes, metadata ops, storage, cost — stage by stage.',
    render(root, ctx) {
      root.innerHTML = html();

      /* drill */
      const list = root.querySelector('#re-qlist');
      const score = root.querySelector('#re-qscore');
      const labels = { ask: 'Ask', assume: 'Assume', skip: 'Skip' };
      let picked = {};
      const drawDrill = () => {
        list.innerHTML = QUESTIONS.map((q, i) => `<div class="re-q" data-qi="${i}"><div>${i + 1}. ${q.t}</div>
          <div>${['ask', 'assume', 'skip'].map((a) => `<button class="btn btn-xs" id="re-q${i}-${a}" data-qi="${i}" data-a="${a}">${labels[a]}</button>`).join(' ')}</div>
          <div class="re-why"><b>Answer: ${labels[q.a]}.</b> ${q.why}</div></div>`).join('');
      };
      const refreshScore = () => {
        const keys = Object.keys(picked);
        const ok = keys.filter((i) => picked[i] === QUESTIONS[i].a).length;
        score.textContent = `${keys.length} / ${QUESTIONS.length} answered · ${ok} correct` +
          (keys.length === QUESTIONS.length ? (ok >= 14 ? ' — staff-level scoping ✅' : ok >= 11 ? ' — solid, review the red ones' : ' — review the fork-the-design questions') : '');
      };
      drawDrill();
      list.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-a]');
        if (!b) return;
        const i = +b.dataset.qi;
        picked[i] = b.dataset.a;
        const card = list.querySelector(`.re-q[data-qi="${i}"]`);
        card.querySelectorAll('button').forEach((x) => x.classList.toggle('sel', x === b));
        card.classList.toggle('ok', picked[i] === QUESTIONS[i].a);
        card.classList.toggle('no', picked[i] !== QUESTIONS[i].a);
        refreshScore();
      });
      root.querySelector('#re-qreset').addEventListener('click', () => { picked = {}; drawDrill(); refreshScore(); });

      /* calculator */
      let cur = Object.assign({}, PRESETS[5]);
      const out = root.querySelector('#re-out');
      const deriv = root.querySelector('#re-deriv');
      const impl = root.querySelector('#re-impl');
      const getV = (s) => (s.log ? Math.pow(10, cur[s.k] === undefined ? 0 : Math.log10(cur[s.k])) : cur[s.k]);
      const tile = (v, l, cls) => `<div class="re-tile ${cls || ''}"><b>${v}</b><span>${l}</span></div>`;
      function recalc() {
        const m = model(cur);
        SL.forEach((s) => { root.querySelector('#re-v-' + s.k).textContent = s.fmt(cur[s.k]); });
        out.innerHTML = [
          tile(H(m.dau), 'DAU'),
          tile(H(m.upPeak), 'uploads/s (peak)'),
          tile(H(m.dl), 'downloads/s (peak)'),
          tile(H(m.meta), 'metadata ops/s (peak)', m.meta > 2e4 ? 'crit' : m.meta > 1500 ? 'hot' : ''),
          tile(BY(m.sentBps * 8).replace('B', 'b') + '/s', 'ingest after dedup', m.sentBps * 8 > 1e9 ? 'hot' : ''),
          tile(BY(m.originBps * 8).replace('B', 'b') + '/s', 'origin egress (after CDN)', m.originBps * 8 > 1e11 ? 'crit' : ''),
          tile(H(m.files), 'files'),
          tile(BY(m.logical), 'logical bytes'),
          tile(BY(m.raw), 'raw bytes on disk', m.raw > 1e16 ? 'hot' : ''),
          tile(USD(m.cost) + '/mo', 'storage bill', m.cost > 1e6 ? 'crit' : m.cost > 1e5 ? 'hot' : ''),
          tile(H(m.hdd), '20 TB drives'),
          tile(m.shards > 1 ? m.shards + '' : 'primary + replicas', 'metadata shards'),
          tile(BY(m.metaDb), 'metadata DB size'),
          tile(H(m.sockets), 'sync sockets'),
          tile(H(m.chunkRate), 'chunks/s'),
          tile(H(m.api), 'API nodes (2 K ops each ×1.5)'),
        ].join('');
        deriv.innerHTML =
          `<i>DAU</i>        ${H(cur.mau)} × ${cur.dauPct} % = <em>${H(m.dau)}</em>\n` +
          `<i>uploads/s</i>  ${H(m.dau)} × ${cur.upd} ÷ 86 400 = ${H(m.upAvg)} avg × ${cur.peak} peak = <em>${H(m.upPeak)}</em>\n` +
          `<i>downloads</i>  ${H(m.upPeak)} × ${cur.rw} = <em>${H(m.dl)}</em>   <i>metadata</i> ${H(m.upPeak)} × 50 = <em>${H(m.meta)}</em>\n` +
          `<i>ingress</i>    ${H(m.upPeak)} × ${cur.mb.toFixed(1)} MB = ${BY(m.ingressBps)}/s; × (1 − ${cur.dedup} %) = <em>${BY(m.sentBps)}/s</em>\n` +
          `<i>egress</i>     ${BY(m.ingressBps)}/s × 3 = ${BY(m.egressBps)}/s; × (1 − ${cur.cdn} % CDN) = <em>${BY(m.originBps)}/s</em>\n` +
          `<i>logical</i>    ${H(cur.mau)} × ${cur.fpm} files = ${H(m.files)} × ${cur.mb.toFixed(1)} MB = <em>${BY(m.logical)}</em>\n` +
          `<i>raw</i>        ${BY(m.logical)} × ${(1 - cur.dedup / 100).toFixed(2)} × ${(1 + cur.ver / 100).toFixed(2)} × ${cur.over.toFixed(1)} = <em>${BY(m.raw)}</em> → ${USD(m.cost)}/month`;
        const imps = implications(cur, m);
        impl.innerHTML = imps.map((x) => `<li class="lvl-${x.lvl}">${x.t}</li>`).join('');
      }
      function syncSliders() {
        SL.forEach((s) => {
          const el = root.querySelector('#re-s-' + s.k);
          el.value = s.log ? Math.log10(cur[s.k]) : cur[s.k];
        });
      }
      SL.forEach((s) => {
        root.querySelector('#re-s-' + s.k).addEventListener('input', (e) => {
          const v = parseFloat(e.target.value);
          cur[s.k] = s.log ? Math.pow(10, v) : v;
          root.querySelectorAll('#re-presets .btn').forEach((b) => b.classList.remove('sel'));
          recalc();
        });
      });
      PRESETS.forEach((p, i) => {
        root.querySelector('#re-p' + i).addEventListener('click', () => {
          cur = Object.assign({}, p);
          root.querySelectorAll('#re-presets .btn').forEach((b, j) => b.classList.toggle('sel', j === i));
          syncSliders();
          recalc();
        });
      });
      syncSliders();
      root.querySelector('#re-p5').classList.add('sel');
      recalc();
    },
  });
})();
