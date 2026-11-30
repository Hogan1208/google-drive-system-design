/* Module 07 — Chunking, content addressing, dedup & the blob store (real algorithms: FastCDC-style gear hash, SHA-256, CAS+refcounts, ring/HRW placement, needle packing) */
(function () {
  const { c, sim } = CA;
  const M = '.m-chunking-dedup-blobstore';

  /* ===================================================================== */
  /* Algorithms (pure, no DOM — exercised by e2e/gd0708/test07.js in node)   */
  /* ===================================================================== */
  const K256 = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);

  function sha256(data) {
    const len = data.length;
    const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
    padded.set(data); padded[len] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 8, Math.floor(len / 0x20000000), false);
    dv.setUint32(padded.length - 4, (len << 3) >>> 0, false);
    const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Uint32Array(64);
    for (let off = 0; off < padded.length; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const a = w[i - 15], b = w[i - 2];
        const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
        const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let a = H[0], b = H[1], cc = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K256[i] + w[i]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const mj = (a & b) ^ (a & cc) ^ (b & cc);
        const t2 = (S0 + mj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = cc; cc = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] += a; H[1] += b; H[2] += cc; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
    }
    const out = new Uint8Array(32);
    const odv = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) odv.setUint32(i * 4, H[i], false);
    return out;
  }
  const toHex = (u8) => { let s = ''; for (let i = 0; i < u8.length; i++) s += (u8[i] < 16 ? '0' : '') + u8[i].toString(16); return s; };
  const sha256hex = (u8) => toHex(sha256(u8));
  const utf8 = (s) => { const e = unescape(encodeURIComponent(s)); const o = new Uint8Array(e.length); for (let i = 0; i < e.length; i++) o[i] = e.charCodeAt(i); return o; };
  const unutf8 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); try { return decodeURIComponent(escape(s)); } catch (e) { return s; } };
  function hmacSha256(key, msg) {
    let k = typeof key === 'string' ? utf8(key) : key;
    if (k.length > 64) k = sha256(k);
    const ipad = new Uint8Array(64), opad = new Uint8Array(64);
    for (let i = 0; i < 64; i++) { const kb = k[i] || 0; ipad[i] = kb ^ 0x36; opad[i] = kb ^ 0x5c; }
    const m = typeof msg === 'string' ? utf8(msg) : msg;
    const inner = new Uint8Array(64 + m.length); inner.set(ipad); inner.set(m, 64);
    const ih = sha256(inner);
    const outer = new Uint8Array(96); outer.set(opad); outer.set(ih, 64);
    return toHex(sha256(outer));
  }

  /* deterministic pseudo-random bytes */
  function rngBytes(seed, n) {
    const out = new Uint8Array(n);
    let x = (seed * 2654435761 + 12345) >>> 0 || 1;
    for (let i = 0; i < n; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 255; }
    return out;
  }
  const concat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0); const o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };

  /* ---- chunking ---- */
  const GEAR = (() => { const t = new Uint32Array(256); let x = 0x9e3779b9; for (let i = 0; i < 256; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; t[i] = x; } return t; })();
  const hiMask = (bits) => (bits <= 0 ? 0 : bits >= 32 ? 0xffffffff : ((0xffffffff << (32 - bits)) >>> 0));

  function fixedChunks(buf, size) {
    const out = [];
    for (let o = 0; o < buf.length; o += size) out.push({ off: o, len: Math.min(size, buf.length - o) });
    return out;
  }
  /* FastCDC-style: gear rolling hash fp = (fp << 1) + GEAR[b]; the top bits only depend on the last ~32 bytes.
     Normalised chunking: harder mask before `avg`, easier after → sizes cluster around avg. */
  function cdcChunks(buf, o) {
    const min = o.min, avg = o.avg, max = o.max;
    const bits = Math.max(2, Math.round(Math.log2(avg)));
    const maskS = hiMask(bits + 2), maskL = hiMask(bits - 2);
    const out = [];
    let start = 0;
    while (start < buf.length) {
      const remain = buf.length - start;
      let n = Math.min(remain, max);
      if (n <= min) { out.push({ off: start, len: n }); start += n; continue; }
      const normal = Math.min(avg, n);
      let fp = 0, i = min, cut = n;
      for (; i < normal; i++) { fp = ((fp << 1) + GEAR[buf[start + i]]) | 0; if (((fp & maskS) >>> 0) === 0) { cut = i + 1; break; } }
      if (cut === n) for (; i < n; i++) { fp = ((fp << 1) + GEAR[buf[start + i]]) | 0; if (((fp & maskL) >>> 0) === 0) { cut = i + 1; break; } }
      out.push({ off: start, len: cut }); start += cut;
    }
    return out;
  }
  function withIds(buf, chunks) { return chunks.map((ch) => ({ off: ch.off, len: ch.len, id: sha256hex(buf.subarray(ch.off, ch.off + ch.len)) })); }
  /* how much of version B is already stored if A was uploaded */
  function dedupBetween(a, b) {
    const have = new Set(a.map((x) => x.id));
    let reuseBytes = 0, reuseCount = 0, total = 0;
    for (const x of b) { total += x.len; if (have.has(x.id)) { reuseBytes += x.len; reuseCount++; } }
    return { reuseBytes, reuseCount, totalBytes: total, count: b.length, ratio: total ? reuseBytes / total : 0 };
  }

  /* ---- content-addressed chunk store with refcounts + the dedup side channel ---- */
  class ChunkStore {
    constructor(mode) { this.mode = mode || 'global'; this.chunks = new Map(); this.files = new Map(); this.logicalBytes = 0; }
    /* mode: 'global' (naive), 'pop' (proof of possession), 'blind' (never tell the client), 'scoped' (per-user namespace) */
    key(user, id) { return this.mode === 'scoped' ? user + ':' + id : id; }
    missing(user, ids, proof) {
      if (this.mode === 'pop') return this.missingPop(user, ids, proof);
      if (this.mode === 'blind') return ids.slice();
      return ids.filter((id) => !this.chunks.has(this.key(user, id)));
    }
    /* PoP: server picks a nonce; only someone holding the bytes can answer sha256(nonce || chunk) */
    challengeNonce(id) { return 'n-' + id.slice(0, 6); }
    popExpected(id) { const e = this.chunks.get(id); return e ? sha256hex(concat(utf8(this.challengeNonce(id)), e.data)) : null; }
    has(user, id) { return this.chunks.has(this.key(user, id)); }
    /* upload bytes for a missing chunk (or blind upload of an existing one) */
    putChunk(user, id, data) {
      const k = this.key(user, id);
      if (sha256hex(data) !== id) throw new Error('hash mismatch');
      const e = this.chunks.get(k);
      if (e) { e.owners.add(user); return { deduped: true }; }
      this.chunks.set(k, { id, bytes: data.length, data, refs: 0, owners: new Set([user]) });
      return { deduped: false };
    }
    /* commit a manifest: refcount++ for every chunk reference */
    commit(user, name, ids) {
      for (const id of ids) { const e = this.chunks.get(this.key(user, id)); if (!e) throw new Error('missing chunk ' + id.slice(0, 8)); }
      for (const id of ids) { const e = this.chunks.get(this.key(user, id)); e.refs++; this.logicalBytes += e.bytes; }
      this.files.set(user + '/' + name, { user, name, ids: ids.slice() });
    }
    remove(user, name) {
      const f = this.files.get(user + '/' + name); if (!f) return false;
      for (const id of f.ids) { const e = this.chunks.get(this.key(user, id)); e.refs--; this.logicalBytes -= e.bytes; }
      this.files.delete(user + '/' + name); return true;
    }
    gc() { let freed = 0; for (const [k, e] of this.chunks) if (e.refs === 0) { freed += e.bytes; this.chunks.delete(k); } return freed; }
    physicalBytes() { let s = 0; for (const e of this.chunks.values()) s += e.bytes; return s; }
    stats() { const p = this.physicalBytes(); return { logical: this.logicalBytes, physical: p, ratio: p ? this.logicalBytes / p : 1, chunks: this.chunks.size }; }
  }
  /* client side of the upload: ask which chunks are missing, send only those. Returns bytes sent. */
  function clientUpload(store, user, name, buf, chunker) {
    const ch = withIds(buf, chunker(buf));
    const ids = ch.map((x) => x.id);
    let proof = null;
    if (store.mode === 'pop') { proof = {}; for (const x of ch) { const d = buf.subarray(x.off, x.off + x.len); proof[x.id] = sha256hex(concat(utf8(store.challengeNonce(x.id)), d)); } }
    const need = new Set(store.missing(user, ids, proof));
    let sent = 0, skipped = 0;
    const seen = new Set();
    for (const x of ch) {
      if (need.has(x.id) || store.mode === 'blind') { if (seen.has(x.id) && store.mode !== 'blind') { skipped += x.len; continue; } store.putChunk(user, x.id, buf.slice(x.off, x.off + x.len)); sent += x.len; seen.add(x.id); } else skipped += x.len;
    }
    store.commit(user, name, ids);
    return { sent, skipped, chunks: ch.length, ids };
  }
  ChunkStore.prototype.missingPop = function (user, ids, proof) {
    const out = [];
    for (const id of ids) {
      const e = this.chunks.get(id);
      if (!e) out.push(id); else if (!proof || proof[id] !== this.popExpected(id)) out.push(id);
    }
    return out;
  };
  /* Attack A (hash-only): attacker knows only sha256 of a chunk and claims it. Returns true if the server grants "you own it". */
  function attackHashOnly(store, user, id) {
    return store.mode !== 'blind' && store.missing(user, [id], null).length === 0;
  }
  /* Attack B (confirmation of a known file): attacker has the whole file; does the response differ depending on whether another user stored it? */
  function attackConfirm(store, user, buf, chunker) {
    const ch = withIds(buf, chunker(buf));
    const ids = ch.map((x) => x.id);
    let proof = null;
    if (store.mode === 'pop') { proof = {}; for (const x of ch) proof[x.id] = sha256hex(concat(utf8(store.challengeNonce(x.id)), buf.subarray(x.off, x.off + x.len))); }
    const need = store.missing(user, ids, proof);
    return { leaked: need.length < ids.length && store.mode !== 'blind', skipped: ids.length - need.length, of: ids.length };
  }

  /* ---- placement: mod-N, consistent-hash ring with vnodes, rendezvous (HRW) ---- */
  const fmix = (h) => { h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16; return h >>> 0; };
  const fnv = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
  const H32 = (s) => fmix(fnv(s));
  function makeRing(nodes, vn) {
    const pts = [];
    for (const n of nodes) for (let v = 0; v < vn; v++) pts.push({ h: H32(n + '#' + v), n });
    pts.sort((a, b) => a.h - b.h);
    return pts;
  }
  function ringPlace(ring, kh, R, nodeCount) {
    let lo = 0, hi = ring.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ring[mid].h < kh) lo = mid + 1; else hi = mid; }
    const out = [];
    for (let i = 0; i < ring.length && out.length < Math.min(R, nodeCount); i++) { const n = ring[(lo + i) % ring.length].n; if (!out.includes(n)) out.push(n); }
    return out;
  }
  function hrwPlace(nodes, kh, R) {
    return nodes.map((n) => ({ n, s: fmix(kh ^ H32(n)) })).sort((a, b) => b.s - a.s || (a.n < b.n ? -1 : 1)).slice(0, R).map((x) => x.n);
  }
  function modPlace(nodes, kh, R) {
    const out = []; for (let i = 0; i < Math.min(R, nodes.length); i++) out.push(nodes[(kh + i) % nodes.length]); return out;
  }
  function placer(strategy, nodes, vn, R) {
    const ring = strategy === 'ring' ? makeRing(nodes, vn) : null;
    return (kh) => (strategy === 'ring' ? ringPlace(ring, kh, R, nodes.length) : strategy === 'hrw' ? hrwPlace(nodes, kh, R) : modPlace(nodes, kh, R));
  }
  /* copies that must be created when going from node list A to B */
  function movement(strategy, nodesA, nodesB, vn, R, keyHashes) {
    const pa = placer(strategy, nodesA, vn, R), pb = placer(strategy, nodesB, vn, R);
    let moved = 0, total = 0; const load = {};
    for (const n of nodesB) load[n] = 0;
    for (const kh of keyHashes) {
      const a = pa(kh), b = pb(kh);
      for (const n of b) { load[n]++; if (!a.includes(n)) moved++; }
      total += b.length;
    }
    return { moved, total, frac: total ? moved / total : 0, load };
  }

  /* ---- small-file packing (Haystack / Magic Pocket-style append-only packs with needles) ---- */
  const NEEDLE_HDR = 4 + 32 + 4 + 4; // magic, id(32 raw), len, crc-ish
  class PackStore {
    constructor(packSize, withData) { this.packSize = packSize; this.withData = !!withData; this.packs = []; this.index = new Map(); this.open = null; this.rewrites = 0; this.puts = 0; }
    newPack() { const p = { id: this.packs.length, used: 0, live: 0, sealed: false, data: this.withData ? new Uint8Array(this.packSize) : null }; this.packs.push(p); this.open = p; return p; }
    put(id, len, data) {
      const need = NEEDLE_HDR + len;
      if (need > this.packSize) throw new Error('too big for a pack — store as its own blob');
      if (!this.open || this.open.used + need > this.packSize) { if (this.open) this.open.sealed = true; this.newPack(); }
      const p = this.open;
      if (p.data) {
        const dv = new DataView(p.data.buffer);
        dv.setUint32(p.used, 0xd217ed, false); p.data.set(hexToBytes(id), p.used + 4); dv.setUint32(p.used + 36, len, false); dv.setUint32(p.used + 40, data ? crc(data) : 0, false);
        if (data) p.data.set(data, p.used + NEEDLE_HDR);
      }
      this.index.set(id, { pack: p.id, off: p.used, len }); p.used += need; p.live += need; this.puts++;
    }
    get(id) { const e = this.index.get(id); if (!e) return null; const p = this.packs[e.pack]; return p.data ? p.data.slice(e.off + NEEDLE_HDR, e.off + NEEDLE_HDR + e.len) : new Uint8Array(0); }
    del(id) { const e = this.index.get(id); if (!e) return false; this.packs[e.pack].live -= NEEDLE_HDR + e.len; this.index.delete(id); return true; }
    garbage(p) { return p.used ? 1 - p.live / p.used : 0; }
    /* rewrite sealed packs whose garbage ratio >= threshold into the open pack; returns bytes rewritten */
    compact(threshold) {
      let rewritten = 0;
      for (const p of this.packs.slice()) {
        if (!p.sealed || p.dead || this.garbage(p) < threshold) continue;
        for (const [id, e] of Array.from(this.index)) if (e.pack === p.id) { const d = this.get(id); this.index.delete(id); p.live -= NEEDLE_HDR + e.len; this.put(id, e.len, d); rewritten += NEEDLE_HDR + e.len; }
        p.dead = true; p.data = null;
      }
      this.rewrites += rewritten; return rewritten;
    }
    stats() {
      const ps = this.packs.filter((p) => !p.dead);
      const used = ps.reduce((a, p) => a + p.used, 0), live = ps.reduce((a, p) => a + p.live, 0);
      return { packs: ps.length, used, live, garbage: used ? 1 - live / used : 0, objects: this.index.size };
    }
  }
  function hexToBytes(h) { const o = new Uint8Array(h.length / 2); for (let i = 0; i < o.length; i++) o[i] = parseInt(h.substr(i * 2, 2), 16); return o; }
  function crc(d) { let x = 0; for (let i = 0; i < d.length; i++) x = (Math.imul(x, 31) + d[i]) >>> 0; return x; }

  const algo = { sha256, sha256hex, hmacSha256, rngBytes, concat, fixedChunks, cdcChunks, withIds, dedupBetween, ChunkStore, clientUpload, attackHashOnly, attackConfirm, H32, makeRing, ringPlace, hrwPlace, modPlace, placer, movement, PackStore, utf8, unutf8 };
  CA.algo = CA.algo || {}; CA.algo.chunking = algo;

  const css = `<style>
    ${M} .cd-strip { display:flex; width:100%; height:34px; border:1px solid var(--border); border-radius:6px; overflow:hidden; background:var(--bg2); margin:2px 0 6px; }
    ${M} .cd-strip i { display:block; height:100%; border-right:1px solid #0b1220; box-sizing:border-box; position:relative; min-width:1px; }
    ${M} .cd-strip i.new { background-image:repeating-linear-gradient(45deg,#ef444499 0 4px,transparent 4px 8px) !important; box-shadow: inset 0 -4px 0 #ef4444; }
    ${M} .cd-row { display:grid; grid-template-columns:78px 1fr; gap:8px; align-items:center; font-size:12px; }
    ${M} .cd-two { display:grid; grid-template-columns: minmax(260px,.9fr) 1.4fr; gap:14px; align-items:start; }
    @media (max-width: 1000px) { ${M} .cd-two { grid-template-columns:1fr; } }
    ${M} textarea.cd-ta { width:100%; height:230px; font-family:var(--mono); font-size:12px; background:#050913; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:8px; box-sizing:border-box; resize:vertical; }
    ${M} .cd-two > div { min-width:0; }
    ${M} .cd-cell { background:var(--bg2); border:1px solid var(--border); border-radius:10px; padding:8px 10px; margin-bottom:8px; }
    ${M} .cd-cell h5 { margin:0 0 4px; font-size:13px; }
    ${M} table.cd-t { width:100%; border-collapse:collapse; font-family:var(--mono); font-size:11.5px; }
    ${M} table.cd-t th, ${M} table.cd-t td { padding:2px 6px; border-bottom:1px solid #1e293b; text-align:left; }
    ${M} table.cd-t tr.zero td { color:#fca5a5; }
    ${M} .cd-scroll { max-height:210px; overflow:auto; border:1px solid var(--border); border-radius:8px; background:#050913; }
    ${M} .cd-log { max-height:170px; overflow:auto; font-size:12px; }
    ${M} svg.cd-ring { width:100%; max-width:300px; height:auto; display:block; margin:0 auto; background:var(--bg2); border:1px solid var(--border); border-radius:10px; }
    ${M} canvas.cd-chart { width:100%; height:170px; display:block; background:var(--bg2); border:1px solid var(--border); border-radius:8px; }
    ${M} .cd-ctl { display:flex; flex-wrap:wrap; gap:8px 14px; align-items:center; margin:6px 0; font-size:13px; }
    ${M} .cd-ctl label { display:flex; gap:6px; align-items:center; }
    ${M} .cd-pk { display:flex; flex-wrap:wrap; gap:2px; margin:6px 0; }
    ${M} .cd-pk i { display:block; width:14px; height:14px; border-radius:3px; background:#14532d; border:1px solid #166534; }
    ${M} .cd-pk i.g { background:linear-gradient(#14532d var(--live), #7f1d1d var(--live)); }
  </style>`;

  const WORDS = 'the of and a to in is you that it he was for on are as with his they at be this from have or by one had not but what all were we when your can said there use an each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who oil its now find long down day did get come made may part'.split(' ');
  function sampleText() {
    const r = sim.rng(7); let out = '';
    for (let l = 1; l <= 36; l++) { let line = String(l).padStart(2, '0') + ': '; while (line.length < 64) line += WORDS[Math.floor(r() * WORDS.length)] + ' '; out += line.trim() + '\n'; }
    return out;
  }
  const hue = (id) => parseInt(id.slice(0, 4), 16) % 360;
  const fmtB = (n) => sim.fmtBytes(n);

  /* ===================================================================== */
  CA.register({
    id: 'chunking-dedup-blobstore',
    section: 'journey',
    order: 70,
    title: 'Chunking, Dedup & the Blob Store',
    level: 'Expert',
    minutes: 40,
    labs: 4,
    tags: ['chunking', 'cdc', 'dedup', 'content-addressing', 'refcount', 'consistent-hashing', 'blob-store', 'packing'],
    summary: 'Why a 1-byte edit must not re-upload 4 GB: content-defined chunking, SHA-256 addressing, cross-user dedup (and its privacy leak), placement on a ring, and packing tiny objects.',
    render(root, ctx) {
      root.innerHTML = css + `
<p class="muted">Module 07 · journey · S1 → S4. Previous: <a href="#/database-at-every-stage">Database at every stage</a> · Next: <a href="#/upload-download-pipeline">Upload &amp; download pipeline</a>.</p>

<h2>1. Why we chunk at all</h2>
<p>A file is a <b>manifest</b> (ordered chunk ids). Everything else — resume, dedup, delta sync, parallel I/O, EC striping — falls out of that one decision.</p>
${c.stats([{ label: 'Avg chunk (CDC)', value: '4 MiB' }, { label: 'min / max', value: '1 / 16 MiB' }, { label: '5 TB file', value: '≈ 1.3 M chunks', tone: 'warn' }, { label: 'Dedupable bytes', value: '≈ 30 %', tone: 'good' }, { label: 'Version overhead', value: '≈ 15 %', tone: 'good' }])}
${c.table(['Goal', 'Whole-file object (S1)', 'Chunked + content-addressed (S3+)'], [
        ['Resume a 2 GB upload', 'multipart parts only; restart if session lost', 'bitmap of chunk ids already stored — resume anywhere, even another device'],
        ['Edit 1 MB inside 4 GB', 're-upload 4 GB', 'upload 1–2 changed chunks (~8 MiB)'],
        ['Same PDF in 1000 mailboxes', '1000 copies', '1 copy, refcount 1000'],
        ['Parallelism', 'one stream or multipart', 'N chunks in flight, any order'],
        ['Erasure-code / repair unit', 'object of any size', 'bounded ≈ 4 MiB → predictable stripes & repair time'],
        ['Cost', '1 metadata row / file', 'manifest rows + chunk index (≈ 100 B per chunk) — you pay in metadata'],
      ])}
${c.callout('key', 'The trade-off you must name', 'Smaller chunks → better dedup & finer deltas, but <b>more metadata, more requests, more hashes</b>. 4 MiB avg is the knee: a 1 PB corpus is 250 M chunks ≈ 25 GB of index; at 64 KiB it would be 16 B chunks ≈ 1.6 TB of index.')}

<h2>2. Fixed-size vs content-defined chunking</h2>
<p>Fixed chunks cut at multiples of N. <b>Insert one byte at the front and every boundary shifts</b> — every chunk hash changes. CDC cuts where a <i>rolling hash of the last ~32 bytes</i> matches a pattern, so boundaries follow the <i>content</i>, not the offset.</p>
${c.diagram(
        `fixed (4):   [aaaa][bbbb][cccc][dddd]          insert "X" at front
                 [Xaaa][abbb][bccc][cddd][d]    → all 5 chunks new  (0 % reuse)

CDC:         [aaa|a][bb|bb][ccc|c][dd|dd]        boundaries chosen by hash(window) & mask == 0
                 [Xaaa|a][bb|bb][ccc|c][dd|dd]   → only the first chunk changed`, 'Boundaries are a function of local content')}
${c.lab('Lab 1 — Edit the text, watch chunk boundaries', 'The strip shows v1 (original) and v2 (your edit) as colour-coded chunks, width ∝ bytes. Striped red chunks are <b>new</b> — they must be uploaded. Press “Insert 1 char at start”, then move the avg-size slider.', `
        <div class="cd-two">
          <div>
            <textarea id="cd-ta" class="cd-ta" spellcheck="false"></textarea>
            <div class="cd-ctl">
              <button class="btn btn-sm" id="cd-ins0">Insert 1 char at start</button>
              <button class="btn btn-sm" id="cd-insm">Insert line in middle</button>
              <button class="btn btn-sm" id="cd-del">Delete first line</button>
              <button class="btn btn-sm btn-ghost" id="cd-reset">Reset</button>
            </div>
            <div class="cd-ctl"><label>avg chunk <input type="range" id="cd-avg" min="32" max="256" step="16" value="64"><b id="cd-avgv" class="mono">64 B</b></label><span class="muted small">CDC min = avg/4, max = avg×4</span></div>
          </div>
          <div>
            <div class="cd-cell"><h5>Fixed-size chunks</h5>
              <div class="cd-row"><span class="muted">v1</span><div class="cd-strip" id="cd-f1"></div></div>
              <div class="cd-row"><span class="muted">v2 (edited)</span><div class="cd-strip" id="cd-f2"></div></div>
              <div id="cd-fs" class="small mono"></div></div>
            <div class="cd-cell"><h5>Content-defined chunks (gear rolling hash, FastCDC-style)</h5>
              <div class="cd-row"><span class="muted">v1</span><div class="cd-strip" id="cd-c1"></div></div>
              <div class="cd-row"><span class="muted">v2 (edited)</span><div class="cd-strip" id="cd-c2"></div></div>
              <div id="cd-cs" class="small mono"></div></div>
            <div id="cd-verdict" class="small"></div>
          </div>
        </div>`)}
${c.tabs([
        { label: 'JS (what the client runs)', html: c.code(`// gear rolling hash: fp = (fp << 1) + GEAR[b]  → top bits depend on the last ~32 bytes only
function cdc(buf, { min, avg, max }) {
  const bits = Math.round(Math.log2(avg));
  const maskS = hiMask(bits + 2), maskL = hiMask(bits - 2);   // normalised chunking
  const out = []; let start = 0;
  while (start < buf.length) {
    let n = Math.min(buf.length - start, max);
    if (n <= min) { out.push({ off: start, len: n }); break; }
    let fp = 0, i = min, cut = n; const normal = Math.min(avg, n);
    for (; i < normal; i++) { fp = ((fp << 1) + GEAR[buf[start + i]]) | 0; if ((fp & maskS) === 0) { cut = i + 1; break; } }
    if (cut === n) for (; i < n; i++) { fp = ((fp << 1) + GEAR[buf[start + i]]) | 0; if ((fp & maskL) === 0) { cut = i + 1; break; } }
    out.push({ off: start, len: cut }); start += cut;
  }
  return out;
}`, { lang: 'js', title: 'client chunker (this page runs exactly this)' }) },
        { label: 'Go (server loadgen / desktop client)', html: c.code(`func Cut(b []byte, min, avg, max int) int {
    if len(b) <= min { return len(b) }
    n := min2(len(b), max)
    normal := min2(avg, n)
    var fp uint32
    i := min
    for ; i < normal; i++ { fp = (fp << 1) + gear[b[i]]; if fp&maskS == 0 { return i + 1 } }
    for ; i < n; i++      { fp = (fp << 1) + gear[b[i]]; if fp&maskL == 0 { return i + 1 } }
    return n
}
// ~1–2 GB/s per core; SHA-256 (SHA-NI) ~ 1.5 GB/s; so hashing, not chunking, is the CPU bill.`, { lang: 'go', title: 'chunker.go' }) },
        { label: 'Rabin vs Gear vs Buzhash', html: c.table(['Rolling hash', 'Cost / byte', 'Notes'], [['Rabin fingerprint (LBFS, Dropbox-era)', 'table lookups + shift', 'polynomial over GF(2); remove-old-byte needs a table'], ['Buzhash (cyclic polynomial)', 'rotate + xor ×2', 'fixed window (e.g. 48 B), used by restic/borg'], ['Gear (FastCDC)', 'shift + add', 'no “remove old byte” step — old bytes shift out of the 32-bit word; 2–10× faster; this page']]) },
      ])}
