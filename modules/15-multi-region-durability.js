/* Module 15 — Multi-region & durability: durability maths, replication vs erasure coding (real GF(256) Reed-Solomon + LRC), geo-replication / failover / residency, tiering cost */
(function () {
  const { c, sim } = CA;

  /* ───────────────────────── pure algorithms (also unit-tested in node via globalThis.__GD_TEST) ───────────────────────── */
  const HOURS_PER_YEAR = 8760;

  // Annual loss rate of one stripe: n shards, tolerates t losses. A loss needs t+1 failures inside overlapping repair windows:
  //   rate ≈ n!/(n-t-1)! · λ^(t+1) · T^t      (λ = AFR per year, T = repair time in years)
  function stripeLoss(n, t, afr, repairHours) {
    const T = repairHours / HOURS_PER_YEAR;
    let r = 1;
    for (let i = 0; i <= t; i++) r *= (n - i) * afr;
    r *= Math.pow(T, t);
    return -Math.expm1(-r);
  }
  // scheme: {type:'rep', r} | {type:'rs', k, m} | {type:'lrc', k, l, g}
  function schemeShape(s) {
    if (s.type === 'rep') return { n: s.r, k: 1, t: s.r - 1, overhead: s.r };
    if (s.type === 'lrc') return { n: s.k + s.l + s.g, k: s.k, t: s.g + 1, overhead: (s.k + s.l + s.g) / s.k };
    return { n: s.k + s.m, k: s.k, t: s.m, overhead: (s.k + s.m) / s.k };
  }
  function durability(s, afr, repairHours, geo) {
    const sh = schemeShape(s);
    let p = stripeLoss(sh.n, sh.t, afr, repairHours);
    if (geo) p = p * p; // independent second copy in another region; ignores shared bugs (see text)
    const nines = p <= 0 ? 30 : Math.min(30, -Math.log10(p));
    const mttdlYears = p > 0 ? 1 / p : Infinity;
    return { p, nines, mttdlYears, overhead: sh.overhead * (geo ? 2 : 1), n: sh.n, t: sh.t };
  }

  // GF(256), polynomial 0x11d
  const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
  (function () { let x = 1; for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; } for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; })();
  const gmul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
  const ginv = (a) => EXP[255 - LOG[a]];
  // Systematic generator [I_k ; Cauchy m×k]: every k×k submatrix is invertible, so ANY k survivors rebuild the data.
  function genMatrix(k, m) {
    const G = [];
    for (let i = 0; i < k; i++) { const r = new Uint8Array(k); r[i] = 1; G.push(r); }
    for (let i = 0; i < m; i++) { const r = new Uint8Array(k); for (let j = 0; j < k; j++) r[j] = ginv((k + i) ^ j); G.push(r); }
    return G;
  }
  function invert(M) {
    const k = M.length, A = M.map((r, i) => { const x = new Uint8Array(2 * k); x.set(r); x[k + i] = 1; return x; });
    for (let col = 0; col < k; col++) {
      let p = col; while (p < k && A[p][col] === 0) p++;
      if (p === k) throw new Error('singular');
      [A[col], A[p]] = [A[p], A[col]];
      const iv = ginv(A[col][col]); for (let j = 0; j < 2 * k; j++) A[col][j] = gmul(A[col][j], iv);
      for (let r = 0; r < k; r++) if (r !== col && A[r][col]) { const f = A[r][col]; for (let j = 0; j < 2 * k; j++) A[r][j] ^= gmul(f, A[col][j]); }
    }
    return A.map((r) => r.slice(k));
  }
  function splitData(bytes, k) {
    const len = Math.max(1, Math.ceil(bytes.length / k)), out = [];
    for (let i = 0; i < k; i++) { const s = new Uint8Array(len); s.set(bytes.subarray(i * len, Math.min(bytes.length, (i + 1) * len))); out.push(s); }
    return out;
  }
  function rsEncode(data, k, m) { // data: k Uint8Arrays → k+m shards
    const G = genMatrix(k, m), len = data[0].length, out = data.map((d) => d.slice());
    for (let i = 0; i < m; i++) { const p = new Uint8Array(len); for (let j = 0; j < k; j++) { const co = G[k + i][j]; if (co) for (let b = 0; b < len; b++) p[b] ^= gmul(co, data[j][b]); } out.push(p); }
    return out;
  }
  // shards: array of Uint8Array|null (null = lost). Returns full k+m shards. Reads exactly k survivors.
  function rsDecode(shards, k, m) {
    const alive = []; shards.forEach((s, i) => { if (s) alive.push(i); });
    if (alive.length < k) throw new Error('unrecoverable: ' + alive.length + ' < k=' + k);
    const use = alive.slice(0, k), G = genMatrix(k, m), inv = invert(use.map((i) => G[i])), len = shards[use[0]].length, data = [];
    for (let j = 0; j < k; j++) { const d = new Uint8Array(len); for (let t = 0; t < k; t++) { const co = inv[j][t]; if (co) for (let b = 0; b < len; b++) d[b] ^= gmul(co, shards[use[t]][b]); } data.push(d); }
    return { shards: rsEncode(data, k, m), data, reads: k, used: use };
  }
  const xorInto = (dst, src) => { for (let i = 0; i < dst.length; i++) dst[i] ^= src[i]; };
  // LRC(k,l,g): layout data[0..k) · local parities[k..k+l) (XOR of each group) · global RS parities[k+l..k+l+g)
  function lrcEncode(data, k, l, g) {
    const gs = k / l, len = data[0].length, out = data.map((d) => d.slice());
    for (let q = 0; q < l; q++) { const p = new Uint8Array(len); for (let j = q * gs; j < (q + 1) * gs; j++) xorInto(p, data[j]); out.push(p); }
    return out.concat(rsEncode(data, k, g).slice(k));
  }
  // Generic decode: pick k linearly independent surviving rows of generator G, invert, rebuild data.
  function decodeWith(G, shards, k) {
    const basis = [], use = [];
    for (let i = 0; i < shards.length && use.length < k; i++) {
      if (!shards[i]) continue;
      const r = G[i].slice();
      for (const [p, b] of basis) if (r[p]) { const f = r[p]; for (let j = 0; j < k; j++) r[j] ^= gmul(f, b[j]); }
      const p = r.findIndex((x) => x); if (p < 0) continue;
      const iv = ginv(r[p]); for (let j = 0; j < k; j++) r[j] = gmul(r[j], iv);
      basis.push([p, r]); use.push(i);
    }
    if (use.length < k) throw new Error('unrecoverable pattern: only ' + use.length + ' independent shards of ' + k + ' needed');
    const inv = invert(use.map((i) => G[i])), len = shards[use[0]].length, data = [];
    for (let j = 0; j < k; j++) { const d = new Uint8Array(len); for (let t = 0; t < k; t++) { const co = inv[j][t]; if (co) for (let b = 0; b < len; b++) d[b] ^= gmul(co, shards[use[t]][b]); } data.push(d); }
    return data;
  }
  function lrcGen(k, l, g) {
    const gs = k / l, G = genMatrix(k, g).slice(0, k);
    for (let q = 0; q < l; q++) { const r = new Uint8Array(k); for (let j = q * gs; j < (q + 1) * gs; j++) r[j] = 1; G.push(r); }
    return G.concat(genMatrix(k, g).slice(k));
  }
  function lrcRepair(shards, k, l, g) {
    const gs = k / l, S = shards.slice(), len = S.find((x) => x).length; let reads = 0, mode = 'none';
    if (!S.some((x) => !x)) return { shards: S, reads, mode };
    for (let q = 0; q < l; q++) {
      const members = []; for (let j = q * gs; j < (q + 1) * gs; j++) members.push(j); members.push(k + q);
      const miss = members.filter((i) => !S[i]);
      if (miss.length === 1) { const p = new Uint8Array(len); members.forEach((i) => { if (i !== miss[0]) { xorInto(p, S[i]); reads++; } }); S[miss[0]] = p; mode = 'local'; }
    }
    if (S.some((x) => !x)) { // multi-failure in a group: fall back to a global decode over all survivors
      const data = decodeWith(lrcGen(k, l, g), S, k), full = lrcEncode(data, k, l, g);
      for (let i = 0; i < S.length; i++) if (!S[i]) S[i] = full[i];
      reads += k; mode = mode === 'local' ? 'local+global' : 'global';
    }
    return { shards: S, reads, mode };
  }

  // Cross-region failover model (1 tick = 1 s). Async: a write is safe only after `lagSec`; a region kill strands the tail.
  const RTT = { 'us-east': { 'us-west': 65, 'eu-west': 80, 'eu-north': 105, 'asia-se': 215 }, 'us-west': { 'eu-west': 140, 'eu-north': 160, 'asia-se': 170 }, 'eu-west': { 'eu-north': 25, 'asia-se': 160 }, 'eu-north': { 'asia-se': 190 } };
  const rtt = (a, b) => (a === b ? 1 : (RTT[a] && RTT[a][b]) || (RTT[b] && RTT[b][a]) || 150);
  const REGIONS = { 'us-east': 'US', 'us-west': 'US', 'eu-west': 'EU', 'eu-north': 'EU', 'asia-se': 'ASIA' };
  // residency: 'none' (any region) | 'continent' (same continent only) | 'strict' (never leaves home region)
  function pickReplica(home, residency) {
    const prefer = { 'us-east': 'us-west', 'us-west': 'us-east', 'eu-west': 'eu-north', 'eu-north': 'eu-west', 'asia-se': 'us-west' }[home];
    if (residency === 'strict') return null;
    if (residency === 'continent') { const same = Object.keys(REGIONS).filter((r) => r !== home && REGIONS[r] === REGIONS[home]); return same[0] || null; }
    return prefer;
  }
  function simulateFailover(o) {
    const { wps, lagSec, mode, killAt, T, home, residency } = o, replica = pickReplica(home, residency), sync = mode === 'sync' && !!replica;
    const backlog = [];
    for (let t = 0; t < T; t++) {
      const upto = Math.min(t + 1, killAt), written = wps * upto, replicated = replica ? wps * Math.max(0, upto - lagSec) : 0;
      backlog.push(sync ? 0 : written - replicated);
    }
    const written = wps * killAt, stranded = sync ? 0 : replica ? wps * Math.min(killAt, lagSec) : written;
    return { replica, written, replicated: written - stranded, lost: stranded, backlog, rpoSec: sync ? 0 : replica ? lagSec : Infinity, writeMs: sync ? rtt(home, replica) + 8 : 8, available: !!replica };
  }

  // Monthly storage $ for one tiering mix. prices are per raw GB-month.
  const PRICE = { hot: 0.08, warm: 0.012, cold: 0.003, coldRetrieve: 0.01 };
  const OVER = { hot: 3, warm: 14 / 10, cold: 18 / 14 };
  function tierCost(o) {
    const gb = o.PB * 1e6, h = gb * o.hotPct / 100, w = gb * o.warmPct / 100, cl = gb * (100 - o.hotPct - o.warmPct) / 100;
    const hot = h * OVER.hot * PRICE.hot, warm = w * OVER.warm * PRICE.warm, cold = cl * OVER.cold * PRICE.cold, retr = cl * (o.coldReadPct / 100) * PRICE.coldRetrieve;
    const total = hot + warm + cold + retr;
    return { hot, warm, cold, retr, total, allHot3x: gb * 3 * PRICE.hot, allHdd3x: gb * 3 * PRICE.warm };
  }
  const ALGO = { stripeLoss, schemeShape, durability, genMatrix, splitData, rsEncode, rsDecode, lrcEncode, lrcRepair, lrcGen, decodeWith, pickReplica, simulateFailover, tierCost, rtt };
  if (typeof globalThis !== 'undefined' && globalThis.__GD_TEST) globalThis.__GD_TEST.m15 = ALGO;

  /* ───────────────────────── page ───────────────────────── */
  const CODE = {
    rs: `// Reed-Solomon over GF(256): the same maths the visualiser below runs.
// Systematic generator G = [ I_k ; Cauchy(m×k) ]   (every k×k sub-matrix of G is invertible)
function encode(data /* k shards */, k, m) {
  const G = genMatrix(k, m);
  return data.concat(range(m).map(i =>                // parity_i[b] = XOR_j  G[k+i][j] · data_j[b]
    xorSum(range(k).map(j => gfMulBuf(G[k + i][j], data[j])))));
}
function reconstruct(shards /* some null */, k, m) {
  const alive = indicesWhereNotNull(shards).slice(0, k);   // ANY k survivors will do
  const inv = invert(alive.map(i => genMatrix(k, m)[i]));   // k×k Gauss-Jordan in GF(256)
  const data = range(k).map(j => xorSum(range(k).map(t => gfMulBuf(inv[j][t], shards[alive[t]]))));
  return encode(data, k, m);                                // re-derive the lost parity too
}`,
    go: `// Production: github.com/klauspost/reedsolomon (AVX2/NEON, ~10+ GB/s per core)
enc, _ := reedsolomon.New(10, 4)
shards, _ := enc.Split(chunk)          // 10 data shards
_ = enc.Encode(shards)                 // + 4 parity → 14 shards, 1.4× raw
shards[2], shards[11] = nil, nil       // two disks died
_ = enc.Reconstruct(shards)            // reads any 10 survivors
ok, _ := enc.Verify(shards)`,
    repair: `-- Repair scheduler: most-endangered stripes first.  (S4 'stripes' table from DESIGN.md)
SELECT stripe_id, scheme, shards_alive, shards_total - shards_alive AS lost
FROM   stripes
WHERE  state = 'degraded'
ORDER  BY (shards_alive - k) ASC,         -- margin left before data loss; 0 margin = emergency
          last_scrub_at ASC
LIMIT  500;                               -- throttle: repair traffic <= 20 % of node NIC, but margin 0 ignores the throttle`,
    geo: `-- Chunk index row (Bigtable/Spanner) after S5 — one logical chunk, two physical placements
chunk_id      = sha256(...)
placement     = { region: 'eu-west',  scheme: 'rs10_4', stripe_id: 8841, zones: [a,b,c] }   -- synchronous (the ack)
replica       = { region: 'eu-north', scheme: 'rs6_3',  stripe_id: 3307, zones: [a,b,c] }   -- async, lag SLO 60 s
residency     = 'EU'                                                                        -- policy of the owning org
-- Metadata (Spanner) is the commit point; it records a chunk as 'durable' only when placement is fsync'd in 3 zones.`,
  };

  const STYLE = `<style>
  .m-multi-region-durability .md-row { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin:6px 0; }
  .m-multi-region-durability .md-row label { font-size:12.5px; color:var(--muted); display:flex; gap:6px; align-items:center; }
  .m-multi-region-durability canvas.md-chart { width:100%; height:200px; display:block; background:#070b16; border:1px solid var(--border); border-radius:8px; }
  .m-multi-region-durability .md-grid2 { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  @media (max-width:900px){ .m-multi-region-durability .md-grid2 { grid-template-columns:1fr; } }
  .m-multi-region-durability .md-shards { display:flex; flex-wrap:wrap; gap:6px; margin:8px 0; }
  .m-multi-region-durability .md-sh { width:92px; border-radius:8px; border:1px solid var(--border); padding:5px 6px; cursor:pointer; background:#0d1424; font-family:var(--mono, monospace); font-size:11px; user-select:none; }
  .m-multi-region-durability .md-sh b { display:block; font-size:11px; margin-bottom:2px; }
  .m-multi-region-durability .md-sh.data b { color:#6cb4ff; } .m-multi-region-durability .md-sh.par b { color:#ffb454; } .m-multi-region-durability .md-sh.loc b { color:#b58cff; }
  .m-multi-region-durability .md-sh.dead { opacity:.45; border-color:#ff5d73; background:#2a0f16; text-decoration:line-through; }
  .m-multi-region-durability .md-sh.fixed { border-color:#3ddc97; box-shadow:0 0 0 1px #3ddc97 inset; }
  .m-multi-region-durability .md-big { font-size:26px; font-weight:700; }
  .m-multi-region-durability .md-reg { display:inline-block; min-width:110px; padding:8px 10px; margin:4px; border-radius:10px; border:1px solid var(--border); background:#0d1424; text-align:center; font-size:12px; }
  .m-multi-region-durability .md-reg.dead { background:#2a0f16; border-color:#ff5d73; }
  .m-multi-region-durability .md-reg.rep { border-color:#3ddc97; }
  .m-multi-region-durability .md-tbar { height:18px; border-radius:4px; display:inline-block; vertical-align:middle; }
  </style>`;

  CA.register({
    id: 'multi-region-durability',
    section: 'global',
    order: 150,
    title: 'Multi-Region & Durability',
    level: 'Expert',
    minutes: 40,
    labs: 4,
    tags: ['durability', 'erasure-coding', 'replication', 'geo-replication', 'tiering', 'residency'],
    summary: 'Eleven nines is a calculation, not a slogan: replication vs RS(k,m) vs LRC, repair time, geo copies, region failover with RPO, residency, and tier cost.',
    render(root, ctx) {
      root.innerHTML = STYLE + `
      <p class="lead">Stage S4→S5 problem: <b>"an acknowledged upload is never lost"</b>. Disks die every day, racks and whole regions die every few years. This page turns "11 nines" into arithmetic you can defend, then builds the storage, replication and failover design that meets it at 1 EB+.</p>

      <h2>What 11 nines actually means</h2>
      ${c.stats([
        { label: 'Durability target', value: '99.999999999 %', tone: 'good' },
        { label: 'Per-object loss / yr', value: '10⁻¹¹' },
        { label: 'Chunks at S5', value: '≈ 5×10¹¹' },
        { label: 'Expected chunk losses / yr', value: '≈ 5', tone: 'warn' },
      ])}
      <p>Nines are <b>per object</b>. With 500 B chunks even 11 nines loses a handful every year — which is why durability is paired with <b>integrity</b> (checksums, scrubbing, multiple independent copies) and why the metadata commit point only acknowledges bytes that are already on ≥ 3 failure domains.</p>
      ${c.table(['Concept', 'Availability', 'Durability'], [
        ['Question', '"Can I read it <i>now</i>?"', '"Will the bytes still exist in 10 years?"'],
        ['Target (Drive)', '99.99 % (52 min/yr)', '11 nines'],
        ['Killers', 'deploys, overload, network, region outage', 'correlated disk batches, bugs, operator error, bit rot'],
        ['Fix', 'redundancy + failover + load shedding', 'redundancy + <b>fast repair</b> + independence + verification'],
      ])}
      ${c.callout('key', 'The durability equation', `A stripe of <b>n</b> shards that tolerates <b>t</b> losses is lost only if <b>t+1</b> shards die <i>inside overlapping repair windows</i>:
        <div class="mono small" style="margin:6px 0">rate ≈ n·(n−1)···(n−t) · λ<sup>t+1</sup> · T<sup>t</sup> &nbsp; (λ = disk AFR/yr, T = repair time in years)</div>
        Redundancy buys the exponent <b>t</b>; <b>repair time T</b> is raised to that exponent. Halving repair time is worth one extra parity shard.`)}

      <h2>Lab 1 · Durability calculator</h2>
      ${c.lab('Replication vs erasure coding → nines', 'Pick a scheme, disk AFR and repair time. Watch nines, storage overhead and expected chunk losses per year. Toggle a geo copy.', `
        <div class="md-row">
          <label>Scheme <select id="md-c-type"><option value="rep">Replication ×r</option><option value="rs" selected>Reed-Solomon RS(k,m)</option><option value="lrc">LRC(k,l,g)</option></select></label>
          <label>r/k <input id="md-c-k" type="number" min="1" max="20" value="10" style="width:56px"></label>
          <label>m/l <input id="md-c-m" type="number" min="1" max="8" value="4" style="width:56px"></label>
          <label>g <input id="md-c-g" type="number" min="1" max="6" value="2" style="width:56px"></label>
          <label><input id="md-c-geo" type="checkbox"> + independent copy in 2nd region</label>
        </div>
        <div class="md-row">
          <label>Disk AFR <input id="md-c-afr" type="range" min="0.5" max="12" step="0.5" value="2"> <b id="md-c-afrv">2 %</b></label>
          <label>Repair time <input id="md-c-rep" type="range" min="1" max="336" step="1" value="12"> <b id="md-c-repv">12 h</b></label>
          <label>Chunks <select id="md-c-n"><option value="1e9">10⁹ (S2)</option><option value="5e11" selected>5×10¹¹ (S5)</option></select></label>
          <button class="btn btn-sm" id="md-c-presets">Cycle presets</button>
        </div>
        <div id="md-c-out"></div>
        <canvas id="md-c-chart" class="md-chart"></canvas>
        <div class="small muted">Chart: nines vs repair time (AFR as set). Try: 3× at 168 h repair vs RS(10,4) at 24 h.</div>`)}
      ${c.details('Deep dive · what this model ignores (and why real systems add margin)', `
        <ul class="small"><li><b>Correlation</b>: disks from one batch, one rack's PDU, one zone's network. EC shards must be spread over distinct <i>failure domains</i> — otherwise t is smaller than it looks.</li>
        <li><b>Latent errors</b>: a disk "alive" with rotten sectors. You discover it during repair — when you have no margin. Scrubbing keeps this probability tiny (module 16).</li>
        <li><b>Repair is not constant</b>: T grows when the cluster is busy or when many disks fail together (a bad firmware). Repair bandwidth is part of the durability budget.</li>
        <li><b>Software bugs</b> dominate real loss events. Independent copies in different regions with a different code path protect against this; the formula's "p²" for geo is optimistic — treat it as an upper bound.</li></ul>`)}

      <h2>Replication vs erasure coding</h2>
      ${c.table(['Scheme', 'Overhead', 'Tolerates', 'Read (healthy)', 'Repair 1 shard reads', 'Use'], [
        ['3× replication', '3.0×', '2 disks', '1 shard, any copy', '1× shard (copy)', 'S1–S3, hot tier, small chunks'],
        ['RS(6,3)', '1.5×', '3 shards', '1 data shard / full stripe', '6× shard', 'geo-replica tier (cheap)'],
        ['RS(10,4)', '1.4×', '4 shards', 'k shards in parallel', '<b>10× shard</b>', 'warm tier (default S4)'],
        ['RS(14,4)', '1.29×', '4 shards', '14 shards', '14× shard', 'cold / archive'],
        ['LRC(10,2,2)', '1.4×', '3 any, most 4', 'same as RS', '<b>5× shard</b> (local group)', 'warm at scale (Azure/Colossus-style)'],
      ])}
      <p>EC's hidden cost is <b>repair amplification</b>: rebuilding one 4 TB disk of RS(10,4) reads 40 TB across the network. LRC adds local XOR parities so most repairs read only a group of 5. Small objects (&lt; chunk ≈ 4 MiB across 10 shards = 400 KiB pieces) are bad for EC: too many IOPS and tiny seeks — so the hot tier stays 3×.</p>

      <h2>Lab 2 · Erasure-coding visualiser (real Reed-Solomon)</h2>
      ${c.lab('Encode · kill shards · reconstruct', 'This runs real GF(256) maths in your browser. Type text, choose a scheme, click shards to kill them, then reconstruct and verify bytes.', `
        <div class="md-row">
          <input id="md-e-text" type="text" value="Drive never loses an acked chunk." style="flex:1;min-width:240px">
          <select id="md-e-scheme">
            <option value="rep3">3× replication</option><option value="xor">XOR parity RS(4,1)</option><option value="rs42">RS(4,2)</option>
            <option value="rs63">RS(6,3)</option><option value="rs104" selected>RS(10,4)</option><option value="lrc">LRC(10,2,2)</option>
          </select>
        </div>
        <div class="md-row"><button class="btn btn-sm btn-danger" id="md-e-kill">Kill random shard</button><button class="btn btn-sm btn-danger" id="md-e-killm">Kill m shards</button>
          <button class="btn btn-sm btn-good" id="md-e-fix">Reconstruct</button><button class="btn btn-sm btn-ghost" id="md-e-reset">Reset</button><span id="md-e-status" class="small"></span></div>
        <div id="md-e-shards" class="md-shards"></div>
        <div id="md-e-log"></div>
        <div class="md-grid2"><div><canvas id="md-e-bw" class="md-chart"></canvas><div class="small muted">Bytes read to repair <b>one</b> lost 256 MiB shard.</div></div>
        <div id="md-e-note" class="small"></div></div>`)}
      ${c.code(CODE.rs, { lang: 'js', title: 'Reed-Solomon in 12 lines (idea)' })}
      ${c.tabs([{ label: 'Go (production)', html: c.code(CODE.go, { lang: 'go' }) }, { label: 'Repair scheduler SQL', html: c.code(CODE.repair, { lang: 'sql' }) }])}
      ${c.steps([
        { title: 'Disk dies (detected in &lt; 30 s)', html: 'Heartbeat + SMART + IO errors → node marked <code>suspect</code>; stripes with a shard there become <code>degraded</code>.' },
        { title: 'Prioritise', html: 'Order by remaining margin (<code>alive − k</code>). A stripe at margin 0 is repaired immediately, ignoring throttles.' },
        { title: 'Read k, decode, write 1', html: 'Reconstruct reads k shards (or a local group for LRC), writes the new shard to a <b>different failure domain</b>.' },
        { title: 'Verify + swap pointer', html: 'Checksum the new shard, update <code>stripes.shard_locations[]</code> atomically, only then drop the old reference.' },
      ])}

      <h2>Failure domains &amp; cells</h2>
      ${c.diagram(`  region eu-west
  ├─ zone a ── rack1 rack2 rack3 …   shard 0,1,2,3,(4)
  ├─ zone b ── rack1 rack2 rack3 …   shard 4,5,6,7,(8)
  └─ zone c ── rack1 rack2 rack3 …   shard 9,10,11,12,13
  placement rule: ≤ 5 shards per zone, ≤ 1 per rack, ≤ 1 per disk
  RS(10,4): lose a whole zone (≤ 5 shards)?  → needs ≤ 4. So use 3 zones with 4/5/5 and keep m=4 + zone-aware repair.`, 'RS(10,4) across zones: a zone loss must not exceed m shards')}
      <p><b>Cells</b> (S5) partition users into independent stacks of metadata + blob + sync capacity (e.g. 2 M users per cell). A bad deploy, poison workload or capacity exhaustion hits one cell; storage placement is cell-aware so a cell's repair traffic never starves another.</p>

      <h2>Geo-replication, failover &amp; residency</h2>
      ${c.table(['Option', 'Write latency', 'RPO on region loss', 'Cost / complexity'], [
        ['In-region only (3 zones)', 'lowest', 'region loss = <b>data loss/unavailable</b>', 'cheapest'],
        ['Async geo-replica (blobs)', 'lowest (local ack)', '= replication lag (≈ 30–120 s)', 'cheap; reconcile on failover'],
        ['Synchronous (Spanner-style Paxos quorum)', '+ RTT to a 2nd region (65–150 ms)', '<b>0</b>', 'metadata only — too slow/expensive for bytes'],
      ])}
      <p>Drive's split (S5): <b>metadata</b> (Spanner) is synchronously replicated, so the namespace never goes backwards. <b>Blobs</b> are replicated asynchronously — a manifest committed in the home region may reference chunks whose geo-copy is still in flight. That gap is the <b>RPO</b>; the metadata marks such files <code>geo_pending</code> until the replica acknowledges, and failover serves them read-only / "being restored" instead of dangling.</p>

      <h2>Lab 3 · Region failover &amp; data residency</h2>
      ${c.lab('Kill a region, measure RPO / RTO', 'Writes flow into the home region and replicate asynchronously (or synchronously). Kill the home region at t = 30 s. Residency policy decides where a replica may live.', `
        <div class="md-row">
          <label>Home <select id="md-f-home"><option>us-east</option><option selected>eu-west</option><option>asia-se</option></select></label>
          <label>Residency <select id="md-f-res"><option value="none">none (any region)</option><option value="continent" selected>same continent</option><option value="strict">strict: never leaves region</option></select></label>
          <label>Mode <select id="md-f-mode"><option value="async" selected>async blobs</option><option value="sync">synchronous quorum</option></select></label>
        </div>
        <div class="md-row">
          <label>Replication lag <input id="md-f-lag" type="range" min="1" max="180" value="45"> <b id="md-f-lagv">45 s</b></label>
          <label>Writes/s (this region) <input id="md-f-wps" type="range" min="100" max="20000" step="100" value="4000"> <b id="md-f-wpsv">4 000</b></label>
          <button class="btn btn-sm btn-danger" id="md-f-kill">Kill home region at t=30 s</button>
        </div>
        <div id="md-f-map"></div><div id="md-f-out"></div>
        <canvas id="md-f-chart" class="md-chart"></canvas>
        <div class="small muted">Chart: un-replicated backlog (writes only in the home region). At t=30 s the region dies — whatever is above zero is the RPO.</div>`)}
      ${c.code(CODE.geo, { lang: 'sql', title: 'Where the geo pointers live' })}
      ${c.callout('warn', 'Residency vs durability is a real trade', 'A strict single-region org gets <b>no</b> cross-region copy: durability relies on 3+ zones and region-loss means waiting for recovery. "Same continent" (EU ↔ EU) keeps GDPR happy and gives a geo copy. Customer-managed keys let an org additionally <b>crypto-shred</b> a region it wants to disavow.')}

      <h2>Tiering: hot, warm, cold</h2>
      ${c.table(['Tier', 'Data', 'Scheme', 'Media', 'First byte', '$/raw GB-mo'], [
        ['Hot', '&lt; 30 d, 70 % of reads', '3× replicated', 'SSD / fast HDD', '&lt; 50 ms', '≈ 0.08'],
        ['Warm', '30–90 d', 'RS(10,4)', 'HDD', '≈ 100 ms', '≈ 0.012'],
        ['Cold', '&gt; 90 d (90 % of bytes)', 'RS(14,4) / archive', 'dense HDD / tape', '1.5 s – minutes', '≈ 0.003 + retrieval'],
      ])}
      <h2>Lab 4 · Tiering cost model</h2>
      ${c.lab('What does tiering save?', 'Set the data size and how much sits in each tier. The cold-read slider models users re-opening old files (retrieval fees + latency).', `
        <div class="md-row">
          <label>Logical data <select id="md-t-pb"><option value="1">1 PB (S3)</option><option value="80">80 PB (S4)</option><option value="100" selected>100 PB</option><option value="1000">1 EB (S5)</option></select></label>
          <label>Hot % <input id="md-t-hot" type="range" min="1" max="60" value="4"> <b id="md-t-hotv">4 %</b></label>
          <label>Warm % <input id="md-t-warm" type="range" min="0" max="60" value="6"> <b id="md-t-warmv">6 %</b></label>
          <label>Cold re-read / mo <input id="md-t-cr" type="range" min="0" max="30" value="1"> <b id="md-t-crv">1 %</b></label>
        </div>
        <div id="md-t-out"></div>`)}

      ${c.dialogue([
        { who: 'i', text: 'You promise 11 nines. A chunk is on three disks — convince me that is enough.' },
        { who: 'bad', text: 'Three copies is the industry standard, S3 does it, so we are fine.' },
        { who: 'good', text: 'Replication factor is only the exponent. Durability = redundancy <i>and</i> repair speed <i>and</i> independence. With AFR 2 % and a 12 h repair, 3× gives ≈ 9–10 nines; RS(10,4) at 1.4× gives > 13 because it tolerates four losses. Placement across racks/zones makes failures independent, and the scrubber makes sure the survivors are actually readable.' },
        { who: 'i', text: 'EC rebuilds read 10× the data. Doesn\'t that blow your network when a rack dies?' },
        { who: 'good', text: 'Yes — that is the cost. We bound it three ways: LRC so single-shard repairs read 5 not 10; repair prioritised by margin and throttled except at margin 0; and hot data stays 3× so the common-case read never depends on a decode. A rack of 40 × 16 TB disks is 640 TB; at RS(10,4) that is ~6 PB of reads — budgeted as a fraction of east-west capacity.' },
        { who: 'i', text: 'Region eu-west burns down. What do users see?' },
        { who: 'good', text: 'Metadata is Spanner, quorum across regions: no loss, leader re-elects in seconds. Blobs failover to the paired EU region; files committed in the last ≈ lag seconds are <code>geo_pending</code>, served as "restoring" and recovered if the region comes back. RPO is the replication lag SLO (60 s), RTO minutes. For a strict-residency org with no in-policy peer, we stay read-only and say so — we never silently copy data out.' },
        { who: 'note', text: 'Staff signal: you state the failure model, quantify repair amplification and RPO, and surface the residency/durability conflict instead of hiding it.' },
      ], 'Interview · "Prove 11 nines"')}

      ${c.scenario({
        title: 'Correlated rack failure: 4 shards on one rack', severity: 'critical',
        context: 'RS(10,4) placement was done per node, not per rack, after a capacity rebalance.',
        symptoms: ['ToR switch fails', '4 shards of thousands of stripes vanish at once', 'stripes now at margin 0'],
        rootCause: 'The placement invariant (≤ 1 shard per rack) was violated by the balancer, so one fault removed t shards at once.',
        impact: 'Any further disk loss in those stripes = data loss. Durability dropped from 13 nines to ~3 for the affected stripes.',
        solutions: [
          { name: 'Emergency margin-0 repair', how: 'Repair scheduler sorts by <code>alive−k</code>, ignores throttles for margin 0, reads from other zones.', pros: ['Restores margin quickly'], cons: ['Spikes network'], when: 'Always, first minutes' },
          { name: 'Placement validator in the balancer', how: 'Reject any move that breaks rack/zone invariants; nightly audit job recomputes violations from <code>stripes</code>.', pros: ['Prevents recurrence'], cons: ['Slower rebalances'], when: 'Permanent fix' },
        ],
        takeaway: 'EC is only as strong as its independence assumptions — audit placement continuously.',
      })}
      ${c.scenario({
        title: 'Repair storm after a bad disk batch', severity: 'high',
        context: '600 drives from one manufacturing lot fail within 3 days.',
        symptoms: ['repair queue 40 PB', 'user download p99 triples', 'T (repair time) grows from 12 h to 5 days'],
        rootCause: 'Repair T is a function of cluster load; correlated failures raise both λ and T, and loss ~ T^t.',
        impact: 'Durability budget burns quadratically/quartically; read latency suffers from repair traffic.',
        solutions: [
          { name: 'Proactive drain of the suspect lot', how: 'Mark the batch <code>draining</code>, copy while still readable (cheap 1× reads, not EC decodes).', pros: ['No decode amplification'], cons: ['Needs early detection'], when: 'Known-bad lots' },
          { name: 'Repair QoS + temporary replication', how: 'Raise repair share to 40 %, shed background scans, temporarily keep a 3rd copy of most-endangered stripes.', pros: ['Bounded user impact'], cons: ['Temporary cost'], when: 'During the storm' },
        ],
        takeaway: 'Plan repair <i>capacity</i>, not just repair logic — it is part of durability.',
      })}
      ${c.scenario({
        title: 'Region loss with async replication', severity: 'high',
        context: 'eu-west is lost; geo-lag SLO was 60 s but was 5 min that day because of a congested link.',
        symptoms: ['users see files they uploaded 4 min ago as "unavailable"', 'metadata says committed, blob missing in eu-north'],
        rootCause: 'Manifest committed (sync metadata) before the chunk reached the geo replica (async blobs).',
        impact: 'Violates "acked upload is never lost" if the region is destroyed.',
        solutions: [
          { name: 'geo_pending state + honest UX', how: 'Mark versions whose chunks lack a replica ack; failover shows them restoring; alert if lag &gt; SLO.', pros: ['No dangling manifests'], cons: ['Some files temporarily unavailable'], when: 'Default' },
          { name: 'Sync-replicate critical classes', how: 'Org-level setting: ack only after the 2nd region (paid tier), +65–150 ms upload commit.', pros: ['RPO 0'], cons: ['Latency, cost'], when: 'Regulated customers' },
        ],
        takeaway: 'Say what RPO you offer, measure lag as an SLI, and make the system degrade honestly.',
      })}

      <h2>Hard follow-ups</h2>
      ${c.details('Why not just use 3× replication in two regions (6×)?', 'That is 6× raw vs ≈ 1.4× + 1.5× ≈ 2.9× for RS(10,4) in-region + RS(6,3) geo. At 1 EB that is hundreds of millions of dollars a year. 6× only makes sense for hot, small, latency-critical data.')}
      ${c.details('Does dedup make durability harder?', 'Yes: a chunk with refcount 10⁶ is a single point of failure for a million files. We give high-refcount chunks extra redundancy (+1 parity or a 3rd copy) and scrub them more often — durability scales with <i>blast radius</i>, not bytes.')}
      ${c.details('How do you verify the geo-replica is restorable?', 'Continuously: a sampler reads random chunks from the replica region, verifies sha256 = chunk_id, and drills a quarterly failover of a cell. A replica never read is a hope, not a copy.')}
      ${c.details('Why not LRC everywhere?', 'LRC costs slightly more raw storage for the same fault tolerance (extra local parities) and complicates placement. We pick it when repair bandwidth, not capacity, is the binding constraint — large warm tiers.')}

      ${c.quiz([
        { q: 'With 5×10¹¹ chunks at 11 nines of per-object durability, expected losses per year are about…', options: ['0', '≈ 5', '≈ 500', '≈ 5 million'], answer: 1, explain: '10⁻¹¹ × 5×10¹¹ = 5 chunks/yr: nines are per-object, so integrity and multiple independent copies still matter.' },
        { q: 'Halving repair time for a stripe that tolerates t = 4 losses improves loss rate by about…', options: ['2×', '4×', '16×', '256×'], answer: 2, explain: 'Loss rate ∝ T^t = T⁴, so halving T gives 2⁴ = 16×.' },
        { q: 'Repairing one lost shard in RS(10,4) reads…', options: ['1 shard', '4 shards', '10 shards', '14 shards'], answer: 2, explain: 'Any k = 10 survivors are needed to decode.' },
        { q: 'LRC(10,2,2) mainly improves…', options: ['storage overhead', 'repair bandwidth for single failures', 'write latency', 'residency'], answer: 1, explain: 'A lost data shard is rebuilt from its local group of 5 instead of 10 shards.' },
        { q: 'Why is blob replication across regions usually asynchronous?', options: ['Spanner cannot do it', 'Synchronous cross-region commit adds 65–150 ms and costs bandwidth for every byte', 'EC forbids it', 'CDNs require it'], answer: 1, explain: 'We sync-replicate small, critical metadata and async-replicate bulk bytes, accepting an RPO equal to the lag.' },
        { q: 'Strict data residency (never leaves a region) means…', options: ['no geo-replica; region loss ⇒ read-only/unavailable until recovery', 'replicate to any region but encrypt', 'only metadata is replicated', 'nothing changes'], answer: 0, explain: 'You can only use zones inside the region; durability leans on zone-level EC.' },
        { q: 'Which data goes to the cold tier?', options: ['everything > 4 MiB', 'bytes untouched > ~90 days (≈ 90 % of bytes)', 'only trash', 'chunks with refcount 1'], answer: 1, explain: 'Access recency drives tiering; cold chunks use RS(14,4) and cost ≈ 1/25th of hot per GB.' },
      ])}
      ${c.takeaways([
        '<b>Nines are per object</b>; at 5×10¹¹ chunks even 11 nines loses a few — add integrity checks.',
        'Loss rate ≈ n!/(n−t−1)! · λ<sup>t+1</sup> · T<sup>t</sup>: <b>parity count and repair time</b> dominate.',
        'RS(10,4) = 1.4× and 4-loss tolerance but 10× repair reads; LRC halves that; hot small data stays 3×.',
        'Place shards across racks/zones; audit invariants — correlation silently kills durability.',
        'Metadata sync, blobs async: RPO = geo lag; be honest with <code>geo_pending</code>.',
        'Residency is a first-class placement constraint, and it can cap your durability.',
        'Tiering (≈ 90 % cold) cuts storage cost by an order of magnitude versus all-hot 3×.',
      ])}
      <p class="muted small">Next: <a href="#/reliability-security-observability">Reliability, Security &amp; Observability →</a> · Previous: <a href="#/notifications-activity-feed">Notifications</a></p>`;

      /* ---------- Lab 1 ---------- */
      const $ = (s) => root.querySelector(s);
      const cfg = () => {
        const type = $('#md-c-type').value, a = +$('#md-c-k').value, b = +$('#md-c-m').value, g = +$('#md-c-g').value;
        if (type === 'rep') return { type, r: Math.max(1, a) };
        if (type === 'lrc') { const l = Math.max(1, b); return { type, k: Math.max(l, Math.round(a / l) * l), l, g }; }
        return { type, k: a, m: b };
      };
      const fmtNines = (x) => (x >= 30 ? '≥ 30' : x.toFixed(1));
      function calc() {
        const afr = +$('#md-c-afr').value / 100, rep = +$('#md-c-rep').value, geo = $('#md-c-geo').checked, s = cfg();
        $('#md-c-afrv').textContent = (afr * 100).toFixed(1) + ' %'; $('#md-c-repv').textContent = rep + ' h';
        const d = durability(s, afr, rep, geo), N = +$('#md-c-n').value, exp = d.p * N;
        const tone = d.nines >= 11 ? 'good' : d.nines >= 9 ? 'warn' : 'bad';
        $('#md-c-out').innerHTML = c.stats([
          { label: 'Durability (nines)', value: fmtNines(d.nines), tone },
          { label: 'Loss prob / object-yr', value: d.p < 1e-30 ? '≈ 0' : d.p.toExponential(1) },
          { label: 'Storage overhead', value: d.overhead.toFixed(2) + '×', tone: d.overhead > 3 ? 'bad' : d.overhead <= 1.6 ? 'good' : 'warn' },
          { label: 'Tolerates', value: d.t + ' of ' + d.n + ' shards' },
          { label: 'Expected losses / yr', value: exp < 0.01 ? '< 0.01' : sim.fmt(Math.round(exp * 100) / 100), tone: exp > 1 ? 'bad' : 'good' },
          { label: 'Repair reads (1 shard)', value: s.type === 'rep' ? '1×' : s.type === 'lrc' ? s.k / s.l + '×' : s.k + '×' },
        ]) + `<div class="small ${d.nines >= 11 ? 'good' : 'warn'}">${d.nines >= 11 ? '✔ meets the 11-nines target' : '✖ below the 11-nines target — add parity or cut repair time'}</div>`;
        const hrs = [1, 2, 4, 8, 12, 24, 48, 96, 168, 336], mk = (sc) => hrs.map((h) => durability(sc, afr, h, false).nines);
        sim.lineChart($('#md-c-chart'), { series: [{ name: '3× rep', color: '#ff5d73', data: mk({ type: 'rep', r: 3 }) }, { name: 'RS(6,3)', color: '#ffb454', data: mk({ type: 'rs', k: 6, m: 3 }) }, { name: 'RS(10,4)', color: '#3ddc97', data: mk({ type: 'rs', k: 10, m: 4 }) }, { name: 'yours', color: '#6cb4ff', data: mk(s) }], yMax: 24, yLabel: 'nines', xLabel: 'repair time: 1h → 336h (log-ish steps)', fmtY: (v) => v.toFixed(0) });
      }
      ['#md-c-type', '#md-c-k', '#md-c-m', '#md-c-g', '#md-c-geo', '#md-c-afr', '#md-c-rep', '#md-c-n'].forEach((s) => { $(s).addEventListener('input', calc); $(s).addEventListener('change', calc); });
      const presets = [['rep', 3, 1, 2, 12], ['rs', 6, 3, 2, 12], ['rs', 10, 4, 2, 12], ['lrc', 10, 2, 2, 12], ['rep', 3, 1, 2, 168], ['rs', 10, 4, 2, 168]]; let pi = 0;
      $('#md-c-presets').addEventListener('click', () => { const p = presets[pi++ % presets.length]; $('#md-c-type').value = p[0]; $('#md-c-k').value = p[1]; $('#md-c-m').value = p[2]; $('#md-c-g').value = p[3]; $('#md-c-rep').value = p[4]; calc(); });
      calc();

      /* ---------- Lab 2 ---------- */
      const SCHEMES = { rep3: { type: 'rep', r: 3 }, xor: { type: 'rs', k: 4, m: 1 }, rs42: { type: 'rs', k: 4, m: 2 }, rs63: { type: 'rs', k: 6, m: 3 }, rs104: { type: 'rs', k: 10, m: 4 }, lrc: { type: 'lrc', k: 10, l: 2, g: 2 } };
      let E = null; // {scheme, orig, shards, dead:Set, fixed:Set}
      const hex = (u) => Array.from(u.slice(0, 6)).map((x) => x.toString(16).padStart(2, '0')).join(' ');
      const elog = sim.logger($('#md-e-log'));
      function eEncode() {
        const s = SCHEMES[$('#md-e-scheme').value], bytes = Uint8Array.from(unescape(encodeURIComponent($('#md-e-text').value || ' ')), (ch) => ch.charCodeAt(0)); let shards, orig, labels;
        if (s.type === 'rep') { orig = [bytes]; shards = [bytes.slice(), bytes.slice(), bytes.slice()]; labels = ['copy A', 'copy B', 'copy C']; }
        else if (s.type === 'lrc') { orig = splitData(bytes, s.k); shards = lrcEncode(orig, s.k, s.l, s.g); labels = shards.map((_, i) => (i < s.k ? 'D' + i : i < s.k + s.l ? 'L' + (i - s.k) : 'G' + (i - s.k - s.l))); }
        else { orig = splitData(bytes, s.k); shards = rsEncode(orig, s.k, s.m); labels = shards.map((_, i) => (i < s.k ? 'D' + i : 'P' + (i - s.k))); }
        E = { s, bytes, orig, shards, labels, dead: new Set(), fixed: new Set(), full: shards.map((x) => x.slice()) };
        elog.clear(); elog.log(`encoded ${bytes.length} B → ${shards.length} shards × ${shards[0].length} B (${(shards.length * shards[0].length / bytes.length).toFixed(2)}× raw)`, 'info'); drawE();
      }
      function recoverable() {
        const s = E.s, S = E.shards.map((x, i) => (E.dead.has(i) ? null : x));
        try { if (s.type === 'rep') { if (!S.some(Boolean)) throw 0; } else if (s.type === 'lrc') lrcRepair(S, s.k, s.l, s.g); else rsDecode(S, s.k, s.m); return true; } catch (e) { return false; }
      }
      function drawE() {
        $('#md-e-shards').innerHTML = E.shards.map((sh, i) => {
          const kind = E.s.type === 'rep' ? 'data' : i < E.s.k ? 'data' : E.s.type === 'lrc' && i < E.s.k + E.s.l ? 'loc' : 'par';
          return `<div class="md-sh ${kind} ${E.dead.has(i) ? 'dead' : ''} ${E.fixed.has(i) ? 'fixed' : ''}" data-i="${i}" title="click to ${E.dead.has(i) ? 'revive (cheat)' : 'kill'}"><b>${E.labels[i]}</b>${E.dead.has(i) ? '✖ lost' : hex(sh)}</div>`;
        }).join('');
        const ok = recoverable(), st = $('#md-e-status'); st.className = 'small ' + (ok ? 'good' : 'bad');
        st.textContent = E.dead.size === 0 ? 'all shards healthy' : ok ? `${E.dead.size} lost — recoverable` : `${E.dead.size} lost — DATA LOSS (below k survivors)`;
        const mb = 256, s = E.s, per = s.type === 'rep' ? 1 : s.type === 'lrc' ? s.k / s.l : s.k;
        sim.barChart($('#md-e-bw'), { labels: ['3×', 'RS(6,3)', 'RS(10,4)', 'LRC(10,2,2)'], values: [1, 6, 10, 5].map((x) => x * mb), colors: ['#ff5d73', '#ffb454', '#6cb4ff', '#3ddc97'], fmt: (v) => v + ' MiB' });
        $('#md-e-note').innerHTML = `<b>${s.type === 'rep' ? '3× replication' : s.type === 'lrc' ? 'LRC(10,2,2)' : 'RS(' + s.k + ',' + s.m + ')'}</b>: overhead ${schemeShape(s).overhead.toFixed(2)}×, tolerates ${s.type === 'lrc' ? 'any 3 (most 4)' : schemeShape(s).t} losses, a one-shard repair reads <b>${per}×</b> shard size. Parity shards are XOR-sums over GF(256); with m = 1 it is plain XOR (RAID-5).`;
      }
      $('#md-e-shards').addEventListener('click', (ev) => { const el = ev.target.closest('.md-sh'); if (!el) return; const i = +el.dataset.i; E.dead.has(i) ? E.dead.delete(i) : E.dead.add(i); E.fixed.clear(); drawE(); });
      $('#md-e-kill').addEventListener('click', () => { const alive = E.shards.map((_, i) => i).filter((i) => !E.dead.has(i)); if (alive.length) { const i = alive[Math.floor(Math.random() * alive.length)]; E.dead.add(i); elog.log(`✖ shard ${E.labels[i]} lost`, 'err'); E.fixed.clear(); drawE(); } });
      $('#md-e-killm').addEventListener('click', () => { const m = E.s.type === 'rep' ? 2 : E.s.type === 'lrc' ? 3 : E.s.m; E.dead.clear(); const idx = E.shards.map((_, i) => i).sort(() => Math.random() - 0.5).slice(0, m); idx.forEach((i) => E.dead.add(i)); elog.log(`✖ killed ${m} shards: ${idx.map((i) => E.labels[i]).join(', ')}`, 'err'); E.fixed.clear(); drawE(); });
      $('#md-e-reset').addEventListener('click', eEncode);
      $('#md-e-fix').addEventListener('click', () => {
        if (!E.dead.size) { elog.log('nothing to repair', 'dim'); return; }
        const s = E.s, S = E.shards.map((x, i) => (E.dead.has(i) ? null : x)); let reads = 0, mode = '', out;
        try {
          if (s.type === 'rep') { out = S.map((x) => x || S.find(Boolean).slice()); reads = E.dead.size; mode = 'copy from a survivor'; }
          else if (s.type === 'lrc') { const r = lrcRepair(S, s.k, s.l, s.g); out = r.shards; reads = r.reads; mode = r.mode; }
          else { const r = rsDecode(S, s.k, s.m); out = r.shards; reads = r.reads; mode = 'decode from ' + s.k + ' survivors'; }
        } catch (e) { elog.log('✖ cannot reconstruct: ' + e.message, 'err'); return; }
        const same = out.every((x, i) => x.length === E.full[i].length && x.every((b, j) => b === E.full[i][j]));
        const data = s.type === 'rep' ? out[0] : new Uint8Array(out.slice(0, s.k).reduce((a, x) => a.concat(Array.from(x)), [])).slice(0, E.bytes.length);
        let text; try { text = decodeURIComponent(escape(String.fromCharCode.apply(null, data))); } catch (e) { text = '?'; }
        elog.log(`rebuilt ${E.dead.size} shard(s) via ${mode}; read ${reads} shard-reads (${reads * 256} MiB at 256 MiB shards)`, 'ok');
        elog.log(`bit-exact vs original: ${same ? '✔ yes' : '✖ NO'} · decoded text: “${text}”`, same ? 'ok' : 'err');
        E.fixed = new Set(E.dead); E.shards = out; E.dead = new Set(); drawE();
      });
      $('#md-e-text').addEventListener('input', eEncode); $('#md-e-scheme').addEventListener('change', eEncode);
      eEncode();

      /* ---------- Lab 3 ---------- */
      function failover() {
        const o = { wps: +$('#md-f-wps').value, lagSec: +$('#md-f-lag').value, mode: $('#md-f-mode').value, killAt: 30, T: 60, home: $('#md-f-home').value, residency: $('#md-f-res').value };
        $('#md-f-lagv').textContent = o.lagSec + ' s'; $('#md-f-wpsv').textContent = sim.fmt(o.wps);
        const r = simulateFailover(o);
        const regs = Object.keys(REGIONS);
        $('#md-f-map').innerHTML = regs.map((g) => `<span class="md-reg ${killed && g === o.home ? 'dead' : ''} ${g === r.replica ? 'rep' : ''}"><b>${g}</b><br>${g === o.home ? '🏠 home' : g === r.replica ? '📦 geo-replica' : '—'}${killed && g === o.home ? '<br>💥 down' : ''}</span>`).join('');
        const stranded = r.lost;
        $('#md-f-out').innerHTML = c.stats([
          { label: 'Geo replica', value: r.replica || 'none (residency)', tone: r.replica ? 'good' : 'bad' },
          { label: 'RPO', value: r.rpoSec === Infinity ? 'unbounded' : r.rpoSec + ' s', tone: r.rpoSec === 0 ? 'good' : r.rpoSec <= 60 ? 'warn' : 'bad' },
          { label: 'Writes stranded at kill', value: sim.fmt(stranded), tone: stranded ? 'bad' : 'good' },
          { label: 'Write commit latency', value: r.writeMs + ' ms', tone: r.writeMs > 50 ? 'warn' : 'good' },
          { label: 'Reads after failover', value: r.available ? 'served from ' + r.replica : 'UNAVAILABLE until region returns', tone: r.available ? 'good' : 'bad' },
        ]);
        sim.lineChart($('#md-f-chart'), { series: [{ name: 'un-replicated writes', color: '#ff5d73', data: r.backlog }], yLabel: 'writes at risk', xLabel: 't = 0…60 s (kill at 30)', fmtY: (v) => sim.fmt(Math.round(v)) });
      }
      let killed = false;
      ['#md-f-home', '#md-f-res', '#md-f-mode', '#md-f-lag', '#md-f-wps'].forEach((s) => { $(s).addEventListener('input', () => { killed = false; failover(); }); $(s).addEventListener('change', () => { killed = false; failover(); }); });
      $('#md-f-kill').addEventListener('click', () => { killed = true; failover(); });
      failover();

      /* ---------- Lab 4 ---------- */
      function tiers() {
        const hot = +$('#md-t-hot').value; let warm = +$('#md-t-warm').value; if (hot + warm > 99) warm = 99 - hot;
        const o = { PB: +$('#md-t-pb').value, hotPct: hot, warmPct: warm, coldReadPct: +$('#md-t-cr').value }, r = tierCost(o);
        $('#md-t-hotv').textContent = hot + ' %'; $('#md-t-warmv').textContent = warm + ' %'; $('#md-t-crv').textContent = o.coldReadPct + ' %';
        const usd = (v) => '$' + (v >= 1e6 ? (v / 1e6).toFixed(2) + ' M' : v >= 1e3 ? (v / 1e3).toFixed(0) + ' k' : v.toFixed(0));
        const mx = Math.max(r.allHot3x, r.allHdd3x, r.total), bar = (v, col, l) => `<div style="margin:4px 0"><span style="display:inline-block;width:190px" class="small">${l}</span><span class="md-tbar" style="width:${Math.max(2, v / mx * 55)}%;background:${col}"></span> <b>${usd(v)}/mo</b></div>`;
        $('#md-t-out').innerHTML = bar(r.allHot3x, '#ff5d73', 'All hot (3× SSD)') + bar(r.allHdd3x, '#ffb454', 'All 3× on HDD') + bar(r.total, '#3ddc97', `Tiered (${hot}/${warm}/${100 - hot - warm})`) +
          c.stats([{ label: 'Hot', value: usd(r.hot) }, { label: 'Warm RS(10,4)', value: usd(r.warm) }, { label: 'Cold RS(14,4)', value: usd(r.cold) }, { label: 'Cold retrieval', value: usd(r.retr), tone: r.retr > r.cold ? 'bad' : '' }, { label: 'Saving vs all-hot', value: ((1 - r.total / r.allHot3x) * 100).toFixed(0) + ' %', tone: 'good' }]) +
          `<div class="small muted">Raw $/GB-mo: hot ${PRICE.hot}, warm ${PRICE.warm}, cold ${PRICE.cold} (+${PRICE.coldRetrieve}/GB read). Illustrative prices — the ratios are the lesson.</div>`;
      }
      ['#md-t-pb', '#md-t-hot', '#md-t-warm', '#md-t-cr'].forEach((s) => { $(s).addEventListener('input', tiers); $(s).addEventListener('change', tiers); });
      tiers();
    },
  });
})();
