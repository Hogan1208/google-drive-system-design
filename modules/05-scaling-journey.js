(function () {
  const { c, sim } = CA;

  /* ---------- helpers ---------- */
  const $$ = (x) => (x >= 1e6 ? '$' + (x / 1e6).toFixed(x >= 1e7 ? 0 : 1) + 'M' : x >= 1e3 ? '$' + (x / 1e3).toFixed(x >= 1e4 ? 0 : 1) + 'K' : '$' + Math.round(x));
  const N = (x) => (x >= 1e9 ? (x / 1e9).toFixed(x >= 1e10 ? 0 : 1) + ' B' : x >= 1e6 ? (x / 1e6).toFixed(x >= 1e7 ? 0 : 1) + ' M' : x >= 1e3 ? (x / 1e3).toFixed(x >= 1e4 ? 0 : 1) + ' K' : x >= 10 ? String(Math.round(x)) : x >= 1 ? x.toFixed(1) : x >= 0.01 ? x.toFixed(2) : x.toExponential(0));
  const BY = (b) => (b >= 1e18 ? (b / 1e18).toFixed(1) + ' EB' : b >= 1e15 ? (b / 1e15).toFixed(b >= 1e16 ? 0 : 1) + ' PB' : b >= 1e12 ? (b / 1e12).toFixed(b >= 1e13 ? 0 : 1) + ' TB' : b >= 1e9 ? (b / 1e9).toFixed(b >= 1e10 ? 0 : 1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(0) + ' MB' : Math.round(b / 1e3) + ' KB');
  const MS = (ms) => (ms >= 10000 ? '>10 s' : ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms) + ' ms');

  /* ---------- traffic anchors (DESIGN.md) ---------- */
  const A = [
    { dau: 50, up: 0.1, dl: 1, meta: 5, files: 1e4, B: 15e9 },
    { dau: 3e3, up: 3, dl: 30, meta: 150, files: 1e6, B: 1.5e12 },
    { dau: 2e5, up: 150, dl: 1500, meta: 8e3, files: 1e8, B: 150e12 },
    { dau: 5e6, up: 3e3, dl: 3e4, meta: 1.5e5, files: 5e9, B: 5e15 },
    { dau: 5e7, up: 3e4, dl: 3e5, meta: 1.5e6, files: 8e10, B: 80e15 },
    { dau: 2.5e8, up: 1.5e5, dl: 1.5e6, meta: 8e6, files: 5e11, B: 1e18 },
  ];
  const KEYS = ['up', 'dl', 'meta', 'files', 'B'];
  function load(dau) {
    const r = {};
    let lo = A[0], hi = null;
    if (dau <= A[0].dau) { KEYS.forEach((k) => (r[k] = A[0][k] * (dau / A[0].dau))); return r; }
    if (dau >= A[5].dau) { KEYS.forEach((k) => (r[k] = A[5][k] * (dau / A[5].dau))); return r; }
    for (let i = 0; i < 5; i++) if (dau >= A[i].dau && dau < A[i + 1].dau) { lo = A[i]; hi = A[i + 1]; }
    const t = Math.log(dau / lo.dau) / Math.log(hi.dau / lo.dau);
    KEYS.forEach((k) => (r[k] = Math.exp(Math.log(lo[k]) + t * (Math.log(hi[k]) - Math.log(lo[k])))));
    return r;
  }
  const stageOf = (dau) => { let b = 0, bd = 1e9; A.forEach((a, i) => { const d = Math.abs(Math.log(dau / a.dau)); if (d < bd) { bd = d; b = i; } }); return b; };

  /* ---------- capacity model ---------- */
  const K = { apiNode: 1500, pg: 4000, rowsNode: 300e6, boxNet: 150e6, boxTB: 8e12, objOps: 20e3, casOps: 400e3, egress: 60e9, gwSock: 250e3 };
  const MONTH = 0.35 * 2.6e6; // avg/peak x seconds per month
  const q = (r) => (r >= 1 ? 40 : 1 / (1 - Math.min(r, 0.95)));
  const nines = (p) => Math.min(13, -Math.log10(Math.max(p, 1e-13)));

  function lossProb(n, m, afr, hours) {
    const pw = (afr * hours) / 8760;
    let tail = 0;
    for (let j = m + 1; j <= n; j++) {
      let comb = 1;
      for (let i = 0; i < j; i++) comb = (comb * (n - i)) / (i + 1);
      tail += comb * Math.pow(pw, j) * Math.pow(1 - pw, n - j);
    }
    return tail * (8760 / hours);
  }

  function model(s, dau) {
    const L = load(dau);
    const E = { obj: !!s.obj, chunk: !!(s.obj && s.chunk), cdn: !!(s.obj && s.cdn), api: !!s.api, sync: !!s.sync, shard: !!s.shard };
    E.cas = !!(E.chunk && s.cas); E.ec = !!(E.cas && s.ec); E.mr = !!(s.obj && s.shard && s.mr);
    const warn = [];
    if (s.chunk && !s.obj) warn.push('Chunked uploads need an object store (multipart / signed URLs) — ignored.');
    if (s.cdn && !s.obj) warn.push('CDN needs an object store origin — ignored.');
    if (s.cas && !E.chunk) warn.push('Content addressing needs chunked uploads on an object store — ignored.');
    if (s.ec && !E.cas) warn.push('Erasure-coded tiering is applied to content-addressed chunks — ignored.');
    if (s.mr && !(s.obj && s.shard)) warn.push('Multi-region needs sharded/Spanner metadata and an object store — ignored.');
    if (s.api && !s.obj) warn.push('Stateless API nodes cannot share one VM\'s local disk — only 1 box can hold bytes.');
    const hit = E.cdn ? 0.8 : 0;
    const upB = L.up * 1.5e6, dlB = 3 * upB;
    const sockets = dau * 0.4, polls = E.sync ? 0 : dau / 30;
    const stored = L.B * (E.cas ? 0.7 * 1.15 : 1.5);
    const apiN = E.api ? Math.max(1, Math.round(Math.pow(10, s.apiV / 100))) : 1;
    const apiReq = L.meta + L.up * (E.chunk ? 2.5 : 1) + L.dl * (E.cdn ? 0.2 : 1) + polls + (E.api ? 0 : L.up * 10);
    const comps = {};
    comps.api = { rho: apiReq / (apiN * K.apiNode), note: N(apiReq) + ' req/s · ' + apiN + ' node' + (apiN > 1 ? 's' : '') };
    if (!E.obj) {
      comps.box = { rho: (upB + dlB) / K.boxNet, note: BY(upB + dlB) + '/s through one NIC/disk' };
      comps.disk = { rho: stored / K.boxTB, note: BY(stored) + ' on an 8 TB disk' };
    }
    const shards = E.shard ? Math.pow(2, s.shK) : 1, skew = shards > 1 ? (E.mr ? 1.5 : 2.5) : 1;
    const writes = L.up * 3 + L.meta * 0.15, reads = (L.meta * 0.85 + polls * 0.3) * (E.api ? 0.3 : 1), rep = s.rep;
    const pU = ((writes + (rep > 0 ? 0 : reads)) / shards) * skew, rows = L.files / shards;
    const cpu = pU / K.pg, rw = rows / K.rowsNode;
    comps.metaW = { rho: Math.max(cpu, rw), note: (shards > 1 ? shards + ' shards · ' : '1 primary · ') + (rw > cpu ? 'rows ' + N(rows) + '/shard' : N(writes + (rep > 0 ? 0 : reads)) + ' ops/s') };
    if (rep > 0) comps.metaR = { rho: ((reads / shards) * skew) / (rep * K.pg), note: rep + ' replica(s)/shard' };
    let blobOps = 0;
    if (E.obj) {
      blobOps = L.up * (E.chunk ? 1.6 : 1) * (E.cas ? 1.4 : 1) + L.dl * (1 - hit) * (E.cas ? 1.6 : 1);
      comps.blob = { rho: blobOps / ((E.cas ? K.casOps : K.objOps) * (E.mr ? 3 : 1)), note: N(blobOps) + ' GET/PUT per s' };
      comps.egress = { rho: (dlB * (1 - hit)) / (K.egress * (E.mr ? 3 : 1)), note: BY(dlB * (1 - hit)) + '/s origin egress' };
    }
    const gwN = E.sync ? Math.max(2, Math.ceil(sockets / (0.6 * K.gwSock))) : 0;
    const gwNote = N(sockets) + ' sockets · ' + gwN + ' gateways (auto)';
    const cidxN = E.cas ? Math.max(3, Math.ceil((L.up * 3.2) / 6000)) : 0;

    // latency
    const qA = q(comps.api.rho), qM = q(comps.metaW.rho), qB = E.obj ? q(comps.blob.rho) : q(comps.box.rho), qE = E.obj ? q(comps.egress.rho) : q(comps.box.rho);
    const ack = 30 + (E.mr ? 5 : 120) + 36 * qM + 16 * qA + (E.obj ? 25 : 20 * qB) + (E.cas ? 40 * qB : 0);
    const bigAttempt = E.chunk ? 4.2 * (E.cas ? 0.75 : 1) * 1.3 * (1 + 0.5 * (qB - 1)) : 20 * qA * (E.obj ? qB : qB);
    const big = E.chunk ? bigAttempt : bigAttempt * 3.3;
    const cold = E.ec ? 300 : E.obj ? 150 : 40;
    const dl99 = (E.mr ? 40 : 150) + 10 * qA + 40 * qE + cold;
    const dl50 = E.cdn ? 0.8 * 35 + 0.2 * (60 + 15 * qA + 60 * qE) : 60 + 15 * qA + 60 * qE + (E.obj ? 40 : 5);
    const syncP50 = E.sync ? 1.2 + 0.5 * qM : 15 + qA, syncP99 = E.sync ? 5 + qM : 32 + 2 * qA;
    const err = Math.max(0, ...Object.values(comps).map((x) => (x.rho >= 1 ? 1 - 1 / x.rho : 0)));
    let bn = null;
    Object.keys(comps).forEach((k) => { if (!bn || comps[k].rho > comps[bn].rho) bn = k; });

    // durability (per object per year) — model, not a promise
    let p;
    if (!E.obj) p = 0.02;
    else if (!E.ec) p = 1e-11;
    else p = Math.max(lossProb(14, 4, 0.02, 24) * 0.4 + lossProb(3, 2, 0.02, 24) * 0.1 + lossProb(18, 4, 0.02, 24) * 0.5, E.mr ? 1e-13 : 3e-11);
    if (E.mr && E.obj) p = Math.min(p, 1e-13);
    const lost = L.files * p;

    // cost
    const GB = (dlB * MONTH) / 1e9;
    const pricePerTB = !E.obj ? 80 : E.ec ? 8.6 : 20;
    const storage = (stored / 1e12) * pricePerTB * (E.mr ? 2 : 1);
    const pgUnit = E.shard || E.api ? 1500 : E.obj ? 200 : 0;
    const shardCost = E.shard ? 800 : pgUnit;
    const db = shards * (shardCost + rep * (E.shard ? 500 : 1000));
    const app = E.api ? apiN * 350 + 300 + L.meta * 0.02 + L.up * MONTH * 1e-5 : 120;
    const idx = cidxN * 600, sy = gwN * 500;
    const req = E.obj && !E.ec ? blobOps * MONTH * 1e-6 : 0;
    const eg = (GB * hit * 0.02 + GB * (1 - hit) * (E.cdn ? 0.01 : 0.08)) * (E.mr ? 0.5 : 1);
    const geo = E.mr ? (upB * MONTH * 0.02) / 1e9 : 0;
    const compute = (app + db + idx + sy) * (E.mr ? 1.6 : 1);
    const cost = storage + compute + req + eg + geo;
    return {
      L, E, comps, gwNote, warn, bn, err, ack, big, dl50, dl99, syncP50, syncP99, p, nines: nines(p), lost, stored,
      cost, costParts: { storage, compute, req, eg: eg + geo }, nodes: { apiN, shards, gwN, cidxN, rep },
      pricePerPB: (storage / (stored / 1e15)) || 0, upB, dlB, sockets, survivesRegion: E.mr,
    };
  }

  const PRESETS = [
    {}, { obj: 1, chunk: 1 },
    { obj: 1, chunk: 1, cdn: 1, api: 1, sync: 1, rep: 1 },
    { obj: 1, chunk: 1, cdn: 1, api: 1, sync: 1, rep: 1, shard: 1, cas: 1 },
    { obj: 1, chunk: 1, cdn: 1, api: 1, sync: 1, rep: 1, shard: 1, cas: 1, ec: 1 },
    { obj: 1, chunk: 1, cdn: 1, api: 1, sync: 1, rep: 1, shard: 1, cas: 1, ec: 1, mr: 1 },
  ];
  const blank = () => ({ obj: 0, chunk: 0, cdn: 0, api: 0, sync: 0, shard: 0, cas: 0, ec: 0, mr: 0, apiV: 0, shK: 0, rep: 0 });
  function autosize(s0, dau, minRep) {
    const t = Object.assign({}, s0);
    if (t.api) for (let v = 0; v <= 400; v += 2) { t.apiV = v; if (model(t, dau).comps.api.rho <= 0.6) break; }
    const mr = minRep == null ? 0 : minRep;
    if (t.shard) {
      let done = false;
      for (let k = 0; k <= 14 && !done; k++) for (let r = mr; r <= 8; r++) {
        t.shK = k; t.rep = r;
        const m = model(t, dau);
        if (m.comps.metaW.rho <= 0.6 && (!m.comps.metaR || m.comps.metaR.rho <= 0.6)) { done = true; break; }
      }
    } else {
      for (let r = mr; r <= 8; r++) {
        t.rep = r; const m = model(t, dau);
        if (m.comps.metaW.rho <= 0.6 && (!m.comps.metaR || m.comps.metaR.rho <= 0.6)) break;
      }
    }
    return t;
  }
  const presetState = (i) => autosize(Object.assign(blank(), PRESETS[i]), A[i].dau, PRESETS[i].rep || 0);
  const PRE = A.map((a, i) => model(presetState(i), a.dau));
  const COMP_LABEL = { api: 'API / app tier', box: 'Single box NIC + disk I/O', disk: 'Local disk space', metaW: 'Metadata primary', metaR: 'Metadata replicas', blob: 'Blob / chunk store ops', egress: 'Origin egress' };

  /* ---------- static visual helpers ---------- */
  function tiers(rows) {
    return `<div class="sj-tiers">${rows.map((r) => `<div class="sj-tier">${r.map((b) => `<span class="sj-bx${b[1] ? ' new' : ''}">${b[0]}</span>`).join('')}</div>`).join('<div class="sj-arrow">▼</div>')}</div>
      <div class="small dim">Green boxes are new at this stage.</div>`;
  }
  function dbPanel(rows, code) {
    return `<div class="sj-db"><div class="sj-db-h">🗄️ Database &amp; storage at this stage</div>
      <ul>${rows.map((r) => `<li>${r}</li>`).join('')}</ul>${code ? c.code(code, { lang: 'sql' }) : ''}
      <div class="small">Full ERDs, DDL, sizes, sharding keys and online migrations → <a href="#/database-at-every-stage">Database at every stage</a>.</div></div>`;
  }
  function stage(x) {
    return `<h2>${x.h}</h2>
      ${c.stats(x.stats)}
      <p class="small"><b>Derive:</b> ${x.derive}</p>
      ${tiers(x.tiers)}
      ${c.callout('danger', '💥 What breaks — ' + x.metric, x.breaks)}
      ${c.callout('tip', '🔧 Smallest fix', x.fix)}
      ${c.proscons(x.pros, x.cons)}
      <p><b>💰 Cost ballpark:</b> ${x.cost}</p>
      ${dbPanel(x.db, x.sql)}`;
  }
  const money = (i) => $$(PRE[i].cost) + '/month';

  const CSS = `<style>
.m-scaling-journey .sj-tiers{display:flex;flex-direction:column;align-items:center;gap:2px;margin:10px 0;padding:10px;background:var(--bg2);border:1px solid var(--border);border-radius:10px}
.m-scaling-journey .sj-tier{display:flex;flex-wrap:wrap;gap:8px;justify-content:center}
.m-scaling-journey .sj-arrow{color:var(--muted);font-size:.7em;line-height:1}
.m-scaling-journey .sj-bx{padding:5px 10px;border:1px solid var(--border);border-radius:8px;background:var(--panel2);font-size:.82em}
.m-scaling-journey .sj-bx.new{border-color:#16a34a;background:#052e16;color:#bbf7d0}
.m-scaling-journey .sj-db{margin:12px 0;padding:10px 14px;border:1px solid #7c3aed;border-radius:10px;background:linear-gradient(180deg,#1e1038,var(--panel))}
.m-scaling-journey .sj-db-h{font-weight:800;color:#c4b5fd;margin-bottom:4px}
.m-scaling-journey .sj-db ul{margin:4px 0 6px 18px;padding:0}
.m-scaling-journey .sj-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:6px 14px;margin:8px 0;padding:10px;background:var(--bg2);border:1px solid var(--border);border-radius:8px;font-size:.88em}
.m-scaling-journey .sj-grid label{display:flex;gap:6px;align-items:center}
.m-scaling-journey .sj-arch{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:10px 0}
.m-scaling-journey .sj-box{padding:7px 9px;border:1px solid var(--border);border-radius:8px;background:var(--panel2);font-size:.8em;min-height:62px}
.m-scaling-journey .sj-box.off{opacity:.35;border-style:dashed}
.m-scaling-journey .sj-box b{display:block;font-size:1.02em}
.m-scaling-journey .sj-box .nt{color:var(--muted);font-size:.9em;min-height:2.2em}
.m-scaling-journey .sj-box .meter{margin-top:3px}
.m-scaling-journey .sj-box.bn{border-color:#ef4444;box-shadow:0 0 0 1px #ef4444}
.m-scaling-journey .sj-chal{margin:12px 0;padding:10px 14px;border:1px dashed #f59e0b;border-radius:10px;background:#1c1405}
.m-scaling-journey .sj-chal ul{margin:6px 0 0 18px;padding:0;font-size:.88em}
.m-scaling-journey .stat-value{font-size:1.1em}
.m-scaling-journey .sj-warn{font-size:.82em;color:#fbbf24;min-height:1.2em}
.m-scaling-journey table.sj-t{width:100%;border-collapse:collapse;font-size:.85em}
.m-scaling-journey table.sj-t th,.m-scaling-journey table.sj-t td{border-bottom:1px solid var(--border);padding:4px 6px;text-align:left}
.m-scaling-journey table.sj-t tr.best td{background:#052e16}
.m-scaling-journey .sj-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px;margin:8px 0}
.m-scaling-journey .sj-card{padding:8px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg2);font-size:.88em}
@media(max-width:900px){.m-scaling-journey .sj-arch{grid-template-columns:repeat(2,1fr)}}
</style>`;

  const S = {};
  S.intro = () => `
    <h2>How to read this page</h2>
    <p>One question per stage, always in the same order. Say them aloud in an interview and "scale it up" becomes routine.</p>
    ${c.steps([
      { title: 'Traffic', html: 'Derive uploads/s, downloads/s, metadata ops/s, files and bytes from DAU.' },
      { title: 'What breaks + the metric that proves it', html: 'A resource that saturates (CPU %, disk %, ops/s, p99) — never "it feels slow".' },
      { title: 'Smallest fix', html: 'The cheapest change that moves the metric. Do not skip stages.' },
      { title: 'Trade-off / new failure mode', html: 'Every fix buys a new way to fail. Name it.' },
      { title: 'Cost ballpark', html: '$/month, and $/PB for storage: replication vs erasure coding.' },
      { title: '🗄️ Database &amp; storage now', html: 'Exactly what is in Postgres, Redis, the chunk index and the blob store at this stage.' },
    ])}
    ${c.stats(A.map((a, i) => ({ label: 'S' + i + ' · ' + N(a.dau) + ' DAU', value: N(a.up) + ' up/s', tone: i < 2 ? 'good' : i < 4 ? 'warn' : 'bad' })))}
    <p class="small">Neighbours: <a href="#/requirements-estimation">requirements</a> · <a href="#/high-level-architecture">architecture</a> · <a href="#/hld-whiteboard">whiteboard</a> · deep dives: <a href="#/database-at-every-stage">database</a>, <a href="#/chunking-dedup-blobstore">chunking &amp; dedup</a>, <a href="#/sync-engine">sync</a>, <a href="#/multi-region-durability">multi-region &amp; durability</a>.</p>`;

  S.traffic = () => `
    <h2>The traffic model (derive it out loud)</h2>
    <p>Everything hangs off <b>DAU</b>. A sync-enabled Drive user touches ~20 files a day (edits, photos, downloads folders), peak-to-average is ~3.3, and the average user stores ~6 GB.</p>
    ${c.table(['Quantity', 'Formula', 'Example (S3: 5 M DAU)'], [
      ['Uploads/s (peak)', 'DAU × 20 uploads/day × 3.3 ÷ 86 400', '5 M × 66 ÷ 86 400 ≈ <b>3.8 K</b> (table: 3 K)'],
      ['Downloads/s', '≈ 10 × uploads (read:write 10:1 by requests)', '≈ <b>30 K</b>'],
      ['Metadata ops/s', '≈ 50 × uploads (listing, stat, change polls)', '≈ <b>150 K</b>'],
      ['Upload bytes/s', 'uploads/s × 1.5 MB (mean; median 200 KB, p99 200 MB)', '3 K × 1.5 MB ≈ <b>4.5 GB/s</b>'],
      ['Download bytes/s', '3 × upload bytes (read:write 3:1 by bytes)', '≈ <b>13.5 GB/s</b> → CDN absorbs ~80 %'],
      ['Logical bytes', 'files × 1.5 MB (then dedup / versions)', '5 B × 1.5 MB ≈ 7.5 PB; table says <b>5 PB</b> logical → ≈ 4 PB stored after 30 % dedup + 15 % version overhead'],
      ['Concurrent sockets', 'DAU × 0.4 (2 devices, ~20 % online)', '2 M → 8 gateways @ 250 K'],
    ])}
    ${c.code(`def derive(dau, uploads_per_day=20, peak=3.3):
    up = dau * uploads_per_day * peak / 86400          # uploads/s at peak
    return dict(up=up, dl=10*up, meta=50*up,
                up_bw=up*1.5e6, dl_bw=3*up*1.5e6,       # bytes/s
                sockets=dau*0.4)
print(derive(5e6))   # up ~3.8K/s, dl 38K/s, meta 190K/s, 5.7 GB/s up, 17 GB/s down`, { lang: 'python', title: 'derive.py — back-of-envelope in 6 lines' })}
    ${c.callout('key', 'Two numbers drive every decision', '<b>Bytes</b> decide storage (replication vs EC, tiering, dedup) and egress (CDN). <b>Metadata ops</b> decide the database (sharding, replicas, cache). They scale ~independently — a Drive is two systems glued by a manifest.')}`;

  S.dialogue = () => `
    <h2>The interview: "Take Google Drive from one user to a billion"</h2>
    ${c.dialogue([
      { who: 'i', text: 'Design Google Drive. Start with a hundred users and take me to a billion. Tell me what breaks at each step.' },
      { who: 'bad', text: 'I\'d use microservices, Kafka, Spanner, erasure coding and a global CDN, with S3 for storage…' },
      { who: 'note', text: 'Final design in minute one, no numbers, nothing tied to a failure. The interviewer cannot tell if you know <i>why</i> any box exists.' },
      { who: 'c', text: 'Let me start with one VM. Fifty daily users is ~0.1 uploads/s. Postgres has <code>files(owner_id, parent_id, name, disk_path)</code>; bytes sit on local disk. CPU is under 2 %. What breaks is not capacity: a single disk has a 1–2 % annual failure rate, so durability is ~1.7 nines, and a 2 GB upload that drops at 97 % restarts from zero.' },
      { who: 'i', text: 'So what do you change first?' },
      { who: 'c', text: 'Bytes leave the box: an object store for blobs, Postgres only for metadata, and <b>chunked resumable uploads</b> — 4 MiB chunks, idempotent <code>PUT</code> with <code>Content-Range</code>, and the commit is one metadata transaction. Signed URLs mean the API never touches bytes. That fixes durability (11 nines managed) and big-file retries. New failure mode: orphaned multipart parts — a lifecycle rule aborts them after 7 days.' },
      { who: 'good', text: 'Name → number → saturating resource → minimal fix → the failure mode the fix introduces. Repeat that rhythm and you control the interview.' },
      { who: 'i', text: 'Now you have 200 K DAU: 150 uploads/s, 1.5 K downloads/s, 8 K metadata ops/s.' },
      { who: 'c', text: 'The single app box hits ~1200 % — it does thumbnails inline and polls <code>/changes</code>. Stateless API tier behind an L7 LB, CDN in front of downloads (80 % hit), Redis for hot metadata and upload sessions, replicas for listings, and <b>async workers</b> (Kafka) for thumbnails/scan/index. A long-poll notification service replaces 30-second polling: sync p50 goes 15 s → ~2 s.' },
      { who: 'i', text: 'And at 5 M DAU, 100 M files per primary is already past what Postgres likes…' },
      { who: 'c', text: 'Right — that is where metadata gets <b>sharded</b>: 64 shards by <code>owner_id</code>, a <code>file_dir</code> for shared-item lookup, and <code>shares_by_principal</code> sharded by principal so "Shared with me" is one shard. Simultaneously storage: 5 PB × 3× copies hurts, so I make blobs <b>content-addressed</b> — <code>chunk_id = sha256</code>, refcounted — and dedup saves ~30 %. Hot-shard skew (a 5 M-item shared drive) and GC races are the new problems.' },
      { who: 'i', text: 'Why not erasure-code immediately?' },
      { who: 'c', text: 'Because it costs latency and repair bandwidth: RS(10,4) needs 10 reads to rebuild one shard. 90 % of bytes are cold but 70 % of reads hit the hottest 30 days. So tier: hot SSD/3×, warm RS(10,4), cold RS(14,4). Blended raw ≈ 1.5× instead of 3× — at 80 PB that is ~$0.7 M/month saved in my model. The sync fleet comes at the same time: 20 M sockets live on edge gateways, not API nodes.' },
      { who: 'i', text: 'Last step: a billion users, a region goes down.' },
      { who: 'c', text: 'Home region per user/shared drive, Spanner for globally consistent metadata and ACL tuples, EC across ≥ 3 zones plus a geo-replica in a paired region (RPO of minutes), cells to bound the blast radius, and data-residency policy per org. 11 nines needs geo-redundancy — one region, however well coded, is a correlated-failure domain.' },
      { who: 'note', text: 'Strong answers refuse to add a box that no metric asks for — and know the next metric to watch.' },
    ])}`;

  const ST = [
    {
      h: 'S0 — One server, local disk',
      stats: [{ label: 'DAU', value: '50' }, { label: 'Uploads/s', value: '0.1' }, { label: 'Metadata ops/s', value: '5' }, { label: 'Logical', value: '15 GB' }],
      derive: '50 DAU × 20 × 3.3 ÷ 86 400 ≈ 0.04 → "0.1/s". 10 K files × 1.5 MB = 15 GB. Everything fits in RAM + one disk.',
      tiers: [[['Browser'], ['Desktop app']], [['Web app (1 VM)', 1], ['Postgres', 1], ['Local disk /data/uploads', 1]]],
      metric: 'durability ≈ 1.7 nines, 2 GB upload restarts at 0 %',
      breaks: 'CPU and disk are idle (&lt; 2 %), yet <b>one disk = 1–2 % annual loss</b> and a single VM is a SPOF. A <code>PUT</code> of a 2 GB file through the app dies at 97 % on a flaky Wi-Fi and restarts from byte zero (p99 big-file time ≈ ' + MS(PRE[0].big * 1000) + '). No sync: clients re-list everything.',
      fix: 'Do nothing clever yet — but plan the exit: bytes behind an interface (<code>blob.put/get</code>), uploads via an <code>upload_id</code> from day one, nightly <code>pg_dump</code> + disk snapshot.',
      pros: ['One VM ≈ $120/month', 'ACID: file row + bytes written in one place', 'Trivial to debug'],
      cons: ['No redundancy, no HA', 'Whole-file uploads, no resume', 'Cannot scale reads: bytes served by the app'],
      cost: `${money(0)} (one VM + EBS-class disk at ~$80/TB-month). Storage $/PB is meaningless here: 15 GB.`,
      db: ['Postgres: <code>users</code>, <code>files</code> (folders are rows with <code>is_folder</code>)', 'Bytes: <code>disk_path = /data/uploads/ab/cd/&lt;uuid&gt;</code> on the VM disk', 'Index <code>(owner_id, parent_id, name)</code> makes listing one range scan'],
      sql: `CREATE TABLE files (id BIGSERIAL PRIMARY KEY, owner_id BIGINT NOT NULL, parent_id BIGINT REFERENCES files(id),
  name TEXT NOT NULL, is_folder BOOLEAN NOT NULL DEFAULT false, size_bytes BIGINT, mime TEXT,
  disk_path TEXT, created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
CREATE INDEX files_parent ON files (owner_id, parent_id, name);`,
    },
    {
      h: 'S1 — Object store + chunked resumable uploads',
      stats: [{ label: 'DAU', value: '3 K' }, { label: 'Uploads/s', value: '3' }, { label: 'Metadata ops/s', value: '150' }, { label: 'Logical', value: '1.5 TB' }],
      derive: '3 K × 66 ÷ 86 400 ≈ 2.3 → "3/s". 1 M files × 1.5 MB = 1.5 TB (×1.5 stored with whole-file versions). Downloads 30/s ≈ 45 MB/s.',
      tiers: [[['Clients (browser / desktop)']], [['API + Postgres (1–2 boxes)'], ['Polling GET /changes?cursor']], [['Object store (S3/GCS)', 1], ['Signed URLs', 1], ['Chunked upload sessions', 1]]],
      metric: 'big-file p99 upload 66 s → ' + (PRE[1].big).toFixed(1) + ' s; durability 1.7 → 11 nines',
      breaks: 'S0 broke on <i>reliability</i>, not load. At the S2 load (150 uploads/s) the single app box reaches <b>' + Math.round(model(presetState(1), A[2].dau).comps.api.rho * 100) + ' %</b>: it proxies bytes, makes thumbnails inline and answers 6 K <code>/changes</code> polls per second. Postgres listings of big folders get slow (p99 &gt; 300 ms) as rows pass ~10 M.',
      fix: 'Object store for bytes, Postgres for metadata. <b>Chunked resumable uploads</b>: <code>POST /uploads</code> → <code>upload_id</code>, <code>PUT chunk</code> with <code>Content-Range</code> (idempotent by offset), <code>POST /commit</code> = one transaction (insert <code>file_versions</code>, bump <code>head_version</code>, append <code>changes</code>, add <code>used_bytes</code>). Signed URLs move bytes direct to storage.',
      pros: ['11-nines durability for free', 'Resume costs one chunk, not the file', 'API is a thin metadata service'],
      cons: ['Orphan multipart parts (lifecycle rule)', 'Commit is the only consistency point — must be idempotent', 'Duplicate bytes across users still stored'],
      cost: `${money(1)}: ~$20/TB-month managed object store (redundancy included) → 1.5 TB × 1.5 ≈ $45, plus requests and egress. Compute is still one or two boxes.`,
      db: ['Postgres: <code>files</code> (UUID, <code>head_version</code>, partial-unique name per folder), <code>file_versions</code> (<code>object_key</code> = whole object), <code>upload_sessions</code> (bitmap of received chunks), <code>file_acl</code>, <code>changes</code>', 'Blob store: <code>s3://drive-blobs/{file_id}/{version}</code> — whole objects, no chunk store yet', 'Sync = polling <code>GET /changes?cursor=</code> over the per-owner <code>changes(owner_id, change_id)</code> log'],
      sql: `-- commit upload: one transaction is the commit point
BEGIN;
INSERT INTO file_versions (file_id, version, size_bytes, sha256, object_key, created_by)
  VALUES ($1, $2, $3, $4, 's3://drive-blobs/' || $1 || '/' || $2, $5);
UPDATE files SET head_version = $2, size_bytes = $3, updated_at = now() WHERE id = $1 AND head_version = $2 - 1;
INSERT INTO changes (owner_id, file_id, kind) VALUES ($5, $1, 'update');
UPDATE users SET used_bytes = used_bytes + $3 WHERE id = $5;
COMMIT;`,
    },
    {
      h: 'S2 — Stateless API tier, CDN, replicas, async workers',
      stats: [{ label: 'DAU', value: '200 K' }, { label: 'Uploads/s', value: '150' }, { label: 'Downloads/s', value: '1.5 K' }, { label: 'Metadata ops/s', value: '8 K' }, { label: 'Logical', value: '150 TB' }],
      derive: '200 K × 66 ÷ 86 400 ≈ 150 uploads/s × 1.5 MB = 225 MB/s in, 675 MB/s out. 100 M files. 8 K metadata ops/s: 85 % reads.',
      tiers: [[['Clients']], [['CDN (80 % hit)', 1], ['Notification service', 1]], [['L7 LB', 1], ['Stateless API ×N', 1]], [['Redis: hot meta, upload sessions', 1], ['Workers: thumb / scan / index', 1], ['Kafka', 1]], [['Postgres primary'], ['Read replicas', 1]], [['Object store']]],
      metric: 'API CPU 1200 %, Postgres primary 260 %, sync p50 15 s',
      breaks: 'Replaying the S1 box at this load: API <b>' + Math.round(model(presetState(1), A[2].dau).comps.api.rho * 100) + ' %</b>, primary <b>' + Math.round(model(presetState(1), A[2].dau).comps.metaW.rho * 100) + ' %</b> (listings + writes), and 30-second polling means a change takes ~15 s to appear on the other device. Thumbnails and virus scans inline add seconds to the upload ack.',
      fix: 'N stateless API nodes, <b>CDN</b> in front of downloads, <b>Redis</b> (<code>meta:{file_id}</code>, <code>upl:{upload_id}</code>, <code>rl:{user}</code>), <b>replicas</b> for listings (read-your-writes via a <code>min_change_id</code> token), <b>async workers</b> via an outbox → Kafka, and long-poll/WebSocket notifications (sync p50 ≈ ' + PRE[2].syncP50.toFixed(1) + ' s).',
      pros: ['Horizontal API; thumbnails off the ack path', 'CDN origin egress −80 %', 'Replica lag budget 2 s is invisible to users'],
      cons: ['Cache invalidation and stale reads', 'Outbox/Kafka lag (previews appear late)', 'Single Postgres primary: writes and 100 M rows are the next wall'],
      cost: `${money(2)}: ${model(presetState(2), A[2].dau).nodes.apiN} API nodes, 1 primary + HA + replica, CDN. Storage 150 TB × 1.5 × $20 = $${Math.round(150 * 1.5 * 20 / 1000)}K/month → <b>$20K per PB-month</b> managed.`,
      db: ['Postgres adds <code>files.thumb_state</code>, <code>files.scan_state</code>, <code>previews</code>, <code>activity</code>, an <code>outbox</code> table', 'Redis: <code>upl:{upload_id}</code> (chunk set, TTL 24 h), <code>meta:{file_id}</code> (TTL 5 min), <code>rl:{user}</code>', 'Kafka topics: <code>file-changes</code> (key file_id), <code>scan-requests</code>, <code>preview-requests</code>, <code>index-requests</code>, <code>notifications</code>', 'Replicas serve listings; lag budget 2 s'],
      sql: `-- outbox written in the same txn as the commit; a relay publishes to Kafka
INSERT INTO outbox (topic, key, payload) VALUES ('file-changes', $1, jsonb_build_object('file_id',$1,'version',$2));
-- listing on a replica, honouring read-your-writes
SELECT id, name, size_bytes FROM files WHERE owner_id=$1 AND parent_id=$2 AND trashed_at IS NULL ORDER BY name LIMIT 200;`,
    },
    {
      h: 'S3 — Sharded metadata + content-addressed chunk store',
      stats: [{ label: 'DAU', value: '5 M' }, { label: 'Uploads/s', value: '3 K' }, { label: 'Downloads/s', value: '30 K' }, { label: 'Metadata ops/s', value: '150 K' }, { label: 'Files', value: '5 B' }, { label: 'Logical', value: '5 PB' }],
      derive: '5 M × 66 ÷ 86 400 ≈ 3.8 K uploads/s; 5 B files ÷ 64 shards = 78 M rows/shard (under the ~300 M comfort limit). 5 PB × 3 copies = 15 PB raw — the bill that forces dedup.',
      tiers: [[['Clients + CDN']], [['API ×N'], ['Zanzibar authz', 1], ['Change feed (Kafka + per-user log)', 1]], [['Sharded SQL ×64 (owner_id)', 1], ['file_dir, shares_by_principal', 1]], [['Chunk index (Bigtable/Cassandra)', 1], ['Chunk store: key = sha256', 1]]],
      metric: 'metadata primary 1667 %, rows/primary 5 B',
      breaks: 'S2 replayed at this load: primary <b>' + Math.round(model(presetState(2), A[3].dau).comps.metaW.rho * 100) + ' %</b> and 5 B rows on one node (vacuum, backups, replica rebuild all take days). And bytes: duplicate files across users and versions waste ~30 % of 5 PB; object-per-version keeps whole copies on every edit.',
      fix: '<b>Shard metadata</b> (Vitess/Citus, 64 shards by <code>owner_id</code>; <code>file_dir(file_id → shard)</code> for shared lookups; <code>shares_by_principal</code> sharded by principal). <b>Content-addressed chunks</b>: client sends hashes (<code>POST /chunks:missing</code>), only unknown chunks upload; manifest = ordered chunk ids; refcounts in the chunk index. Authz moves to Zanzibar tuples.',
      pros: ['Linear metadata scale; per-user locality', '~30 % storage saved by dedup, ~15 % version overhead', 'Upload of a known file = metadata only'],
      cons: ['Hot shards (one 5 M-item shared drive)', 'Cross-shard ops (move between owners) need sagas', 'GC with refcounts is dangerous — races with concurrent dedup', 'Dedup side-channel privacy risk'],
      cost: `${money(3)}: ${model(presetState(3), A[3].dau).nodes.shards} shards, ${model(presetState(3), A[3].dau).nodes.apiN} API nodes. Storage: 5 PB × 0.7 × 1.15 = ${BY(model(presetState(3), A[3].dau).stored)} → still <b>$20K/PB-month managed</b> (3× replicated underneath).`,
      db: ['<b>Sharded SQL ×64 (key <code>owner_id</code>)</b>: <code>files</code>, <code>file_versions(manifest_id)</code>, <code>manifests</code>, <code>manifest_chunks(manifest_id, idx, chunk_id)</code>, <code>upload_sessions</code>, <code>changes</code>', '<code>file_dir(file_id → owner_id, shard)</code>; <code>shares_by_principal(principal_id, file_id, role)</code>', '<b>Chunk index</b> (wide-column), row key <code>{chunk_id}</code> → <code>refcount, bytes, storage_class, location</code>; chunk objects at <code>gs://chunks/ab/cdef…</code>', 'Zanzibar tuples <code>(file:f1#viewer@user:42)</code>; Elasticsearch <code>files</code> with <code>acl_principals[]</code>'],
      sql: `-- dedup check: which of these chunks do we not have?
POST /chunks:missing   {"chunk_ids":["9f86d0…","60303a…"]}   -> {"missing":["60303a…"]}
-- manifest = file content
SELECT chunk_id FROM manifest_chunks WHERE manifest_id = $1 ORDER BY idx;`,
    },
    {
      h: 'S4 — Tiers, erasure coding, sync fleet',
      stats: [{ label: 'DAU', value: '50 M' }, { label: 'Uploads/s', value: '30 K' }, { label: 'Downloads/s', value: '300 K' }, { label: 'Metadata ops/s', value: '1.5 M' }, { label: 'Files', value: '80 B' }, { label: 'Logical', value: '80 PB' }],
      derive: '80 PB × 0.7 × 1.15 ≈ 64 PB unique. 3× = 193 PB raw vs tiered ≈ 1.5× = 96 PB. 50 M DAU × 0.4 = 20 M sockets ÷ 250 K = 80+ gateways. 80 B rows ÷ ~156 M = 512 shards.',
      tiers: [[['Edge gateways ×N (20 M sockets)', 1], ['CDN']], [['API ×N'], ['Metadata ×512 shards + replicas']], [['Chunk index + stripes', 1], ['Quota + abuse + malware pipeline', 1]], [['HOT: 3× SSD', 1], ['WARM: RS(10,4) HDD', 1], ['COLD: RS(14,4)', 1]], [['Scrubber · repair · rebalance · GC (mark-sweep + 7-day grace)', 1]]],
      metric: 'API 599 %, shards 417 %, storage bill $1.3 M → $0.55 M',
      breaks: 'S3 at this load: API <b>' + Math.round(model(presetState(3), A[4].dau).comps.api.rho * 100) + ' %</b>, shards <b>' + Math.round(model(presetState(3), A[4].dau).comps.metaW.rho * 100) + ' %</b>, and 20 M connections do not belong on API nodes (every deploy = reconnect storm). 3× replication of 64 PB at managed prices is ~' + $$(64000 * 20) + '/month.',
      fix: '<b>Tier</b>: hot (10 % of bytes, reads in 30 days) stays 3×; warm <b>RS(10,4)</b> (1.4×); cold RS(14,4) (1.29×). <b>Sync fleet</b>: gateways hold sockets, fan out batched <code>change_id</code> pings; the client pulls the delta. Background <b>scrubber</b>, <b>repair</b>, <b>rebalancer</b>; GC = mark-and-sweep with a 7-day grace (<code>gc_candidates</code>).',
      pros: ['Blended 1.5× instead of 3× raw → ~$8.6 vs $20 per stored TB-month', 'Sockets decoupled from compute', 'Repairs and scrubbing are first-class'],
      cons: ['EC repair reads 10–14 shards (network-heavy)', 'Cold reads: reconstruct latency (p99 +150 ms)', 'Own fleet = hardware ops team', 'Single-region geo-risk becomes the top risk'],
      cost: `${money(4)}: storage ${$$(PRE[4].costParts.storage)}/month for ${BY(PRE[4].stored)} → <b>$${Math.round(PRE[4].pricePerPB / 100) / 10}K per PB-month</b> (vs $20K managed, vs ~$26K if 3× replicated on own disks incl. ops).`,
      db: ['Chunk index gains <code>storage_class (hot|warm|cold)</code>, <code>ec_scheme (3x|rs10_4)</code>, <code>stripe_id</code>, <code>shard_locations[]</code>', '<code>stripes(stripe_id, scheme, shards[14], state)</code>; <code>gc_candidates(chunk_id, first_zero_ref_at)</code>; <code>quotas(principal, used, limit)</code>', '<code>sync_sessions</code> in a presence store (device → gateway, last_cursor)', 'Metadata: 512 shards, 1 replica each'],
      sql: `-- GC: only chunks that stayed at refcount 0 for 7 days are swept (mark-and-sweep re-verifies)
SELECT chunk_id FROM gc_candidates WHERE first_zero_ref_at < now() - interval '7 days' LIMIT 10000;`,
    },
    {
      h: 'S5 — Global: home regions, cells, Spanner, geo-replicated EC',
      stats: [{ label: 'DAU', value: '250 M' }, { label: 'Uploads/s', value: '150 K' }, { label: 'Downloads/s', value: '1.5 M' }, { label: 'Metadata ops/s', value: '8 M' }, { label: 'Files', value: '500 B+' }, { label: 'Logical', value: '1 EB+' }],
      derive: '150 K × 1.5 MB = 225 GB/s in, 675 GB/s out (135 GB/s past the CDN). 1 EB × 0.8 = 800 PB unique; geo-replica doubles raw. 500 B rows ÷ ~125 M = 4 K ranges.',
      tiers: [[['Global anycast edge + CDN', 1]], [['Cell A (home region 1)', 1], ['Cell B (region 2)', 1], ['Cell C…', 1]], [['Spanner: files · versions · manifests (interleaved) · ACL tuples', 1]], [['EC across ≥ 3 zones', 1], ['Geo-replica (paired region)', 1]]],
      metric: 'region loss = 100 % outage; 11 nines needs geo; cross-continent +150 ms',
      breaks: 'S4 replayed at this load: shards <b>' + Math.round(model(presetState(4), A[5].dau).comps.metaW.rho * 100) + ' %</b>, egress <b>' + Math.round(model(presetState(4), A[5].dau).comps.egress.rho * 100) + ' %</b> of one region. A single region is a capacity ceiling <i>and</i> a correlated-failure domain (durability falls to ~' + model(presetState(4), A[5].dau).nines.toFixed(1) + ' nines), and a Sydney user talks to Iowa (+150 ms p99).',
      fix: 'Every user and shared drive gets a <b>home region</b> (metadata leader); <b>Spanner</b> for globally consistent metadata + ACL tuples; blobs EC-striped across zones plus a <b>geo-replica</b> (RPO ≈ minutes); <b>cells</b> bound blast radius; residency policy per org; N−1 regional headroom.',
      pros: ['Survives a region: p ≈ 1e-13/yr', 'Local reads/writes (+5 ms vs +120 ms)', 'Cells: a bad deploy hits 1/N users'],
      cons: ['Raw storage ×2 (geo-replica)', 'Cross-region consistency (TrueTime commit wait ~7 ms)', 'Failover needs rehearsal; data-residency constraints'],
      cost: `${money(5)} in this toy model: storage ${$$(PRE[5].costParts.storage)} (<b>~$${Math.round(PRE[5].pricePerPB / 100) / 10}K/PB-month incl. geo copy</b>), compute ${$$(PRE[5].costParts.compute)}, egress/replication ${$$(PRE[5].costParts.eg)}. ≈ ${(PRE[5].cost / A[5].dau).toFixed(2)} $/DAU/month.`,
      db: ['<b>Spanner</b>: <code>files</code>, <code>file_versions</code>, <code>manifests</code> <code>INTERLEAVE IN PARENT files</code>; columns <code>home_region</code>, <code>cell_id</code>; relation tuples on Spanner', 'Chunk index per region + <code>replica_region</code> pointer; <code>stripes</code> EC across ≥ 3 zones', 'Org <b>data-residency policy</b> pins <code>home_region</code> and replica pair', 'Per-cell Redis, Kafka and gateways; global directory maps user → cell'],
      sql: `CREATE TABLE file_versions (
  file_id STRING(36) NOT NULL, version INT64 NOT NULL, manifest_id STRING(36), size_bytes INT64, home_region STRING(16)
) PRIMARY KEY (file_id, version), INTERLEAVE IN PARENT files ON DELETE CASCADE;`,
    },
  ];
  S.stages = () => ST.map(stage).join('\n');

  S.summary = () => `
    <h2>The whole journey on one page</h2>
    ${c.table(['Stage', 'Key change', 'Breaks next (metric)', 'Stored $/PB-mo', 'Toy cost/mo', 'Nines'],
      PRE.map((m, i) => [
        '<b>S' + i + '</b> · ' + N(A[i].dau) + ' DAU',
        ['Local disk + Postgres', 'Object store + chunked uploads', 'API tier + CDN + replicas + workers', 'Sharded SQL + CAS chunks + dedup', 'Tiering + EC + sync fleet', 'Home regions + Spanner + geo-EC'][i],
        ['disk loss, 2 GB restarts', 'API 1200 %, PG 260 %, sync 15 s', 'primary 1667 %, 5 B rows', 'API 599 %, 20 M sockets, 3× cost', 'region loss, +150 ms cross-continent', 'cost, residency, operations'][i],
        i === 0 ? '$80K (EBS)' : $$(m.pricePerPB),
        $$(m.cost), m.nines.toFixed(1),
      ]))}
    ${c.callout('key', 'The skeleton', 'S0→S1 fixes <b>durability</b>, S1→S2 fixes <b>API + sync latency</b>, S2→S3 fixes <b>metadata scale + storage waste</b>, S3→S4 fixes <b>cost + connections</b>, S4→S5 fixes <b>correlated failure + distance</b>.')}`;

  /* ---------- Lab 1 markup ---------- */
  const TOG = [
    ['obj', '① Object store (bytes off the VM)'], ['chunk', '① Chunked resumable uploads + signed URLs'], ['cdn', '② CDN for downloads'],
    ['api', '② Stateless API + Redis + async workers'], ['sync', '② Sync fleet (long-poll / WebSocket gateways)'],
    ['shard', '③ Sharded metadata (Vitess / Spanner-style)'], ['cas', '③ Content-addressed chunks + dedup'],
    ['ec', '④ Tiering + erasure coding (own fleet)'], ['mr', '⑤ Multi-region (home region + geo-replica)'],
  ];
  const BOXES = [
    ['clients', 'Clients'], ['cdn', 'CDN'], ['api', 'API / app'], ['sync', 'Sync gateways'],
    ['redis', 'Redis + workers'], ['metaW', 'Metadata primary'], ['metaR', 'Replicas'], ['cidx', 'Chunk index'],
    ['blob', 'Blob store'], ['egress', 'Origin egress'], ['box', 'VM NIC + disk I/O'], ['disk', 'Local disk space'],
  ];
  S.lab1 = () => `
    <h2>LIVE LAB — Capacity simulator: 1 user → 250 M DAU</h2>
    ${c.lab('Capacity simulator — toggle each fix and watch what saturates',
      'Drag traffic, switch fixes on/off, press a preset, or start the challenge. Boxes turn red above 85 % utilisation. Numbers are a model (constants below), not a benchmark.',
      `<div class="controls">
         <label>Traffic (DAU) <input type="range" id="sj-t" min="0" max="840" value="170" style="width:320px"> <b class="control-val mono" id="sj-tv" style="min-width:34ch"></b></label>
       </div>
       <div class="row small" id="sj-presets">Presets: ${[0, 1, 2, 3, 4, 5].map((i) => `<button class="btn btn-xs" data-preset="${i}">S${i}</button>`).join('')}
         <button class="btn btn-xs btn-ghost" data-preset="off">All fixes off</button>
         <button class="btn btn-xs btn-primary" id="sj-auto" title="size API nodes, shards, replicas to ~60 %">⚙ auto-size</button></div>
       <div class="sj-grid" id="sj-tg">
         ${TOG.map((t) => `<label><input type="checkbox" data-k="${t[0]}"> ${t[1]}</label>`).join('')}
         <label>API nodes <input type="range" id="sj-api" min="0" max="400" value="0" style="width:120px"> <b class="mono" id="sj-apiv">1</b></label>
         <label>Read replicas / shard <input type="range" id="sj-rep" min="0" max="8" value="0" style="width:120px"> <b class="mono" id="sj-repv">0</b></label>
         <label>Metadata shards <input type="range" id="sj-sh" min="0" max="14" value="0" style="width:120px"> <b class="mono" id="sj-shv">1</b></label>
       </div>
       <div class="sj-warn" id="sj-warn"></div>
       <div class="sj-arch" id="sj-arch">${BOXES.map((b) => `<div class="sj-box" data-b="${b[0]}"><b>${b[1]}</b><div class="nt"></div><div class="meter"><div style="width:0"></div></div></div>`).join('')}</div>
       ${c.stats([
         { label: 'Upload ack p99', value: '–', id: 'sj-ack' }, { label: '200 MB upload p99', value: '–', id: 'sj-big' },
         { label: 'Download TTFB p50 / p99', value: '–', id: 'sj-dl' }, { label: 'Sync latency p50', value: '–', id: 'sj-sync' },
         { label: 'Error rate', value: '–', id: 'sj-err' }, { label: 'Durability (per object-year)', value: '–', id: 'sj-dur' },
         { label: 'Files lost / year (expected)', value: '–', id: 'sj-lost' }, { label: 'Toy cost / month', value: '–', id: 'sj-cost' },
         { label: 'Stored $/PB-month', value: '–', id: 'sj-ppb' }, { label: 'Bottleneck', value: '–', id: 'sj-bn' },
         { label: 'Survives losing a region?', value: '–', id: 'sj-reg' },
       ])}
       <div class="sj-card" id="sj-dbnow"></div>
       <div class="sj-chal" id="sj-chal"><b>🎯 Challenge mode — keep the product green as traffic jumps stage by stage</b>
         <div class="small" id="sj-cbody">Start from the previous stage's architecture; traffic jumps to the next stage. Pass = every box ≤ 85 %, errors &lt; 0.1 %, ack ≤ 3 s, download p99 ≤ 600 ms, big upload ≤ 10 s, durability and sync targets, within 1.3× the reference cost.</div>
         <ul id="sj-clist"></ul>
         <div class="row" style="margin-top:8px"><button class="btn btn-primary btn-sm" id="sj-cstart">Start challenge</button>
           <button class="btn btn-sm" id="sj-chint" disabled>Hint</button><button class="btn btn-good btn-sm" id="sj-cnext" disabled>Next stage →</button>
           <button class="btn btn-ghost btn-sm" id="sj-cexit" disabled>Exit</button></div></div>`)}
    ${c.details('The capacity model — every constant, so you can argue with it', c.table(['Component', 'Capacity', 'Load'], [
      ['API node', '1 500 req/s', 'metadata + uploads × (2.5 chunked) + downloads × (0.2 behind CDN) + 30 s polls (if no sync fleet) + inline thumbnail work (if no workers) × 10 per upload'],
      ['VM NIC/disk (no object store)', '150 MB/s', 'upload + download bytes; 8 TB disk for stored bytes'],
      ['Postgres primary / shard', '4 000 units/s; 300 M rows', '3 writes per upload + 15 % of metadata ops; reads 85 % (×0.3 with Redis) go to replicas when present; hot-shard skew ×2.5 (×1.5 Spanner)'],
      ['Replica', '4 000 reads/s', 'reads ÷ shards × skew ÷ replicas'],
      ['Blob store', '20 K ops/s (object-per-version) or 400 K (CAS chunk store, ×3 multi-region)', 'uploads × 1.6 chunks (× 1.4 for exists+put with CAS) + origin downloads'],
      ['Origin egress', '60 GB/s (×3 multi-region)', 'download bytes × (1 − CDN hit 80 %)'],
      ['Sync gateway', '250 K sockets', 'DAU × 0.4'],
      ['Storage price', '$80/TB local SSD volume · $20/TB managed · $8.6/TB own tiered EC fleet', 'stored = logical × (0.7 × 1.15 with CAS, else 1.5 with whole-file versions); ×2 with geo-replica'],
      ['Latency', 'p99 ≈ base × 1/(1 − ρ) per hop', 'RTT +120 ms for remote users until home regions'],
      ['Durability', 'disk 2 %/yr · managed 1e-11 · EC binomial vs disk AFR, floor 3e-11 (one region), 1e-13 (geo)', 'model only; real correlated failures dominate'],
    ]))}`;

  S.lab2 = () => `
    <h2>LIVE LAB — "What breaks next?" stage stepper</h2>
    ${c.lab('Replay the current architecture under the next stage\'s traffic',
      'Pick a transition, press Play (traffic ramps), see which box crosses 100 % first and what metric proves it. Then apply the fix and replay.',
      `<div class="controls"><button class="btn btn-sm" id="sj2-prev">◀</button><b id="sj2-title" style="min-width:12ch;display:inline-block"></b><button class="btn btn-sm" id="sj2-next">▶</button>
         <button class="btn btn-primary btn-sm" id="sj2-play">▶ Play ramp</button>
         <label>traffic <input type="range" id="sj2-pos" min="0" max="100" value="0" style="width:220px"> <b class="mono" id="sj2-posv"></b></label>
         <button class="btn btn-good btn-sm" id="sj2-fix">Apply the fix</button></div>
       <canvas id="sj2-cv" style="height:240px"></canvas>
       <div class="sj-cards" id="sj2-cards"></div>`)}`;

  S.lab3 = () => `
    <h2>LIVE LAB — Storage cost &amp; durability explorer (replication vs EC vs tiering)</h2>
    ${c.lab('Why 3× replication stops making sense at PB scale',
      'Change the dataset, tier mix and disk failure rate. Compare raw bytes, $/month, durability, repair traffic and how many shards a degraded read touches.',
      `<div class="controls">
         <label>Logical data <input type="range" id="sj3-pb" min="0" max="300" value="200"> <b class="control-val mono" id="sj3-pbv"></b></label>
         <label>Dedup saving <input type="range" id="sj3-dd" min="0" max="50" value="30"> <b class="control-val mono" id="sj3-ddv"></b></label>
         <label>Hot % <input type="range" id="sj3-hot" min="2" max="40" value="10"> <b class="control-val mono" id="sj3-hotv"></b></label>
         <label>Warm % <input type="range" id="sj3-warm" min="5" max="60" value="35"> <b class="control-val mono" id="sj3-warmv"></b></label>
       </div><div class="controls">
         <label>Disk AFR <input type="range" id="sj3-afr" min="5" max="80" value="20"> <b class="control-val mono" id="sj3-afrv"></b></label>
         <label>Repair window <input type="range" id="sj3-win" min="1" max="168" value="24"> <b class="control-val mono" id="sj3-winv"></b></label>
         <label>Raw HDD $/TB-mo <input type="range" id="sj3-hdd" min="20" max="80" value="35"> <b class="control-val mono" id="sj3-hddv"></b></label>
         <label><input type="checkbox" id="sj3-geo"> geo-replica (2nd copy in paired region)</label>
       </div>
       <canvas id="sj3-cv" style="height:200px"></canvas>
       <div style="overflow-x:auto"><table class="sj-t" id="sj3-t"></table></div>
       <div class="small" id="sj3-note"></div>`)}`;

  S.scenarios = () => `
    <h2>Things that break on the way up</h2>
    ${c.scenario({
      title: 'A 2 GB upload dies at 97 % — and restarts from zero', severity: 'high',
      context: 'S0/S1: whole-file <code>PUT</code> through the app, user on mobile Wi-Fi.',
      symptoms: ['Support tickets: "upload stuck at 97 %"', 'p99 big-file upload ≈ ' + MS(PRE[0].big * 1000), 'Wasted bandwidth and app connection slots'],
      rootCause: 'One long-lived request carries the whole file; any network blip aborts it and the server kept no progress.',
      impact: 'Large-file users (video, backups — the heaviest bytes) can never finish; retries multiply load.',
      solutions: [
        { name: 'Resumable chunked upload', how: 'Session <code>upload_id</code>, 4 MiB chunks, idempotent <code>PUT</code> by offset, <code>GET</code> returns what the server has; commit once.', code: { lang: 'text', title: 'resume', code: 'PUT /uploads/u_91/chunks?offset=100663296\nContent-Range: bytes 100663296-104857599/2147483648\n\n-> 308 Resume Incomplete  Range: bytes=0-104857599' }, pros: ['Resend ≤ 1 chunk', 'Parallel chunks fill the pipe'], cons: ['Session state + expiry + orphan GC'], when: 'Always, above ~5 MB.' },
        { name: 'Direct-to-storage signed URLs', how: 'Client uploads parts straight to the object store with a short-lived signed URL; API only starts and commits.', pros: ['API off the byte path'], cons: ['Auth model in URL; CORS; abort cleanup'], when: 'From S1.' },
      ],
      takeaway: 'Make failure cost one chunk, not one file — and make the commit the only consistency point.',
    })}
    ${c.scenario({
      title: 'Viral link: origin stampede on one cold file', severity: 'high',
      context: 'S2: a 300 MB file shared publicly hits 50 K requests/s; the CDN has not cached it yet.',
      symptoms: ['Origin egress spikes to 100 %', 'Object store 503 SlowDown on one key', 'Download p99 &gt; 10 s for <i>everyone</i>'],
      rootCause: 'Thousands of simultaneous misses each go to origin (thundering herd) and one object key/prefix is hot.',
      impact: 'A single file degrades the whole download path.',
      solutions: [
        { name: 'Request coalescing + origin shield', how: 'CDN collapses concurrent misses into one origin fetch via a shield tier; <code>Range</code> requests cached as 8 MB segments.', pros: ['1 origin read per segment'], cons: ['Shield is a new tier to scale'], when: 'Any public-link product.' },
        { name: 'Pre-warm + rate-limit per file', how: 'On a first-burst detector, push the hot chunks to edge; per-link rate limit and 429 with <code>Retry-After</code>.', pros: ['Protects origin'], cons: ['Heuristics, some users throttled'], when: 'Abuse or viral spikes.' },
      ],
      takeaway: 'CDN hit rate is not the SLO — origin fan-in per object is.',
    })}
    ${c.scenario({
      title: 'GC deletes a chunk that a concurrent upload just deduped', severity: 'critical',
      context: 'S3/S4: content-addressed chunks with refcounts; a background GC frees chunks at refcount 0.',
      symptoms: ['A file opens with "chunk missing"', 'Integrity check: manifest references <code>chunk_id</code> absent from the store', 'Always a file uploaded minutes after another user deleted the same content'],
      rootCause: 'Race: client asks <code>chunks:missing</code> → "have it (refcount 0, pending delete)" → skips upload → GC deletes → commit lands pointing to a deleted chunk.',
      impact: 'Silent, permanent data loss — the worst failure in the system. Dedup amplifies blast radius (many files share the chunk).',
      solutions: [
        { name: 'Grace period + mark-and-sweep', how: 'Zero-ref chunks enter <code>gc_candidates</code> and wait 7 days; sweep re-checks live manifests; any dedup hit "touches" <code>last_seen</code> and resets the clock.', code: { lang: 'sql', title: 'touch on dedup hit', code: 'UPDATE chunk_index SET last_seen = now(), refcount = refcount + 1 WHERE chunk_id = $1 AND NOT deleted;' }, pros: ['Race window ≫ commit time'], cons: ['Deleted data costs storage 7 more days'], when: 'Mandatory.' },
        { name: 'Commit-time verify', how: 'Commit transaction re-checks every referenced chunk exists and increments refcounts atomically; failure → client re-uploads the chunk.', pros: ['Closes the gap fully'], cons: ['Commit touches many index rows'], when: 'Large files / high-value tenants.' },
      ],
      takeaway: 'Never delete on refcount alone: delete late, verify twice.',
    })}
    ${c.scenario({
      title: 'Hot shard: an org-wide shared drive with 5 M items', severity: 'medium',
      context: 'S3: metadata sharded by <code>owner_id</code>; one company\'s shared drive is owned by a single "drive" owner.',
      symptoms: ['One shard at 100 % while the other 63 idle', 'Listing p99 &gt; 2 s for that tenant', 'Replica lag grows only there'],
      rootCause: 'Shard key places every row for a huge tenant on one shard (skew ×2.5+ in the lab).',
      impact: 'A single customer hurts co-located tenants.',
      solutions: [
        { name: 'Shard shared drives by (drive_id, hash(parent_id))', how: 'Give big shared drives their own keyspace and split by folder hash; directory service routes.', pros: ['Spreads writes'], cons: ['Cross-folder move = cross-shard txn'], when: 'Tenants above ~1 % of a shard.' },
        { name: 'Cache + materialised child counts', how: 'Serve listings from Redis pages keyed by <code>(folder, change_id)</code>; keyset pagination.', pros: ['Read-heavy fix is cheap'], cons: ['Invalidation'], when: 'Reads dominate.' },
      ],
      takeaway: 'Plan for the biggest tenant, not the average one.',
    })}
    ${c.scenario({
      title: 'Reconnect storm after a gateway deploy', severity: 'medium',
      context: 'S4: 20 M sockets on 80 gateways; a rolling deploy restarts 10 % at once.',
      symptoms: ['Metadata ops 3× for 60 s', 'Sync p99 jumps 15 s → minutes', 'Postgres replicas lag'],
      rootCause: 'Every client reconnects instantly and pulls <code>/changes</code> from its last cursor — synchronised herd.',
      impact: 'Self-inflicted outage amplified by clients.',
      solutions: [
        { name: 'Jittered backoff + drain', how: 'Gateways send <code>GOAWAY</code>, drain over minutes; clients reconnect with full jitter; server returns "no changes" cheaply from a per-user head cache.', pros: ['Flattens the spike'], cons: ['Slower deploys'], when: 'Any long-lived-connection fleet.' },
      ],
      takeaway: 'Cursors make reconnects cheap — jitter makes them safe.',
    })}`;

  S.hard = () => `
    <h2>Hard follow-up questions (staff level)</h2>
    ${c.details('Why not just keep blobs in Postgres (bytea) and shard that?', '<p>Bytes and metadata have different shapes: 1.5 MB mean objects, 10:1 reads, 1 EB vs. 500 B tiny rows needing transactions. Putting bytes in the OLTP store bloats WAL/backup/replica rebuild, kills the buffer cache and makes tiering/EC impossible. Keep a <b>manifest</b> in SQL and bytes in a blob store; join by <code>chunk_id</code>.</p>')}
    ${c.details('Dedup is 30 % cheaper — what is the catch?', '<p>(1) Privacy side-channel: "upload instantly" tells an attacker that someone else holds that file → require proof-of-possession (hash of random ranges) or restrict dedup to within a user/org for sensitive content. (2) Blast radius: one lost chunk breaks many files → store hot-shared chunks with extra redundancy. (3) GC complexity (see scenario). (4) Client-side hashing CPU/battery.</p>')}
    ${c.details('Why shard by owner_id, and what about shared files?', '<p>Most operations are "my files": one-shard listings and transactions. Sharing breaks locality, so keep a <code>file_dir</code> (file→shard) and <code>shares_by_principal</code> sharded by recipient: "Shared with me" is one shard; opening a shared file is one directory hop + one shard read. Permissions are checked by Zanzibar, not joined in SQL.</p>')}
    ${c.details('When does erasure coding hurt?', '<p>Small objects (stripe overhead), hot reads (a read needs k shards — or one data shard if systematic — and tail latency is the max of k), and repair (rebuilding one lost shard reads k others: 10× vs 1× for replication). So: replicate small/hot, EC warm/cold, and consider LRC (local parity) to cut repair reads to ~5. Use the third lab to see raw bytes vs repair traffic.</p>')}
    ${c.details('How do you get 11 nines — what actually kills data?', '<p>Independent disk failures are easy: RS(10,4) with a 24 h repair gives &gt; 15 nines on paper. Real losses come from <b>correlated</b> events: bad software push, bit rot not caught by scrubbing, human delete, rack/zone/region loss. So: checksums on every chunk + scrubbing, ≥ 3 zones, a geo-replica, delayed deletes (grace), and tested restores. The model floors (1e-11 → 1e-13) stand in for that.</p>')}
    ${c.details('Region failure: RPO and RTO?', '<p>Metadata in Spanner is synchronously replicated (RPO ≈ 0 inside the replica quorum). Blobs replicate asynchronously to the paired region: RPO ≈ minutes for the newest chunks — and the commit rule matters: ack the upload only after the manifest\'s chunks exist in ≥ 3 zones; geo is async. RTO = flip home region for affected cells (minutes) while reads serve from the geo-replica.</p>')}
    ${c.details('Where does cost go at S5 and what do you cut first?', '<p>In the lab: storage ≈ ⅓ (geo doubles it), egress ≈ ⅕, compute/db the rest. First cuts: raise CDN hit and edge-cache chunks, move cold chunks to RS(14,4)/archive, dedup + delta, compress. Metadata shards are cheap relative to bytes.</p>')}`;

  const QUIZ = [
    { q: 'At S0 the CPU is 2 % busy. What is the real reason to move to S1?', options: ['CPU will soon saturate', 'Single disk/VM durability and non-resumable big uploads', 'Postgres cannot store 15 GB', 'HTTP/2 needs an object store'], answer: 1, explain: 'S0 breaks on reliability and UX (restart from 0), not capacity.' },
    { q: 'Which change most directly fixes "30-second polling means 15 s sync latency"?', options: ['More API nodes', 'Long-poll / WebSocket notification service + change feed cursor', 'Bigger Postgres', 'A CDN'], answer: 1, explain: 'Push a "new change_id" ping, then the client pulls the delta.' },
    { q: 'Why does S3 introduce content-addressed chunks?', options: ['Faster listings', 'Cross-user dedup (~30 %) and cheaper versions', 'To avoid sharding', 'To replace Zanzibar'], answer: 1, explain: 'chunk_id = sha256 lets identical bytes be stored once with a refcount.' },
    { q: 'RS(10,4) raw overhead versus 3× replication?', options: ['1.4× vs 3×', '4× vs 3×', '1.0× vs 3×', '2.5× vs 3×'], answer: 0, explain: '14 shards for 10 data = 1.4×; it tolerates 4 lost shards, but repair reads 10 shards.' },
    { q: 'Which is the best reason NOT to erasure-code hot, small chunks?', options: ['EC cannot be checksummed', 'Reads touch many shards and tail latency/repair cost rise', 'It reduces durability', 'S3 forbids it'], answer: 1, explain: 'Replicate hot/small data; EC warm/cold.' },
    { q: 'A GC frees a chunk at refcount 0. What prevents the dedup race?', options: ['Larger chunks', 'Grace period + re-verify at sweep + commit-time check', 'Encryption', 'More replicas'], answer: 1, explain: 'Delete late and verify twice.' },
    { q: 'What is the first thing that breaks when S2 traffic hits an S1 box?', options: ['Disk space', 'API CPU (bytes, thumbnails, polls) and the Postgres primary', 'DNS', 'Object store durability'], answer: 1, explain: 'In the lab: API ≈ 1200 %, primary ≈ 260 %.' },
    { q: 'Why shard "Shared with me" by principal, not by file owner?', options: ['Owners are rare', 'It makes the recipient\'s list a single-shard query', 'To avoid ACLs', 'Because Zanzibar requires it'], answer: 1, explain: 'Queries are by recipient; shard on the query key.' },
    { q: 'What makes 11 nines impossible in one region?', options: ['Disk AFR', 'Correlated failures (software, zone, region)', 'EC math', 'CDN misses'], answer: 1, explain: 'Independent-disk math gives 15+ nines; correlated risk dominates.' },
  ];
  const TAKEAWAYS = [
    'Every stage answers: <b>number → saturating resource → smallest fix → new failure mode → cost → what the database looks like</b>.',
    'S0→S1 buys durability and resumability; S1→S2 buys API/sync latency; S2→S3 buys metadata scale and storage efficiency; S3→S4 buys cost and connection scale; S4→S5 buys survival of correlated failure.',
    'Bytes and metadata scale independently: shard metadata by owner, address chunks by content, tier cold bytes to RS(10,4)/RS(14,4) (~1.5× vs 3×).',
    'The dangerous bug is deleting data you still reference — grace periods, mark-and-sweep and commit-time verification.',
    '11 nines needs geo-redundancy and scrubbing, not just more parity.',
  ];

  /* ---------- wiring ---------- */
  const dauOf = (v) => Math.pow(10, v / 100);
  const vOf = (dau) => Math.round(Math.log10(dau) * 100);
  const tone = (r) => (r >= 1 ? '#ef4444' : r >= 0.85 ? '#f59e0b' : r >= 0.6 ? '#eab308' : '#22c55e');

  function wireLab1(root, ctx) {
    const $ = (s) => root.querySelector(s);
    let st = presetState(1), v = 170, M = null;
    const chal = { on: false, i: 0, passed: false };
    const tg = root.querySelector('#sj-tg');
    function dbNow(s, E, Mm) {
      const r = [];
      r.push(E.shard ? 'sharded SQL ×' + Mm.nodes.shards + ' (owner_id)' + (E.mr ? ' → Spanner, home_region' : '') + ' + file_dir + shares_by_principal' : E.obj ? 'Postgres files / file_versions / upload_sessions / changes' : 'Postgres files (disk_path)');
      r.push(E.cas ? 'manifests + manifest_chunks; chunk index (sha256 → refcount, class' + (E.ec ? ', stripe' : '') + ')' : E.obj ? 'object per version: s3://blobs/{file}/{ver}' : 'bytes on local disk');
      if (E.api) r.push('Redis (meta, upl:, rl:) + Kafka + outbox');
      if (s.rep) r.push(s.rep + ' replica(s)/shard');
      if (E.sync) r.push('presence store (device → gateway, cursor)');
      return r.join(' · ');
    }
    function paint() {
      const dau = dauOf(v);
      M = model(st, dau);
      const L = M.L, E = M.E;
      $('#sj-tv').textContent = N(dau) + ' DAU · ≈S' + stageOf(dau) + ' · ' + N(L.up) + ' up/s · ' + N(L.dl) + ' dl/s · ' + N(L.meta) + ' meta/s · ' + BY(L.B);
      $('#sj-t').value = v;
      tg.querySelectorAll('input[data-k]').forEach((i) => (i.checked = !!st[i.dataset.k]));
      $('#sj-api').value = st.apiV; $('#sj-apiv').textContent = E.api ? M.nodes.apiN : '1 (box)';
      $('#sj-api').disabled = !E.api; $('#sj-sh').value = st.shK; $('#sj-shv').textContent = E.shard ? M.nodes.shards : '1'; $('#sj-sh').disabled = !E.shard;
      $('#sj-rep').value = st.rep; $('#sj-repv').textContent = st.rep;
      $('#sj-warn').innerHTML = M.warn.map((w) => '⚠ ' + c.esc(w)).join('<br>');
      const info = {
        clients: [N(dau) + ' DAU · ' + N(M.sockets) + ' sockets', null, true],
        cdn: [E.cdn ? '80 % hit · origin ×0.2' : 'all downloads hit origin', null, E.cdn],
        api: [M.comps.api.note, M.comps.api, true],
        sync: [E.sync ? M.gwNote : 'polling /changes every 30 s', null, E.sync],
        redis: [E.api ? 'meta cache · upload sessions · Kafka workers' : 'thumbnails & scans inline', null, E.api],
        metaW: [M.comps.metaW.note, M.comps.metaW, true],
        metaR: [st.rep ? M.comps.metaR.note : 'reads hit the primary', st.rep ? M.comps.metaR : null, st.rep > 0],
        cidx: [E.cas ? M.nodes.cidxN + ' nodes · sha256 → refcount' : 'object per version (no dedup)', null, E.cas],
        blob: [E.obj ? M.comps.blob.note + (E.ec ? ' · hot 3× / warm RS(10,4) / cold RS(14,4)' : '') : '—', E.obj ? M.comps.blob : null, E.obj],
        egress: [E.obj ? M.comps.egress.note : '—', E.obj ? M.comps.egress : null, E.obj],
        box: [!E.obj ? M.comps.box.note : '—', !E.obj ? M.comps.box : null, !E.obj],
        disk: [!E.obj ? M.comps.disk.note : '—', !E.obj ? M.comps.disk : null, !E.obj],
      };
      root.querySelectorAll('#sj-arch .sj-box').forEach((el) => {
        const f = info[el.dataset.b], comp = f[1];
        el.classList.toggle('off', !f[2]);
        el.querySelector('.nt').textContent = f[0] + (comp ? ' · ' + Math.round(comp.rho * 100) + '%' : '');
        const bar = el.querySelector('.meter > div');
        bar.style.width = comp ? Math.min(100, comp.rho * 100) + '%' : '0';
        bar.style.background = comp ? tone(comp.rho) : 'transparent';
        el.classList.toggle('bn', !!comp && comp === M.comps[M.bn] && comp.rho >= 0.85);
      });
      const set = (id, val, t) => { const s = $('#' + id); if (!s) return; s.querySelector('.stat-value').textContent = val; s.className = 'stat' + (t ? ' stat-' + t : ''); };
      const bad = M.err > 0.01;
      set('sj-ack', bad ? 'timeouts' : MS(M.ack), bad || M.ack > 3000 ? 'bad' : M.ack > 1000 ? 'warn' : 'good');
      set('sj-big', MS(M.big * 1000), M.big > 20 ? 'bad' : M.big > 10 ? 'warn' : 'good');
      set('sj-dl', MS(M.dl50) + ' / ' + MS(M.dl99), M.dl99 > 600 ? 'bad' : M.dl50 > 150 ? 'warn' : 'good');
      set('sj-sync', M.syncP50 >= 10 ? '~' + Math.round(M.syncP50) + ' s' : M.syncP50.toFixed(1) + ' s', M.syncP50 > 3 ? 'warn' : 'good');
      set('sj-err', M.err < 0.0005 ? '0 %' : (M.err * 100).toFixed(M.err < 0.1 ? 1 : 0) + ' %', M.err > 0.001 ? 'bad' : 'good');
      set('sj-dur', M.nines.toFixed(1) + ' nines', M.nines < 9 ? 'bad' : M.nines < 11 ? 'warn' : 'good');
      set('sj-lost', M.lost >= 1 ? N(M.lost) : M.lost >= 0.001 ? M.lost.toFixed(3) : '≈ 0', M.lost >= 1 ? 'bad' : M.lost > 0.001 ? 'warn' : 'good');
      set('sj-cost', $$(M.cost) + ' ($' + (M.cost / dau).toFixed(2) + '/DAU)', null);
      set('sj-ppb', E.obj ? $$(M.pricePerPB) : '$80K (disk)', null);
      set('sj-bn', COMP_LABEL[M.bn] + ' ' + Math.round(M.comps[M.bn].rho * 100) + '%', M.comps[M.bn].rho >= 1 ? 'bad' : M.comps[M.bn].rho >= 0.85 ? 'warn' : 'good');
      set('sj-reg', M.survivesRegion ? 'yes (geo-replica)' : 'no', M.survivesRegion ? 'good' : 'warn');
      $('#sj-dbnow').innerHTML = '<b>🗄️ Database &amp; storage now:</b> ' + dbNow(st, E, M) + ' · <a href="#/database-at-every-stage">Database at every stage →</a>';
      if (chal.on) evalChal();
    }
    tg.addEventListener('change', (e) => { const k = e.target.dataset && e.target.dataset.k; if (k) { st[k] = e.target.checked ? 1 : 0; paint(); } });
    $('#sj-t').addEventListener('input', (e) => { if (!chal.on) { v = +e.target.value; paint(); } else $('#sj-t').value = v; });
    $('#sj-api').addEventListener('input', (e) => { st.apiV = +e.target.value; paint(); });
    $('#sj-sh').addEventListener('input', (e) => { st.shK = +e.target.value; paint(); });
    $('#sj-rep').addEventListener('input', (e) => { st.rep = +e.target.value; paint(); });
    $('#sj-auto').addEventListener('click', () => { st = autosize(st, dauOf(v), 0); paint(); });
    $('#sj-presets').addEventListener('click', (e) => {
      const p = e.target.dataset && e.target.dataset.preset;
      if (p == null || chal.on) return;
      if (p === 'off') st = blank(); else { st = presetState(+p); v = vOf(A[+p].dau); }
      paint();
    });
    const CHK = (m, i) => {
      const worst = Math.max(...Object.values(m.comps).map((x) => x.rho));
      const need = i < 1 ? 1 : i < 5 ? 10 : 12;
      const l = [['every box ≤ 85 % (worst ' + Math.round(worst * 100) + '%)', worst <= 0.85], ['errors < 0.1 %', m.err < 0.001], ['upload ack p99 ≤ 3 s', m.ack <= 3000], ['download p99 ≤ 600 ms', m.dl99 <= 600]];
      if (i >= 1) l.push(['200 MB upload p99 ≤ 10 s (' + m.big.toFixed(1) + ' s)', m.big <= 10]);
      if (i >= 2) { l.push(['download p50 ≤ 150 ms (' + Math.round(m.dl50) + ')', m.dl50 <= 150]); l.push(['sync p50 ≤ 3 s (' + m.syncP50.toFixed(1) + ')', m.syncP50 <= 3]); }
      l.push(['durability ≥ ' + need + ' nines (' + m.nines.toFixed(1) + ')', m.nines >= need]);
      if (i >= 5) l.push(['survives losing a region', m.survivesRegion]);
      const bud = PRE[i].cost * 1.3;
      l.push(['cost ≤ ' + $$(bud) + ' (1.3× reference), now ' + $$(m.cost), m.cost <= bud]);
      return l;
    };
    function evalChal() {
      const l = CHK(M, chal.i);
      $('#sj-clist').innerHTML = l.map((x) => `<li>${x[1] ? '✅' : '❌'} ${x[0]}</li>`).join('');
      chal.passed = l.every((x) => x[1]);
      $('#sj-cnext').disabled = !chal.passed;
      $('#sj-cbody').innerHTML = `<b>Stage ${chal.i}</b> traffic: ${N(A[chal.i].dau)} DAU — you start with the S${chal.i - 1} architecture.` + (chal.passed ? ' <b class="good">PASS!</b>' : '');
    }
    function startStage(i) {
      chal.i = i; chal.on = true;
      st = presetState(i - 1); v = vOf(A[i].dau);
      $('#sj-t').disabled = true; $('#sj-chint').disabled = false; $('#sj-cexit').disabled = false; $('#sj-cstart').disabled = true;
      paint();
    }
    function hint() {
      const i = chal.i, h = [];
      if (!st.obj) h.push('Move bytes to an object store.');
      else if (!st.chunk) h.push('Add chunked resumable uploads (big-file p99, signed URLs).');
      if (i >= 2 && !st.api) h.push('API tier is the bottleneck: add the stateless API tier (then ⚙ auto-size).');
      if (i >= 2 && !st.cdn) h.push('Download p50 and origin load: add the CDN.');
      if (i >= 2 && !st.sync) h.push('Sync latency: add the long-poll/WebSocket sync fleet.');
      if (i >= 3 && !st.shard) h.push('One primary cannot hold this: shard the metadata.');
      if (i >= 3 && !st.cas) h.push('Storage waste: content-addressed chunks + dedup.');
      if (i >= 4 && !st.ec) h.push('Storage cost: tier cold data and erasure-code it.');
      if (i >= 5 && !st.mr) h.push('Region loss and distance: multi-region with home regions.');
      if (!h.length) h.push('All fixes are on — press ⚙ auto-size (nodes / shards / replicas), or trim over-provisioning if cost is the ❌.');
      $('#sj-cbody').innerHTML = '💡 ' + h[0];
    }
    $('#sj-cstart').addEventListener('click', () => startStage(1));
    $('#sj-chint').addEventListener('click', hint);
    $('#sj-cnext').addEventListener('click', () => { if (chal.i >= 5) { $('#sj-cbody').innerHTML = '🏆 You carried Drive from S0 to S5.'; $('#sj-cnext').disabled = true; return; } startStage(chal.i + 1); });
    $('#sj-cexit').addEventListener('click', () => {
      chal.on = false; $('#sj-t').disabled = false; $('#sj-chint').disabled = true; $('#sj-cnext').disabled = true; $('#sj-cexit').disabled = true; $('#sj-cstart').disabled = false;
      $('#sj-clist').innerHTML = ''; $('#sj-cbody').textContent = 'Challenge ended.'; paint();
    });
    paint();
  }

  const TRANS = [
    { t: 'S0 → S1', brk: 'Nothing saturates — the break is <b>durability</b> (one disk, 1.7 nines) and big-file uploads (' + MS(PRE[0].big * 1000) + ' p99 with retries).', nf: 'Orphan multipart parts; commit idempotency.' },
    { t: 'S1 → S2', brk: 'API node (bytes, polls, inline thumbnails) then the Postgres primary.', nf: 'Cache staleness, replica lag, outbox lag.' },
    { t: 'S2 → S3', brk: 'Postgres primary writes + 5 B rows; duplicate bytes.', nf: 'Hot shards, cross-shard moves, GC races.' },
    { t: 'S3 → S4', brk: 'API tier and shards again; 20 M sockets; the 3× storage bill.', nf: 'EC repair traffic, cold-read latency, reconnect storms.' },
    { t: 'S4 → S5', brk: 'Metadata shards, origin egress and blob ops of one region; correlated failure.', nf: 'Cross-region consistency, failover drills, residency.' },
  ];
  function wireLab2(root, ctx) {
    const $ = (s) => root.querySelector(s);
    let k = 1, fixed = false, playing = false, pos = 0;
    const cv = $('#sj2-cv');
    const cfgs = A.map((a, i) => presetState(i));
    const cfg = () => cfgs[fixed ? k + 1 : k];
    const dauAt = (p) => A[k].dau * Math.pow(A[k + 1].dau / A[k].dau, p / 100);
    function draw() {
      const P = sim.prepCanvas(cv); if (!P) return;
      const { ctx: g, w, h } = P;
      g.clearRect(0, 0, w, h);
      const s = cfg(), ml = 40, mr = 150, mt = 10, mb = 24, pw = w - ml - mr, ph = h - mt - mb, nP = 41;
      const ids = Object.keys(model(s, A[k + 1].dau).comps);
      g.strokeStyle = '#243049'; g.fillStyle = '#94a3b8'; g.font = '11px sans-serif'; g.textAlign = 'left';
      [0, 50, 100, 150].forEach((u) => { const y = mt + ph - (u / 150) * ph; g.beginPath(); g.moveTo(ml, y); g.lineTo(ml + pw, y); g.stroke(); g.fillText(u + '%', 4, y + 4); });
      g.strokeStyle = '#ef4444'; g.setLineDash([4, 4]); const y100 = mt + ph - (100 / 150) * ph; g.beginPath(); g.moveTo(ml, y100); g.lineTo(ml + pw, y100); g.stroke(); g.setLineDash([]);
      let ly = mt + 10;
      ids.forEach((id, n) => {
        const col = sim.colors.palette[n % sim.colors.palette.length];
        g.strokeStyle = col; g.lineWidth = 2; g.beginPath();
        for (let i = 0; i < nP; i++) {
          const r = Math.min(1.5, model(s, dauAt((i / (nP - 1)) * 100)).comps[id].rho);
          const x = ml + (i / (nP - 1)) * pw, y = mt + ph - (r / 1.5) * ph;
          i ? g.lineTo(x, y) : g.moveTo(x, y);
        }
        g.stroke(); g.fillStyle = col; g.fillText(COMP_LABEL[id], ml + pw + 8, ly); ly += 14;
      });
      g.lineWidth = 1;
      const cx = ml + (pos / 100) * pw; g.strokeStyle = '#e2e8f0'; g.beginPath(); g.moveTo(cx, mt); g.lineTo(cx, mt + ph); g.stroke();
      g.fillStyle = '#94a3b8'; g.fillText(N(A[k].dau) + ' DAU', ml, h - 6); g.fillText(N(A[k + 1].dau) + ' DAU', ml + pw - 50, h - 6);
    }
    function card(s, title) {
      const m = model(s, dauAt(pos)), b = m.comps[m.bn];
      return `<div class="sj-card"><b>${title}</b><br>Bottleneck: <b style="color:${tone(b.rho)}">${COMP_LABEL[m.bn]} ${Math.round(b.rho * 100)}%</b><br>
        Ack p99 ${m.err > 0.01 ? 'timeouts' : MS(m.ack)} · big upload ${MS(m.big * 1000)}<br>Download p99 ${MS(m.dl99)} · sync p50 ${m.syncP50.toFixed(1)} s<br>Durability ${m.nines.toFixed(1)} nines · cost ${$$(m.cost)}/mo<br>Error ${(m.err * 100).toFixed(m.err < 0.1 ? 1 : 0)} %</div>`;
    }
    function find() {
      for (let p = 0; p <= 100; p += 1) {
        const m = model(cfgs[k], dauAt(p)), b = m.comps[m.bn];
        if (b.rho >= 1) return { id: m.bn, dau: dauAt(p), L: m.L };
      }
      return null;
    }
    function paint() {
      const T = TRANS[k], f = find();
      $('#sj2-title').textContent = T.t; $('#sj2-fix').textContent = fixed ? '↩ Back to before' : 'Apply the fix';
      $('#sj2-posv').textContent = N(dauAt(pos)) + ' DAU';
      $('#sj2-pos').value = pos;
      draw();
      $('#sj2-cards').innerHTML = card(cfgs[k], 'Before (S' + k + ' architecture)') + card(cfgs[k + 1], 'After (S' + (k + 1) + ' architecture)') +
        `<div class="sj-card"><b>What breaks</b><br>${T.brk}<br>${f ? 'First box ≥ 100 %: <b>' + COMP_LABEL[f.id] + '</b> at ~' + N(f.dau) + ' DAU (' + N(f.L.up) + ' up/s).' : 'No box saturates before S' + (k + 1) + ' traffic — the pain is non-capacity (durability, big uploads).'}<br><b>New failure mode:</b> ${T.nf}</div>`;
    }
    $('#sj2-prev').addEventListener('click', () => { k = Math.max(0, k - 1); pos = 0; fixed = false; paint(); });
    $('#sj2-next').addEventListener('click', () => { k = Math.min(4, k + 1); pos = 0; fixed = false; paint(); });
    $('#sj2-fix').addEventListener('click', () => { fixed = !fixed; paint(); });
    $('#sj2-pos').addEventListener('input', (e) => { pos = +e.target.value; paint(); });
    $('#sj2-play').addEventListener('click', () => { playing = !playing; if (playing && pos >= 100) pos = 0; $('#sj2-play').textContent = playing ? '⏸ Pause' : '▶ Play ramp'; });
    ctx.interval(() => { if (!playing) return; pos = Math.min(100, pos + 2); if (pos >= 100) { playing = false; $('#sj2-play').textContent = '▶ Play ramp'; } paint(); }, 120);
    paint();
  }

  function wireLab3(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const ids = ['pb', 'dd', 'hot', 'warm', 'afr', 'win', 'hdd'];
    function calc() {
      const pb = Math.pow(10, $('#sj3-pb').value / 100), dd = +$('#sj3-dd').value / 100, hot = +$('#sj3-hot').value / 100, warm = Math.min(+$('#sj3-warm').value / 100, 1 - hot - 0.05), cold = 1 - hot - warm;
      const afr = +$('#sj3-afr').value / 1000, win = +$('#sj3-win').value, hdd = +$('#sj3-hdd').value / 10, geo = $('#sj3-geo').checked;
      $('#sj3-pbv').textContent = N(pb) + ' PB'; $('#sj3-ddv').textContent = Math.round(dd * 100) + '%'; $('#sj3-hotv').textContent = Math.round(hot * 100) + '%';
      $('#sj3-warmv').textContent = Math.round(warm * 100) + '% (cold ' + Math.round(cold * 100) + '%)'; $('#sj3-afrv').textContent = (afr * 100).toFixed(1) + '%';
      $('#sj3-winv').textContent = win + ' h'; $('#sj3-hddv').textContent = '$' + hdd.toFixed(1);
      const stored = pb * (1 - dd) * 1.15, g = geo ? 2 : 1, floor = geo ? 1e-13 : 3e-11;
      const strat = [
        { n: 'Managed object store (S3-like)', short: 'Managed (S3-like)', f: 1, price: 20, tol: '–', amp: '–', p: 1e-11 },
        { n: 'Own fleet: 3× replication', short: '3× replication', f: 3, tol: 2, amp: 1, p: lossProb(3, 2, afr, win) },
        { n: 'Own fleet: RS(6,3)', short: 'RS(6,3)', f: 1.5, tol: 3, amp: 6, p: lossProb(9, 3, afr, win) },
        { n: 'Own fleet: RS(10,4)', short: 'RS(10,4)', f: 1.4, tol: 4, amp: 10, p: lossProb(14, 4, afr, win) },
        { n: 'Tiered: hot 3× · warm RS(10,4) · cold RS(14,4)', short: 'Tiered 3× / 10+4 / 14+4', f: hot * 3 + warm * 1.4 + cold * 1.29, tol: '2 / 4 / 4', amp: '1 / 10 / 14', p: hot * lossProb(3, 2, afr, win) + warm * lossProb(14, 4, afr, win) + cold * lossProb(18, 4, afr, win) },
      ];
      strat.forEach((s) => {
        const raw = stored * s.f * g;
        s.raw = raw; s.cost = s.price ? stored * 1000 * s.price * g : raw * 1000 * hdd * 1.3;
        s.pf = s.price ? s.p : Math.max(s.p, floor); s.nn = nines(s.pf);
        const disks = (raw * 1000) / 20; s.fails = (disks * afr) / 365;
        s.repair = typeof s.amp === 'number' ? (s.fails * 20 * s.amp) / 1000 : s.n.startsWith('Tiered') ? (s.fails * 20 * (hot + warm * 10 + cold * 14)) / 1000 : 0;
      });
      const ok = strat.filter((s) => s.nn >= 11);
      const best = ok.length ? ok.reduce((a, b) => (b.cost < a.cost ? b : a)) : null;
      const P = sim.prepCanvas($('#sj3-cv'));
      if (P) {
        const mx = Math.max(...strat.map((s) => s.cost)), { ctx: gg, w, h } = P, bw = w / strat.length;
        gg.clearRect(0, 0, w, h); gg.textAlign = 'center';
        strat.forEach((s, i) => {
          const bh = (s.cost / mx) * (h - 70);
          gg.fillStyle = s === best ? '#22c55e' : s.nn >= 11 ? '#3b82f6' : '#ef4444'; gg.fillRect(i * bw + bw * 0.2, h - 34 - bh, bw * 0.6, bh);
          gg.fillStyle = '#e2e8f0'; gg.font = '12px sans-serif'; gg.fillText($$(s.cost) + '/mo', i * bw + bw / 2, h - 38 - bh);
          gg.fillStyle = '#94a3b8'; gg.font = '10.5px sans-serif'; gg.fillText(s.short, i * bw + bw / 2, h - 18); gg.fillText(s.f.toFixed(2) + '× raw', i * bw + bw / 2, h - 5);
        });
      }
      $('#sj3-t').innerHTML = '<tr><th>Scheme</th><th>Raw PB</th><th>$/month</th><th>$/stored PB-mo</th><th>Lost shards tolerated</th><th>Repair read amp.</th><th>Repair traffic</th><th>Durability (independent)</th><th>With correlated floor</th></tr>' +
        strat.map((s) => `<tr class="${s === best ? 'best' : ''}"><td>${s.n}</td><td>${N(s.raw)}</td><td>${$$(s.cost)}</td><td>${$$(s.cost / stored)}</td><td>${s.tol}</td><td>${s.amp}${typeof s.amp === 'number' ? '×' : ''}</td><td>${s.repair ? N(s.repair) + ' PB/day' : '–'}</td><td>${s.n.startsWith('Managed') ? 'n/a (SLA)' : nines(s.p).toFixed(1) + ' nines'}</td><td><b>${s.nn.toFixed(1)}</b> nines</td></tr>`).join('');
      $('#sj3-note').innerHTML = `Stored = ${N(pb)} PB × (1 − ${Math.round(dd * 100)}% dedup) × 1.15 versions = <b>${N(stored)} PB</b>${geo ? ', ×2 for the geo-replica' : ''}. Green = cheapest option reaching ≥ 11 nines (own fleets include a correlated-failure floor of 3e-11 per year in one region, 1e-13 with a geo-replica — tick the box). Tiering costs a little more than all-RS(10,4) but keeps hot reads off 10-shard fan-in. Own-fleet $ = raw TB × $${hdd.toFixed(1)} × 1.3 ops overhead. Repair traffic = failed 20 TB disks/day × shards read per repair.`;
    }
    ids.forEach((i) => $('#sj3-' + i).addEventListener('input', calc));
    $('#sj3-geo').addEventListener('change', calc);
    calc();
  }

  CA.register({
    id: 'scaling-journey', section: 'journey', order: 50,
    title: '1 User → 1 Billion: The Scaling Journey', level: 'Advanced', minutes: 40, labs: 3,
    tags: ['scaling', 'capacity', 'sharding', 'erasure-coding', 'storage-cost', 'cdn'],
    summary: 'S0 → S5 stage by stage: traffic maths, what breaks and the metric that proves it, the smallest fix, trade-offs, $/PB, and what the database and blob store look like at each step.',
    render(root, ctx) {
      root.innerHTML = CSS + S.intro() + S.traffic() + S.dialogue() + S.stages() + S.summary() + S.lab1() + S.lab2() + S.lab3() + S.scenarios() + S.hard() +
        '<h2>Check yourself</h2>' + c.quiz(QUIZ) + '<h2>Key takeaways</h2>' + c.takeaways(TAKEAWAYS);
      wireLab1(root, ctx); wireLab2(root, ctx); wireLab3(root, ctx);
    },
  });
})();
