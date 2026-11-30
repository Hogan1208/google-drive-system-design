/* Module 08 — Upload & download pipeline (real algorithms: resumable-upload state machine with retries/idempotency/commit/orphan GC, HMAC signed URLs, LRU range-cache, TCP throughput model) */
(function () {
  const { c, sim } = CA;
  const M = '.m-upload-download-pipeline';
  const MiB = 1048576;

  /* ===================================================================== */
  /* Algorithms (pure; tested in node by e2e/gd0708/test08.js)               */
  /* ===================================================================== */
  function mulberry(a) { return function () { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

  /* ---- SHA-256 / HMAC (sync, for signed URLs) ---- */
  const K = new Uint32Array([0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  const utf8 = (s) => { const e = unescape(encodeURIComponent(s)); const o = new Uint8Array(e.length); for (let i = 0; i < e.length; i++) o[i] = e.charCodeAt(i); return o; };
  function sha256(data) {
    const len = data.length, padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
    padded.set(data); padded[len] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 8, Math.floor(len / 0x20000000), false); dv.setUint32(padded.length - 4, (len << 3) >>> 0, false);
    const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]), w = new Uint32Array(64);
    for (let off = 0; off < padded.length; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) { const a = w[i - 15], b = w[i - 2]; w[i] = (w[i - 16] + (((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3)) + w[i - 7] + (((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10))) | 0; }
      let a = H[0], b = H[1], cc = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
        const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & cc) ^ (b & cc))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = cc; cc = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] += a; H[1] += b; H[2] += cc; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
    }
    const out = new Uint8Array(32), odv = new DataView(out.buffer); for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i], false); return out;
  }
  const hex = (u) => { let s = ''; for (let i = 0; i < u.length; i++) s += (u[i] < 16 ? '0' : '') + u[i].toString(16); return s; };
  const sha256hex = (s) => hex(sha256(typeof s === 'string' ? utf8(s) : s));
  function hmac(key, msg) {
    let k = typeof key === 'string' ? utf8(key) : key; if (k.length > 64) k = sha256(k);
    const ip = new Uint8Array(64), op = new Uint8Array(64); for (let i = 0; i < 64; i++) { ip[i] = (k[i] || 0) ^ 0x36; op[i] = (k[i] || 0) ^ 0x5c; }
    const m = typeof msg === 'string' ? utf8(msg) : msg, inner = new Uint8Array(64 + m.length); inner.set(ip); inner.set(m, 64);
    const o = new Uint8Array(96); o.set(op); o.set(sha256(inner), 64); return hex(sha256(o));
  }

  /* ---- signed URLs ---- */
  const canon = (r) => [r.method, r.path, r.expires, r.sha256, r.maxLen].join('\n');
  function signUrl(secret, r) { return { ...r, sig: hmac(secret, canon(r)) }; }
  /* what the storage front-end does with a request (never talks to the API tier) */
  function verifyRequest(secret, url, req, now) {
    if (req.method !== url.method) return { code: 403, why: 'SignatureDoesNotMatch (method is part of the signature)' };
    if (req.path !== url.path) return { code: 403, why: 'SignatureDoesNotMatch (path/key is signed)' };
    if (hmac(secret, canon({ method: req.method, path: req.path, expires: url.expires, sha256: url.sha256, maxLen: url.maxLen })) !== url.sig) return { code: 403, why: 'SignatureDoesNotMatch' };
    if (now > url.expires) return { code: 403, why: 'RequestExpired (now > X-Expires)' };
    if (req.body.length > url.maxLen) return { code: 413, why: 'EntityTooLarge (content-length-range is signed)' };
    if (sha256hex(req.body) !== url.sha256) return { code: 400, why: 'BadDigest (body sha256 ≠ signed checksum)' };
    return { code: 200, why: 'stored (idempotent PUT: same key, same bytes)' };
  }

  /* ---- resumable upload state machine (deterministic, virtual time in ms) ---- */
  class UploadSim {
    constructor(o) {
      this.o = Object.assign({ chunks: 40, chunkBytes: 4 * MiB, mbps: 100, rtt: 40, parallel: 4, streamCapMBps: 4, loss: 0.1, ackLoss: 0.05, idempotent: true, maxRetries: 6, backoffMs: 300, timeoutMs: 2000, ttlMs: 24 * 3600e3, seed: 1 }, o || {});
      this.rand = mulberry(this.o.seed); this.t = 0;
      const n = this.o.chunks;
      this.server = { state: 'open', stored: new Uint8Array(n), writes: new Uint16Array(n), receivedBytes: 0, createdAt: 0, committedAt: null, refs: 0, deleted: 0 };
      this.sweeper = { orphansDeleted: 0, orphanBytes: 0 };
      this.newClient();
      this.stats = { attempts: 0, drops: 0, ackLost: 0, retries: 0, bytesSent: 0, wasted: 0, dupWrites: 0, commitRejected: 0, resumes: 0, crashes: 0 };
      this.log = [];
    }
    newClient(queue) {
      const n = this.o.chunks;
      this.client = { alive: true, acked: new Uint8Array(n), queue: queue || Array.from({ length: n }, (_, i) => i), inflight: [], retry: [], attempts: new Uint8Array(n), committed: false, committing: 0, failed: false };
    }
    note(m) { this.log.push({ t: this.t, m }); if (this.log.length > 200) this.log.shift(); }
    storedCount() { let k = 0; for (const v of this.server.stored) if (v) k++; return k; }
    ackedCount() { let k = 0; for (const v of this.client.acked) if (v) k++; return k; }
    serverApply(idx) {
      const s = this.server;
      if (s.state !== 'open') return false;
      if (s.stored[idx]) {
        this.stats.dupWrites++;
        if (!this.o.idempotent) { s.receivedBytes += this.o.chunkBytes; s.writes[idx]++; this.note(`⚠ duplicate PUT chunk ${idx} applied twice (non-idempotent)`); } else this.note(`dup PUT chunk ${idx} → 200, no-op (same key+bytes)`);
        return true;
      }
      s.stored[idx] = 1; s.writes[idx] = 1; s.receivedBytes += this.o.chunkBytes; return true;
    }
    start(idx) {
      const o = this.o, cl = this.client;
      cl.attempts[idx]++; this.stats.attempts++; if (cl.attempts[idx] > 1) this.stats.retries++;
      const r = this.rand();
      const fate = r < o.loss ? 'drop' : r < o.loss + o.ackLoss ? 'ackloss' : 'ok';
      cl.inflight.push({ idx, rem: o.chunkBytes, setup: o.rtt, fate, dropAt: fate === 'drop' ? Math.floor(o.chunkBytes * (0.1 + 0.8 * this.rand())) : -1, sent: 0, wait: 0 });
    }
    backoff(idx) { const a = this.client.attempts[idx]; return this.o.backoffMs * Math.pow(2, Math.min(a - 1, 6)) * (0.5 + this.rand()); }
    tick(dt) {
      const o = this.o, cl = this.client, s = this.server;
      this.t += dt;
      if (!cl.alive || cl.committed || cl.failed || s.state !== 'open') return;
      for (let i = cl.retry.length - 1; i >= 0; i--) if (cl.retry[i].at <= this.t) { cl.queue.unshift(cl.retry[i].idx); cl.retry.splice(i, 1); }
      while (cl.inflight.length < o.parallel && cl.queue.length) this.start(cl.queue.shift());
      const active = cl.inflight.filter((f) => f.setup <= 0 && f.wait <= 0 && f.rem > 0);
      const share = Math.min((o.mbps * 1e6 / 8) / 1000 / Math.max(1, active.length), (o.streamCapMBps * 1e6) / 1000); // bytes/ms per stream
      for (let i = cl.inflight.length - 1; i >= 0; i--) {
        const f = cl.inflight[i];
        if (f.setup > 0) { f.setup -= dt; continue; }
        if (f.wait > 0) { f.wait -= dt; if (f.wait <= 0) { cl.inflight.splice(i, 1); this.failed(f.idx, 'timeout (no ack)'); } continue; }
        const b = share * dt; f.rem -= b; f.sent += b; this.stats.bytesSent += b;
        if (f.fate === 'drop' && f.sent >= f.dropAt) { this.stats.drops++; this.stats.wasted += f.sent; f.wait = o.timeoutMs * 0.25; this.note(`chunk ${f.idx}: connection reset at ${Math.round(f.sent / MiB * 10) / 10} MiB — partial discarded`); f.fate = 'dropped'; f.rem = 1; continue; }
        if (f.rem <= 0) {
          this.serverApply(f.idx);
          if (f.fate === 'ackloss') { this.stats.ackLost++; f.wait = o.timeoutMs; f.rem = 1; f.fate = 'acklost'; this.note(`chunk ${f.idx}: stored but 200 lost → client will time out`); }
          else { cl.acked[f.idx] = 1; cl.inflight.splice(i, 1); }
        }
      }
      if (!cl.inflight.length && !cl.queue.length && !cl.retry.length && this.ackedCount() === o.chunks && !cl.committing) { cl.committing = o.rtt * 2; }
      if (cl.committing > 0) { cl.committing -= dt; if (cl.committing <= 0) this.commit(); }
    }
    failed(idx, why) {
      const cl = this.client;
      if (cl.attempts[idx] >= this.o.maxRetries) { cl.failed = true; this.note(`chunk ${idx}: gave up after ${cl.attempts[idx]} attempts`); return; }
      const d = this.backoff(idx); cl.retry.push({ idx, at: this.t + d }); this.note(`chunk ${idx}: ${why} → retry #${cl.attempts[idx]} in ${Math.round(d)} ms (exp. backoff + jitter)`);
    }
    /* the commit point: ONE atomic metadata txn after verification */
    commit() {
      const s = this.server, o = this.o;
      const missing = o.chunks - this.storedCount();
      if (missing) { this.note(`COMMIT rejected 409: ${missing} chunks missing`); this.client.committing = 0; return false; }
      if (s.receivedBytes !== o.chunks * o.chunkBytes) { this.stats.commitRejected++; this.note(`COMMIT rejected 422: size ${s.receivedBytes} ≠ ${o.chunks * o.chunkBytes} (a retry was applied twice)`); this.client.failed = true; this.client.committing = 0; return false; }
      s.state = 'committed'; s.committedAt = this.t; s.refs = o.chunks; this.client.committed = true;
      this.note('COMMIT ok → manifest + file_versions + changes in one txn; file is visible'); return true;
    }
    crash() { this.stats.crashes++; this.client.alive = false; this.client.inflight = []; this.client.retry = []; this.client.queue = []; this.note('💥 client crashed — in-flight chunks lost, local state gone'); }
    /* resume: GET session status (bitmap) → upload only what the server lacks */
    resume() {
      if (this.server.state !== 'open') { this.note('resume refused: session ' + this.server.state); return false; }
      const missing = []; for (let i = 0; i < this.o.chunks; i++) if (!this.server.stored[i]) missing.push(i);
      this.stats.resumes++; this.newClient(missing);
      for (let i = 0; i < this.o.chunks; i++) if (this.server.stored[i]) this.client.acked[i] = 1;
      this.note(`RESUME: server bitmap says ${this.o.chunks - missing.length}/${this.o.chunks} stored → ${missing.length} to send`); return true;
    }
    abort() { this.client.alive = false; this.client.inflight = []; if (this.server.state === 'open') { this.server.state = 'aborted'; this.note('session ABORTED by user — stored chunks become orphans'); } }
    advanceClock(ms) { this.t += ms; this.sweep(); }
    /* orphan sweeper: expired/aborted sessions → delete unreferenced chunks */
    sweep() {
      const s = this.server;
      if (s.state === 'open' && this.t - s.createdAt >= this.o.ttlMs) { s.state = 'expired'; this.note('session EXPIRED (TTL) → eligible for cleanup'); }
      if ((s.state === 'aborted' || s.state === 'expired') && s.refs === 0) {
        let n = 0; for (let i = 0; i < this.o.chunks; i++) if (s.stored[i]) { s.stored[i] = 0; n++; }
        if (n) { s.deleted += n; this.sweeper.orphansDeleted += n; this.note(`SWEEPER deleted ${n} orphan chunks (${n * this.o.chunkBytes / MiB} MiB) — refs = 0`); }
      }
    }
    orphanCount() { return this.server.refs === 0 && this.server.state !== 'open' ? this.storedCount() : 0; }
    done() { return this.client.committed || this.client.failed; }
  }
  function runToEnd(sim, maxMs, dt) { dt = dt || 20; let g = 0; while (!sim.done() && sim.t < (maxMs || 3600e3) && g++ < 1e7) sim.tick(dt); return sim; }

  /* ---- LRU byte cache + CDN/range simulation ---- */
  class LRU {
    constructor(cap) { this.cap = cap; this.size = 0; this.m = new Map(); }
    has(k) { if (!this.m.has(k)) return false; const v = this.m.get(k); this.m.delete(k); this.m.set(k, v); return true; }
    put(k, bytes) { if (bytes > this.cap) return; if (this.m.has(k)) { this.size -= this.m.get(k); this.m.delete(k); } this.m.set(k, bytes); this.size += bytes; while (this.size > this.cap) { const [kk, v] = this.m.entries().next().value; this.m.delete(kk); this.size -= v; } }
  }
  function genWorkload(o) {
    const r = mulberry(o.seed || 3), files = [];
    for (let i = 0; i < o.files; i++) { const g = Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(2 * Math.PI * r()); files.push(Math.max(1, Math.min(400, Math.round(2 * Math.exp(1.1 * g)))) * 4 * MiB / 2 | 0); }
    const w = []; let tot = 0; for (let i = 0; i < o.files; i++) { w.push(1 / Math.pow(i + 1, o.zipf)); tot += w[i]; }
    const cum = []; let acc = 0; for (const x of w) { acc += x / tot; cum.push(acc); }
    const pick = () => { const u = r(); let lo = 0, hi = cum.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < u) lo = m + 1; else hi = m; } return lo; };
    const reqs = [];
    for (let i = 0; i < o.requests; i++) {
      const f = pick(), size = files[f];
      if (r() < o.fullShare) reqs.push({ f, start: 0, end: size });
      else { const len = Math.min(size, Math.round((0.25 + r() * 3) * MiB)); const start = o.alignedClient ? Math.floor((r() * Math.max(1, size - len)) / (4 * MiB)) * 4 * MiB : Math.floor(r() * Math.max(1, size - len)); reqs.push({ f, start, end: Math.min(size, start + len) }); }
    }
    return { files, reqs };
  }
  /* mode 'exact': key = file:start-end ; 'aligned': key = file:chunkIdx and miss fetches whole 4 MiB chunks */
  function cdnRun(wl, mode, capBytes, series) {
    const cache = new LRU(capBytes), C = 4 * MiB; let served = 0, origin = 0, hitReq = 0; const out = [];
    wl.reqs.forEach((q, i) => {
      const len = q.end - q.start; served += len;
      if (mode === 'exact') { const k = q.f + ':' + q.start + '-' + q.end; if (cache.has(k)) hitReq++; else { origin += len; cache.put(k, len); } }
      else {
        let miss = 0; const a = Math.floor(q.start / C), b = Math.floor((q.end - 1) / C);
        for (let ci = a; ci <= b; ci++) { const k = q.f + ':' + ci; const clen = Math.min(C, wl.files[q.f] - ci * C); if (!cache.has(k)) { miss++; origin += clen; cache.put(k, clen); } }
        if (!miss) hitReq++;
      }
      if (series && (i + 1) % series === 0) out.push(1 - origin / served);
    });
    return { byteHit: 1 - origin / served, reqHit: hitReq / wl.reqs.length, origin, served, series: out };
  }

  /* ---- transfer-time model ---- */
  function transfer(o) {
    const MSS = 1460, link = o.linkMbps * 1e6 / 8, rtt = o.rttMs / 1000;
    const win = (o.rwndKiB || 256) * 1024 / rtt;
    const mathis = o.loss > 0 ? (MSS * 1.22) / (rtt * Math.sqrt(o.loss)) : Infinity;
    const perStream = Math.min(win, mathis, link), agg = Math.min(link, o.streams * perStream);
    const chunks = Math.ceil(o.sizeBytes / o.chunkBytes);
    const pf = Math.min(0.9, o.chunkFail || 0), retryBytes = o.sizeBytes * pf / (1 - pf);
    const netSec = (o.sizeBytes + retryBytes) / agg + (chunks * 2 * rtt) / Math.max(1, o.streams);
    const hashSec = o.sizeBytes / ((o.hashMBps || 1500) * 1e6);
    const total = Math.max(netSec, hashSec);
    const bottleneck = agg >= link * 0.999 ? 'link' : perStream === win && win <= mathis ? 'TCP window / RTT' : 'loss (Mathis)';
    return { chunks, perStream, agg, netSec, hashSec, total, bottleneck, util: agg / link, retryBytes, manifestBytes: chunks * 32, effMBps: o.sizeBytes / total / 1e6 };
  }

  const algo = { sha256hex, hmac, signUrl, verifyRequest, UploadSim, runToEnd, LRU, genWorkload, cdnRun, transfer, mulberry };
  CA.algo = CA.algo || {}; CA.algo.pipeline = algo;

  const css = `<style>
    ${M} .up-two { display:grid; grid-template-columns: minmax(280px,1.1fr) 1fr; gap:14px; align-items:start; }
    @media (max-width: 1000px) { ${M} .up-two { grid-template-columns:1fr; } }
    ${M} .up-two > div { min-width:0; }
    ${M} .up-grid i { overflow:hidden; }
    ${M} .up-ctl { display:flex; flex-wrap:wrap; gap:8px 14px; align-items:center; margin:6px 0; font-size:13px; }
    ${M} .up-ctl label { display:flex; gap:6px; align-items:center; }
    ${M} .up-ctl input[type=range] { width:110px; }
    ${M} .up-grid { display:grid; grid-template-columns: repeat(10, minmax(0,1fr)); gap:4px; margin:6px 0; }
    ${M} .up-grid i { aspect-ratio:2.4; font-size:11px; border-radius:3px; background:#1e293b; border:1px solid #334155; font-style:normal; color:#64748b; display:flex; align-items:center; justify-content:center; }
    ${M} .up-grid i.acked { background:#14532d; border-color:#16a34a; color:#bbf7d0; }
    ${M} .up-grid i.fly { background:#1e3a8a; border-color:#3b82f6; color:#bfdbfe; animation: up-pulse .8s infinite alternate; }
    ${M} .up-grid i.stored { background:#713f12; border-color:#eab308; color:#fef08a; }
    ${M} .up-grid i.orphan { background:#7f1d1d; border-color:#ef4444; color:#fecaca; }
    ${M} .up-grid i.retry { background:#4c1d95; border-color:#a78bfa; color:#ddd6fe; }
    @keyframes up-pulse { from { opacity:.55 } to { opacity:1 } }
    ${M} .up-legend { display:flex; flex-wrap:wrap; gap:4px 12px; font-size:11.5px; color:var(--muted); }
    ${M} .up-legend i { display:inline-block; width:11px; height:11px; border-radius:3px; vertical-align:-2px; margin-right:4px; }
    ${M} .up-log { max-height:230px; overflow:auto; font-size:12px; }
    ${M} .up-bar { height:12px; border-radius:6px; background:#1e293b; overflow:hidden; border:1px solid var(--border); }
    ${M} .up-bar b { display:block; height:100%; background:linear-gradient(90deg,#16a34a,#22c55e); width:0; }
    ${M} .up-seq { width:100%; background:var(--bg2); border:1px solid var(--border); border-radius:10px; }
    ${M} .up-seq .st { opacity:.35; transition:opacity .25s; } ${M} .up-seq .st.on { opacity:1; }
    ${M} canvas.up-chart { width:100%; height:190px; display:block; background:var(--bg2); border:1px solid var(--border); border-radius:8px; }
    ${M} .up-url { font-family:var(--mono); font-size:11.5px; background:#050913; border:1px solid var(--border); border-radius:8px; padding:8px; word-break:break-all; margin:6px 0; }
    ${M} .up-url b { color:#fde68a; }
    ${M} select, ${M} input[type=number] { max-width:230px; }
    ${M} .up-verdict { padding:8px 10px; border-radius:8px; font-family:var(--mono); font-size:12.5px; margin-top:6px; border:1px solid var(--border); }
    ${M} .up-verdict.ok { background:#0b2a1c; border-color:#166534; } ${M} .up-verdict.no { background:#2a0b0b; border-color:#991b1b; }
  </style>`;
  const fmtB = (n) => sim.fmtBytes(n);
  const fmtDur = (s) => (s < 90 ? s.toFixed(1) + ' s' : s < 5400 ? (s / 60).toFixed(1) + ' min' : s < 172800 ? (s / 3600).toFixed(1) + ' h' : (s / 86400).toFixed(1) + ' days');

  CA.register({
    id: 'upload-download-pipeline',
    section: 'journey',
    order: 80,
    title: 'Upload & Download Pipeline',
    level: 'Expert',
    minutes: 40,
    labs: 4,
    tags: ['resumable-upload', 'idempotency', 'signed-url', 'cdn', 'range', 'bandwidth', 'commit', 'orphans'],
    summary: 'Move a 5 TB file over a flaky link: parallel chunks, retries, idempotent PUT, resume from a bitmap, one atomic commit point, orphan cleanup — and fast range downloads through a CDN.',
    render(root, ctx) {
      root.innerHTML = css + `
<p class="muted">Module 08 · journey · S1 → S5. Previous: <a href="#/chunking-dedup-blobstore">Chunking, dedup &amp; blob store</a> · Next: <a href="#/sync-engine">Sync engine</a>.</p>

<h2>1. Life of a big upload</h2>
<p>Two planes. The <b>control plane</b> (API: sessions, auth, quota, commit) is small and stateful. The <b>data plane</b> (bytes) goes <b>straight from client to storage</b> via signed URLs — the API tier never touches payload.</p>
${c.stats([{ label: 'File', value: '5 TB' }, { label: 'Chunks (4 MiB)', value: '≈ 1.3 M', tone: 'warn' }, { label: 'Manifest ids', value: '≈ 42 MB' }, { label: 'Parallel streams', value: '8–32' }, { label: 'Commit', value: '1 txn', tone: 'good' }])}
${c.steps([
        { title: '<code>POST /uploads</code> — create session', html: 'Body: name, parent, size, mime. Server checks quota, allocates <code>upload_id</code>, returns <code>chunk_size</code>, TTL (24 h). Row in <code>upload_sessions</code> (state <code>open</code>, <code>received_bitmap</code>).' },
        { title: 'Client chunks + hashes', html: 'CDC (module 07) while reading the file once; compute SHA-256 per chunk; send ids in batches via <code>POST /uploads/{id}/chunks:missing</code>.' },
        { title: 'Server returns signed URLs', html: 'One <b>PUT</b> URL per missing chunk (≈ 15 min TTL), bound to method, key <code>chunks/ab/cdef…</code>, <code>x-sha256</code>, max length.' },
        { title: '<code>PUT</code> chunks in parallel', html: 'Directly to object storage. Retry with exponential backoff + jitter. Storage verifies the checksum. PUT of the same key+bytes is <b>idempotent</b>.' },
        { title: 'Progress = bitmap', html: 'Client reports acked chunks (or API queries storage). <code>GET /uploads/{id}</code> returns the bitmap → <b>resume from anywhere</b>.' },
        { title: '<code>POST /uploads/{id}:commit</code>', html: 'Server verifies manifest + all chunks exist, then ONE metadata txn: manifests, <code>file_versions</code>, <code>files.head_version</code>, <code>changes</code>, quota, chunk refcounts. <b>Before it: invisible. After it: durable &amp; visible.</b>' },
      ])}
${c.callout('key', 'The commit point', 'Bytes are written <b>before</b> the file exists; the file exists <b>exactly when</b> the metadata txn commits. Everything before is garbage-collectable; everything after must never be lost.')}

<h2>2. Parallel chunks, flaky networks, retries & idempotency</h2>
<p>Lab 1 runs the real upload state machine (same code the tests use) in virtual time. Make the network lossy, kill the client, resume from the bitmap, abort and watch orphans.</p>
${c.lab('Lab 1 — Resumable upload simulator', '40 chunks × 4 MiB over a flaky link. <b>Start</b>, then try: raise loss, untick “idempotent PUT” (lost acks double-apply), <b>Crash client</b> mid-upload → <b>Resume</b> (sends only missing), or <b>Abort</b> and then <b>+25 h</b> to run the orphan sweeper.', `
        <div class="up-ctl">
          <label>parallel <input type="range" id="up-par" min="1" max="16" value="4"><b id="up-parv" class="mono">4</b></label>
          <label>drop % <input type="range" id="up-loss" min="0" max="50" value="15"><b id="up-lossv" class="mono">15</b></label>
          <label>lost-ack % <input type="range" id="up-ack" min="0" max="30" value="8"><b id="up-ackv" class="mono">8</b></label>
          <label>link Mbps <input type="range" id="up-mbps" min="10" max="500" value="60"><b id="up-mbpsv" class="mono">60</b></label>
          <label><input type="checkbox" id="up-idem" checked> idempotent PUT</label>
          <label>speed <input type="range" id="up-spd" min="1" max="40" value="3"><b id="up-spdv" class="mono">3×</b></label>
        </div>
        <div class="up-ctl">
          <button class="btn btn-primary btn-sm" id="up-start">▶ Start upload</button>
          <button class="btn btn-danger btn-sm" id="up-crash">💥 Crash client</button>
          <button class="btn btn-good btn-sm" id="up-resume">↻ Resume from bitmap</button>
          <button class="btn btn-sm" id="up-abort">✖ Abort</button>
          <button class="btn btn-sm" id="up-clock">⏩ +25 h (sweeper)</button>
        </div>
        <div class="up-two">
          <div>
            <div class="up-bar"><b id="up-bar"></b></div>
            <div class="up-grid" id="up-grid"></div>
            <div class="up-legend"><span><i style="background:#1e293b;border:1px solid #334155"></i>missing</span><span><i style="background:#1e3a8a"></i>in flight</span><span><i style="background:#4c1d95"></i>retry wait</span><span><i style="background:#713f12"></i>stored, ack unknown</span><span><i style="background:#14532d"></i>acked</span><span><i style="background:#7f1d1d"></i>orphan</span></div>
            <div id="up-stats" style="margin-top:6px"></div>
          </div>
          <div><div class="up-log" id="up-log"></div></div>
        </div>`)}
${c.code(`// client retry policy (full jitter) — retries are only safe because the PUT is idempotent
async function putChunk(chunk, attempt = 0) {
  try {
    const r = await fetch(chunk.signedUrl, { method: 'PUT', body: chunk.bytes, headers: { 'x-amz-checksum-sha256': chunk.sha256b64 }, signal: AbortSignal.timeout(30000) });
    if (r.status === 403) return putChunk(await refreshUrl(chunk), attempt);    // expired URL → ask API for a new one, don't count as failure
    if (r.status >= 500 || r.status === 429) throw new Error('retryable ' + r.status);
    if (!r.ok) throw new Error('fatal ' + r.status);                              // 400 BadDigest etc.: re-read & re-hash the file, don't blindly retry
  } catch (e) {
    if (attempt >= 8 || /fatal/.test(e.message)) throw e;
    const cap = Math.min(30000, 300 * 2 ** attempt);
    await sleep(Math.random() * cap);                                              // full jitter avoids thundering herds
    return putChunk(chunk, attempt + 1);
  }
}`, { lang: 'js', title: 'client: retry with exponential backoff + full jitter' })}
${c.table(['Failure', 'What the client sees', 'Safe because…', 'Server rule'], [
        ['Connection reset mid-chunk', 'error / timeout', 'storage discards partial objects (atomic PUT)', 'object appears only when all bytes + checksum OK'],
        ['Chunk stored, response lost', 'timeout', 'retry hits same key with same bytes → 200 no-op', 'PUT by <code>chunk_id</code>, never “append”'],
        ['Client crash / laptop closed', 'nothing', 'bitmap lives on the <b>server</b>', '<code>GET /uploads/{id}</code> → missing list'],
        ['Signed URL expired during retries', '403 RequestExpired', 'URL is cheap to re-issue', 'API re-signs for chunks still missing'],
        ['Duplicate commit (double-click, retry)', 'second 200', '<code>Idempotency-Key</code> on commit', 'same key → return same <code>version</code>'],
        ['File changed on disk while uploading', 'chunk hash ≠ manifest', 'client re-hashes; mtime/size recheck', 'commit verifies manifest ids exist; new version otherwise'],
      ])}
${c.scenario({
        title: 'A lost ACK double-counts a chunk', severity: 'high',
        context: 'Chunk uploads use <code>POST /uploads/{id}/append</code> (offset-less append) on an in-house storage gateway.',
        symptoms: ['Commit fails with “size mismatch”', 'Only on flaky mobile networks', 'Re-uploading the whole file “fixes” it'],
        rootCause: 'The server applied the append, the 200 got lost, the client retried, the server applied it again → duplicate bytes. Lab 1: untick “idempotent PUT”.',
        impact: 'Corrupt or unusable uploads; wasted retries of multi-GB files; support tickets.',
        solutions: [
          { name: 'Address the chunk, not the stream', how: '<code>PUT /uploads/{id}/chunks/{idx}</code> or <code>PUT chunks/{sha256}</code>: same key + same bytes = overwrite with identical data.', pros: ['Natural idempotency', 'parallel/out-of-order OK'], cons: ['Needs index/manifest at commit'], when: 'always (S1+)' },
          { name: 'Content-Range with offset check', how: 'Server accepts <code>Content-Range: bytes 8388608-12582911/*</code> only if it equals its current offset; replays return the current Range.', pros: ['Works for single-stream tus/Google resumable'], cons: ['Serial per session'], when: 'legacy protocol compatibility' },
          { name: 'Idempotency-Key on state changes', how: 'Commit and create-session carry a client UUID; server stores key → response for 24 h.', pros: ['Safe double-click'], cons: ['Key store'], when: 'every mutating call' },
        ],
        takeaway: 'Retries are only as safe as the idempotency of the operation. Make the <b>address</b> carry the identity.',
      })}

<h2>3. Direct-to-storage with signed URLs</h2>
<p>Why not stream through the API? A 4 MiB chunk × 30 K uploads/s (S4 peak) = 120 GB/s through stateless proxies that add TLS, copy, memory and a tail-latency hop. Signed URLs let storage authenticate <i>without calling the API</i>: the signature is an HMAC over the exact request the API authorised.</p>
${c.lab('Lab 2 — Signed URL flow & tampering', 'The API signs a PUT for one chunk with <b>real HMAC-SHA-256</b>. Pick a tamper, send it to the “storage front-end” and read the verdict.', `
        <div class="up-two">
          <div>
            <svg class="up-seq" id="up-seq" viewBox="0 0 440 250"></svg>
            <div class="up-ctl"><button class="btn btn-sm" id="up-seqn">Step ▶</button><button class="btn btn-sm btn-ghost" id="up-seqr">Replay</button></div>
          </div>
          <div>
            <div class="up-ctl"><label>chunk idx <input type="number" id="up-cidx" value="7" min="0" max="999" style="width:70px"></label><label>TTL (s) <input type="number" id="up-ttl" value="900" min="1" max="86400" style="width:80px"></label><label>max len <input type="number" id="up-max" value="4194304" style="width:100px"></label></div>
            <div class="up-url" id="up-url"></div>
            <div class="up-ctl"><label>client does <select id="up-tamper">
              <option value="none">nothing — honest PUT</option><option value="idx">PUT to another chunk’s key</option><option value="method">use GET instead of PUT</option><option value="late">send after URL expired</option><option value="big">send 6 MiB body</option><option value="corrupt">flip one bit in body</option><option value="expires">edit X-Expires to extend it</option><option value="secret">sign with a guessed secret</option></select></label>
              <button class="btn btn-primary btn-sm" id="up-send">Send to storage</button></div>
            <div id="up-verdict" class="up-verdict">—</div>
          </div>
        </div>`)}
${c.code(`# API tier (Python): authorise first, then mint a URL that is useless for anything else
def sign_put(secret, upload_id, idx, sha256_hex, now):
    path    = f"/chunks/{sha256_hex[:2]}/{sha256_hex}"
    expires = now + 900                      # 15 min: long enough for slow links, short enough to limit leaks
    canon   = "\\n".join(["PUT", path, str(expires), sha256_hex, str(4*1024*1024)])
    sig     = hmac.new(secret, canon.encode(), "sha256").hexdigest()
    return f"https://up.drive-blobs.example{path}?X-Expires={expires}&X-Sha256={sha256_hex}&X-Max=4194304&X-Sig={sig}"`, { lang: 'python', title: 'sign a chunk PUT' })}
${c.table(['Concern', 'Design'], [
        ['Who may upload what?', 'API checks ACL/quota <i>before</i> signing; URL binds method + key + size + checksum.'],
        ['URL leaks', 'short TTL, single chunk key, size-capped; useless for reading (GET is a different signature).'],
        ['Per-user abuse', 'rate-limit <b>signing</b> (control plane), not bytes; quota reserved at session creation.'],
        ['Key rotation', 'sign with <code>kid</code>; storage keeps current + previous secret.'],
        ['Same pattern for downloads', 'signed GET (or cookie/CDN token) with <code>Content-Disposition</code>, 5–60 min TTL, bound to the <i>chunk list</i> via short-lived manifest.'],
      ])}

<h2>4. The commit point and orphan chunks</h2>
${c.diagram(`time ─────────────────────────────────────────────────────────────────────▶
 bytes    PUT c1  PUT c2  PUT c3 ... PUT cN    │ verify  │  COMMIT txn (metadata)
 state    ── file does NOT exist ──────────────┼─────────┼▶ file visible, change_id++, quota++
 crash    here  → orphan chunks (refs = 0)     │         │  after → must survive any failure`, 'Visibility flips at one transaction')}
${c.code(`-- commit (S3 sharded SQL; single shard because all rows are keyed by owner_id)
BEGIN;
  SELECT state FROM upload_sessions WHERE id = $1 FOR UPDATE;           -- must be 'open'  (idempotent re-commit → return stored version)
  INSERT INTO manifests (manifest_id, file_id, version, chunk_count, bytes) VALUES (...);
  INSERT INTO manifest_chunks (manifest_id, idx, chunk_id) SELECT ... ;  -- batched for huge files
  INSERT INTO file_versions (file_id, version, manifest_id, size_bytes) VALUES (...);
  UPDATE files SET head_version = $v, size_bytes = $s, updated_at = now() WHERE id = $f AND head_version = $v - 1;   -- CAS: lost-update guard
  INSERT INTO changes (owner_id, file_id, kind) VALUES ($o, $f, 'update');
  UPDATE users SET used_bytes = used_bytes + $delta WHERE id = $o AND used_bytes + $delta <= quota_bytes;
  UPDATE upload_sessions SET state = 'committed' WHERE id = $1;
COMMIT;
-- afterwards (async, outbox): chunk refcount += 1 per chunk, Kafka file-changes → thumbnails, scan, index, notifications`, { lang: 'sql', title: 'commit transaction' })}
${c.callout('warn', 'Refcounts after the commit?', 'If refcounts are bumped asynchronously, a GC racing the commit could delete a chunk. Either bump inside the commit (chunk index is a different store → not atomic), or protect uploaded chunks with a <b>session pin / grace period</b> until refs ≥ 1 is confirmed (module 12).')}
${c.scenario({
        title: 'Orphan chunks eat 9 % of storage', severity: 'medium',
        context: 'Users abandon uploads (closed laptop, quota error at commit, app killed). Chunks are in the store, no manifest points to them.',
        symptoms: ['Physical bytes grow faster than <code>sum(file_versions.size)</code>', 'Many <code>upload_sessions</code> in <code>open</code> for weeks'],
        rootCause: 'Writing bytes before the commit point means every failed upload leaves garbage. Nothing reclaims sessions.',
        impact: 'Wasted PBs; also: orphan content of a deleted-but-sensitive file lingers.',
        solutions: [
          { name: 'Session TTL + sweeper', how: '<code>expires_at = now() + 24h</code> (extended while active). Sweeper marks sessions expired, then deletes chunks whose refcount is 0 and that belong to no live session. Lab 1: Abort → +25 h.', pros: ['Simple, bounded garbage'], cons: ['Resume window ≤ TTL'], when: 'always' },
          { name: 'Bucket lifecycle rule', how: 'S3 <code>AbortIncompleteMultipartUpload</code> after 1 day for multipart-based S1.', pros: ['Zero code'], cons: ['Only for provider multipart'], when: 'S1/S2' },
          { name: 'Mark-and-sweep reconciliation', how: 'Weekly: list chunks older than grace ∖ chunks referenced by any manifest → delete.', pros: ['Catches everything incl. bugs'], cons: ['Full scan'], when: 'S4 (module 12)' },
        ],
        takeaway: 'Garbage is part of the design: bound it with TTLs, then reconcile.',
      })}

<h2>5. Download path: CDN, range requests, cache keys</h2>
<p>Reads are 3× writes by bytes and 70 % hit blobs &lt; 30 days old, so the CDN pays for itself. The <b>cache key</b> decides everything: whole-file URLs with arbitrary <code>Range</code> headers fragment the cache; chunk-aligned immutable keys do not.</p>
${c.lab('Lab 3 — CDN & range-download simulator', 'Same Zipf workload (full downloads + video-style range reads), two cache strategies. <b>Exact range key</b> caches “file:start-end”. <b>Chunk-aligned key</b> maps any range to 4 MiB immutable chunks, so overlapping ranges share. Move the sliders.', `
        <div class="up-ctl">
          <label>edge cache <input type="range" id="cd8-cap" min="1" max="64" value="8"><b id="cd8-capv" class="mono">8 GiB</b></label>
          <label>popularity skew (Zipf s) <input type="range" id="cd8-z" min="3" max="15" value="9"><b id="cd8-zv" class="mono">0.9</b></label>
          <label>full-download share <input type="range" id="cd8-full" min="0" max="100" value="20"><b id="cd8-fullv" class="mono">20 %</b></label>
          <label><input type="checkbox" id="cd8-al"> clients align ranges to 4 MiB</label>
          <button class="btn btn-primary btn-sm" id="cd8-run">Re-run 20 000 requests</button>
        </div>
        <div id="cd8-stats"></div>
        <canvas class="up-chart" id="cd8-chart"></canvas>`)}
${c.table(['Header / behaviour', 'Why it matters'], [
        ['<code>Accept-Ranges: bytes</code> + <code>206 Partial Content</code>', 'seeking in video / PDF, parallel ranged download of huge files, resume by <code>Range: bytes=N-</code>'],
        ['<code>ETag = chunk sha256</code>, <code>Cache-Control: public, max-age=31536000, immutable</code>', 'content-addressed ⇒ never changes ⇒ cache forever. Authorisation is by the signed URL / token, <i>not</i> the cache key'],
        ['CDN “slice” / range-aligned fetch (nginx <code>slice</code>, CloudFront range)', 'edge fetches 4 MiB aligned slices from origin even for a 100 KB range → every later range is a hit'],
        ['Request collapsing + origin shield', 'one origin fetch for 10 000 simultaneous viewers of a viral file'],
        ['Signed cookies / tokens in a <i>query param excluded from the cache key</i>', 'one cached object serves all authorised users'],
        ['Private files', 'cache at edge only if token validation is at edge; otherwise <code>private, no-store</code> and go to storage'],
      ])}
${c.scenario({
        title: 'A viral shared file melts one blob node', severity: 'high',
        context: 'A shared-link video is posted to social media; 200 K requests/s for 6 files.',
        symptoms: ['One storage node at 100 % NIC, p99 TTFB &gt; 5 s', 'Origin egress spikes; CDN hit ratio low (unique <code>?sig=</code> URLs)'],
        rootCause: 'Per-user signed URL placed in the CDN cache key ⇒ every viewer is a miss; and all chunks of one file live on the same few nodes.',
        impact: 'Latency SLO breach for neighbours of the hot node.',
        solutions: [
          { name: 'Normalise the cache key', how: 'Strip signature params from the key; validate token at the edge (CDN function) and cache by <code>chunk_id</code>.', pros: ['Hit ratio → 95 %+'], cons: ['Edge auth logic'], when: 'first fix' },
          { name: 'Collapse + shield', how: 'Request coalescing and a regional shield cache in front of origin.', pros: ['Origin sees 1 req per chunk'], cons: ['Shield capacity'], when: 'always for public/viral' },
          { name: 'Spread replicas of hot chunks', how: 'Raise replication factor for hot chunks (read counts in chunk index), serve from any replica.', pros: ['Linear scale-out'], cons: ['Hot-tracking pipeline'], when: 'S4 hot tier' },
        ],
        takeaway: 'Immutability is the superpower: if bytes never change, cache them everywhere and put auth in the token, not in the key.',
      })}

<h2>6. Huge files and bandwidth maths</h2>
<p>Single-TCP throughput is limited by <b>window / RTT</b> and by <b>loss</b> (Mathis: <code>MSS·1.22 / (RTT·√p)</code>). One stream over 80 ms never fills a gigabit link — that is why chunking + parallel streams matter. Lab 4 turns the knobs.</p>
${c.lab('Lab 4 — Bandwidth & huge-file calculator', 'Real formulas: per-stream = min(window/RTT, Mathis, link); aggregate = min(link, streams × per-stream); plus per-chunk request overhead, retry waste and (pipelined) hashing. The chart shows total time vs parallel streams.', `
        <div class="up-ctl">
          <label>file <select id="b8-size"><option value="1e9">1 GB</option><option value="2e10">20 GB</option><option value="2e11">200 GB</option><option value="1e12">1 TB</option><option value="5e12" selected>5 TB (max)</option></select></label>
          <label>link Mbps <input type="range" id="b8-link" min="5" max="10000" value="1000"><b id="b8-linkv" class="mono">1000</b></label>
          <label>RTT ms <input type="range" id="b8-rtt" min="5" max="300" value="80"><b id="b8-rttv" class="mono">80</b></label>
          <label>loss % <input type="range" id="b8-loss" min="0" max="30" value="2"><b id="b8-lossv" class="mono">0.02</b></label>
          <label>streams <input type="range" id="b8-str" min="1" max="64" value="8"><b id="b8-strv" class="mono">8</b></label>
          <label>chunk <select id="b8-ch"><option value="1">1 MiB</option><option value="4" selected>4 MiB</option><option value="16">16 MiB</option><option value="64">64 MiB</option></select></label>
          <label>chunk-failure % <input type="range" id="b8-pf" min="0" max="20" value="2"><b id="b8-pfv" class="mono">2</b></label>
        </div>
        <div id="b8-stats"></div>
        <canvas class="up-chart" id="b8-chart"></canvas>
        <div id="b8-note" class="small muted" style="margin-top:6px"></div>`)}
${c.table(['Problem with huge files', 'Mitigation'], [
        ['1.3 M chunk ids / manifest rows', 'commit manifest in batches (<code>manifest_chunks</code> keyed (manifest_id, idx)); only the final <code>head_version</code> flip is atomic'],
        ['Hours-long uploads; URLs/sessions expire', 'session TTL extended on activity; re-sign missing chunks on demand; client refreshes tokens'],
        ['Disk read twice (hash then upload)', 'streaming pipeline: read → CDC → SHA-256 → PUT, bounded queue (back-pressure) — never buffer the file'],
        ['File changes during upload', 'detect via size/mtime + per-chunk re-hash; produce a new version rather than splicing'],
        ['Download of 5 TB', 'ranged parallel GETs by manifest order; each chunk verified by its hash; resume = skip verified chunks'],
        ['Mobile networks', 'smaller concurrency, Wi-Fi-only/charging policy, <code>NetworkInfo</code>-aware chunk timeout, background transfer APIs'],
      ])}
${c.callout('tip', 'Why 4 MiB is a good request size', 'At 80 ms RTT a 4 MiB chunk takes ≫ RTT so per-request overhead (≈ 2 RTT = 160 ms) is &lt; 5 %; at 64 KiB it would dominate. Larger chunks hurt resume granularity and retry cost (a failed 64 MiB chunk wastes 64 MiB).')}

<h2>7. The pipeline at each stage</h2>
${c.table(['Stage', 'Upload', 'Download', 'Resume state', 'Commit'], [
        ['S0', 'multipart/form-data → VM → disk; 2 GB timeout restarts', 'VM streams file', 'none', 'INSERT into <code>files</code>'],
        ['S1', 'chunked, resumable; signed URL → S3 multipart', 'signed GET to S3', '<code>upload_sessions.received_bitmap</code>', 'txn: <code>file_versions</code> + <code>changes</code>'],
        ['S2', '+ upload-session state in Redis <code>upl:{id}</code>; API stateless', 'CDN in front; replicas for metadata', 'Redis + PG', 'same txn; outbox → workers'],
        ['S3', 'CDC chunks, <code>chunks:missing</code> dedup, PUT by hash', 'manifest → ranged chunk GETs via CDN', 'bitmap + chunk index lookups', 'sharded txn by owner; refcount via outbox'],
        ['S4', 'edge upload gateways, hot-tier writes, quota reservation', 'tier-aware (cold hits: 1.5 s + restore)', 'same, sessions in presence store', 'same; GC grace 7 d'],
        ['S5', 'upload to home region (anycast → nearest edge → region)', 'geo CDN + nearest replica', 'session pinned to region/cell', 'Spanner txn (interleaved manifests)'],
      ])}

<h2>8. Staff-level interview deep dive</h2>
${c.dialogue([
        { who: 'i', text: 'Design the upload of a 50 GB file from a laptop on hotel Wi-Fi.' },
        { who: 'bad', text: 'POST the file to our API server, which saves it to S3. If it fails, the user retries.' },
        { who: 'note', text: 'One stream, through our fleet, restart from zero on every drop — 50 GB at 20 Mbps is 5.5 hours; P(no drop) ≈ 0.' },
        { who: 'c', text: 'Create an upload session, chunk with CDC (~4 MiB), ask which chunk ids we’re missing, and PUT chunks in parallel straight to object storage with short-lived signed URLs. Progress is a server-side bitmap, so any crash resumes at the missing chunks. Then one commit transaction makes the file visible.' },
        { who: 'i', text: 'The response to chunk 17 is lost and the client retries. What happens?' },
        { who: 'c', text: 'Chunk PUTs are addressed by content hash, so the retry overwrites identical bytes — idempotent, 200. Commit also carries an Idempotency-Key. If instead I’d built “append to session”, the retry would duplicate bytes; that’s exactly the bug class I’m designing out.' },
        { who: 'i', text: 'User’s quota is 10 GB left and the file is 50 GB. When do you fail?' },
        { who: 'c', text: 'At session creation (reserve against quota; 403 early — don’t make them upload 50 GB first). Reservation is released on abort/expire. Dedup can make a “too big” file fit, so I’d check again at commit with the real unique bytes if policy counts logical vs physical.' },
        { who: 'good', text: 'Fails fast, handles reservation lifecycle, and notes the logical-vs-physical quota subtlety.' },
        { who: 'i', text: 'Why not proxy bytes through the API for simplicity?' },
        { who: 'c', text: 'At S4 peak 30 K uploads/s × 4 MiB = 120 GB/s through TLS-terminating proxies we’d have to size, with a tail-latency hop and memory per connection. Signed URLs remove the data plane from our fleet; the API only does ~30 K tiny signing calls/s. The trade-off: the storage tier must verify checksums and enforce limits itself, and we lose request-level logging unless storage emits it.' },
        { who: 'i', text: 'What if the client dies after the last chunk but before commit?' },
        { who: 'c', text: 'The session stays open with a full bitmap. On restart the client asks for status, sees everything stored and just calls commit — no byte re-sent. If the user never returns, TTL expires the session and the sweeper reclaims the orphans.' },
      ], 'Deep dive: resumable upload')}
${c.details('Follow-up: “How do you compute upload progress honestly?”', `<p>Bytes acked / total, using <b>unique bytes to send</b> as denominator after the <code>chunks:missing</code> answer (dedup’d chunks count as instantly done). Show speed as an EWMA over 10 s. Don’t count in-flight partial chunks as done — a drop discards them.</p>`)}
${c.details('Follow-up: S3 multipart vs our own chunk PUTs', `<p>S1 uses provider multipart (≤ 10 000 parts, 5 MiB–5 GiB each, <code>CompleteMultipartUpload</code> stitches them into one object). At S3 we move to <b>our own content-addressed chunks</b>: each chunk is a standalone immutable object, so there is nothing to “complete” — the commit is purely metadata. 5 TB / 10 000 parts = 500 MB parts, which is why multipart alone doesn’t give fine-grained resume or dedup.</p>`)}
${c.details('Follow-up: upload from the browser', `<p>No CDC library? Use <code>File.slice()</code> with a WASM chunker, Web Workers for SHA-256 (<code>crypto.subtle.digest</code> is async and fast), 3–6 parallel <code>fetch</code> PUTs (HTTP/2 multiplexed), and <code>navigator.storage</code>/IndexedDB to persist the session id so a tab refresh can resume.</p>`)}
${c.details('Follow-up: download resume and integrity', `<p>Client holds the manifest; downloads chunks by id in parallel, verifies <code>sha256(chunk) == chunk_id</code>, writes to a sparse temp file, and records a verified-chunk bitmap. Crash → skip verified chunks. A bad chunk (bit rot, CDN poisoning) is detected end-to-end and re-fetched from origin with <code>Cache-Control: no-cache</code>.</p>`)}

${c.quiz([
        { q: 'Where is the “commit point” of an upload?', options: ['When the first chunk is stored', 'When all chunk PUTs return 200', 'When the metadata transaction creating the version commits', 'When the CDN caches the file'], answer: 2, explain: 'Bytes are written earlier but invisible; one atomic metadata txn flips visibility.' },
        { q: 'Why is “PUT chunks/{sha256}” safe to retry but “POST append” is not?', options: ['PUT is faster', 'Same key + same bytes yields the same state; append duplicates data', 'POST is blocked by CDNs', 'PUT uses TLS'], answer: 1, explain: 'Idempotency comes from addressing the result, not the operation.' },
        { q: 'Client crashes with 700 of 1000 chunks stored. Best resume?', options: ['Restart from zero', 'Ask the server for the bitmap and send the 300 missing', 'Trust the client’s local state file', 'Commit now'], answer: 1, explain: 'The server-side bitmap is the source of truth; local state may be lost.' },
        { q: 'What stops a signed PUT URL for chunk A being used to write chunk B?', options: ['TLS', 'The key/path (and checksum, size) are part of the HMAC’d canonical request', 'IP allow-list only', 'Rate limiting'], answer: 1, explain: 'Any change breaks the signature (SignatureDoesNotMatch).' },
        { q: 'Why align cache keys to fixed 4 MiB chunks for range downloads?', options: ['Smaller TLS handshakes', 'Overlapping ranges map to the same cached objects → much higher hit ratio', 'To avoid HTTPS', 'Because browsers require it'], answer: 1, explain: 'Exact-range keys fragment: two clients seeking nearby produce distinct keys.' },
        { q: 'One TCP stream over a 1 Gbps / 80 ms / 0.01 % loss path is limited mainly by…', options: ['The disk', 'Window/RTT and loss (Mathis), not link capacity', 'SHA-256 speed', 'DNS'], answer: 1, explain: 'Hence parallel chunk streams; ≈ 8–32 saturate typical links.' },
        { q: 'How do abandoned uploads get cleaned up?', options: ['They never need cleanup', 'Session TTL + sweeper deleting unreferenced chunks (plus periodic mark-and-sweep)', 'Users must call DELETE', 'The CDN evicts them'], answer: 1, explain: 'Bytes precede the commit, so garbage is expected and bounded by TTL.' },
      ])}
${c.takeaways([
        'Control plane (API) vs data plane (signed URLs straight to storage): scale the bytes without scaling the API.',
        'Chunk PUTs addressed by content hash ⇒ idempotent ⇒ retries with backoff + jitter are safe; commit carries an Idempotency-Key.',
        'Server-side bitmap = resume anywhere, any device. The commit transaction is the single point where the file becomes visible.',
        'Orphans are inevitable: session TTL + sweeper + mark-and-sweep reconciliation.',
        'Cache by immutable chunk key, put authorisation in the token; align ranges to chunks; collapse requests.',
        'Throughput = min(window/RTT, Mathis, link) × streams; choose chunk size so per-request overhead is small and retries cheap.',
      ])}
`;

      const $ = (id) => root.querySelector('#' + id);
      const A = algo;
      const val = (id) => +$(id).value;

      /* ---------------- Lab 1: resumable upload ---------------- */
      {
        let S = null, running = false, lastLog = -1;
        const grid = $('up-grid');
        grid.innerHTML = Array.from({ length: 40 }, (_, i) => `<i>${i}</i>`).join('');
        const cells = [...grid.children];
        const sync = () => {
          for (const [id, key, f] of [['up-par', 'parallel', 1], ['up-loss', 'loss', 0.01], ['up-ack', 'ackLoss', 0.01], ['up-mbps', 'mbps', 1]]) { $(id + 'v').textContent = val(id); if (S) S.o[key] = val(id) * f; }
          $('up-spdv').textContent = val('up-spd') + '×'; if (S) S.o.idempotent = $('up-idem').checked;
        };
        for (const id of ['up-par', 'up-loss', 'up-ack', 'up-mbps', 'up-spd']) $(id).addEventListener('input', sync);
        $('up-idem').addEventListener('change', sync);
        const log = $('up-log');
        function draw() {
          if (!S) { $('up-stats').innerHTML = '<span class="muted">Press Start.</span>'; return; }
          const cl = S.client, sv = S.server, inflight = new Set(cl.inflight.map((f) => f.idx)), retry = new Set(cl.retry.map((r) => r.idx));
          cells.forEach((el, i) => {
            let k = '';
            if (sv.stored[i]) k = (sv.state === 'aborted' || sv.state === 'expired') ? 'orphan' : (cl.acked[i] || !cl.alive || sv.state === 'committed') ? 'acked' : 'stored';
            else if (inflight.has(i)) k = 'fly'; else if (retry.has(i)) k = 'retry';
            if (el.className !== k) el.className = k;
          });
          const done = S.storedCount();
          $('up-bar').style.width = (done / 40 * 100) + '%';
          const st = S.stats;
          $('up-stats').innerHTML = c.stats([{ label: 'Session', value: sv.state + (cl.committed ? ' ✓' : cl.failed ? ' ✗' : cl.alive ? '' : ' (client dead)'), tone: sv.state === 'committed' ? 'good' : sv.state === 'open' ? undefined : 'warn' }, { label: 'Virtual time', value: fmtDur(S.t / 1000) }, { label: 'Attempts / retries', value: st.attempts + ' / ' + st.retries, tone: st.retries ? 'warn' : undefined }, { label: 'Wasted bytes', value: fmtB(st.wasted), tone: st.wasted ? 'warn' : 'good' }, { label: 'Duplicate writes', value: st.dupWrites + (S.o.idempotent ? '' : ' ⚠'), tone: st.dupWrites && !S.o.idempotent ? 'bad' : undefined }, { label: 'Orphans', value: S.orphanCount() + (S.sweeper.orphansDeleted ? ' (swept ' + S.sweeper.orphansDeleted + ')' : ''), tone: S.orphanCount() ? 'bad' : undefined }]);
          if (S.log.length !== lastLog) { lastLog = S.log.length; log.innerHTML = S.log.slice(-60).reverse().map((l) => `<div class="${/COMMIT ok|RESUME|SWEEPER/.test(l.m) ? 'ok' : /rejected|crash|⚠|gave up|ABORT|EXPIRED/.test(l.m) ? 'err' : 'dim'}">[${(l.t / 1000).toFixed(1)}s] ${c.esc(l.m)}</div>`).join(''); }
        }
        $('up-start').onclick = () => { S = new A.UploadSim({ parallel: val('up-par'), loss: val('up-loss') / 100, ackLoss: val('up-ack') / 100, mbps: val('up-mbps'), idempotent: $('up-idem').checked, seed: (Date.now() & 0xffff) + 1, maxRetries: 12 }); running = true; lastLog = -1; S.note('session created (TTL 24 h) — uploading 40 × 4 MiB'); draw(); };
        $('up-crash').onclick = () => { if (S) { S.crash(); draw(); } };
        $('up-resume').onclick = () => { if (S) { running = true; S.resume(); draw(); } };
        $('up-abort').onclick = () => { if (S) { S.abort(); draw(); } };
        $('up-clock').onclick = () => { if (S) { S.advanceClock(25 * 3600e3); draw(); } };
        ctx.interval(() => {
          if (!S || !running) return;
          const steps = Math.ceil(50 * val('up-spd') / 10);
          for (let i = 0; i < steps && !S.done(); i++) S.tick(10);
          draw();
        }, 50);
        sync(); draw();
      }

      /* ---------------- Lab 2: signed URLs ---------------- */
      {
        const SECRET = 'drive-signing-key-2026', NOW = 1000000;
        const bodyFor = (i) => (() => { const s = ('chunk-' + i + '-payload|').repeat(40); const u = new Uint8Array(s.length); for (let k = 0; k < s.length; k++) u[k] = s.charCodeAt(k); return u; })();
        const pathOf = (sha) => `/chunks/${sha.slice(0, 2)}/${sha}`;
        let url = null;
        function mint() {
          const i = val('up-cidx'), body = bodyFor(i), sha = A.sha256hex(body);
          url = A.signUrl(SECRET, { method: 'PUT', path: pathOf(sha), expires: NOW + val('up-ttl'), sha256: sha, maxLen: val('up-max') });
          $('up-url').innerHTML = `PUT https://up.drive-blobs.example${url.path.slice(0, 12)}…<br>?<b>X-Expires</b>=${url.expires}&amp;<b>X-Sha256</b>=${url.sha256.slice(0, 12)}…&amp;<b>X-Max</b>=${url.maxLen}&amp;<b>X-Sig</b>=${url.sig.slice(0, 20)}…`;
        }
        for (const id of ['up-cidx', 'up-ttl', 'up-max']) $(id).addEventListener('input', mint);
        $('up-send').onclick = () => {
          mint(); const t = $('up-tamper').value, i = val('up-cidx'); const body = bodyFor(i);
          let u = url, req = { method: 'PUT', path: url.path, body }, now = NOW + 5, secret = SECRET;
          if (t === 'idx') req.path = pathOf(A.sha256hex(bodyFor(i + 1)));
          if (t === 'method') req.method = 'GET';
          if (t === 'late') now = url.expires + 1;
          if (t === 'big') req.body = { length: 6 * 1048576 };
          if (t === 'corrupt') { const b = body.slice(); b[10] ^= 1; req.body = b; }
          if (t === 'expires') { now = url.expires + 60; u = { ...url, expires: now + 3600 }; }
          if (t === 'secret') u = A.signUrl('guess-123', { method: 'PUT', path: url.path, expires: url.expires, sha256: url.sha256, maxLen: url.maxLen });
          const v = A.verifyRequest(secret, u, req, now);
          const el = $('up-verdict'); el.className = 'up-verdict ' + (v.code === 200 ? 'ok' : 'no'); el.innerHTML = `<b>${v.code}</b> — ${c.esc(v.why)}`;
          seqStep(t === 'none' ? 6 : 4);
        };
        /* sequence diagram */
        const msgs = [['Client', 'API', 'POST /uploads (quota check)'], ['Client', 'API', 'chunks:missing [ids]'], ['API', 'Client', 'signed PUT urls (HMAC)'], ['Client', 'Storage', 'PUT url + bytes  (parallel)'], ['Storage', 'Client', '200 (sig + sha256 verified)'], ['Client', 'API', 'commit (Idempotency-Key)']];
        const X = { Client: 60, API: 220, Storage: 380 };
        let step = 0;
        const svg = $('up-seq');
        svg.innerHTML = ['Client', 'API', 'Storage'].map((n) => `<text x="${X[n]}" y="20" text-anchor="middle" fill="#e2e8f0" font-size="13" font-weight="700">${n}</text><line x1="${X[n]}" y1="28" x2="${X[n]}" y2="240" stroke="#334155" stroke-dasharray="4 4"/>`).join('') +
          msgs.map((m, i) => { const y = 55 + i * 32, a = X[m[0]], b = X[m[1]], d = b > a ? -6 : 6; return `<g class="st" id="up-st${i}"><line x1="${a}" y1="${y}" x2="${b}" y2="${y}" stroke="${i === 3 || i === 4 ? '#22c55e' : '#60a5fa'}" stroke-width="2"/><polygon points="${b},${y} ${b + d},${y - 4} ${b + d},${y + 4}" fill="${i === 3 || i === 4 ? '#22c55e' : '#60a5fa'}"/><text x="${(a + b) / 2}" y="${y - 6}" text-anchor="middle" fill="#cbd5e1" font-size="10.5">${i + 1}. ${m[2]}</text></g>`; }).join('');
        function seqStep(n) { step = Math.max(0, Math.min(6, n)); msgs.forEach((_, i) => svg.querySelector('#up-st' + i).classList.toggle('on', i < step)); }
        $('up-seqn').onclick = () => seqStep(step + 1); $('up-seqr').onclick = () => { seqStep(0); let k = 0; const tick = () => { if (ctx.dead || k >= 6) return; seqStep(++k); ctx.timeout(tick, 600); }; ctx.timeout(tick, 300); };
        mint(); seqStep(0);
      }

      /* ---------------- Lab 3: CDN ---------------- */
      {
        const run = () => {
          $('cd8-capv').textContent = val('cd8-cap') + ' GiB'; $('cd8-zv').textContent = (val('cd8-z') / 10).toFixed(1); $('cd8-fullv').textContent = val('cd8-full') + ' %';
          const wl = A.genWorkload({ files: 800, zipf: val('cd8-z') / 10, requests: 20000, fullShare: val('cd8-full') / 100, alignedClient: $('cd8-al').checked, seed: 3 });
          const cap = val('cd8-cap') * 1073741824;
          const e = A.cdnRun(wl, 'exact', cap, 500), a = A.cdnRun(wl, 'aligned', cap, 500);
          const total = wl.files.reduce((x, y) => x + y, 0);
          $('cd8-stats').innerHTML = c.stats([{ label: 'Catalogue', value: fmtB(total) }, { label: 'Exact-key byte hit', value: sim.pct(e.byteHit), tone: e.byteHit > 0.6 ? 'good' : 'bad' }, { label: 'Chunk-aligned byte hit', value: sim.pct(a.byteHit), tone: a.byteHit > 0.6 ? 'good' : 'warn' }, { label: 'Origin egress (exact)', value: fmtB(e.origin), tone: 'bad' }, { label: 'Origin egress (aligned)', value: fmtB(a.origin), tone: 'good' }, { label: 'Origin saved by aligning', value: sim.pct(1 - a.origin / e.origin) }]);
          sim.lineChart($('cd8-chart'), { series: [{ name: 'exact range key', color: '#ef4444', data: e.series }, { name: '4 MiB chunk-aligned key', color: '#22c55e', data: a.series }], yMax: 1, yLabel: 'cumulative byte hit ratio', xLabel: 'requests (×500)', fmtY: (v) => Math.round(v * 100) + '%' });
        };
        for (const id of ['cd8-cap', 'cd8-z', 'cd8-full']) $(id).addEventListener('input', run);
        $('cd8-al').addEventListener('change', run); $('cd8-run').onclick = run; run();
      }

      /* ---------------- Lab 4: bandwidth ---------------- */
      {
        const calc = () => {
          const loss = val('b8-loss') / 10000;
          $('b8-linkv').textContent = val('b8-link'); $('b8-rttv').textContent = val('b8-rtt'); $('b8-lossv').textContent = (val('b8-loss') / 100).toFixed(2); $('b8-strv').textContent = val('b8-str'); $('b8-pfv').textContent = val('b8-pf');
          const base = { sizeBytes: +$('b8-size').value, linkMbps: val('b8-link'), rttMs: val('b8-rtt'), loss, streams: val('b8-str'), chunkBytes: val('b8-ch') * 1048576, chunkFail: val('b8-pf') / 100 };
          const r = A.transfer(base), r1 = A.transfer({ ...base, streams: 1 });
          $('b8-stats').innerHTML = c.stats([{ label: 'Total time', value: fmtDur(r.total), tone: r.total > 86400 ? 'bad' : r.total > 3600 ? 'warn' : 'good' }, { label: 'Effective', value: r.effMBps.toFixed(1) + ' MB/s' }, { label: 'Per stream', value: (r.perStream / 1e6).toFixed(2) + ' MB/s' }, { label: 'Link utilisation', value: sim.pct(r.util), tone: r.util > 0.9 ? 'good' : 'warn' }, { label: 'Bottleneck', value: r.bottleneck }, { label: 'Chunks / manifest', value: sim.fmt(r.chunks) + ' / ' + fmtB(r.manifestBytes) }, { label: '1 stream would take', value: fmtDur(r1.total), tone: 'bad' }]);
          const xs = [], ys = [], floor = [];
          for (let s = 1; s <= 64; s++) { xs.push(s); ys.push(A.transfer({ ...base, streams: s }).total / 3600); floor.push(base.sizeBytes / (base.linkMbps * 1e6 / 8) / 3600); }
          sim.lineChart($('b8-chart'), { series: [{ name: 'total hours vs streams (1…64)', color: '#60a5fa', data: ys }, { name: 'link-limited floor', color: '#22c55e', data: floor }], yLabel: 'hours', xLabel: 'parallel streams', fmtY: (v) => (v >= 10 ? Math.round(v) : v.toFixed(1)) + ' h' });
          $('b8-note').innerHTML = `Retry waste ≈ ${fmtB(r.retryBytes)} (${val('b8-pf')} % of chunks fail and are re-sent whole). Hashing ${fmtDur(r.hashSec)} (pipelined, ~1.5 GB/s). ${r.chunks} chunks × 2 RTT overhead ÷ ${base.streams} streams.`;
        };
        for (const id of ['b8-size', 'b8-link', 'b8-rtt', 'b8-loss', 'b8-str', 'b8-ch', 'b8-pf']) $(id).addEventListener('input', calc);
        calc();
      }
    },
  });
})();