${c.callout('warn', 'min / max are not optional', 'Without a <b>min</b>, repetitive data (zeros) gives 1-byte chunks; without a <b>max</b>, a file with no cut-points becomes one 5 TB chunk. Min/max also bound the dedup loss: a forced cut at max is position-dependent again.')}
${c.details('Deep dive: normalised chunking and why the size distribution matters', `<p>Plain CDC (one mask) gives <i>exponentially</i> distributed sizes — many tiny and a few huge chunks. FastCDC uses a <b>stricter mask before avg</b> and a <b>looser one after</b>, squeezing sizes around the target; lab 1 does that. Tighter sizes → predictable stripe sizes for erasure coding and less metadata variance. Cost: slightly lower dedup than unnormalised CDC at the same avg.</p>
${c.code(`avg 4 MiB → bits = 22
maskS = 24 top bits (p = 2^-24 per byte after skipping min)   // rare before avg
maskL = 20 top bits (p = 2^-20)                                // likely after avg`, { lang: 'text' })}`)}
${c.details('Deep dive: where CDC runs — client or server?', `<p>Client-side (desktop/mobile/web JS): you save <b>upload bandwidth</b> (the whole point) and spread CPU over millions of devices. Server-side re-chunking is only for web uploads of tiny files or to normalise/verify. Never <i>trust</i> client chunk ids: the server re-hashes every received chunk (<code>sha256(body) == chunk_id</code>) before storing — otherwise one user can poison a shared chunk for everyone (module 16).</p>`)}

<h2>3. Content addressing and the manifest</h2>
<p><code>chunk_id = sha256(bytes)</code>. Same bytes → same name → <b>immutable, idempotent, cacheable forever, self-verifying</b>.</p>
${c.steps([
        { title: 'Client chunks + hashes', html: 'CDC at avg 4 MiB, SHA-256 each → list of <code>(chunk_id, len)</code>.' },
        { title: '<code>POST /chunks:missing</code>', html: 'Send ids (32 B each; a 5 GB file = 1250 ids = 40 KB). Server answers which are absent (Bloom/Bigtable lookup).' },
        { title: 'Upload only the missing', html: 'Signed URL per chunk → <code>PUT chunks/ab/cdef…</code>. Server (or storage) verifies hash. Idempotent.' },
        { title: 'Commit the manifest', html: 'One metadata txn: insert <code>manifests</code> + <code>manifest_chunks</code>, bump <code>refcount</code> for each chunk, new <code>file_versions</code> row, <code>changes</code> row. <b>This is the commit point.</b>' },
      ])}
${c.code(`-- sharded SQL (S3)
manifests(manifest_id PK, file_id, version, chunk_count, bytes)
manifest_chunks(manifest_id, idx, chunk_id, PRIMARY KEY (manifest_id, idx))  -- 1 row per chunk reference

-- chunk index in Bigtable/Cassandra (S3+): row key = chunk_id
chunk_id(32B) → refcount, bytes, storage_class, location{zone,node,pack,off,len}, created_at, last_seen

-- 5 GB file = 1250 manifest_chunks rows (~ 80 B each ≈ 100 KB); 1 PB corpus ≈ 250 M chunk rows ≈ 25 GB index`, { lang: 'sql', title: 'metadata vs chunk index' })}
${c.callout('info', 'Why key blobs by hash and not by file id?', 'Two users uploading the same bytes naturally collide on one key. Blobs become <b>write-once</b>: no overwrite, no read-after-overwrite consistency problem, trivial caching (CDN <code>Cache-Control: immutable</code>) and trivially verifiable (scrubber re-hashes).')}
${c.callout('warn', 'Hash prefix → hot prefix?', 'SHA-256 is uniform, so <code>chunks/ab/cd…</code> spreads evenly across object-store partitions — a feature of content addressing. Name by file/time and you get hot partitions.')}

<h2>4. Dedup, refcounts and the privacy side-channel</h2>
<p>Dedup scope is a product + security decision: <b>per user</b> (safe, saves versions/copies), <b>per org</b>, or <b>global/cross-user</b> (saves the most: ≈ 30 % of bytes). Refcount = number of <i>manifest references</i>; zero ⇒ eligible for GC (module 12).</p>
${c.lab('Lab 2 — Cross-user dedup, refcounts and the side-channel', 'Real SHA-256 + CDC (avg 4 KiB here) + chunk store. Upload the same files as different users and watch <code>sent</code> vs <code>skipped</code>. Then switch to <b>Mallory</b> and try the two classic attacks under each dedup policy.', `
        <div class="cd-ctl">
          <label>policy <select id="cd-mode"><option value="global">global (naive “exists?” answer)</option><option value="pop">global + proof-of-possession</option><option value="blind">blind (server dedups silently)</option><option value="scoped">per-user scope (no cross-user)</option></select></label>
          <label>user <select id="cd-user"><option>alice</option><option>bob</option><option>carol</option><option>mallory</option></select></label>
          <label>file <select id="cd-file"><option>report.pdf</option><option>deck.pptx</option><option>salary.xlsx</option><option>photo.jpg</option></select></label>
          <button class="btn btn-primary btn-sm" id="cd-up">Upload</button>
          <button class="btn btn-sm" id="cd-rm">Delete (user’s copy)</button>
          <button class="btn btn-sm" id="cd-gc">Run GC</button>
          <button class="btn btn-sm btn-ghost" id="cd-st-reset">Reset</button>
        </div>
        <div class="muted small">deck.pptx = first 60 % of report.pdf + new slides — partial overlap. Seed idea: bob uploads <b>salary.xlsx</b>, then switch to mallory.</div>
        <div id="cd-stats"></div>
        <div class="cd-two" style="margin-top:8px">
          <div><div class="cd-scroll"><table class="cd-t" id="cd-ct"></table></div></div>
          <div>
            <div class="cd-ctl"><button class="btn btn-danger btn-sm" id="cd-atkA">Attack A: claim chunk hashes only</button><button class="btn btn-danger btn-sm" id="cd-atkB">Attack B: probe “does anyone have this file?”</button></div>
            <div class="cd-log" id="cd-log"></div>
          </div>
        </div>`)}
${c.table(['Policy', 'Attack A (hash-only → steal bytes)', 'Attack B (confirm a known file exists)', 'Dedup savings'], [
        ['global + “exists?” reply', '<span class="bad">succeeds</span> — knows hash ⇒ gets file', '<span class="bad">leaks</span> (0 bytes needed ⇒ someone has it)', '<span class="good">max</span>'],
        ['+ proof-of-possession', '<span class="good">blocked</span> (needs bytes for nonce)', '<span class="bad">still leaks</span> — attacker has bytes', '<span class="good">max</span> (bandwidth saved)'],
        ['blind (always upload bytes)', '<span class="good">blocked</span>', '<span class="good">no signal</span> — same latency/response', 'storage only; <span class="warn">no upload-bandwidth saving</span>'],
        ['per-user scope', '<span class="good">blocked</span>', '<span class="good">no cross-user signal</span>', '<span class="bad">lose cross-user</span> (keep per-user)'],
      ])}
${c.callout('key', 'What real systems do', 'Dropbox 2011 shipped the naive version (clients sent a hash and were told “already have it”) and researchers (Mulazzani et al.; Harnik et al.) turned that into file-theft and file-existence oracles; it then added possession proofs. A staff answer: <b>dedup inside an account/org by default, cross-user only for chunks whose existence is not sensitive (e.g. ≥ N distinct owners — k-anonymity), with possession proofs and rate limits on <code>chunks:missing</code></b>.')}
${c.scenario({
        title: 'Dedup oracle leaks “who has the leaked document”', severity: 'high',
        context: 'S3 launched cross-user dedup. Upload is fast when a chunk already exists.',
        symptoms: ['Abuse team sees an account probing <code>chunks:missing</code> for thousands of hash lists', 'Accounts uploading 1 GB in 300 ms', 'A leaked-doc hash list appears on a forum'],
        rootCause: 'The API tells any authenticated caller whether a hash exists and lets it add that chunk to its own manifest without ever sending bytes.',
        impact: 'Confidentiality break: (A) anyone who learns hashes can <i>download</i> content; (B) anyone can test whether a specific file is stored by someone.',
        solutions: [
          { name: 'Proof of possession', how: 'Server issues a random nonce; client returns <code>sha256(nonce‖chunk)</code> (or a Merkle proof over random offsets). Without bytes you cannot answer.', pros: ['Kills A', 'Keeps upload-bandwidth dedup'], cons: ['Does not stop B', 'Client must still read the file'], when: 'always, as the baseline' },
          { name: 'k-anonymity / scoped dedup', how: 'Only tell the client “present” if ≥ k distinct owners already hold it (popular chunks reveal nothing); otherwise accept the upload and dedup silently server-side.', pros: ['Weakens B'], cons: ['Rare files get no bandwidth saving'], when: 'consumer products with sensitive content' },
          { name: 'Blind dedup + rate limits', how: 'Always upload; dedup in the storage tier; throttle and audit <code>chunks:missing</code> per account.', pros: ['No oracle'], cons: ['Loses client bandwidth win'], when: 'enterprise/regulated tenants' },
        ],
        takeaway: 'Any API whose answer depends on other tenants’ data is a side channel. Decide the dedup <b>scope</b> before the performance win.',
      })}
${c.scenario({
        title: 'Refcount hits zero while a new upload is about to reuse the chunk', severity: 'critical',
        context: 'GC sweeps chunks whose refcount is 0. Alice deletes a file at 10:00:00; Bob uploads the same file at 10:00:01.',
        symptoms: ['Bob’s commit succeeds, later download fails with “chunk not found”', 'Missing chunks correlate with delete+upload of same content'],
        rootCause: 'Bob’s <code>chunks:missing</code> said “present” (refcount still 1 or 0 not yet swept), then GC deleted it before Bob’s commit bumped the count.',
        impact: 'Acknowledged upload cannot be read — violates the durability promise.',
        solutions: [
          { name: 'Grace period on zero-ref', how: 'Chunk becomes a candidate only after refcount = 0 for 7 days (<code>gc_candidates.first_zero_ref_at</code>), and a sweep re-checks the refcount right before delete.', pros: ['Simple', 'Covers all races ≪ 7 d'], cons: ['Garbage lingers ~7 d'], when: 'baseline (module 12)' },
          { name: 'Pin on missing-check', how: '<code>chunks:missing</code> returns “present” only after writing a short lease/pin (<code>last_seen = now</code>) that GC must respect until the upload session expires.', pros: ['Tight'], cons: ['Extra write per hit'], when: 'low-garbage-latency requirement' },
          { name: 'Mark-and-sweep from manifests', how: 'Periodically rebuild truth from <code>manifest_chunks</code>; refcounts are a hint only.', pros: ['Self-healing from refcount drift'], cons: ['Full scan cost'], when: 'always as the backstop' },
        ],
        takeaway: '“Exists” is a promise about the future. Make the promise durable (lease or grace) or you will eventually lose a chunk.',
      })}

<h2>5. Blob store placement: ring, rendezvous, rebalancing</h2>
<p>Where does chunk <code>ab12…</code> live? You need a function that is <b>stateless</b>, <b>even</b>, supports <b>R replicas</b> in different failure domains, and <b>moves little data when nodes join/leave</b>. Hash-mod-N moves almost everything.</p>
${c.lab('Lab 3 — Add / remove a storage node and count the data that moves', '3000 real chunk ids placed with the real algorithms. Switch strategy, then add and remove nodes. “Moved” counts replica copies that must be created. Try 1 vnode vs 128 to see the imbalance.', `
        <div class="cd-ctl">
          <label>strategy <select id="cd-pst"><option value="ring">consistent-hash ring + vnodes</option><option value="hrw">rendezvous (HRW)</option><option value="mod">hash mod N</option></select></label>
          <label>vnodes <input type="range" id="cd-vn" min="1" max="256" value="128"><b id="cd-vnv" class="mono">128</b></label>
          <label>replicas R <select id="cd-r"><option>1</option><option selected>3</option></select></label>
          <button class="btn btn-primary btn-sm" id="cd-padd">+ Add node</button>
          <select id="cd-prmsel"></select><button class="btn btn-danger btn-sm" id="cd-prm">− Remove</button>
          <button class="btn btn-sm btn-ghost" id="cd-preset">Reset 8 nodes</button>
        </div>
        <div id="cd-pstats"></div>
        <div class="cd-two"><svg class="cd-ring" id="cd-ring" viewBox="0 0 300 300"></svg><div><canvas class="cd-chart" id="cd-pchart"></canvas><div class="cd-log" id="cd-plog"></div></div></div>`)}
${c.tabs([
        { label: 'Rendezvous (HRW) in 6 lines', html: c.code(`// highest-random-weight: every node scores the key; top R win. No ring state, no vnodes.
function place(chunkId, nodes, R) {
  return nodes
    .map(n => ({ n, score: hash64(chunkId + '|' + n.id) * n.weight }))
    .sort((a, b) => b.score - a.score)
    .slice(0, R).map(x => x.n);
}
// remove node X: only keys that had X in their top-R move (to their R+1-th). Add X: only keys where X scores in the top R.`, { lang: 'js' }) },
        { label: 'Ring vs HRW vs mod-N', html: c.table(['', 'Ring + vnodes', 'Rendezvous', 'hash mod N'], [['Moved on +1 node', '≈ 1/(N+1)', '≈ 1/(N+1)', '<b>≈ N/(N+1)</b>'], ['Balance', 'needs 100+ vnodes (σ ≈ 1/√v)', 'perfect-ish, no tuning', 'perfect'], ['Lookup', 'O(log V) binary search', 'O(N) hashes', 'O(1)'], ['State', 'sorted ring (V entries)', 'node list only', 'N'], ['Weights / failure domains', 'vnodes ∝ weight; skip same-zone walk', 'score × weight; filter zones', 'poor'], ['Used by', 'Dynamo, Cassandra, Ceph (CRUSH is the structured cousin)', 'small/medium fleets, CDN, Azure', 'toy']]) },
        { label: 'What Colossus/Magic Pocket really do', html: '<p>Neither hashes every chunk to a node at scale. They use a <b>directory</b>: the chunk index (hash → pack/volume → nodes) plus a <b>placement service</b> that picks volumes by free space and failure domain. The hash function is only for <i>spreading index rows</i> and choosing volumes; moving a volume is a metadata edit, not a rehash of the world. Say “inferred from public talks” in interviews.</p>' },
      ])}
${c.scenario({
        title: 'Adding 10 nodes triggers a rebalance storm', severity: 'high',
        context: 'S3 blob fleet of 100 nodes placed by <code>hash(chunk_id) % N</code>. Capacity alarm → add 10 nodes.',
        symptoms: ['Disk and NIC saturated fleet-wide for days', 'Read latency p99 4× during the move', 'Hot reads miss because replicas are “not there yet”'],
        rootCause: 'Changing N from 100 → 110 remaps ≈ 91 % of keys.',
        impact: 'Moves ≈ 0.9 × 3.5 PB × 3 replicas ≈ 9 PB over the network — weeks of bandwidth, plus user-visible latency.',
        solutions: [
          { name: 'Consistent hashing / HRW', how: 'Only ≈ 10/110 ≈ 9 % of copies move, and only <i>to</i> the new nodes.', pros: ['Minimal movement'], cons: ['Needs vnodes or weights for balance'], when: 'starting point' },
          { name: 'Directory + volumes (Haystack/Colossus style)', how: 'Fixed number of logical volumes (e.g. 1 M); map volume→nodes in a table; add nodes by reassigning a few volumes and throttling copy.', pros: ['Fully controlled, throttled, prioritised'], cons: ['You run a placement service'], when: 'PB scale — S4' },
          { name: 'Throttle + prioritise', how: 'Rebalance at ≤ 10 % of NIC, repair of under-replicated data first, new-node warm-up before serving reads.', pros: ['Protects foreground traffic'], cons: ['Slow'], when: 'always' },
        ],
        takeaway: 'Rebalancing cost = (fraction moved) × (bytes stored). Choose the placement scheme by how many bytes your <i>next</i> node addition moves.',
      })}

<h2>6. Small-file packing</h2>
<p>Drive has billions of objects under 64 KB (thumbnails, tiny docs, the tail chunk of every file). One-object-per-file wastes <b>IOPS, inodes, 4 KiB blocks and per-PUT cost</b>. Fix: append many chunks into a large <b>pack</b> (64–512 MiB) and keep <code>chunk_id → (pack, offset, len)</code> in the index. Reads become one ranged GET.</p>
${c.lab('Lab 4 — Pack 20 000 small chunks, delete some, compact', 'Real PackStore (append-only needles). Ingest, delete a share of objects, then compact packs whose garbage ratio exceeds the threshold. Watch write amplification: compaction rewrites live data.', `
        <div class="cd-ctl">
          <label>pack size <input type="range" id="cd-pks" min="16" max="256" step="16" value="64"><b id="cd-pksv" class="mono">64 MiB</b></label>
          <label>delete <input type="range" id="cd-pdel" min="0" max="90" step="5" value="40"><b id="cd-pdelv" class="mono">40 %</b></label>
          <label>compact if garbage ≥ <input type="range" id="cd-pth" min="10" max="90" step="5" value="30"><b id="cd-pthv" class="mono">30 %</b></label>
        </div>
        <div class="cd-ctl"><button class="btn btn-primary btn-sm" id="cd-pin">1. Ingest 20 000 chunks</button><button class="btn btn-sm" id="cd-pdl">2. Delete random</button><button class="btn btn-sm btn-good" id="cd-pcp">3. Compact</button></div>
        <div id="cd-pkst"></div><div class="cd-pk" id="cd-pkmap"></div><div class="muted small">Each square = one pack; red part = garbage (deleted needles).</div>`)}
${c.code(`needle := magic(4) | chunk_id(32) | len(4) | crc(4) | bytes...   // 44 B header
read:   ranged GET pack_17 [off+44, off+44+len]  → verify crc + sha256 == chunk_id
delete: index.remove(chunk_id); pack.live -= len    // bytes stay until compaction
compact: for sealed packs with garbage ≥ 30 %: copy live needles to open pack, update index, free old pack`, { lang: 'text', title: 'Haystack / Magic-Pocket-style pack' })}
${c.callout('tip', 'Why not just use S3?', 'S3-class stores charge per request and have a minimum billable size/IO. At 5 B small objects, 4 KiB-block slack alone ≈ 10+ TB and request cost dominates. Packing + a local index cuts PUTs by ~3 orders of magnitude and makes erasure-coding of the pack trivial (one pack = one stripe set).')}

<h2>7. What the storage looks like at each stage</h2>
${c.table(['Stage', 'Bytes live in', 'Chunking / dedup', 'Placement', 'Metadata for bytes'], [
        ['S0', 'VM local disk <code>/data/uploads/ab/cd/uuid</code>', 'none', 'one disk', '<code>files.disk_path</code>'],
        ['S1', 'S3/GCS bucket, key <code>{file_id}/{version}</code>', 'multipart parts of ~8–16 MiB, <i>no</i> dedup', 'provider-managed', '<code>file_versions.object_key</code>, <code>upload_sessions.received_bitmap</code>'],
        ['S2', 'same bucket + CDN in front', 'none (duplicates waste ≈ 30 %)', 'provider', '+ Redis <code>upl:{id}</code>'],
        ['S3', 'content-addressed <code>chunks/ab/cdef…</code>', 'client CDC 4 MiB, SHA-256, global dedup, refcounts', 'ring/HRW over storage nodes or provider prefixes', 'manifests + chunk index (Bigtable)'],
        ['S4', 'packs on hot/warm/cold nodes; RS(10,4) for warm', 'small-chunk packing; GC with 7 d grace', 'directory + volumes, failure-domain aware', 'chunk index gains <code>storage_class, stripe_id</code>'],
        ['S5', 'EC across zones + geo replica', 'dedup scope per home region/residency policy', 'per region/cell', 'chunk index per region, <code>replica_region</code>'],
      ])}

<h2>8. Staff-level interview deep dive</h2>
${c.dialogue([
        { who: 'i', text: 'A user edits one slide in a 3 GB deck. How much do we upload?' },
        { who: 'bad', text: 'We split the file into 4 MB blocks and upload the ones that changed.' },
        { who: 'note', text: 'Fixed blocks: if the edit changes the file length (it usually does — PPTX is a zip), every later block shifts and <i>everything</i> changed.' },
        { who: 'c', text: 'Content-defined chunking on the client: a gear rolling hash picks cut points from content, avg 4 MiB, min 1, max 16. A mid-file edit changes 1–2 chunks, ≈ 8 MiB, because boundaries re-synchronise within ~one chunk. Then we ask <code>chunks:missing</code> with the 750 ids and upload only those.' },
        { who: 'i', text: 'PPTX/DOCX are zips — compressed. Does CDC still help?' },
        { who: 'c', text: 'Partly: deflate streams change from the edit point onward, so the tail is new bytes. Real systems either chunk the <i>decompressed</i> entries (type-aware) or accept the loss; the gain is largest on uncompressed/append-style data (VM images, PSTs, logs, code). I’d measure per-mime dedup before investing.' },
        { who: 'good', text: 'Names the limit of the technique, proposes measurement — that is staff-level honesty.' },
        { who: 'i', text: 'Cross-user dedup saves 30 %. Any problem?' },
        { who: 'c', text: 'Yes — it’s a side channel. If <code>chunks:missing</code> tells me “present”, I can confirm someone has a file, and with hashes alone I could claim it. I’d require proof of possession, scope the “present” signal (k distinct owners), rate-limit and audit the endpoint, and let enterprise tenants opt for blind dedup.' },
        { who: 'i', text: 'You said refcounts. Why not just a boolean “exists”?' },
        { who: 'c', text: 'Deletion. Without a count I can’t know when the last manifest stops referencing a chunk. But I wouldn’t trust the counter alone: increments/decrements are distributed and retried, so I add a 7-day grace and a periodic mark-and-sweep from <code>manifest_chunks</code> as ground truth.' },
        { who: 'i', text: 'Where do 2 KB chunks go?' },
        { who: 'c', text: 'Pack them into 64–512 MiB append-only packs with an index of (pack, off, len); compact when garbage ≥ 30 %; erasure-code at the pack level.' },
      ], 'Deep dive: chunking & dedup')}
${c.details('Follow-up: how do you pick the chunk size?', `<p>Minimise total cost = metadata + requests + lost dedup + upload overhead. Sweep avg size on a real corpus: below ≈ 1 MiB index rows & per-chunk requests explode; above ≈ 16 MiB a small edit re-uploads too much and resume granularity suffers. 4 MiB also matches object-store multipart minimums and a good EC stripe unit. Use <b>smaller avg for text/code/DB-like</b> files, <b>larger for video</b> (already unique).</p>`)}
${c.details('Follow-up: what about a 5 TB file?', `<p>≈ 1.3 M chunks → manifest = 1.3 M rows (≈ 100 MB). Don’t store it as one row or one transaction: <b>shard manifest rows by (manifest_id, idx/10 000)</b>, commit in batches while the upload session is open, and flip a single <code>head_version</code> in the final small txn. Clients hash while uploading (streaming) so the file is read once.</p>`)}
${c.details('Follow-up: client sends wrong hash for bytes', `<p>Server computes SHA-256 of every received chunk (or storage verifies via <code>x-amz-checksum-sha256</code>) and rejects mismatches. Otherwise attacker uploads garbage under the hash of a victim’s popular chunk → everyone who dedups against it reads garbage. Also verify on read in the scrubber.</p>`)}
${c.details('Follow-up: convergent encryption / E2EE and dedup', `<p>Dedup needs equal plaintext ⇒ equal ciphertext. Convergent encryption (key = H(chunk)) does that but is deterministic ⇒ confirmation-of-file attacks. Real E2EE drives (e.g. Tresorit-style) generally give up cross-user dedup. Drive-class products encrypt at rest with per-chunk DEKs wrapped by KMS <i>after</i> dedup, so dedup still works.</p>`)}
${c.scenario({
        title: '“10 million tiny files” fills the metadata and the inodes first', severity: 'medium',
        context: 'Tail chunks and thumbnails are stored as one object / file each on storage nodes (ext4/XFS).',
        symptoms: ['Disks 40 % full but <code>df -i</code> at 100 %', 'List/scan jobs take hours', 'Repair of a failed node takes forever (random IO per small file)'],
        rootCause: 'Cost per object (inode, directory entry, seek, PUT) is fixed; payload is tiny.',
        impact: 'Capacity unusable; repair time (and therefore durability risk) explodes.',
        solutions: [
          { name: 'Packs + index', how: 'Append needles to 64–512 MiB packs; sequential I/O; repair copies whole packs.', pros: ['~1000× fewer objects', 'sequential repair'], cons: ['Compaction + index to run'], when: 'all chunks &lt; ~1 MiB' },
          { name: 'Inline tiny files in metadata', how: 'Files ≤ 4–16 KB stored directly in the metadata row (Spanner/Bigtable cell).', pros: ['One read'], cons: ['Bloats metadata DB'], when: 'icons, text snippets' },
        ],
        takeaway: 'Design for objects-per-second and bytes-per-second separately; small files are limited by the first.',
      })}

${c.quiz([
        { q: 'A 1-byte insertion at the start of a 1 GB file. With fixed 4 MiB chunking, how much must be re-uploaded?', options: ['~4 MiB', '~8 MiB', 'Essentially the whole file', 'Nothing — hashes match'], answer: 2, explain: 'Every boundary shifts by one byte, so every chunk’s bytes (and hash) change.' },
        { q: 'Why does a rolling hash (gear/Rabin) suit CDC?', options: ['It is cryptographically secure', 'It is O(1) per byte and depends only on the last few bytes, so cut points follow content', 'It compresses data', 'It avoids needing SHA-256'], answer: 1, explain: 'The window property resynchronises boundaries after an edit; SHA-256 is still used for chunk_id.' },
        { q: 'Which dedup design stops an attacker who knows only a chunk hash from “claiming” the chunk?', options: ['Stronger SHA', 'Proof of possession', 'Bigger chunks', 'Refcount > 1'], answer: 1, explain: 'The server demands a value that can only be computed from the bytes (nonce-salted hash).' },
        { q: 'Adding 1 node to 100 with hash mod N moves roughly…', options: ['1 %', '10 %', '50 %', '99 %'], answer: 3, explain: 'Only keys with hash mod 100 == hash mod 101 stay, ≈ 1 %.' },
        { q: 'Why a grace period before deleting zero-refcount chunks?', options: ['Disk is cheap', 'To race-proof concurrent dedup/commit and refcount drift', 'To satisfy compliance only', 'To warm caches'], answer: 1, explain: 'A concurrent upload may already have been told “present”; deleting immediately loses an acked file.' },
        { q: 'What is the main reason to pack small chunks into large packs?', options: ['Better compression', 'Fewer objects/IOPS/PUTs and sequential repair', 'Stronger encryption', 'Simpler hashing'], answer: 1, explain: 'Per-object overhead dominates tiny payloads.' },
        { q: 'Why must the server re-hash chunks received from the client?', options: ['Clients are slow', 'To prevent poisoning a shared content-addressed chunk', 'To save bandwidth', 'To compute the ETag'], answer: 1, explain: 'chunk_id is a claim; the server verifies it before anyone dedups against it.' },
      ])}
${c.takeaways([
        '<b>CDC</b> (gear/Rabin rolling hash, min/avg/max) keeps edits local; fixed chunks shift everything on insert.',
        '<code>chunk_id = sha256(bytes)</code> ⇒ immutable, idempotent, cacheable, verifiable; manifest = ordered ids; commit = metadata txn.',
        'Dedup is a <b>security</b> decision: proof of possession, scope, blind dedup, rate limits.',
        'Refcounts are a hint: grace period + mark-and-sweep protect against races and drift.',
        'Placement: ring/HRW move ≈ 1/(N+1) on add; mod-N moves ≈ N/(N+1). At PB scale use a directory of volumes.',
        'Pack small chunks into large append-only packs; compaction trades write amplification for reclaimed space.',
      ])}
`;

      const $ = (id) => root.querySelector('#' + id);
      const A = algo;

      /* ---------------- Lab 1: chunking ---------------- */
      {
        const orig = sampleText();
        const ta = $('cd-ta'); ta.value = orig;
        function strip(el, buf, chunks, have) {
          el.innerHTML = chunks.map((x) => { const isNew = have && !have.has(x.id); const txt = A.unutf8(buf.subarray(x.off, x.off + x.len)); return `<i class="${isNew ? 'new' : ''}" style="width:${(x.len / buf.length) * 100}%;background:hsl(${hue(x.id)},55%,42%)" title="${c.esc(x.len + ' B  ' + x.id.slice(0, 8) + '\n' + txt.slice(0, 80))}"></i>`; }).join('');
        }
        function render1() {
          const avg = +$('cd-avg').value; $('cd-avgv').textContent = avg + ' B';
          const a = A.utf8(orig), b = A.utf8(ta.value);
          const o = { min: Math.max(4, avg >> 2), avg, max: avg * 4 };
          const res = {};
          for (const [k, fn] of [['f', (buf) => A.fixedChunks(buf, avg)], ['c', (buf) => A.cdcChunks(buf, o)]]) {
            const c1 = A.withIds(a, fn(a)), c2 = A.withIds(b, fn(b));
            const d = A.dedupBetween(c1, c2);
            strip($('cd-' + k + '1'), a, c1, null);
            strip($('cd-' + k + '2'), b, c2, new Set(c1.map((x) => x.id)));
            const sizes = c2.map((x) => x.len);
            $('cd-' + k + 's').innerHTML = `chunks v1 ${c1.length} · v2 ${c2.length} · reused <b>${d.reuseCount}/${d.count}</b> · dedup ratio <b class="${d.ratio > 0.8 ? 'good' : 'bad'}">${sim.pct(d.ratio)}</b> · upload <b>${d.totalBytes - d.reuseBytes} B</b> of ${d.totalBytes} · sizes ${Math.min(...sizes)}–${Math.max(...sizes)}`;
            res[k] = d;
          }
          $('cd-verdict').innerHTML = b.length === a.length && ta.value === orig ? '<span class="muted">Edit the text (or press a button) to see what must be uploaded.</span>' :
            `Fixed re-uploads <b class="${res.f.ratio < 0.5 ? 'bad' : 'good'}">${sim.pct(1 - res.f.ratio)}</b> of the file; CDC re-uploads <b class="${res.c.ratio > 0.5 ? 'good' : 'bad'}">${sim.pct(1 - res.c.ratio)}</b>. At 4 GB with 4 MiB chunks that is ≈ ${fmtB(4e9 * (1 - res.f.ratio))} vs ≈ ${fmtB(4e9 * (1 - res.c.ratio))}.`;
        }
        ta.addEventListener('input', render1); $('cd-avg').addEventListener('input', render1);
        $('cd-ins0').onclick = () => { ta.value = 'X' + ta.value; render1(); };
        $('cd-insm').onclick = () => { const lines = ta.value.split('\n'); lines.splice(18, 0, 'NEW LINE inserted by the user in the middle of the document'); ta.value = lines.join('\n'); render1(); };
        $('cd-del').onclick = () => { ta.value = ta.value.split('\n').slice(1).join('\n'); render1(); };
        $('cd-reset').onclick = () => { ta.value = orig; render1(); };
        render1();
      }

      /* ---------------- Lab 2: CAS + dedup + side-channel ---------------- */
      {
        const O = { min: 1024, avg: 4096, max: 16384 }, chunker = (b) => A.cdcChunks(b, O);
        const report = A.rngBytes(1, 60000);
        const FILES = { 'report.pdf': report, 'deck.pptx': A.concat(report.subarray(0, 36000), A.rngBytes(2, 30000)), 'salary.xlsx': A.rngBytes(3, 40000), 'photo.jpg': A.rngBytes(4, 50000) };
        let store = new A.ChunkStore('global');
        const log = sim.logger($('cd-log'));
        const stats = $('cd-stats');
        function draw() {
          const s = store.stats();
          const garbage = [...store.chunks.values()].filter((e) => e.refs === 0).reduce((a, e) => a + e.bytes, 0);
          stats.innerHTML = c.stats([{ label: 'Logical (sum of files)', value: fmtB(s.logical) }, { label: 'Physical (stored)', value: fmtB(s.physical), tone: 'warn' }, { label: 'Dedup ratio', value: s.ratio.toFixed(2) + '×', tone: s.ratio > 1.2 ? 'good' : undefined }, { label: 'Chunks', value: s.chunks }, { label: 'Garbage (refs 0)', value: fmtB(garbage), tone: garbage ? 'bad' : 'good' }]);
          const rows = [...store.chunks.entries()].sort((a, b) => b[1].refs - a[1].refs).slice(0, 60);
          $('cd-ct').innerHTML = '<tr><th>chunk_id</th><th>bytes</th><th>refs</th><th>owners</th></tr>' + rows.map(([k, e]) => `<tr class="${e.refs === 0 ? 'zero' : ''}"><td><i style="display:inline-block;width:8px;height:8px;background:hsl(${hue(e.id)},55%,50%)"></i> ${k.slice(0, 14)}</td><td>${e.bytes}</td><td>${e.refs}</td><td>${[...e.owners].join(',')}</td></tr>`).join('');
        }
        const user = () => $('cd-user').value, file = () => $('cd-file').value;
        $('cd-mode').onchange = () => { store = new A.ChunkStore($('cd-mode').value); log.clear(); log.log('Policy changed → fresh store (' + store.mode + ')', 'info'); draw(); };
        $('cd-up').onclick = () => {
          const name = file(), key = user() + '/' + name;
          if (store.files.has(key)) { log.log(`${key} already exists`, 'warn'); return; }
          const r = A.clientUpload(store, user(), name, FILES[name], chunker);
          log.log(`${user()} uploads <b>${name}</b>: ${r.chunks} chunks · sent <b>${fmtB(r.sent)}</b> · skipped (dedup) <b>${fmtB(r.skipped)}</b>`, r.skipped ? 'hit' : 'miss'); draw();
        };
        $('cd-rm').onclick = () => { const ok = store.remove(user(), file()); log.log(ok ? `${user()} deleted ${file()} → refcounts decremented (chunks stay until GC)` : 'no such file for this user', ok ? 'info' : 'warn'); draw(); };
        $('cd-gc').onclick = () => { const f = store.gc(); log.log(`GC freed ${fmtB(f)} (only refs = 0)`, f ? 'ok' : 'dim'); draw(); };
        $('cd-st-reset').onclick = () => { store = new A.ChunkStore($('cd-mode').value); log.clear(); draw(); };
        $('cd-atkA').onclick = () => {
          const name = file(), ids = A.withIds(FILES[name], chunker(FILES[name])).map((x) => x.id);
          const granted = ids.filter((id) => A.attackHashOnly(store, 'mallory', id)).length;
          if (granted === ids.length) {
            const nm = 'stolen-' + name; store.commit('mallory', nm, ids);
            const bytes = A.concat(...ids.map((id) => store.chunks.get(store.key('mallory', id)).data));
            log.log(`⚠ Attack A on <b>${name}</b>: server accepted ${granted}/${ids.length} hashes as “already stored”. Mallory committed a manifest and <b>downloaded ${fmtB(bytes.length)}</b> without ever having the file.`, 'err'); draw();
          } else log.log(`Attack A on ${name}: server granted ${granted}/${ids.length} hashes → ${store.mode === 'pop' ? 'proof-of-possession required, nonce answer impossible without bytes' : 'nothing to claim'}. <b>Blocked.</b>`, 'ok');
        };
        $('cd-atkB').onclick = () => {
          const name = file(), r = A.attackConfirm(store, 'mallory', FILES[name], chunker);
          log.log(r.leaked ? `⚠ Attack B on <b>${name}</b>: ${r.skipped}/${r.of} chunks “already present” → Mallory learns <b>someone stores this exact file</b>.` : `Attack B on ${name}: response identical whether or not anyone stores it (${store.mode === 'blind' ? 'server always asks for bytes' : 'no cross-user visibility'}). <b>No leak.</b>`, r.leaked ? 'err' : 'ok');
        };
        draw();
        log.log('Try: bob uploads <b>salary.xlsx</b>, then switch to <b>mallory</b> and press the attacks.', 'dim');
      }

      /* ---------------- Lab 3: placement ---------------- */
      {
        const keys = []; for (let i = 0; i < 3000; i++) keys.push(A.H32('chunk-' + i));
        let nodes = [], nextId = 1;
        const reset = () => { nodes = []; for (let i = 0; i < 8; i++) nodes.push('n' + nextId++); };
        reset();
        const log = sim.logger($('cd-plog'));
        const col = (i) => sim.colors.palette[i % sim.colors.palette.length];
        let last = null;
        const cfg = () => ({ st: $('cd-pst').value, vn: +$('cd-vn').value, R: +$('cd-r').value });
        function show(prev, next, label) {
          const { st, vn, R } = cfg(); $('cd-vnv').textContent = vn;
          const m = A.movement(st, prev, next, vn, R, keys);
          const vals = next.map((n) => m.load[n]), avg = vals.reduce((a, b) => a + b, 0) / vals.length;
          const unique = 3.5e15, physical = unique * R, movedBytes = physical * (prev === next ? 0 : m.frac);
          $('cd-pstats').innerHTML = c.stats([{ label: 'Nodes', value: next.length }, { label: 'Copies moved', value: sim.pct(m.frac), tone: m.frac > 0.5 ? 'bad' : m.frac > 0.2 ? 'warn' : 'good' }, { label: 'At S3 (3.5 PB × R)', value: prev === next ? '—' : sim.fmtBytes(movedBytes), tone: m.frac > 0.5 ? 'bad' : undefined }, { label: 'Max / avg load', value: (Math.max(...vals) / avg).toFixed(2) + '×', tone: Math.max(...vals) / avg > 1.3 ? 'warn' : 'good' }, { label: 'Min / avg', value: (Math.min(...vals) / avg).toFixed(2) + '×' }]);
          const cv = $('cd-pchart');
          sim.barChart(cv, { labels: next, values: vals, colors: next.map((n, i) => col(i)), fmt: (v) => String(Math.round(v)) });
          const sel = $('cd-prmsel'); sel.innerHTML = next.map((n) => `<option>${n}</option>`).join('');
          if (label) log.log(label + ` → moved <b>${m.moved}</b> of ${m.total} copies (${sim.pct(m.frac)})`, m.frac > 0.5 ? 'err' : 'ok');
          /* ring picture */
          const svg = $('cd-ring'); let h = '<circle cx="150" cy="150" r="100" fill="none" stroke="#334155" stroke-width="2"/>';
          if (st === 'ring') {
            const ring = A.makeRing(next, Math.min(vn, 32));
            for (const p of ring) { const a = (p.h / 4294967296) * 2 * Math.PI - Math.PI / 2; h += `<circle cx="${150 + 100 * Math.cos(a)}" cy="${150 + 100 * Math.sin(a)}" r="3" fill="${col(next.indexOf(p.n))}"/>`; }
          } else next.forEach((n, i) => { const a = (i / next.length) * 2 * Math.PI - Math.PI / 2; h += `<circle cx="${150 + 100 * Math.cos(a)}" cy="${150 + 100 * Math.sin(a)}" r="9" fill="${col(i)}"/><text x="${150 + 100 * Math.cos(a)}" y="${153 + 100 * Math.sin(a)}" text-anchor="middle" font-size="8" fill="#0b1220">${n}</text>`; });
          h += `<text x="150" y="146" text-anchor="middle" fill="#94a3b8" font-size="11">${st === 'ring' ? 'ring (≤32 vnode dots shown)' : st === 'hrw' ? 'HRW: no ring' : 'hash mod N'}</text><text x="150" y="162" text-anchor="middle" fill="#e2e8f0" font-size="12">${next.length} nodes · R=${R}</text>`;
          svg.innerHTML = h;
        }
        $('cd-padd').onclick = () => { const prev = nodes; nodes = [...nodes, 'n' + nextId++]; show(prev, nodes, 'add ' + nodes[nodes.length - 1]); };
        $('cd-prm').onclick = () => { if (nodes.length <= 3) { log.log('keep ≥ 3 nodes', 'warn'); return; } const n = $('cd-prmsel').value; const prev = nodes; nodes = nodes.filter((x) => x !== n); show(prev, nodes, 'remove ' + n); };
        $('cd-preset').onclick = () => { nextId = 1; reset(); log.clear(); show(nodes, nodes); };
        for (const id of ['cd-pst', 'cd-vn', 'cd-r']) $(id).addEventListener('input', () => show(nodes, nodes));
        show(nodes, nodes);
        log.log('Press “+ Add node” with each strategy and compare “Copies moved”.', 'dim');
      }

      /* ---------------- Lab 4: packing ---------------- */
      {
        let ps = null, ids = [], sizes = new Map(), lastRewrite = 0, liveAtCompact = 0;
        const draw = () => {
          const MiB = 1048576;
          $('cd-pksv').textContent = $('cd-pks').value + ' MiB'; $('cd-pdelv').textContent = $('cd-pdel').value + ' %'; $('cd-pthv').textContent = $('cd-pth').value + ' %';
          if (!ps) { $('cd-pkst').innerHTML = '<span class="muted">Press “Ingest”.</span>'; $('cd-pkmap').innerHTML = ''; return; }
          const st = ps.stats(); const slack = [...ids.filter((id) => ps.index.has(id))].reduce((a, id) => { const l = sizes.get(id); return a + (Math.ceil(l / 4096) * 4096 - l); }, 0);
          const unpackedObjs = ps.index.size;
          $('cd-pkst').innerHTML = c.stats([{ label: 'Live objects', value: sim.fmt(st.objects) }, { label: 'Packs', value: st.packs, tone: 'good' }, { label: 'PUTs saved', value: Math.round(unpackedObjs / Math.max(1, st.packs)) + '×', tone: 'good' }, { label: 'Garbage', value: sim.pct(st.garbage), tone: st.garbage > 0.3 ? 'warn' : 'good' }, { label: '4 KiB slack avoided', value: fmtB(slack) }, { label: 'Write amp (compaction)', value: liveAtCompact ? (1 + lastRewrite / Math.max(1, st.live)).toFixed(2) + '×' : '—', tone: lastRewrite ? 'warn' : undefined }]);
          $('cd-pkmap').innerHTML = ps.packs.filter((p) => !p.dead).map((p) => `<i class="g" style="--live:${Math.round((p.live / ps.packSize) * 100)}%" title="pack ${p.id}: ${fmtB(p.live)} live / ${fmtB(p.used)} used"></i>`).join('');
        };
        $('cd-pin').onclick = () => {
          const r = sim.rng(11); ps = new A.PackStore(+$('cd-pks').value * 1048576, false); ids = []; sizes = new Map(); lastRewrite = 0; liveAtCompact = 0;
          for (let i = 0; i < 20000; i++) { const g = Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(2 * Math.PI * r()); const len = Math.max(200, Math.min(4 << 20, Math.round(40000 * Math.exp(1.4 * g)))); const id = 'o' + i; ids.push(id); sizes.set(id, len); ps.put(id, len); }
          draw();
        };
        $('cd-pdl').onclick = () => { if (!ps) return; const r = sim.rng(Date.now() & 0xffff), p = +$('cd-pdel').value / 100; for (const id of ids) if (ps.index.has(id) && r() < p) ps.del(id); draw(); };
        $('cd-pcp').onclick = () => { if (!ps) return; const live = ps.stats().live; liveAtCompact = live; lastRewrite = ps.compact(+$('cd-pth').value / 100); draw(); };
        for (const id of ['cd-pks', 'cd-pdel', 'cd-pth']) $(id).addEventListener('input', draw);
        draw();
      }
    },
  });
})();
