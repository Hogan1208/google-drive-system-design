/* Module 16 — Reliability, security & observability: bit-rot/scrubber, incident + SLO burn, envelope encryption & dedup trade-off, malware scan & abuse */
(function () {
  const { c, sim } = CA;

  /* ───────────────────────── pure algorithms (unit-tested in node via globalThis.__GD_TEST) ───────────────────────── */
  const CRC_T = (function () { const t = new Uint32Array(256); for (let i = 0; i < 256; i++) { let r = i; for (let j = 0; j < 8; j++) r = r & 1 ? (r >>> 1) ^ 0x82f63b78 : r >>> 1; t[i] = r >>> 0; } return t; })();
  function crc32c(bytes) { let r = 0xffffffff; for (let i = 0; i < bytes.length; i++) r = CRC_T[(r ^ bytes[i]) & 255] ^ (r >>> 8); return (r ^ 0xffffffff) >>> 0; }
  const K256 = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
  function sha256(bytes) {
    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19], l = bytes.length, padLen = (((l + 9 + 63) >> 6) << 6), m = new Uint8Array(padLen);
    m.set(bytes); m[l] = 0x80; const dv = new DataView(m.buffer); dv.setUint32(padLen - 4, (l * 8) >>> 0); dv.setUint32(padLen - 8, Math.floor((l * 8) / 4294967296));
    const w = new Uint32Array(64), rr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let o = 0; o < padLen; o += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4);
      for (let i = 16; i < 64; i++) { const s0 = rr(w[i - 15], 7) ^ rr(w[i - 15], 18) ^ (w[i - 15] >>> 3), s1 = rr(w[i - 2], 17) ^ rr(w[i - 2], 19) ^ (w[i - 2] >>> 10); w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0; }
      let [a, b, cc, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) { const S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25), ch = (e & f) ^ (~e & g), t1 = (h + S1 + ch + K256[i] + w[i]) | 0, S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22), mj = (a & b) ^ (a & cc) ^ (b & cc), t2 = (S0 + mj) | 0; h = g; g = f; f = e; e = (d + t1) | 0; d = cc; cc = b; b = a; a = (t1 + t2) | 0; }
      H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + cc) | 0; H[3] = (H[3] + d) | 0; H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
    }
    const out = new Uint8Array(32), ov = new DataView(out.buffer); H.forEach((x, i) => ov.setUint32(i * 4, x >>> 0)); return out;
  }
  const hexOf = (u) => Array.from(u).map((x) => x.toString(16).padStart(2, '0')).join('');
  const u8 = (s) => Uint8Array.from(unescape(encodeURIComponent(s)), (ch) => ch.charCodeAt(0));
  const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; a.forEach((x) => { o.set(x, p); p += x.length; }); return o; };
  // TOY stream cipher (SHA-256 in counter mode). Real systems: AES-256-GCM / XChaCha20-Poly1305.
  function toyEnc(key, nonce, data) {
    const out = new Uint8Array(data.length);
    for (let blk = 0; blk * 32 < data.length; blk++) { const ks = sha256(cat(key, nonce, Uint8Array.of(blk & 255, (blk >> 8) & 255))); for (let i = 0; i < 32 && blk * 32 + i < data.length; i++) out[blk * 32 + i] = data[blk * 32 + i] ^ ks[i]; }
    return out;
  }
  // mode: 'random' (per-user key, random nonce) | 'convergent' (key = H(m)) | 'server' (key = H(secret || H(m)), DupLESS-style key server)
  function encryptFor(mode, user, plain, serverSecret) {
    const h = sha256(plain);
    if (mode === 'random') { const key = sha256(u8('user-key:' + user)), nonce = sha256(u8('nonce' + Math.random() + user)).slice(0, 12); return hexOf(sha256(cat(nonce, toyEnc(key, nonce, plain)))); }
    const key = mode === 'convergent' ? h : sha256(cat(u8(serverSecret), h)); return hexOf(sha256(toyEnc(key, new Uint8Array(12), plain)));
  }

  // — bit rot / scrubber: day-stepped simulation —
  function rotInit(o) { const rand = sim.rng ? sim.rng(o.seed || 7) : mulberry(o.seed || 7); return { day: 0, bad: Array.from({ length: o.chunks }, () => new Array(o.replicas).fill(false)), served: 0, repaired: 0, lost: new Set(), detected: 0, ptr: 0, rand, hist: [], cum: [] }; }
  function mulberry(a) { return function () { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function rotStep(S, o) {
    const R = o.replicas, C = o.chunks, rnd = S.rand;
    for (let i = 0; i < C; i++) for (let r = 0; r < R; r++) if (!S.bad[i][r] && rnd() < o.flipRate) S.bad[i][r] = true;
    for (let k = 0; k < o.readsPerDay; k++) { // user reads hit a random replica
      const i = Math.floor(rnd() * C), r = Math.floor(rnd() * R);
      if (!S.bad[i][r]) continue;
      if (o.checksum) { S.detected++; const good = S.bad[i].findIndex((b) => !b); if (good >= 0) { S.bad[i][r] = false; S.repaired++; } else S.lost.add(i); } else S.served++;
    }
    if (o.scrubDays > 0 && o.checksum) { // the scrubber verifies checksums of cells on a rolling window
      const cells = C * R, n = Math.ceil(cells / o.scrubDays);
      for (let q = 0; q < n; q++) { const idx = S.ptr++ % cells, i = Math.floor(idx / R), r = idx % R; if (S.bad[i][r]) { S.detected++; if (S.bad[i].some((b) => !b)) { S.bad[i][r] = false; S.repaired++; } else S.lost.add(i); } }
    }
    for (let i = 0; i < C; i++) if (rnd() < o.churn) { // node churn: re-replicate a cell from a random source replica
      const dst = Math.floor(rnd() * R), src = Math.floor(rnd() * R);
      if (src === dst) continue;
      if (S.bad[i][src] && !o.checksum) S.bad[i][dst] = true; // corruption propagates when nobody checks
      else if (!S.bad[i][src]) S.bad[i][dst] = false;
    }
    S.day++; const badCells = S.bad.reduce((n, row) => n + row.filter(Boolean).length, 0), allBad = S.bad.filter((row) => row.every(Boolean)).length;
    S.hist.push(badCells); S.cum.push(S.served); S.allBad = allBad; return S;
  }

  // — incident / SLO burn model —
  const fmtN = (n) => (sim.fmt ? sim.fmt(n) : String(n));
  const BUDGET_RATE = 0.0001; // 99.99 % availability SLO
  const INC = {
    node: { name: 'Storage node loss', peak: 0.004, dur: 25, desc: '1 of 5 000 nodes: its replicas unreachable until repaired' },
    rack: { name: 'Rack loss', peak: 0.03, dur: 45, desc: '40 nodes at once: whole stripes degraded' },
    hot: { name: 'Hot chunk', peak: 0.02, dur: 40, desc: 'a viral 80 MB file saturates its 3 replicas' },
    meta: { name: 'Metadata shard overload', peak: 0.015, dur: 50, desc: 'one of 64 shards: a mega shared drive hammers it' },
    storm: { name: 'Reconnect storm', peak: 0.05, dur: 30, desc: '2 M sync clients reconnect after a gateway deploy' },
  };
  const MIT = {
    hedge: { label: 'Hedged / degraded reads', err: { node: 0.1, rack: 0.3, hot: 0.7 } },
    repair: { label: 'Margin-first repair QoS', dur: { node: 0.5, rack: 0.5 } },
    place: { label: 'Rack/zone-aware placement', err: { rack: 0.2 } },
    cache: { label: 'Edge cache + hot-chunk replication', err: { hot: 0.1 }, dur: { hot: 0.5 } },
    shed: { label: 'Priority load shedding', err: { meta: 0.3, storm: 0.4, hot: 0.6 } },
    jitter: { label: 'Jittered backoff + admission control', err: { storm: 0.1 }, dur: { storm: 0.4 } },
    mcache: { label: 'Metadata cache + shard split', err: { meta: 0.3 }, dur: { meta: 0.5 } },
    breaker: { label: 'Circuit breakers + retry budgets', err: { node: 0.8, rack: 0.8, hot: 0.8, meta: 0.6, storm: 0.7 } },
  };
  function simulateIncident(incs, mits, minutes) {
    const start = 5, err = new Array(minutes).fill(0);
    incs.forEach((id) => {
      const I = INC[id]; let ef = 1, df = 1;
      mits.forEach((m) => { const M = MIT[m]; if (M.err && M.err[id] != null) ef *= M.err[id]; if (M.dur && M.dur[id] != null) df *= M.dur[id]; });
      const dur = Math.max(4, Math.round(I.dur * df));
      for (let t = 0; t < minutes; t++) { let s = 0; if (t >= start) { const x = t - start; s = x < 3 ? (x + 1) / 3 : x < dur ? 1 : Math.exp(-(x - dur) / 3); } err[t] += I.peak * ef * s; }
    });
    for (let t = 0; t < minutes; t++) err[t] = Math.min(1, err[t]);
    const win = (n) => err.map((_, t) => { let s = 0; for (let k = Math.max(0, t - n + 1); k <= t; k++) s += err[k]; return s / n / BUDGET_RATE; });
    const burn5 = win(5), burn1h = win(60); let pageAt = -1; for (let t = 0; t < minutes; t++) if (burn5[t] > 14.4 && burn1h[t] > 14.4) { pageAt = t; break; }
    const budgetPct = err.reduce((a, b) => a + b, 0) / (BUDGET_RATE * 43200) * 100;
    return { err, burn5, burn1h, pageAt, budgetPct };
  }

  // — key hierarchy: blast radius / cost of an operation at a level (1 B users, 100 files each, 1.5 MB avg) —
  function keyImpact(level, op, cfg) {
    const users = cfg.users || 1e9, files = cfg.filesPerUser || 100, regions = cfg.regions || 10, avg = 1.5e6, wrapRate = cfg.wrapsPerSec || 2e5;
    const nFiles = { root: users * files, region: users * files / regions, tenant: files, file: 1 }[level];
    const nKeysBelow = { root: regions, region: users / regions, tenant: files, file: 0 }[level];
    const bytes = nFiles * avg;
    if (op === 'compromise') return { files: nFiles, bytes, work: 'rotate this key, then re-wrap ' + fmtN(nKeysBelow) + ' child keys', seconds: nKeysBelow / wrapRate };
    if (op === 'rotate') return level === 'file' ? { files: 1, bytes: avg, work: 're-encrypt the data (new DEK) — bytes are rewritten', seconds: avg / 1e9 } : { files: nFiles, bytes: 0, work: 're-wrap ' + fmtN(nKeysBelow) + ' child keys; ZERO data bytes rewritten', seconds: nKeysBelow / wrapRate };
    return { files: nFiles, bytes, work: level === 'root' ? 'destroys EVERYTHING — never an operation' : 'delete the key: ' + fmtN(nFiles) + ' files become unrecoverable in every replica & backup', seconds: 1 };
  }

  // — malware scan pipeline (1 tick = 1 s) —
  function simulateScan(o) {
    const rand = mulberry(o.seed || 3), q = [], rem = new Array(o.workers).fill(0), cur = new Array(o.workers).fill(null), pend = [], qlen = [], waits = [];
    let served = 0, blocked = 0, scanned = 0, total = 0;
    for (let t = 0; t < o.secs; t++) {
      const n = Math.floor(o.arrivalPerSec) + (rand() < o.arrivalPerSec % 1 ? 1 : 0);
      for (let i = 0; i < n; i++) { const f = { t, bad: rand() < o.malwarePct / 100, scanned: false, dl: t + Math.ceil(-Math.log(1 - rand()) * o.dlMeanSec) }; q.push(f); pend.push(f); total++; }
      for (let w = 0; w < o.workers; w++) {
        if (cur[w] && --rem[w] <= 0) { cur[w].scanned = true; waits.push(t - cur[w].t); scanned++; cur[w] = null; }
        if (!cur[w] && q.length) { cur[w] = q.shift(); rem[w] = Math.max(1, Math.round(o.scanSec * (0.5 + rand()))); }
      }
      for (let i = pend.length - 1; i >= 0; i--) { const f = pend[i]; if (f.dl <= t) { pend.splice(i, 1); if (f.bad) { if (o.mode === 'async' && !f.scanned) served++; else blocked++; } } }
      qlen.push(q.length);
    }
    waits.sort((a, b) => a - b);
    return { qlen, served, blocked, scanned, total, p95: waits.length ? waits[Math.floor(waits.length * 0.95)] : Infinity, backlog: q.length };
  }
  function tokenBucket(rate, burst, times) { let tokens = burst, last = 0, ok = 0, no = 0; times.forEach((t) => { tokens = Math.min(burst, tokens + (t - last) * rate); last = t; if (tokens >= 1) { tokens--; ok++; } else no++; }); return { ok, no }; }

  const ALGO = { crc32c, sha256, hexOf, u8, toyEnc, encryptFor, rotInit, rotStep, simulateIncident, INC, MIT, keyImpact, simulateScan, tokenBucket };
  if (typeof globalThis !== 'undefined' && globalThis.__GD_TEST) globalThis.__GD_TEST.m16 = ALGO;

  /* ───────────────────────── page ───────────────────────── */
  const CODE = {
    verify: `// Integrity at EVERY hop: the checksum computed at the edge must still match at the disk.
client:   chunk_id = sha256(chunk)                           // content address = end-to-end checksum
gateway:  verify sha256(body) == X-Chunk-Id  else 422        // never trust the network (TLS only proves transport)
storage:  write [ data | crc32c(data) per 64 KiB block ]     // per-block CRC, hardware-accelerated (SSE4.2 / ARM CRC)
read:     verify crc32c per block → verify sha256 on reconstruct (EC) → serve
scrubber: for every shard, every 14 days: read, verify crc, on mismatch → mark bad → repair from other shards`,
    envelope: `// Envelope encryption: data key (DEK) encrypts bytes; KMS key (KEK) only ever wraps small keys.
dek   = random(32)                                    // per file-version or per chunk-group
ct    = AES-256-GCM(dek, nonce, plaintext, aad=chunk_id||file_id)
wrap  = KMS.Encrypt(kek = 'projects/drive/eu/tenant-4711', dek)   // 60 B round-trip, KMS never sees the file
store ( ct , nonce , wrap, kek_version )              // wrap lives in metadata, ct in the blob store
// read:   dek = KMS.Decrypt(wrap) (cached 5 min in memory, per-process, never on disk)  → decrypt
// rotate: new KEK version → re-wrap all DEKs (background, rate-limited); data bytes untouched.`,
    alerts: `# Multi-window, multi-burn-rate (Google SRE Workbook). SLO 99.99 % reads → budget 0.01 % = 4.32 min / 30 d.
- alert: DriveReadFastBurn          # 2 % of budget in 1 h
  expr: (job:read_errors:ratio_rate1h > 14.4 * 0.0001) and (job:read_errors:ratio_rate5m > 14.4 * 0.0001)
  labels: { severity: page }
- alert: DriveReadSlowBurn          # 5 % in 6 h
  expr: (job:read_errors:ratio_rate6h > 6 * 0.0001) and (job:read_errors:ratio_rate30m > 6 * 0.0001)
  labels: { severity: page }
- alert: DurabilityScrubMismatch    # integrity SLIs are NOT averaged: any unrecoverable stripe pages
  expr: increase(scrub_unrecoverable_stripes_total[10m]) > 0
  labels: { severity: page }`,
    shed: `// Priority load shedding at the API gateway (per cell). Higher number = shed first.
const PRIORITY = { interactive_read: 0, interactive_write: 1, sync_poll: 2, thumbnail: 3, search_index: 4, bulk_import: 5, backfill: 6 };
function admit(req, load) {                       // load = CPU/queue-based 0..1.4 signal, updated every 100 ms
  const cutoff = load < 0.8 ? 7 : load < 1.0 ? 5 : load < 1.2 ? 3 : 1;   // shed lowest-value classes first
  if (PRIORITY[req.class] >= cutoff) return reject(429, { retryAfter: jitter(5, 30) });
  if (!retryBudget.take(req.client)) return reject(429);                  // ≤ 10 % of calls may be retries
  return pass();
}`,
    quota: `-- Quota: reserve at upload-session start (atomic), settle at commit, refund on abort/expiry. Never "check then write".
UPDATE quotas SET reserved = reserved + :bytes
WHERE  principal = :p AND used + reserved + :bytes <= hard_limit;       -- 0 rows → 403 quotaExceeded (before any bytes move)
-- commit: used += actual_new_bytes (dedup'd bytes are free to the user? product choice), reserved -= :bytes
-- abuse signals (async): bytes_in/h, distinct IPs per share link, % files that are encrypted archives, DMCA/CSAM hash hits`,
  };

  const STYLE = `<style>
  .m-reliability-security-observability .rs-row { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin:6px 0; }
  .m-reliability-security-observability .rs-row label { font-size:12.5px; color:var(--muted); display:flex; gap:6px; align-items:center; }
  .m-reliability-security-observability canvas.rs-chart { width:100%; height:190px; display:block; background:#070b16; border:1px solid var(--border); border-radius:8px; }
  .m-reliability-security-observability .rs-grid2 { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  @media (max-width:900px){ .m-reliability-security-observability .rs-grid2 { grid-template-columns:1fr; } }
  .m-reliability-security-observability .rs-cells { display:grid; grid-template-columns:repeat(40,1fr); gap:2px; margin:8px 0; }
  .m-reliability-security-observability .rs-cells i { display:block; height:7px; border-radius:2px; background:#1f6f4a; }
  .m-reliability-security-observability .rs-cells i.bad { background:#ff5d73; } .m-reliability-security-observability .rs-cells i.lost { background:#fff; }
  .m-reliability-security-observability .rs-chk { font-family:var(--mono, monospace); font-size:11.5px; word-break:break-all; }
  .m-reliability-security-observability .rs-mits { display:grid; grid-template-columns:repeat(auto-fit,minmax(230px,1fr)); gap:4px 12px; }
  .m-reliability-security-observability .rs-lvl { display:flex; gap:6px; flex-wrap:wrap; }
  .m-reliability-security-observability .rs-lvl button.on { outline:2px solid var(--accent, #6cb4ff); }
  </style>`;

  CA.register({
    id: 'reliability-security-observability',
    section: 'global',
    order: 160,
    title: 'Reliability, Security & Observability',
    level: 'Expert',
    minutes: 45,
    labs: 5,
    tags: ['checksums', 'scrubbing', 'kms', 'encryption', 'slo', 'incidents', 'malware', 'quota'],
    summary: 'Bit rot, scrubbers and end-to-end checksums; incident drills with SLO burn; envelope encryption vs dedup; malware scanning and abuse limits.',
    render(root, ctx) {
      root.innerHTML = STYLE + `
      <p class="lead">At S4–S5 something is always broken: a disk lies, a rack dies, a viral file melts three nodes. This page is the staff-level answer to <b>"how do you keep the promise when parts fail, bits flip and users misbehave?"</b> — with simulators you can break.</p>

      <h2>Corruption: bit rot, checksums and the scrubber</h2>
      ${c.stats([{ label: 'Silent corruption rate', value: '≈ 1 in 10¹⁴–10¹⁶ bits' }, { label: 'At 1 EB', value: 'a flipped sector every few minutes', tone: 'warn' }, { label: 'Scrub cycle', value: '14 days' }, { label: 'Checksums per hop', value: 'client · gateway · disk · EC decode' }])}
      <p>Disks lie in ways RAID never notices: <b>bit rot</b>, misdirected writes, lost writes, bad firmware, and <i>mercurial cores</i> (a CPU that computes wrong). Replication without verification just keeps three copies — one of them wrong. The defence is <b>content addressing + per-block CRCs + a scrubber</b>.</p>
      ${c.code(CODE.verify, { lang: 'text', title: 'Integrity chain' })}
      <h2>Lab 1 · Bit-rot &amp; scrubber simulator</h2>
      ${c.lab('Checksums vs silent corruption', 'One day per tick. 200 chunks × 3 replicas (green = healthy, red = rotten, white = all replicas bad = lost). Turn checksums and the scrubber on/off and watch what users are served.', `
        <div class="rs-row">
          <label><input id="rs-b-ck" type="checkbox" checked> checksums verified on read</label>
          <label>Scrub cycle <input id="rs-b-scrub" type="range" min="0" max="120" value="14"> <b id="rs-b-scrubv">14 d</b></label>
          <label>Rot rate <input id="rs-b-rate" type="range" min="10" max="300" value="150"> <b id="rs-b-ratev">1.50 % / replica·mo</b></label>
          <label>Node churn <input id="rs-b-ch" type="range" min="0" max="20" value="5"> <b id="rs-b-chv">0.5 % chunks/day</b></label>
        </div>
        <div class="rs-row"><button class="btn btn-sm btn-primary" id="rs-b-run">▶ Run 1 year</button><button class="btn btn-sm btn-ghost" id="rs-b-reset">Reset</button><button class="btn btn-sm" id="rs-b-flip">⚡ Flip 20 random bits now</button></div>
        <div id="rs-b-grid" class="rs-cells"></div><div id="rs-b-out"></div>
        <canvas id="rs-b-chart" class="rs-chart"></canvas>
        <div class="small muted">Chart: rotten replicas (red) and cumulative corrupt bytes served to users (orange).</div>
        <h4>Real CRC-32C on real bytes</h4>
        <div class="rs-row"><input id="rs-b-in" type="text" value="chunk 7f3a… bytes of your wedding video" style="flex:1;min-width:240px"><button class="btn btn-sm btn-danger" id="rs-b-bit">Flip one bit</button></div>
        <div class="rs-chk" id="rs-b-crc"></div>`)}
      ${c.callout('key', 'Why the scrubber must be rate-limited AND prioritised', 'A 14-day cycle over 1 EB reads ≈ 85 PB/day. Scrub uses idle disk bandwidth (≤ 10 %), reads are sequential, and stripes with <b>reduced redundancy</b> are scrubbed first — you find a rotten block <i>before</i> the repair that needs it.')}

      <h2>Failure modes &amp; load shedding</h2>
      ${c.table(['Failure', 'First signal', 'Blast radius', 'Mitigation'], [
        ['Storage node loss', 'heartbeat gap 30 s', '3×/EC shards on it', 'degraded read, repair queue (margin first)'],
        ['Rack / ToR loss', '40 nodes at once', 'many stripes at margin −1', 'rack-aware placement, hedged reads'],
        ['Hot chunk (viral link)', 'one blob 100× QPS', '3 replica nodes', 'CDN + replicate-on-heat + request coalescing'],
        ['Metadata shard overload', 'p99 ↑ on 1/64 shards', '1.5 % of users', 'cache, replicas, shed bulk, split shard'],
        ['Reconnect storm', '2 M sockets in 10 s', 'gateway + auth + DB', 'jittered backoff, admission control, server-sent retry-after'],
        ['KMS outage', 'decrypt 5xx', 'all reads that miss DEK cache', 'DEK cache, regional KMS, fail-closed'],
        ['Poison file (thumbnailer crash)', 'worker crash loop', 'one pipeline', 'quarantine after 2 crashes, sandbox'],
      ])}
      ${c.code(CODE.shed, { lang: 'js', title: 'Priority shedding + retry budgets' })}

      <h2>Lab 2 · Incident simulator &amp; SLO burn</h2>
      ${c.lab('Break the cell, keep the budget', 'Each tick is a minute; the incident starts at t = 5. Pick failures, toggle mitigations, and watch the 5-minute and 1-hour burn rates. A page needs BOTH windows above 14.4× (2 % of the 30-day budget in an hour).', `
        <div class="rs-row"><b class="small">Inject:</b>${Object.keys(INC).map((k) => `<label title="${INC[k].desc}"><input type="checkbox" class="rs-i-c" value="${k}" ${k === 'node' ? 'checked' : ''}> ${INC[k].name}</label>`).join('')}</div>
        <div class="rs-mits">${Object.keys(MIT).map((k) => `<label class="small"><input type="checkbox" class="rs-i-m" value="${k}"> ${MIT[k].label}</label>`).join('')}</div>
        <div class="rs-row"><button class="btn btn-sm" id="rs-i-none">All mitigations off</button><button class="btn btn-sm btn-good" id="rs-i-all">All on</button><button class="btn btn-sm btn-primary" id="rs-i-play">▶ Replay</button></div>
        <div id="rs-i-out"></div>
        <canvas id="rs-i-chart" class="rs-chart"></canvas>
        <div class="small muted">Lines: 5-min burn (blue), 1-hour burn (orange), page threshold 14.4× (red). Burn 1× = budget lasts exactly 30 days.</div>`)}
      ${c.code(CODE.alerts, { lang: 'yaml', title: 'Burn-rate alerts' })}
      ${c.table(['SLI', 'SLO', 'Notes'], [
        ['Read availability (data plane)', '99.99 %', 'successful / total range-GETs, per cell, excluding client 4xx'],
        ['Download TTFB', 'p50 &lt; 150 ms · p99 &lt; 600 ms', 'cold blob &lt; 1.5 s tracked separately'],
        ['Upload visibility', '≤ 1 s after last byte (p99 ≤ 3 s)', 'commit → listing'],
        ['Sync latency', 'p99 &lt; 15 s', 'change → notification on another device'],
        ['Durability / integrity', '0 unrecoverable stripes', 'never averaged; any non-zero pages'],
      ])}
      <p><b>Observability rules:</b> RED metrics per hop labelled by <code>cell</code>, <code>region</code>, <code>tier</code> — <b>never</b> <code>file_id</code> / <code>user_id</code> (cardinality). Traces carry <code>upload_id</code>/<code>change_id</code>; logs are structured and searchable by id. <b>Chaos</b>: weekly kill-a-node, monthly kill-a-rack, quarterly region drain; the mini-Drive server has chaos endpoints for the same drills.</p>

      <h2>Encryption, KMS &amp; the dedup trade-off</h2>
      <p>In transit: TLS 1.3 everywhere (client↔edge, and mTLS inside). At rest: every chunk encrypted with an AES-256-GCM <b>data key</b>, wrapped by a hierarchy of KMS keys. Operators can read neither bytes nor keys alone.</p>
      ${c.code(CODE.envelope, { lang: 'js', title: 'Envelope encryption' })}
      <h2>Lab 3 · Key hierarchy explorer</h2>
      ${c.lab('Blast radius, rotation cost, crypto-shred', 'Choose a level of the hierarchy and an event. See how many files are exposed, how many bytes must be rewritten, and how long it takes.', `
        <div class="rs-row"><div class="rs-lvl" id="rs-k-lvl">
          <button class="btn btn-sm" data-l="root">Root key (HSM)</button><button class="btn btn-sm" data-l="region">Region KEK</button><button class="btn btn-sm" data-l="tenant">Tenant / user KEK</button><button class="btn btn-sm" data-l="file">File DEK</button></div>
          <select id="rs-k-op"><option value="compromise">compromised</option><option value="rotate">routine rotation</option><option value="shred">delete (crypto-shred)</option></select></div>
        <div class="rs-row"><label>DEK granularity <select id="rs-k-gran"><option value="100">per file (100 / user)</option><option value="1">per user (1 / user)</option><option value="500">per chunk group (500 / user)</option></select></label></div>
        ${c.diagram(`  Root key (HSM, 1)  ──wraps──▶  Region KEK (×10)  ──wraps──▶  Tenant KEK (×1 B users)  ──wraps──▶  File DEK  ──encrypts──▶  chunks`)}
        <div id="rs-k-out"></div>`)}
      <h3>Dedup vs encryption: who holds the key?</h3>
      ${c.lab('Why per-user keys kill dedup — and what convergent encryption leaks', 'Alice and Bob upload the same file. Compare the stored ciphertext hash. Then play attacker Eve: she guesses a plaintext and tests whether it is already stored.', `
        <div class="rs-row"><label>Key mode <select id="rs-d-mode"><option value="random">per-user keys (random nonce)</option><option value="convergent">convergent: key = H(plaintext)</option><option value="server" selected>server-aided: key = H(secret ‖ H(plaintext))</option></select></label></div>
        <div class="rs-grid2"><label class="small">Alice's file<textarea id="rs-d-a" rows="2" style="width:100%">Q3 layoff list — confidential.xlsx</textarea></label><label class="small">Bob's file<textarea id="rs-d-b" rows="2" style="width:100%">Q3 layoff list — confidential.xlsx</textarea></label></div>
        <label class="small">Eve's guess (she can only upload and observe "was bytes sent?")<input id="rs-d-e" type="text" style="width:100%" value="Q3 layoff list — confidential.xlsx"></label>
        <div id="rs-d-out"></div>`)}
      ${c.table(['Design', 'Dedup scope', 'Storage at 100 PB logical', 'Leaks', 'Crypto-shred a user?'], [
        ['Per-user keys', 'within user only (≈ 10 %)', '≈ 90 PB', 'nothing cross-user', '✔ delete tenant KEK'],
        ['Convergent (key = H(m))', 'global (≈ 30 %)', '≈ 70 PB', '<b>confirmation-of-file</b>: anyone who can guess the file can test for it', '✘ key derivable from content'],
        ['Server-aided (key service)', 'global (≈ 30 %)', '≈ 70 PB', 'only to the provider; rate-limited oracle', '△ per-chunk keys stay while refcount &gt; 0'],
        ['Per-org scope + CMEK', 'within org (≈ 18 %)', '≈ 82 PB', 'nothing cross-org', '✔ customer revokes key'],
      ])}
      ${c.callout('info', 'What public sources suggest (and what is inferred)', 'Dropbox publicly documented disabling cross-account dedup side-channels after the 2011 hash-leak research; Google encrypts all data at rest with per-chunk keys wrapped by KMS (public); that Drive dedups <i>across</i> users is <b>inferred / unknown</b> — treat any specific claim as design, not fact.')}

      <h2>Malware scanning, quotas &amp; abuse</h2>
      ${c.steps([
        { title: 'Upload commits (bytes durable)', html: 'File is visible to its <b>owner</b> immediately; <code>scan_state = pending</code>.' },
        { title: 'Async scan', html: 'Worker pulls <code>scan-requests</code>: AV engines + ML + hash reputation, sandbox for office macros; large files scanned in parallel by chunk.' },
        { title: 'Gate on sharing', html: 'Pending/infected files <b>cannot be downloaded by others</b> (shared links, shared drives) — owner sees "scanning…"; infected → quarantined, owner warned.' },
        { title: 'Re-scan on signature update', html: 'New malware signatures trigger a background re-scan of recently shared files (priority by share count).' },
      ])}
      ${c.code(CODE.quota, { lang: 'sql', title: 'Quota reservation' })}
      <h2>Lab 4 · Scan pipeline &amp; abuse limiter</h2>
      ${c.lab('Scan queue, quarantine, and a token-bucket abuser', 'Top: how many infected files get served to other users before they are scanned (async vs blocking vs gating). Bottom: a per-user token bucket stops one abuser without hurting everyone else.', `
        <div class="rs-row">
          <label>Uploads/s <input id="rs-m-rate" type="range" min="5" max="300" value="40"> <b id="rs-m-ratev">40</b></label>
          <label>Scan workers <input id="rs-m-w" type="range" min="1" max="400" value="200"> <b id="rs-m-wv">200</b></label>
          <label>Scan time <input id="rs-m-t" type="range" min="1" max="30" value="4"> <b id="rs-m-tv">4 s</b></label>
          <label>Mode <select id="rs-m-mode"><option value="async">async, serve while pending ✘</option><option value="gate" selected>async + block pending for others</option></select></label>
        </div><div id="rs-m-out"></div><canvas id="rs-m-chart" class="rs-chart"></canvas>
        <h4>Per-user token bucket (rate / burst)</h4>
        <div class="rs-row"><label>Abuser req/s <input id="rs-m-ab" type="range" min="1" max="500" value="120"> <b id="rs-m-abv">120</b></label><label>Rate limit <input id="rs-m-lim" type="range" min="1" max="50" value="10"> <b id="rs-m-limv">10 /s</b></label></div>
        <div id="rs-m-tb"></div>`)}

      ${c.dialogue([
        { who: 'i', text: 'A user says a photo they uploaded last year is now garbage. How is that possible, and how do you prevent it?' },
        { who: 'bad', text: 'We keep three copies, so it should not happen. I would check the logs.' },
        { who: 'good', text: 'Three unverified copies protect against dead disks, not silent corruption. Every chunk is addressed by its SHA-256, per-block CRC-32C on disk, and a scrubber re-reads every shard every ~14 days, repairing from the other shards. Reads verify before serving, so a rotten replica becomes a retry, not garbage. If it still happened, I would know which hop broke the chain because each hop logs the checksum it saw.' },
        { who: 'i', text: 'Your KMS has a 30-minute outage. What happens?' },
        { who: 'good', text: 'Reads of recently touched files continue from the in-memory DEK cache (5 min TTL, jittered). Cold reads fail <b>closed</b> with 503 and Retry-After — we never fall back to unencrypted or to a stale wrap. New uploads use pre-fetched data keys from a local key pool, so writes continue for the pool\'s lifetime. KMS is regional with 3 zones, so the realistic failure is partial; we alert on cache-miss decrypt latency, not only errors.' },
        { who: 'i', text: 'A customer demands we delete their data "provably" from backups.' },
        { who: 'good', text: 'That is what the key hierarchy is for: destroy the tenant KEK (with its HSM audit record) and every wrapped DEK — in replicas, EC shards, geo-copies and backups — is unreadable instantly, without touching exabytes. The trade-off is that it only works if their data wasn\'t convergently deduplicated with others; for CMEK orgs we scope dedup to the org.' },
        { who: 'note', text: 'Staff signals: end-to-end integrity as a chain, honest fail-closed behaviour, and crypto-shredding as a design-time decision that constrains dedup.' },
      ], 'Interview · "Prove nothing is silently lost or leaked"')}

      ${c.scenario({
        title: 'Silent corruption from a bad NIC firmware', severity: 'critical',
        context: '3 % of nodes in one batch flip a bit in about 1 of 10⁸ packets; TCP checksums are weak enough to miss it.',
        symptoms: ['scrub mismatch rate ↑ 40×', 'user-visible "corrupt file" tickets', 'only chunks written through those nodes'],
        rootCause: 'Corruption was introduced in flight, <i>after</i> the gateway verified the body but before the disk CRC was computed.',
        impact: 'Replicas written together share the same corrupt bytes — a majority vote cannot find the truth.',
        solutions: [
          { name: 'End-to-end sha256 = chunk_id', how: 'Verify content address at the storage node <b>after</b> receiving, before ack; the client-computed hash is the truth.', pros: ['Catches any hop'], cons: ['CPU (offload to AES-NI/SHA ext)'], when: 'Always' },
          { name: 'Quarantine the batch + re-verify', how: 'Mark nodes untrusted, scrub everything they wrote in the window against chunk_id, repair from clean shards.', pros: ['Bounded blast radius'], cons: ['Heavy I/O'], when: 'Incident response' },
        ],
        takeaway: 'Checksums must cover the path, not the link: the content address is the only end-to-end checksum.',
      })}
      ${c.scenario({
        title: 'Reconnect storm after a gateway deploy', severity: 'high',
        context: 'A rolling deploy drops 2 M sync WebSockets within a minute.',
        symptoms: ['auth QPS ×40', 'metadata p99 4 s', 'clients retry every 1 s'],
        rootCause: 'Synchronised exponential backoff with no jitter; every client retries in lockstep, and each reconnect does an expensive full cursor scan.',
        impact: 'Self-inflicted outage that outlasts the deploy; error budget burns for an hour.',
        solutions: [
          { name: 'Jittered backoff + server-sent Retry-After', how: 'Full-jitter backoff; gateway returns 503 + random retry-after 0–120 s when over capacity; deploys drain connections slowly.', pros: ['Flattens the spike'], cons: ['Slower recovery for some'], when: 'Always' },
          { name: 'Cheap resume', how: 'Reconnect sends last cursor; server answers "no changes" from an in-memory high-water mark without touching the DB.', pros: ['Removes DB load'], cons: ['Needs per-user HWM cache'], when: 'S4+' },
        ],
        takeaway: 'Make the client a well-behaved citizen; the server must be able to push back.',
      })}
      ${c.scenario({
        title: 'Malware spread through a shared drive', severity: 'high',
        context: 'An infected macro doc is uploaded to a 50 k-member shared drive; the scanner queue is 20 min behind.',
        symptoms: ['downloads of an infected file by 3 000 members', 'scan queue depth rising'],
        rootCause: 'Files were downloadable by others while <code>scan_state = pending</code>.',
        impact: 'Org-wide infection; trust loss.',
        solutions: [
          { name: 'Gate pending files for non-owners', how: 'Serve only <code>clean</code> to others; small files get priority scan lane (&lt; 3 s typical).', pros: ['No exposure window'], cons: ['Shared files appear after scan latency'], when: 'Shared content' },
          { name: 'Retroactive quarantine', how: 'On new signature, re-scan recently shared files and revoke access + notify downloaders.', pros: ['Closes late detections'], cons: ['Support cost'], when: 'Always' },
        ],
        takeaway: 'Never let "fast to share" beat "safe to share"; make the scan lane autoscale with queue age, not CPU.',
      })}
      ${c.scenario({
        title: 'Hot chunk melts three nodes', severity: 'medium',
        context: 'A link to an 80 MB installer goes viral: 50 k req/s on one chunk id.',
        symptoms: ['3 storage nodes at 100 % NIC', 'p99 TTFB 8 s', 'retries amplify load'],
        rootCause: 'Placement maps a chunk to a fixed 3-node set; no layer absorbs fan-in.',
        impact: 'Timeouts for every other chunk on those nodes (noisy neighbour).',
        solutions: [
          { name: 'CDN + request coalescing', how: 'Cacheable signed URLs; edge collapses concurrent misses into one origin fetch.', pros: ['Origin sees ~1 req'], cons: ['ACL-aware cache keys'], when: 'Public/link-shared' },
          { name: 'Replicate on heat', how: 'Hot-chunk detector raises replica count to 8–16 and spreads them.', pros: ['Works for private heat'], cons: ['Detector latency'], when: 'Private data' },
        ],
        takeaway: 'Popularity is a read-path property; separate it from the durability layout.',
      })}

      <h2>Hard follow-ups</h2>
      ${c.details('Why not rely on RAID / ZFS scrubbing on each node?', 'Node-local checksums catch node-local rot, but not an in-flight corruption, a lost write that was acked, or a bug in the repair path. We still use them — the content-address check is an additional, end-to-end layer.')}
      ${c.details('How do you test that your alerting actually pages?', 'Game days + synthetic error injection through the same gateway; a "canary tenant" produces known traffic whose SLI is graded. Alerts without a regularly-fired test are assumed broken.')}
      ${c.details('KMS is a hard dependency — doesn\'t that violate 99.99 %?', 'Only if on the hot path per request. DEKs are cached, KMS is regional ×3 zones, and each region has a break-glass offline-wrapped key set. Availability of KMS must exceed the SLO of anything that decrypts.')}
      ${c.details('Scanning encrypted archives?', 'Cannot scan password-protected zips: treat as "unscannable" — owner-only by default, extra warning on share, size/rate limits tightened. Heuristics (entropy, many small encrypted archives) feed the abuse score.')}

      ${c.quiz([
        { q: 'Which is the best end-to-end integrity check for a chunk?', options: ['TCP checksum', 'RAID parity', 'SHA-256 content address verified at the storage node', 'Replica count'], answer: 2, explain: 'The content address is computed by the client and verified at the final hop — covers the whole path.' },
        { q: 'A page requires…', options: ['5-minute burn > 14.4 only', 'both 5-minute and 1-hour burn > 14.4', 'any error', '1-hour burn > 1'], answer: 1, explain: 'Multi-window: the long window proves it matters, the short window proves it is still happening.' },
        { q: 'Rotating a Region KEK should…', options: ['re-encrypt all data', 're-wrap child keys without rewriting data', 'delete all tenant keys', 'require downtime'], answer: 1, explain: 'That is the point of envelope encryption: re-wrap small keys, never data.' },
        { q: 'Convergent encryption allows…', options: ['crypto-shredding per user', 'confirmation-of-file attacks', 'no dedup', 'per-user keys'], answer: 1, explain: 'Anyone who can guess the plaintext can derive its ciphertext/key and test existence.' },
        { q: 'Pending-scan files should be…', options: ['served to everyone', 'only visible to the owner until clean', 'deleted', 'scanned only on download'], answer: 1, explain: 'Gate sharing on scan_state to close the exposure window.' },
        { q: 'Which label must NOT be on a fleet metric?', options: ['cell', 'region', 'file_id', 'tier'], answer: 2, explain: 'Unbounded cardinality kills the metrics store; use traces/logs for per-file detail.' },
        { q: 'During a KMS outage cold reads should…', options: ['fail open (unencrypted)', 'fail closed with Retry-After', 'use an old wrap forever', 'skip auth'], answer: 1, explain: 'Security fails closed; availability is protected by DEK caches and regional KMS.' },
      ])}
      ${c.takeaways([
        'Chain checksums end to end: <b>sha256 = chunk_id</b>, per-block CRC-32C, verify on read, scrub every ~14 days, repair margin-first.',
        'Mitigations (hedged reads, shedding, jitter, caches, breakers) cost almost nothing until the day they save the budget.',
        'Page on multi-window burn rates; integrity SLIs are never averaged.',
        'Envelope encryption: rotate by re-wrapping, destroy a KEK to crypto-shred.',
        'Dedup and encryption conflict: per-user keys lose dedup, convergent leaks — choose server-aided or scope by org.',
        'Gate sharing on scan state; rate-limit per principal with token buckets and reserve quota atomically.',
        'Fail closed on security dependencies, but cache so the dependency isn\'t on every request.',
      ])}
      <p class="muted small">Next: <a href="#/real-world-architectures">Real-world architectures →</a> · Previous: <a href="#/multi-region-durability">Multi-region &amp; durability</a></p>`;

      const $ = (s) => root.querySelector(s), $$ = (s) => Array.from(root.querySelectorAll(s));
      const on = (sel, ev, fn) => $$(sel).forEach((e) => e.addEventListener(ev, fn));

      /* ---------- Lab 1 ---------- */
      let S = null, timer = null;
      const ropts = () => ({ chunks: 200, replicas: 3, flipRate: +$('#rs-b-rate').value / 10000 / 30, readsPerDay: 60, checksum: $('#rs-b-ck').checked, scrubDays: +$('#rs-b-scrub').value, churn: +$('#rs-b-ch').value / 1000, seed: 11 });
      function rotLabels() { const o = ropts(); $('#rs-b-scrubv').textContent = o.scrubDays ? o.scrubDays + ' d' : 'off'; $('#rs-b-ratev').textContent = (+$('#rs-b-rate').value / 100).toFixed(2) + ' % / replica·mo (exaggerated ~1000× for visibility)'; $('#rs-b-chv').textContent = (o.churn * 100).toFixed(1) + ' % chunks/day'; }
      function rotDraw() {
        if (!S) S = rotInit(ropts());
        $('#rs-b-grid').innerHTML = S.bad.map((row) => (row.every(Boolean) ? row.map(() => '<i class="lost"></i>').join('') : row.map((b) => `<i class="${b ? 'bad' : ''}"></i>`).join(''))).join('').slice(0, 200 * 60);
        const lost = S.allBad || 0, bad = S.hist.length ? S.hist[S.hist.length - 1] : 0;
        $('#rs-b-out').innerHTML = c.stats([{ label: 'Day', value: S.day }, { label: 'Rotten replicas now', value: bad, tone: bad > 30 ? 'bad' : bad ? 'warn' : 'good' }, { label: 'Corrupt reads served to users', value: S.served, tone: S.served ? 'bad' : 'good' }, { label: 'Detected + repaired', value: S.repaired, tone: 'good' }, { label: 'Chunks with ALL replicas bad', value: lost, tone: lost ? 'bad' : 'good' }]);
        sim.lineChart($('#rs-b-chart'), { series: [{ name: 'rotten replicas', color: '#ff5d73', data: S.hist.length ? S.hist : [0, 0] }, { name: 'corrupt served', color: '#ffb454', data: S.cum.length ? S.cum : [0, 0] }], xLabel: 'day 0 → 365', yLabel: 'count', fmtY: (v) => (v % 1 ? v.toFixed(1) : v) });
      }
      function rotReset() { if (timer) { timer(); timer = null; } S = rotInit(ropts()); rotLabels(); rotDraw(); }
      on('#rs-b-ck, #rs-b-scrub, #rs-b-rate, #rs-b-ch', 'input', rotReset); on('#rs-b-ck', 'change', rotReset);
      $('#rs-b-reset').addEventListener('click', rotReset);
      $('#rs-b-run').addEventListener('click', () => { if (timer) return; rotReset(); const id = setInterval(() => { if (ctx.dead || S.day >= 365) { clearInterval(id); timer = null; return; } for (let k = 0; k < 5 && S.day < 365; k++) rotStep(S, ropts()); rotDraw(); }, 60); timer = () => clearInterval(id); ctx.onCleanup(() => clearInterval(id)); });
      $('#rs-b-flip').addEventListener('click', () => { for (let k = 0; k < 20; k++) { const i = Math.floor(S.rand() * 200), r = Math.floor(S.rand() * 3); S.bad[i][r] = true; } S.hist.push(S.bad.reduce((n, row) => n + row.filter(Boolean).length, 0)); S.cum.push(S.served); rotDraw(); });
      let demo = null;
      function crcDemo(flip) { const b = u8($('#rs-b-in').value); if (!demo || demo.src !== $('#rs-b-in').value) demo = { src: $('#rs-b-in').value, orig: crc32c(b), cur: b.slice() }; if (flip) { const i = Math.floor(Math.random() * demo.cur.length * 8); demo.cur[i >> 3] ^= 1 << (i & 7); demo.flipped = i; } const cur = crc32c(demo.cur); $('#rs-b-crc').innerHTML = `CRC-32C stored: <b>${demo.orig.toString(16).padStart(8, '0')}</b> · now: <b class="${cur === demo.orig ? 'good' : 'bad'}">${cur.toString(16).padStart(8, '0')}</b> ${cur === demo.orig ? '✔ match' : '✖ MISMATCH (bit ' + demo.flipped + ' flipped) → read from another replica, repair this one'}<br>sha256 = ${hexOf(sha256(demo.cur)).slice(0, 32)}…`; }
      $('#rs-b-bit').addEventListener('click', () => crcDemo(true)); $('#rs-b-in').addEventListener('input', () => crcDemo(false));
      rotReset(); crcDemo(false);

      /* ---------- Lab 2 ---------- */
      function incident() {
        const incs = $$('.rs-i-c').filter((e) => e.checked).map((e) => e.value), mits = $$('.rs-i-m').filter((e) => e.checked).map((e) => e.value);
        const r = simulateIncident(incs, mits, 120), peak = Math.max(...r.burn5);
        $('#rs-i-out').innerHTML = c.stats([{ label: 'Peak 5-min burn', value: peak.toFixed(1) + '×', tone: peak > 14.4 ? 'bad' : peak > 6 ? 'warn' : 'good' }, { label: 'Pager', value: r.pageAt >= 0 ? '🔔 PAGE at t=' + r.pageAt + ' min' : 'no page', tone: r.pageAt >= 0 ? 'bad' : 'good' }, { label: '30-day budget burnt', value: r.budgetPct.toFixed(1) + ' %', tone: r.budgetPct > 20 ? 'bad' : r.budgetPct > 5 ? 'warn' : 'good' }, { label: 'Active mitigations', value: mits.length + ' / ' + Object.keys(MIT).length }]);
        const cap = (a) => a.map((v) => Math.min(v, 200));
        sim.lineChart($('#rs-i-chart'), { series: [{ name: '5-min burn', color: '#6cb4ff', data: cap(r.burn5) }, { name: '1-hour burn', color: '#ffb454', data: cap(r.burn1h) }, { name: 'page 14.4×', color: '#ff5d73', data: r.burn5.map(() => 14.4) }], yMax: Math.max(30, Math.min(200, peak * 1.1)), yLabel: 'burn rate ×', xLabel: 'minutes 0 → 120', fmtY: (v) => v.toFixed(0) });
      }
      on('.rs-i-c, .rs-i-m', 'change', incident);
      $('#rs-i-none').addEventListener('click', () => { $$('.rs-i-m').forEach((e) => (e.checked = false)); incident(); });
      $('#rs-i-all').addEventListener('click', () => { $$('.rs-i-m').forEach((e) => (e.checked = true)); incident(); });
      $('#rs-i-play').addEventListener('click', () => { const full = simulateIncident($$('.rs-i-c').filter((e) => e.checked).map((e) => e.value), $$('.rs-i-m').filter((e) => e.checked).map((e) => e.value), 120); let t = 5; const id = setInterval(() => { if (ctx.dead || t >= 120) { clearInterval(id); incident(); return; } t += 4; sim.lineChart($('#rs-i-chart'), { series: [{ name: '5-min burn', color: '#6cb4ff', data: full.burn5.slice(0, t).map((v) => Math.min(v, 200)) }, { name: '1-hour burn', color: '#ffb454', data: full.burn1h.slice(0, t).map((v) => Math.min(v, 200)) }, { name: 'page 14.4×', color: '#ff5d73', data: full.burn5.slice(0, t).map(() => 14.4) }], yMax: Math.max(30, Math.min(200, Math.max(...full.burn5) * 1.1)), yLabel: 'burn rate ×', fmtY: (v) => v.toFixed(0) }); }, 80); ctx.onCleanup(() => clearInterval(id)); });
      incident();

      /* ---------- Lab 3 ---------- */
      let lvl = 'tenant';
      function keys() {
        $$('#rs-k-lvl button').forEach((b) => b.classList.toggle('on', b.dataset.l === lvl));
        const op = $('#rs-k-op').value, gran = +$('#rs-k-gran').value, r = keyImpact(lvl, op, { filesPerUser: gran });
        const sec = r.seconds < 1 ? '< 1 s' : r.seconds < 120 ? r.seconds.toFixed(0) + ' s' : r.seconds < 7200 ? (r.seconds / 60).toFixed(0) + ' min' : (r.seconds / 3600).toFixed(1) + ' h';
        const tone = op === 'compromise' ? (r.files > 1e9 ? 'bad' : r.files > 1e3 ? 'warn' : '') : '';
        $('#rs-k-out').innerHTML = c.stats([{ label: 'Objects affected', value: sim.fmt(r.files) + ' files', tone }, { label: 'Data bytes rewritten', value: op === 'rotate' && lvl !== 'file' ? '0 B' : op === 'shred' ? '0 B (unreadable)' : sim.fmtBytes(r.bytes), tone: op === 'rotate' && lvl !== 'file' ? 'good' : '' }, { label: 'Wall-clock (200 k wraps/s)', value: sec }]) + `<div class="small"><b>Action:</b> ${r.work}.</div>` + (lvl === 'root' && op === 'shred' ? '<div class="small bad">Never a routine operation: HSM quorum + offline ceremony.</div>' : '') + (op === 'compromise' ? '<div class="small muted">Exposure also requires the attacker to reach the ciphertext — defence in depth: key access is audited (Cloud Audit Logs) and IAM-gated per service.</div>' : '');
      }
      on('#rs-k-lvl button', 'click', (e) => { lvl = e.currentTarget.dataset.l; keys(); }); on('#rs-k-op, #rs-k-gran', 'change', keys); keys();
      function dedup() {
        const mode = $('#rs-d-mode').value, a = u8($('#rs-d-a').value), b = u8($('#rs-d-b').value), sec = 'server-secret-9f2';
        const ca = encryptFor(mode, 'alice', a, sec), cb = encryptFor(mode, 'bob', b, sec), same = ca === cb, stored = new Set([ca, cb]);
        const guess = u8($('#rs-d-e').value), ce = encryptFor(mode, 'eve', guess, sec), hit = stored.has(ce);
        $('#rs-d-out').innerHTML = `<div class="rs-chk">Alice stored: ${ca.slice(0, 24)}…<br>Bob stored: &nbsp;&nbsp;${cb.slice(0, 24)}…</div>` +
          c.stats([{ label: 'Dedup across users?', value: same ? 'YES — stored once' : 'NO — stored twice', tone: same ? 'good' : 'bad' }, { label: 'Eve learns file exists?', value: mode === 'server' ? 'NO (needs server key)' : hit ? 'YES — confirmation attack' : mode === 'random' ? 'NO' : 'no match', tone: mode === 'convergent' && hit ? 'bad' : 'good' }]) +
          `<div class="small muted">${mode === 'random' ? 'Random nonce + per-user key ⇒ identical plaintext → different ciphertext. Safe, but you store every copy.' : mode === 'convergent' ? 'Key = H(m) ⇒ deterministic. Eve encrypts her guess the same way and checks whether it is already stored (via dedup timing / "no upload needed").' : 'The key depends on a server secret: dedup still works inside the service, Eve cannot precompute ciphertexts, and the key server rate-limits oracle queries.'} (Toy cipher: SHA-256 counter mode; use AES-GCM in production.)</div>`;
      }
      on('#rs-d-mode', 'change', dedup); on('#rs-d-a, #rs-d-b, #rs-d-e', 'input', dedup); dedup();

      /* ---------- Lab 4 ---------- */
      function scan() {
        const o = { arrivalPerSec: +$('#rs-m-rate').value, workers: +$('#rs-m-w').value, scanSec: +$('#rs-m-t').value, malwarePct: 1, mode: $('#rs-m-mode').value, secs: 300, dlMeanSec: 20, seed: 5 };
        $('#rs-m-ratev').textContent = o.arrivalPerSec; $('#rs-m-wv').textContent = o.workers; $('#rs-m-tv').textContent = o.scanSec + ' s';
        const r = simulateScan(o), cap = o.workers / o.scanSec, util = o.arrivalPerSec / cap;
        $('#rs-m-out').innerHTML = c.stats([{ label: 'Scan capacity', value: cap.toFixed(1) + ' files/s' }, { label: 'Utilisation', value: (util * 100).toFixed(0) + ' %', tone: util > 1 ? 'bad' : util > 0.8 ? 'warn' : 'good' }, { label: 'p95 time to "clean"', value: r.p95 === Infinity ? '∞' : r.p95 + ' s', tone: r.p95 > 30 ? 'bad' : 'good' }, { label: 'Backlog after 5 min', value: sim.fmt(r.backlog), tone: r.backlog > 100 ? 'bad' : 'good' }, { label: 'Infected files served to others', value: r.served, tone: r.served ? 'bad' : 'good' }, { label: 'Infected downloads blocked', value: r.blocked, tone: 'good' }]);
        sim.lineChart($('#rs-m-chart'), { series: [{ name: 'scan queue', color: '#ffb454', data: r.qlen }], yLabel: 'files waiting', xLabel: '0 → 300 s', fmtY: (v) => Math.round(v) });
        const ab = +$('#rs-m-ab').value, lim = +$('#rs-m-lim').value; $('#rs-m-abv').textContent = ab; $('#rs-m-limv').textContent = lim + ' /s';
        const times = []; for (let i = 0; i < ab * 10; i++) times.push(i / ab); const tb = tokenBucket(lim, lim * 2, times), normal = tokenBucket(lim, lim * 2, Array.from({ length: 30 }, (_, i) => i * 0.33));
        $('#rs-m-tb').innerHTML = c.stats([{ label: 'Abuser: accepted / 10 s', value: tb.ok, tone: 'warn' }, { label: 'Abuser: 429 rejected', value: tb.no, tone: 'bad' }, { label: 'Normal user (3 req/s): rejected', value: normal.no, tone: normal.no ? 'bad' : 'good' }]) + '<div class="small muted">Token bucket: refill = rate, capacity = 2× burst. The abuser is clipped to the rate; a normal user never notices. Keys: per user, per IP, per link.</div>';
      }
      on('#rs-m-rate, #rs-m-w, #rs-m-t, #rs-m-mode, #rs-m-ab, #rs-m-lim', 'input', scan); on('#rs-m-mode', 'change', scan); scan();
    },
  });
})();
