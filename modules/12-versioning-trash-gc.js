/* Module 12 — Versioning, trash, refcount GC (grace period, dedup race) and quota accounting */
(function () {
  const { c, sim } = CA;
  const M = '.m-versioning-trash-gc';

  /* ================================================================== */
  /* Pure algorithms (unit-tested in e2e/vers-tests.js)                  */
  /* ================================================================== */
  const fnv = (arr) => { let h = 2166136261; for (const x of arr) { h ^= x; h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, '0'); };
  function mulberry(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

  /* A file is an array of "tokens" (1 token = 8 KiB). Chunkers return arrays of token arrays. */
  const makeFile = (rand, n) => Array.from({ length: n }, () => Math.floor(rand() * 256));
  function chunkFixed(t, k) { const out = []; for (let i = 0; i < t.length; i += k) out.push(t.slice(i, i + k)); return out; }
  function chunkCDC(t, o) {
    const { win = 4, mask = 31, min = 8, max = 128 } = o || {};
    const out = []; let s = 0;
    for (let i = 0; i < t.length; i++) {
      const len = i - s + 1;
      let cut = len >= max || i === t.length - 1;
      if (!cut && len >= min && i >= win - 1) { let h = 0; for (let j = i - win + 1; j <= i; j++) h = (Math.imul(h, 31) + t[j]) >>> 0; if ((h & mask) === 0) cut = true; }
      if (cut) { out.push(t.slice(s, i + 1)); s = i + 1; }
    }
    return out;
  }
  const manifestOf = (chunks) => chunks.map((ch) => ({ id: fnv(ch), len: ch.length }));
  function applyEdit(t, kind, rand, n) {
    n = n || 6;
    const ins = Array.from({ length: n }, () => Math.floor(rand() * 256));
    if (kind === 'insertStart') return ins.concat(t);
    if (kind === 'append') return t.concat(Array.from({ length: n * 6 }, () => Math.floor(rand() * 256)));
    if (kind === 'modifyMiddle') { const m = Math.floor(t.length / 2); return t.slice(0, m).concat(ins, t.slice(m + n)); }
    if (kind === 'deleteMiddle') { const m = Math.floor(t.length / 2); return t.slice(0, m).concat(t.slice(m + n)); }
    if (kind === 'rewrite') return makeFile(rand, t.length);
    return t;
  }
  /* single-region delta: common prefix + suffix are free, the middle is shipped (+4 tokens header) */
  function deltaCost(prev, cur) {
    let p = 0; while (p < prev.length && p < cur.length && prev[p] === cur[p]) p++;
    let s = 0; while (s < prev.length - p && s < cur.length - p && prev[prev.length - 1 - s] === cur[cur.length - 1 - s]) s++;
    return Math.max(0, cur.length - p - s) + (cur.length === prev.length && p + s === cur.length ? 0 : 1);
  }

  /* Version history tracked under four storage strategies at once. */
  class History {
    constructor() { this.versions = []; this.store = { fixed: new Map(), cdc: new Map() }; this.phys = { full: 0, fixed: 0, cdc: 0, delta: 0 }; this.logical = 0; }
    commit(tokens, label, restoredFrom) {
      const fx = manifestOf(chunkFixed(tokens, 32)), cd = manifestOf(chunkCDC(tokens));
      const added = { full: restoredFrom != null ? 0 : 0, fixed: 0, cdc: 0, delta: 0 };
      added.full = tokens.length; // naive: every version is a whole copy (even a restore)
      for (const [k, man] of [['fixed', fx], ['cdc', cd]]) for (const ch of man) { if (!this.store[k].has(ch.id)) { this.store[k].set(ch.id, ch.len); added[k] += ch.len; } }
      const prev = this.versions.length ? this.versions[this.versions.length - 1].tokens : null;
      added.delta = prev ? (restoredFrom != null ? 0 : deltaCost(prev, tokens)) : added.cdc; // first version = full CDC chunks
      if (restoredFrom != null && prev) added.delta = Math.min(added.delta, added.cdc);
      for (const k of Object.keys(added)) this.phys[k] += added[k];
      this.logical += tokens.length;
      const v = { v: this.versions.length + 1, tokens, label, fx, cd, added, restoredFrom: restoredFrom != null ? restoredFrom : null, pinned: false };
      this.versions.push(v);
      return v;
    }
    restore(n, rand) { const src = this.versions[n - 1]; return this.commit(src.tokens.slice(), `restore v${n}`, n); }
    head() { return this.versions[this.versions.length - 1]; }
  }

  /* Version retention: keep head, pinned, last `max` versions, and anything younger than `days`. */
  function pruneVersions(vs, now, pol) {
    const keep = [], drop = [];
    vs.forEach((v, i) => {
      const isHead = i === vs.length - 1, young = now - v.day < pol.days, recent = vs.length - i <= pol.max;
      (isHead || v.pinned || (young && recent) ? keep : drop).push(v);
    });
    return { keep, drop };
  }

  /* Trash & retention timeline for one item (days). */
  function trashTimeline(it, pol) {
    const segs = []; const T = pol.horizon || 120;
    let day = 0; const push = (a, b, s) => { if (b > a) segs.push([a, Math.min(b, T), s]); };
    if (it.deleteDay == null) { push(0, T, 'active'); return { segs, purgeDay: null, bytesGoneDay: null }; }
    push(0, it.deleteDay, 'active');
    const autoPurge = it.deleteDay + pol.trashDays;
    const manual = it.emptyDay != null ? it.deleteDay + it.emptyDay : null;
    if (it.restoreDay != null && it.restoreDay < Math.min(autoPurge, manual == null ? Infinity : manual)) {
      push(it.deleteDay, it.restoreDay, 'trashed'); push(it.restoreDay, T, 'active');
      return { segs, purgeDay: null, bytesGoneDay: null };
    }
    let purge = manual != null ? Math.min(manual, autoPurge) : autoPurge;
    if (it.holdFrom != null) {
      const holdTo = it.holdTo == null ? Infinity : it.holdTo;
      if (purge >= it.holdFrom && purge < holdTo) { push(it.deleteDay, holdTo === Infinity ? T : holdTo, it.holdFrom <= it.deleteDay ? 'held' : 'trashed'); if (holdTo === Infinity) return { segs, purgeDay: null, bytesGoneDay: null, held: true }; purge = holdTo; }
    }
    if (!segs.length || segs[segs.length - 1][2] !== 'held') push(it.deleteDay, purge, 'trashed');
    push(purge, purge + pol.graceDays, 'grace');
    push(purge + pol.graceDays, T, 'gone');
    return { segs, purgeDay: purge, bytesGoneDay: purge + pol.graceDays };
  }

  /* Refcount GC vs concurrent dedup. All times in hours after chunk X lost its last reference. */
  const GC_MODES = ['naive', 'grace', 'mark', 'pin', 'verify'];
  function simulateGC(p) {
    const ev = []; const G = p.graceH;
    let committed = false, ref = 0, zeroSince = 0, lastSeen = 0, deleted = false, deletedAt = null, pinExp = null, pinned = false, hit = false, fresh = false, outcome = null, lost = false, reupload = false, rejected = false;
    ev.push({ t: 0, k: 'ref', txt: 'A empties trash → refcount(X) 1 → 0' });
    const tH = p.checkAt, tC = p.checkAt + p.delay;
    const horizon = Math.max(tC, tH, G) + p.gcEvery * 2 + 1;
    const q = [{ t: tH, type: 'head' }, { t: tC, type: 'commit' }];
    for (let g = p.gcPhase; g <= horizon; g += p.gcEvery) q.push({ t: g, type: 'gc' });
    const order = { head: 0, gc: 1, commit: 2 };
    q.sort((a, b) => a.t - b.t || order[a.type] - order[b.type]);
    for (const e of q) {
      if (e.type === 'head') {
        if (deleted) { fresh = true; ev.push({ t: e.t, k: 'warn', txt: 'B: HEAD chunk X → 404 → B uploads X again (safe)' }); }
        else {
          hit = true; ev.push({ t: e.t, k: 'hit', txt: 'B: HEAD chunk X → 200 “exists” → B skips uploading X (dedup hit)' });
          if (p.mode === 'pin') { ref++; pinned = true; pinExp = e.t + p.pinTtlH; ev.push({ t: e.t, k: 'ok', txt: `server pins X for B’s upload session (refcount 0 → 1, lease ${p.pinTtlH} h)` }); }
          else lastSeen = e.t;
        }
      } else if (e.type === 'gc') {
        if (deleted) continue;
        if (pinned && pinExp != null && pinExp <= e.t && !committed) { ref--; pinned = false; zeroSince = pinExp; ev.push({ t: e.t, k: 'warn', txt: 'GC: B’s pin lease expired → refcount back to 0' }); }
        let del = false;
        if (p.mode === 'naive') del = ref === 0;
        else if (p.mode === 'mark') del = ref === 0 && e.t - lastSeen >= G;
        else del = ref === 0 && e.t - zeroSince >= G;
        if (del) { deleted = true; deletedAt = e.t; ev.push({ t: e.t, k: 'err', txt: `GC sweep: X has no references${p.mode === 'naive' ? '' : ' for ≥ ' + G + ' h'} → DELETE blob + index row` }); }
        else ev.push({ t: e.t, k: 'dim', txt: ref > 0 ? 'GC sweep: X still referenced / pinned → keep' : `GC sweep: X unreferenced for ${(e.t - (p.mode === 'mark' ? lastSeen : zeroSince)).toFixed(1)} h < grace ${G} h → keep` });
      } else if (e.type === 'commit') {
        if (fresh) { outcome = 'safe'; ev.push({ t: e.t, k: 'ok', txt: 'B: COMMIT manifest (X re-uploaded) ✔' }); }
        else if (p.mode === 'pin') {
          if (pinned && e.t <= pinExp) { outcome = 'safe'; ev.push({ t: e.t, k: 'ok', txt: 'B: COMMIT → pin converted to a real reference ✔' }); }
          else { outcome = 'rejected'; rejected = true; ev.push({ t: e.t, k: 'warn', txt: 'B: COMMIT rejected — upload session expired; client restarts (safe, no loss)' }); }
        } else if (deleted) {
          if (p.mode === 'verify') { outcome = 'reupload'; reupload = true; ev.push({ t: e.t, k: 'warn', txt: 'B: COMMIT verify HEAD X → missing → commit refused, B must re-upload X (safe, wasteful)' }); }
          else { outcome = 'LOSS'; lost = true; ev.push({ t: e.t, k: 'err', txt: 'B: COMMIT manifest [..X..] OK — but blob X is GONE. 💥 DATA LOSS (dangling chunk)' }); }
        } else { ref++; outcome = 'safe'; ev.push({ t: e.t, k: 'ok', txt: 'B: COMMIT → refcount(X) 0 → 1 ✔ (survived the race)' }); committed = true; }
      }
    }
    return { events: ev, lost, outcome, rejected, reupload, deletedAt, tH, tC, hit: hit && !fresh };
  }
  /* loss is reported per dedup hit: "of the uploads that skipped a chunk because the index said it existed, how many were left dangling?" */
  function monteCarlo(mode, n, base, seed) {
    const r = mulberry(seed || 1); let loss = 0, rej = 0, rep = 0, hit = 0;
    for (let i = 0; i < n; i++) {
      const checkAt = r() * 2 * base.graceH;
      const delay = Math.min(100, -Math.log(1 - r()) * base.meanDelayH);
      const res = simulateGC({ ...base, mode, checkAt, delay, gcPhase: r() * base.gcEvery });
      if (res.hit) hit++;
      if (res.lost) loss++; if (res.rejected) rej++; if (res.reupload) rep++;
    }
    const d = Math.max(1, hit);
    return { mode, hits: hit, lossCount: loss, loss: loss / d, rejected: rej / d, reupload: rep / d, n };
  }

  /* Quota ledger: logical bytes charged to the owner (never dedup-discounted). */
  class Ledger {
    constructor(limit) { this.limit = limit; this.counter = 0; this.reserved = 0; this.files = []; this.nextId = 1; }
    truth() { return this.files.reduce((a, f) => a + f.versions.reduce((b, v) => b + v.size, 0), 0); }
    reserve(size, atomic) {
      if (atomic) { if (this.counter + this.reserved + size > this.limit) return null; this.reserved += size; return { size }; }
      if (this.counter + size > this.limit) return null; // check against committed only (racy)
      this.reserved += size; return { size };
    }
    commit(res, name, opts) {
      this.reserved -= res.size;
      if (this.counter + res.size > this.limit && !(opts && opts.allowOver)) return { ok: false, wasted: res.size };
      this.counter += res.size;
      const f = { id: this.nextId++, name, versions: [{ size: res.size, pinned: false, day: 0 }], trashed: false };
      this.files.push(f); return { ok: true, file: f };
    }
    addVersion(f, size, atomic) { const r = this.reserve(size, atomic); if (!r) return false; this.reserved -= size; this.counter += size; f.versions.push({ size, pinned: false, day: 0 }); return true; }
    trash(f) { f.trashed = true; }
    emptyTrash() { let freed = 0; this.files = this.files.filter((f) => { if (f.trashed) { freed += f.versions.reduce((a, v) => a + v.size, 0); return false; } return true; }); this.counter -= freed; return freed; }
    pruneOld() { let freed = 0; for (const f of this.files) { const keep = f.versions.filter((v, i) => i === f.versions.length - 1 || v.pinned); freed += f.versions.reduce((a, v) => a + v.size, 0) - keep.reduce((a, v) => a + v.size, 0); f.versions = keep; } this.counter -= freed; return freed; }
    reconcile() { const d = this.counter - this.truth(); this.counter = this.truth(); return d; }
  }
  function parallelUploads(limit, used, sizes, atomic) {
    const L = new Ledger(limit); L.counter = used;
    const res = sizes.map((s) => L.reserve(s, atomic));
    let accepted = 0, wasted = 0;
    sizes.forEach((s, i) => { if (!res[i]) return; const r = L.commit(res[i], 'f' + i, atomic ? { allowOver: false } : { allowOver: false }); if (r.ok) accepted++; else wasted += s; });
    return { accepted, wasted, rejectedEarly: res.filter((x) => !x).length, counter: L.counter };
  }

  if (CA.__expose) CA.__expose('versioning-trash-gc', { mulberry, makeFile, chunkFixed, chunkCDC, manifestOf, applyEdit, deltaCost, History, pruneVersions, trashTimeline, simulateGC, monteCarlo, GC_MODES, Ledger, parallelUploads, fnv });

  /* ================================================================== */
  /* Styles                                                              */
  /* ================================================================== */
  const style = `<style>
    ${M} .vg-kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px 16px; }
    ${M} .vg-kv label { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; }
    ${M} .vg-kv input[type=range] { width: 120px; }
    ${M} canvas.vg-cv { width: 100%; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; margin-top: 8px; }
    ${M} .vg-two { display: grid; grid-template-columns: 1.5fr 1fr; gap: 14px; align-items: start; }
    @media (max-width: 1000px) { ${M} .vg-two { grid-template-columns: 1fr; } }
    ${M} .vg-hist { max-height: 330px; overflow-y: auto; border: 1px solid var(--border); border-radius: 8px; background: var(--bg2); }
    ${M} .vg-row { display: grid; grid-template-columns: 94px 1fr 90px; gap: 8px; align-items: center; padding: 4px 8px; border-bottom: 1px solid #1e293b; font-size: 12px; cursor: pointer; }
    ${M} .vg-row.sel { background: #10284a; }
    ${M} .vg-row .lbl b { font-family: var(--mono); }
    ${M} .vg-man { display: flex; height: 18px; border-radius: 4px; overflow: hidden; border: 1px solid #0b1020; background: #0b1020; }
    ${M} .vg-man i { display: block; height: 100%; border-right: 1px solid #0b1020; }
    ${M} .vg-man i.new { outline: 2px solid #fff; outline-offset: -2px; }
    ${M} .vg-row .add { font-family: var(--mono); font-size: 11px; text-align: right; color: var(--muted); }
    ${M} .vg-tl { display: grid; grid-template-columns: 150px 1fr; gap: 4px 10px; align-items: center; font-size: 12px; margin: 6px 0; }
    ${M} .vg-bar { position: relative; height: 22px; background: #0b1020; border-radius: 5px; overflow: hidden; border: 1px solid var(--border); }
    ${M} .vg-bar span { position: absolute; top: 0; bottom: 0; font-size: 10px; color: #0b1020; text-align: center; line-height: 22px; overflow: hidden; white-space: nowrap; }
    ${M} .vg-bar .today { position: absolute; top: -2px; bottom: -2px; width: 2px; background: #fff; z-index: 2; }
    ${M} .vg-leg { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; color: var(--muted); margin: 6px 0; }
    ${M} .vg-leg i { display: inline-block; width: 11px; height: 11px; border-radius: 3px; vertical-align: -1px; margin-right: 4px; }
    ${M} .vg-items { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 8px; margin: 8px 0; }
    ${M} .vg-items > div { background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; font-size: 12px; display: flex; flex-direction: column; gap: 4px; }
    ${M} .vg-items input[type=number] { width: 56px; }
    ${M} .vg-verdict { display: inline-block; padding: 4px 12px; border-radius: 8px; font-weight: 800; font-size: 14px; }
    ${M} .vg-verdict.ok { background: #14532d; color: #bbf7d0; } ${M} .vg-verdict.no { background: #7f1d1d; color: #fecaca; } ${M} .vg-verdict.mid { background: #713f12; color: #fde68a; }
    ${M} .vg-meter { height: 22px; background: #0b1020; border: 1px solid var(--border); border-radius: 6px; position: relative; overflow: hidden; margin: 6px 0; }
    ${M} .vg-meter div { position: absolute; top: 0; bottom: 0; }
    ${M} .vg-meter span { position: absolute; left: 8px; top: 2px; font-size: 12px; color: #fff; z-index: 2; text-shadow: 0 0 3px #000; }
    ${M} .vg-files { font-size: 12.5px; }
    ${M} .vg-files div { display: flex; justify-content: space-between; padding: 2px 6px; border-bottom: 1px solid #1e293b; }
    ${M} .vg-files .tr { color: var(--warn); }
  </style>`;

  /* ================================================================== */
  /* Content                                                             */
  /* ================================================================== */
  CA.register({
    id: 'versioning-trash-gc',
    section: 'platform',
    order: 120,
    title: 'Versioning, Trash & GC',
    level: 'Expert',
    minutes: 50,
    labs: 4,
    tags: ['versions', 'trash', 'gc', 'refcount', 'quota', 'retention', 'legal-hold'],
    summary: 'A version is just a manifest. Deleting is a state machine. Reclaiming bytes safely while dedup keeps re-referencing them is the hard part.',
    render(root, ctx) {
      root.innerHTML = `${style}
      <h2>Versions are manifests, not copies</h2>
      <p>In <a href="#/chunking-dedup-blobstore">the chunk store</a> a file’s content <i>is</i> its <b>manifest</b>: an ordered list of chunk ids. A new version is a new manifest row that mostly points at <b>the same chunks</b>. That one idea makes history cheap, restore instant and garbage collection the actual problem.</p>
      ${c.stats([
        { label: 'version overhead (dedup+delta)', value: '~15 %', tone: 'good' },
        { label: 'default history kept', value: '30 d / 100 versions' },
        { label: 'trash retention', value: '30 days' },
        { label: 'GC grace', value: '7 days' },
      ])}
      ${c.code(`-- S3: a version row points at a manifest; restore = INSERT, no bytes move
CREATE TABLE file_versions (
  file_id UUID, version INT, manifest_id UUID NOT NULL, size_bytes BIGINT NOT NULL,
  created_by BIGINT, created_at TIMESTAMPTZ DEFAULT now(),
  keep_forever BOOLEAN NOT NULL DEFAULT false, restored_from INT,
  PRIMARY KEY (file_id, version));
CREATE TABLE manifests (manifest_id UUID PRIMARY KEY, chunk_count INT, bytes BIGINT);
CREATE TABLE manifest_chunks (manifest_id UUID, idx INT, chunk_id BYTEA, PRIMARY KEY (manifest_id, idx));

-- restore v3 as the new head (one txn):
INSERT INTO file_versions (file_id, version, manifest_id, size_bytes, created_by, restored_from)
  SELECT file_id, (SELECT head_version + 1 FROM files WHERE id = $1), manifest_id, size_bytes, $2, 3
  FROM file_versions WHERE file_id = $1 AND version = 3;
UPDATE files SET head_version = head_version + 1, size_bytes = (SELECT size_bytes FROM file_versions WHERE file_id=$1 AND version=3) WHERE id = $1;
-- plus: manifest refcount += 1  → every chunk in it gets +1 (batched, async-safe) ; changes feed event 'update'`, { lang: 'sql', title: 'restore = metadata only' })}
      ${c.table(['API', 'Behaviour'], [
        ['<code>GET /files/{id}/versions</code>', 'list (version, size, author, time, keep_forever) — paginated'],
        ['<code>POST /files/{id}/versions/{v}:restore</code>', 'creates <b>new head</b> from old manifest; history is never rewritten'],
        ['<code>PATCH /files/{id}/versions/{v}</code> <code>{"keepForever":true}</code>', 'pins; exempt from auto-prune but counts toward quota'],
        ['<code>DELETE /files/{id}/versions/{v}</code>', 'drops manifest ref → chunks decrement → GC later'],
      ])}

      <h2>Lab 1 — version history from manifests</h2>
      <p>One file = 640 tokens (1 token = 8 KiB → 5 MiB). Edit it, restore old versions, and compare what four storage strategies would pay. Each coloured block is a chunk; <b>the same colour = the same chunk shared by versions</b>; white outline = new bytes this version.</p>
      ${c.lab('Version history & storage overhead (no dedup vs dedup vs delta)',
        'Apply edits (insert at start is the cruel one for fixed chunks), click a version row, press Restore. Compare the bars: whole-copy vs fixed-size dedup vs content-defined dedup vs CDC + delta.',
        `<div class="controls">
          <button class="btn btn-sm" data-vg-edit="modifyMiddle">✎ modify middle (6)</button>
          <button class="btn btn-sm" data-vg-edit="insertStart">⤒ insert at start (6)</button>
          <button class="btn btn-sm" data-vg-edit="append">➕ append (36)</button>
          <button class="btn btn-sm" data-vg-edit="deleteMiddle">✂ delete middle (6)</button>
          <button class="btn btn-sm btn-danger" data-vg-edit="rewrite">♻ rewrite all</button>
          <span class="pill">|</span>
          <button class="btn btn-sm btn-primary" id="vg-v-restore">⏪ Restore selected</button>
          <button class="btn btn-sm" id="vg-v-pin">📌 Keep forever</button>
          <button class="btn btn-sm btn-ghost" id="vg-v-reset">Reset</button>
          <label>view chunking <select id="vg-v-view"><option value="cd">content-defined (CDC)</option><option value="fx">fixed 256 KiB</option></select></label>
        </div>
        <div class="vg-two"><div class="vg-hist" id="vg-hist"></div><div><canvas class="vg-cv" id="vg-v-cv" style="height:250px;margin-top:0"></canvas><div class="small muted" id="vg-v-note"></div></div></div>
        ${c.stats([{ label: 'logical (sum of versions)', value: '–', id: 'vg-s-log' }, { label: 'whole copies', value: '–', id: 'vg-s-full' }, { label: 'fixed dedup', value: '–', id: 'vg-s-fx' }, { label: 'CDC dedup', value: '–', id: 'vg-s-cd' }, { label: 'CDC + delta', value: '–', id: 'vg-s-dl', tone: 'good' }])}`)}
      <p class="small muted">Try: reset, then <b>insert at start</b> three times. Fixed chunking re-stores the entire file each time (every boundary shifted); CDC stores ~1 chunk. Then <b>restore v1</b>: whole-copy pays another 5 MiB; dedup pays 0 bytes.</p>
      ${c.details('How delta fits in (and why Drive-like systems often skip it)', `
        <p>Chunk dedup already covers “same bytes, same place or not”. <b>Delta</b> (rsync/bsdiff style) additionally compresses <i>changed</i> chunks against the previous version: a 6-token edit in a 32-token chunk ships ~7 tokens instead of 32. The price: <b>read amplification</b> (reconstruct = base + delta chain), compaction jobs to cap chain length, and it breaks content addressing (<code>chunk_id</code> no longer names the stored bytes).</p>
        <ul><li>Usually applied only to <b>cold</b> versions in a background “re-encode” pass.</li><li>Office/Docs formats (zip containers) defeat naive delta; format-aware diffs are a product-specific win.</li><li>DESIGN.md’s <b>~15 %</b> version overhead assumes dedup + delta on old versions.</li></ul>`)}
      ${c.table(['Policy', 'What happens to old versions', 'Why'], [
        ['Default (binary files)', 'kept 30 days <b>or</b> last 100, whichever is more generous… then pruned unless “keep forever”', 'bounded storage; pruning = drop manifest refs → GC'],
        ['Docs/Sheets', 'revision history is an op log (see the Docs course), compacted into named versions', 'different mechanism, same quota rules'],
        ['Shared drive', 'organizer can set longer retention; legal hold overrides pruning', 'compliance'],
        ['Legal hold (Vault)', 'versions + trash are <b>immune</b> to prune and purge until the hold is released', 'eDiscovery'],
      ])}

      <h2>Trash and retention: deletion is a state machine</h2>
      ${c.diagram(`active ──delete──▶ trashed ──(30 d | owner empties)──▶ purged ──refcount--──▶ zero-ref ──(grace 7 d + sweep)──▶ bytes gone
   ▲                 │                                  │                          │
   └──── restore ────┘      legal hold ⊣ blocks purge ───┘     dedup may re-reference during grace ↺`, 'The user sees “deleted” at step 2 but disk space frees at step 5, up to ~37 days later.')}
      <p>Trash is a <b>tombstone flag</b> on the metadata row (<code>trashed_at</code>), not a move. Listings filter it; the <code>changes</code> feed emits <code>trash</code> so devices remove it locally. Purge is a separate durable job, and only <i>that</i> job touches refcounts.</p>
      ${c.lab('Lab 2 — Trash & retention timeline',
        'Four items with different histories. Move “today” and change retention/grace. Watch an item go active → trashed → purge → GC grace → bytes gone. Toggle legal hold, restore, or empty the trash manually.',
        `<div class="vg-kv">
          <label>trash retention (days) <input type="range" id="vg-t-trash" min="7" max="60" value="30"><b class="mono" id="vg-t-trashv">30</b></label>
          <label>GC grace (days) <input type="range" id="vg-t-grace" min="0" max="14" value="7"><b class="mono" id="vg-t-gracev">7</b></label>
          <label>today = day <input type="range" id="vg-t-today" min="0" max="120" value="45"><b class="mono" id="vg-t-todayv">45</b></label>
        </div>
        <div class="vg-items" id="vg-t-items"></div>
        <div class="vg-leg"><span><i style="background:#22c55e"></i>active</span><span><i style="background:#f59e0b"></i>in trash (restorable)</span><span><i style="background:#a78bfa"></i>legal hold</span><span><i style="background:#fb923c"></i>purged · GC grace (bytes still on disk)</span><span><i style="background:#64748b"></i>bytes gone</span></div>
        <div id="vg-t-bars"></div><div class="small muted" id="vg-t-note"></div>`)}
      ${c.callout('warn', 'Quota and “deleted” are different clocks', 'Trash <b>still counts</b> toward the owner’s quota until purge. Users who “free up space” by deleting but never emptying trash see no change — the classic support ticket. Purge frees <b>quota immediately</b> (logical), while <b>physical</b> bytes wait out the GC grace.')}

      <h2>Reference counting and garbage collection</h2>
      <p>Chunks are shared by many manifests (dedup across versions <i>and</i> users). A chunk may be deleted only when <b>no manifest references it</b>. Two classic designs:</p>
      ${c.table(['', 'Reference counts', 'Mark-and-sweep'], [
        ['Idea', '<code>chunks.refcount</code> ±1 on manifest commit/purge; sweep refcount = 0', 'periodically walk all live manifests → <i>marked</i> set; sweep unmarked'],
        ['Cost', 'O(changes); hot rows for popular chunks (empty file chunk!)', 'O(all manifests): 80 B files × ~2 manifests = hours–days on a scan fleet'],
        ['Failure mode', 'drift: lost/duplicate decrement → leak (too high) or <b>data loss</b> (too low)', 'races with in-flight uploads; needs a snapshot or grace'],
        ['Real systems', 'online counters + periodic <b>audit</b> (mark-sweep recount) to repair drift', '<b>S4 choice</b>: refcount as a hint, mark-and-sweep as the source of truth + grace'],
      ])}
      ${c.steps([
        { title: 'Purge', html: 'Job decrements the refcount of each chunk in the manifest; chunks reaching 0 get <code>gc_candidates(chunk_id, first_zero_ref_at = now)</code>.' },
        { title: 'Grace period (7 days)', html: 'Nothing is deleted yet. A <b>dedup hit</b> or restore can revive the chunk (<code>refcount 0→1</code>, candidate row removed).' },
        { title: 'Sweep', html: 'GC scans candidates older than grace and <b>re-verifies</b> with a conditional delete: <code>DELETE … WHERE chunk_id=? AND refcount=0 AND first_zero_ref_at &lt; now()-grace</code>, then removes the blob (async, idempotent).' },
        { title: 'Audit', html: 'Weekly mark-and-sweep recount compares counters with manifests: <b>under-counts page someone</b>, over-counts are leaks fixed in place.' },
      ])}
      <h2>The dedup-vs-GC race (and the data-loss bug)</h2>
      <p>Client B uploads a file containing chunk X. It asks <code>POST /chunks:missing</code>; the index says “X exists”, so B <b>skips uploading X</b> and only later commits a manifest that references it. If GC deletes X between the question and the commit, B’s manifest <b>points at nothing</b>. The server acked the commit — durability is silently violated.</p>
      ${c.diagram(`t=0h   A empties trash            refcount(X) 1 → 0
t=1h   B: HEAD X → "exists"        (B won't upload X)           ← dedup hit
t=1.5h GC: refcount(X)==0 → DELETE blob X
t=4h   B: COMMIT manifest [.. X ..]  refcount 0 → 1   ✔ acked
t=9h   download → chunk X missing → 💥  (B's file is corrupt, forever)`, 'Check-then-act across two services (chunk index/blob store vs metadata commit), separated by the whole upload time.')}
      ${c.lab('Lab 3 — Refcount GC simulator: grace, touch-on-hit and pins',
        'Pick a protection mode, place B’s dedup check and commit delay on the timeline and Run. Then “Monte-Carlo” 8 000 random races to see per-hit loss rate for each design.',
        `<div class="vg-kv">
          <label>mode <select id="vg-g-mode"><option value="naive">naive: delete at refcount 0</option><option value="grace">grace period (zero-ref age)</option><option value="mark">grace, last_seen touched by dedup hit</option><option value="pin">grace + pin on dedup hit (lease)</option><option value="verify">grace + verify at commit</option></select></label>
          <label>B dedup check at (h) <input type="range" id="vg-g-at" min="0" max="48" step="0.5" value="1"><b class="mono" id="vg-g-atv">1</b></label>
          <label>commit delay (h) <input type="range" id="vg-g-delay" min="0" max="96" step="0.5" value="6"><b class="mono" id="vg-g-delayv">6</b></label>
          <label>grace (h) <input type="range" id="vg-g-grace" min="1" max="168" value="24"><b class="mono" id="vg-g-gracev">24</b></label>
          <label>GC every (h) <input type="range" id="vg-g-every" min="1" max="12" value="1"><b class="mono" id="vg-g-everyv">1</b></label>
        </div>
        <div class="row" style="gap:6px;margin:6px 0"><button class="btn btn-primary" id="vg-g-run">▶ Run race</button><button class="btn" id="vg-g-mc">🎲 Monte-Carlo (8 000 races)</button><span id="vg-g-verdict" style="margin-left:auto"></span></div>
        <canvas class="vg-cv" id="vg-g-cv" style="height:210px"></canvas>
        <div id="vg-g-log" style="max-height:170px;overflow:auto"></div>
        <canvas class="vg-cv" id="vg-g-mccv" style="height:190px"></canvas><div class="small muted" id="vg-g-mctxt"></div>`)}
      <p class="small muted">Defaults reproduce the bug: <b>naive</b> + B checks at 0.2 h and commits 6 h later → DATA LOSS. Switch to <i>grace</i>, then push “commit delay” beyond the grace (a 50 GB upload over bad Wi-Fi) → loss again. Only <b>pin</b> (or verify) is safe for any delay.</p>
      ${c.code(`// Go: sweeper — decide with a snapshot, delete with a conditional write (never trust the scan)
func (g *GC) sweep(ctx context.Context, cands []Candidate) {
    for _, cand := range cands {
        ok, err := g.index.DeleteIf(ctx, cand.ChunkID, func(r ChunkRow) bool {
            return r.Refcount == 0 && r.PinCount == 0 &&
                time.Since(r.FirstZeroRefAt) >= g.grace &&   // 7 d
                time.Since(r.LastSeen)       >= g.grace      // dedup hit / restore touches this
        })                                                    // single-row CAS in Bigtable/Spanner
        if err != nil || !ok { continue }                     // lost the race -> chunk lives
        g.blobs.Delete(ctx, cand.ChunkID)                    // idempotent; retried on failure
    }
}`, { lang: 'go', title: 'conditional delete = the fix for check-then-act' })}
      ${c.code(`# dedup check that takes a lease ("pin") in the same index write — closes the window for any upload length
def chunks_missing(upload_id, ids):
    missing = []
    for cid in ids:
        row = index.update_if_exists(cid, add_pin=(upload_id, expires=now()+SESSION_TTL),   # atomic: exists + pin
                                      set_last_seen=now())
        if row is None: missing.append(cid)         # client must upload only these
    return missing
def commit(upload_id, manifest):                    # one metadata txn
    assert session_alive(upload_id)                 # expired session => reject, client restarts safely
    for cid in manifest: index.convert_pin_to_ref(cid, upload_id)   # pin -> refcount+1 (idempotent)
`, { lang: 'python', title: 'pin on dedup hit (what “grace + pin” means)' })}

      <h2>Quota accounting</h2>
      <p>Quota is a <b>ledger</b> of <i>logical</i> bytes charged to the <b>owner</b> (or the shared drive). It is deliberately <b>not</b> discounted by dedup: billing must be explainable (“your files add up to 12.4 GB”), and discounts would leak whether someone else already stored the same file (see the side-channel in <a href="#/chunking-dedup-blobstore">dedup</a>). The provider keeps the dedup savings.</p>
      ${c.table(['Counts toward quota', 'Does not count'], [
        ['live files (all bytes of head), <b>trashed</b> files, <b>old versions</b> (binary) incl. keep-forever, in-flight uploads (reserved)', 'Docs/Sheets native files, files others own that you can only view, thumbnails/previews, dedup savings (provider’s gain), content < GC grace (purged but not yet swept)'],
      ])}
      ${c.code(`-- quotas(principal, used, reserved, limit): updated in the SAME metadata txn as the thing it measures
-- 1) upload start: atomic reservation (guards parallel uploads)
UPDATE quotas SET reserved = reserved + $size WHERE principal = $p AND used + reserved + $size <= "limit";   -- 0 rows => 403 quotaExceeded
-- 2) commit: convert reservation to usage (idempotent by upload_id)
UPDATE quotas SET reserved = reserved - $size, used = used + $size WHERE principal = $p;
-- 3) abort / session expiry (TTL job): release reservation
UPDATE quotas SET reserved = reserved - $size WHERE principal = $p;
-- 4) purge or version prune: used = used - bytes  (logical, immediate)
-- nightly: recount SUM(size) over versions and fix drift; alert if |drift| > 0.01 %`, { lang: 'sql', title: 'reserve → commit → release' })}
      ${c.lab('Lab 4 — Quota ledger: reservations, trash, versions, drift',
        'Limit 15 GB. Upload files, add versions, trash, empty trash, prune. Try “3 parallel 5 GB uploads” with atomic reservation on and off, then simulate a crash that leaves the counter wrong and reconcile it.',
        `<div class="controls">
          <button class="btn btn-sm btn-primary" id="vg-q-up">⬆ upload 3 GB</button>
          <button class="btn btn-sm" id="vg-q-ver">🕘 new version +2 GB</button>
          <button class="btn btn-sm" id="vg-q-del">🗑 trash newest file</button>
          <button class="btn btn-sm" id="vg-q-empty">🧹 empty trash</button>
          <button class="btn btn-sm" id="vg-q-prune">✂ prune old versions</button>
          <button class="btn btn-sm btn-danger" id="vg-q-par">⇉ 3 parallel 5 GB</button>
          <label><input type="checkbox" id="vg-q-atomic" checked> atomic reservation</label>
          <button class="btn btn-sm btn-ghost" id="vg-q-crash">💥 crash after commit</button>
          <button class="btn btn-sm btn-good" id="vg-q-rec">⚖ reconcile</button>
          <button class="btn btn-sm btn-ghost" id="vg-q-reset">reset</button>
        </div>
        <div class="vg-two">
          <div><div class="vg-meter" id="vg-q-meter"></div><div class="vg-files" id="vg-q-files"></div>
            ${c.stats([{ label: 'counter (displayed)', value: '–', id: 'vg-q-s1' }, { label: 'truth (sum of versions)', value: '–', id: 'vg-q-s2' }, { label: 'reserved (in-flight)', value: '–', id: 'vg-q-s3' }, { label: 'physical after 30 % dedup', value: '–', id: 'vg-q-s4', tone: 'good' }])}</div>
          <div id="vg-q-log" style="max-height:290px;overflow:auto"></div>
        </div>`)}

      <h2>Versioning, trash &amp; GC at every stage S0 → S5</h2>
      ${c.table(['Stage', 'Versions', 'Trash / delete', 'Reclaiming bytes', 'Quota'], [
        ['S0', 'none (overwrite in place)', '<code>DELETE FROM files</code> + <code>rm</code>', 'rm; crash leaves orphan files', '<code>users.used_bytes</code>'],
        ['S1', '<code>file_versions</code> → whole object per version', '<code>trashed_at</code>; cron purges after 30 d', 'delete S3 object by key (1 owner per object: easy)', 'counter in same txn as commit'],
        ['S2', 'same + worker prunes old versions', 'purge job on Kafka; replicas hide trashed', 'async delete, lifecycle rules', 'Redis cache of used; DB truth'],
        ['S3', '<b>manifest per version</b>, dedup → cheap history', 'purge = refcount decrement per chunk', '<b>refcount + gc_candidates</b>; first race with dedup appears', '<code>quotas</code> row per owner, reservations'],
        ['S4', 'delta on cold versions, legal hold', 'holds, shared-drive trash rules', '<b>mark-and-sweep + 7 d grace</b>, pins, audit recount; EC repair-aware', 'per-org/shared-drive pools, soft/hard limits'],
        ['S5', 'versions follow the file home region', 'region-local trash; hold replicated', 'GC per region; geo-replica deleted <b>after</b> primary + grace', 'quota in Spanner (global read of owner total)'],
      ])}

      <h2>Interview deep dive: “Users complain deleted files still eat quota — and you also lost a file once”</h2>
      ${c.dialogue([
        { who: 'i', text: 'A user deletes a 50 GB folder and says their quota did not change. Separately, we once found a file whose content was missing right after a successful upload. Walk me through both.' },
        { who: 'bad', text: 'Delete should just remove the chunks, then quota drops. For the lost file I’d add more replicas.' },
        { who: 'note', text: 'Chunks are shared, so “just delete” is exactly the bug. More replicas cannot recover a chunk that the system itself deleted on purpose.' },
        { who: 'good', text: 'Two different clocks. Delete moves the item to trash: a tombstone flag, still charged. Quota drops at purge (30 days or “empty trash”). Bytes drop later still: purge decrements refcounts, zero-ref chunks wait a 7-day grace, then a sweeper deletes them. So “freeing space” has three visible moments and I would show the user the first two in the UI.' },
        { who: 'i', text: 'And the missing chunk?' },
        { who: 'good', text: 'That smells like the dedup-vs-GC race: the client’s <code>chunks:missing</code> said “exists”, GC deleted it before the manifest commit. Fix in layers: (1) <b>conditional delete</b> in the sweeper (refcount 0, no pins, zero-ref age ≥ grace), (2) <b>touch last_seen / take a pin</b> on every dedup hit so the grace restarts or the chunk is leased for the upload session, (3) <b>verify at commit</b> that every manifest chunk exists or is pinned, and (4) a weekly <b>mark-and-sweep audit</b> that detects dangling references long before a user does.' },
        { who: 'i', text: 'Why is a grace period alone not enough? Seven days is long.' },
        { who: 'good', text: 'A 5 TB upload on a slow line can legitimately take days, and the client may hit the dedup check on hour 1 but commit on day 9. A fixed grace is a probabilistic bet on upload duration. A pin ties safety to the upload session’s lifetime instead; if the session expires the commit is rejected and the client restarts — safe by construction. Grace remains as a backstop for counter drift and bugs.' },
        { who: 'i', text: 'What if the refcount itself drifts down (a double decrement)?' },
        { who: 'good', text: 'That is the dangerous direction: a live chunk looks dead. Defences: idempotent decrements keyed by <code>(manifest_id, purge_op_id)</code>, the grace window, and the audit that recomputes counts from manifests and <i>pages on any under-count</i>. Over-counts are just leaks; I tolerate and repair them. I would also make the physical delete a <b>soft delete first</b> (move to a quarantine prefix for N days) so even a wrong decision is undoable.' },
      ], 'Deep dive — reclaiming bytes safely')}
      ${c.details('Follow-up: legal hold interacts with GC how?', `A hold is a flag evaluated by <b>purge</b> and <b>version prune</b>: they skip held items, so manifests stay referenced and refcounts stay up — GC never sees those chunks as unreferenced. Never implement a hold inside GC; GC should be dumb and safe. Releasing a hold re-enqueues the item’s normal purge clock.`)}
      ${c.details('Follow-up: how long does a full mark-and-sweep take at 80 B files?', `~160 B manifests × ~20 chunks = ~3 T references. Scanning at 20 M refs/s per worker × 2 000 workers ≈ 75 s ... in theory; in practice limited by Bigtable/Spanner scan throughput and the need to snapshot: hours. So you do <b>incremental marking by shard</b>, keep the refcount as the fast path, and run the full mark as a slower audit.`)}
      ${c.details('Follow-up: erasure-coded chunks — what does delete mean?', `A chunk lives in a stripe with 13 other shards. Deleting one chunk leaves a hole; space returns only when the stripe is <b>compacted</b> (live chunks rewritten into a new stripe). Deletion therefore triggers a <i>repair/compaction</i> workload; track “dead bytes per stripe” and compact above ~30–40 % garbage. See <a href="#/multi-region-durability">Multi-region &amp; durability</a>.`)}
      ${c.details('Follow-up: restoring a file whose chunks are already swept?', `Restore is allowed only inside the retention window; purge happened → the item is gone. Within trash retention the chunks are still referenced (trash keeps manifests alive), so restore is guaranteed. After purge, the grace window can still revive <i>chunks</i> via dedup, but not the file: there is no manifest to restore.`)}

      <h2>Failure scenarios</h2>
      ${c.scenario({
        title: 'Dangling chunk after dedup-vs-GC race (silent data loss)',
        severity: 'critical',
        context: 'S4 fleet: refcount GC runs hourly with a 0-second grace. Users re-upload files they deleted yesterday all the time (“undo”, re-sync).',
        symptoms: ['Download of a recent file fails: <code>chunk 9f3a… not found</code>', 'Scrubber reports “missing chunk referenced by manifest”', 'Affected files were all uploaded within hours of an unrelated delete'],
        rootCause: 'Check-then-act: dedup “exists” answer and manifest commit are separated by the upload time; GC’s delete decision uses a stale refcount = 0.',
        impact: 'Acked upload not durable. Violates the 11-nines promise silently — found only on read.',
        solutions: [
          { name: 'Grace period + conditional delete', how: 'Delete only chunks zero-ref for ≥ 7 d and re-check inside the delete CAS.', pros: ['Simple', 'Also protects against counter drift'], cons: ['Loses if upload longer than grace', 'Delays space reclaim'], when: 'Always (baseline)' },
          { name: 'Pin on dedup hit (lease per upload session)', how: 'chunks:missing atomically pins existing chunks; commit converts pins to refs; session expiry releases pins.', code: { lang: 'sql', title: 'pin = row in chunk_pins', code: "INSERT INTO chunk_pins(chunk_id, upload_id, expires_at) SELECT $1, $2, now() + interval '48 hours'\nWHERE EXISTS (SELECT 1 FROM chunks WHERE chunk_id = $1);   -- exists + pin atomically" }, pros: ['Safe for any upload duration', 'No wasted re-upload'], cons: ['Extra row per hit', 'Pin cleanup job'], when: 'Production default at S3+' },
          { name: 'Verify at commit', how: 'Commit re-HEADs every referenced chunk; missing → refuse and make client upload it.', pros: ['Catches any cause'], cons: ['Wasteful (re-upload TBs)', 'Still racy without pin/grace'], when: 'Defence in depth' },
        ],
        takeaway: 'Never let a deletion decision outlive the evidence: conditional delete + pins + verify + audit.',
      })}
      ${c.scenario({
        title: 'Refcount drift: a double decrement kills a live chunk',
        severity: 'critical',
        context: 'Purge job crashes after decrementing half a manifest, and is retried without idempotency.',
        symptoms: ['Counts disagree with manifests in nightly audit', 'Zero-ref candidates that are in live manifests'],
        rootCause: 'Non-idempotent counter updates (read-modify-write) + at-least-once job execution.',
        impact: 'Under-count → live data collected after grace. Over-count → space leak.',
        solutions: [
          { name: 'Idempotent ledger', how: 'Apply decrements via a (manifest_id, op_id) dedupe table, or recompute counts from manifest_chunks per purge batch.', pros: ['Retry-safe'], cons: ['Extra writes'], when: 'Base design' },
          { name: 'Audit + quarantine', how: 'Mark-sweep recount; soft-delete to quarantine 14 days before real delete.', pros: ['Undo window', 'Detects bugs'], cons: ['Storage held longer'], when: 'Always at PB scale' },
        ],
        takeaway: 'Treat refcounts as hints; manifests are the truth; delete softly.',
      })}
      ${c.scenario({
        title: '“I deleted 200 GB and still see ‘storage full’”',
        severity: 'medium',
        context: 'User has 14.9/15 GB, deletes big videos, tries to upload.',
        symptoms: ['Quota bar unchanged', 'Uploads fail with 403 quotaExceeded'],
        rootCause: 'Trash and old versions are charged; purge is up to 30 days away; keep-forever versions never prune.',
        impact: 'Support load, churn, users empty trash for all devices at once (GC spike).',
        solutions: [
          { name: 'Tell the user the truth in-product', how: 'Storage manager lists trash, old versions and large files with “free X GB now”.', pros: ['No backend change'], cons: ['Still manual'], when: 'Immediately' },
          { name: 'Immediate quota credit on empty trash; physical GC later', how: 'Purge updates the ledger synchronously; GC grace is invisible to quota.', pros: ['Instant feedback'], cons: ['Physical ≠ billed (fine)'], when: 'Standard' },
          { name: 'Rate-limit purge fan-out', how: 'Big purges are chunked/queued with per-owner concurrency; GC smooths the decrement storm.', pros: ['Protects chunk-index hot rows'], cons: ['Brief delay'], when: 'S4+' },
        ],
        takeaway: 'Three clocks: trash, quota credit, physical reclaim — expose the first two.',
      })}
      ${c.scenario({
        title: 'Parallel uploads blow through the quota (check-then-commit race)',
        severity: 'medium',
        context: 'Three 5 GB uploads start simultaneously at 14 GB/15 GB used... or three sessions at 3 GB headroom.',
        symptoms: ['All three pass the pre-check; two fail at commit after hours of transfer', 'Or: commit allowed → used 21 / 15 GB'],
        rootCause: 'Quota checked against committed usage only, with no reservation.',
        impact: 'Wasted bandwidth/user time, or limit overshoot that must be policed after the fact.',
        solutions: [
          { name: 'Atomic reservation at session start', how: 'See SQL above; release on abort/expiry; reservations count in headroom.', pros: ['Fail fast', 'No overshoot'], cons: ['Orphan reservations need a TTL job'], when: 'Default' },
          { name: 'Soft limit + async enforcement', how: 'Allow brief overshoot (e.g. 1 %), block new writes after commit when over.', pros: ['Simple, no hot row'], cons: ['Overshoot window'], when: 'Very large shared drives' },
        ],
        takeaway: 'Reserve, commit, release — like a payment authorization.',
      })}

      <h2>Check yourself</h2>
      ${c.quiz([
        { q: 'What does “restore version 3” do in a manifest-based store?', options: ['Copies the bytes of v3', 'Creates a new head version pointing at v3’s manifest (metadata only)', 'Deletes versions 4+', 'Re-chunks the file'], answer: 1, explain: 'History is append-only; restore adds a new row and bumps chunk refcounts — no byte copy.' },
        { q: 'Why does an insert at the start of a file hurt fixed-size chunking?', options: ['It changes the file type', 'Every later boundary shifts so no chunk matches the previous version', 'Hashes collide', 'It breaks refcounts'], answer: 1, explain: 'CDC cuts on content, so boundaries resynchronize after the edit.' },
        { q: 'Which clock frees the user’s quota?', options: ['Delete (move to trash)', 'Purge (empty trash / 30 d)', 'GC sweep after 7 d', 'Chunk compaction'], answer: 1, explain: 'Trash is still charged; purge credits quota immediately; physical reclaim comes later.' },
        { q: 'Why is a grace period alone not a complete fix for the dedup/GC race?', options: ['Grace is illegal', 'An upload can take longer than the grace between the dedup check and commit', 'Grace deletes more', 'It only works for EC'], answer: 1, explain: 'It is a bet on upload duration; pins tie protection to the upload session instead.' },
        { q: 'A refcount drifts too LOW. What is the consequence?', options: ['Space leak', 'Live chunk may be garbage-collected → data loss', 'Slower reads', 'Nothing'], answer: 1, explain: 'Under-counts are the dangerous direction; audit + grace + quarantine defend.' },
        { q: 'Why is quota charged on logical bytes rather than deduplicated bytes?', options: ['Easier math only', 'Explainable billing and no side-channel revealing others’ content', 'Dedup does not work cross-user', 'Legal requirement in every country'], answer: 1, explain: 'Discounting by dedup would leak whether anyone else stored the file.' },
        { q: 'Where should “legal hold” be enforced?', options: ['Inside the GC sweeper', 'In purge and version-prune, so referenced manifests keep chunks alive', 'In the CDN', 'In the sync client'], answer: 1, explain: 'Keep GC dumb: held items remain referenced and are never candidates.' },
      ])}
      ${c.takeaways([
        '<b>A version is a manifest</b>: history is cheap, restore is a metadata insert, overhead ≈ 15 % with dedup + delta.',
        '<b>Deletion has three clocks</b>: trash (restorable) → purge (quota credited) → GC (bytes reclaimed after grace).',
        '<b>Refcounts are hints, manifests are truth</b>: audit with mark-and-sweep; under-counts are the dangerous direction.',
        '<b>The dedup-vs-GC race</b> is check-then-act across services: fix with conditional delete, grace, pin-on-hit and verify-at-commit.',
        'Quota is a <b>ledger with reservations</b>; charge logical bytes to the owner; trash and versions count.',
        'Legal hold lives in purge/prune, never inside GC.',
        'Next: <a href="#/search-previews">Search &amp; Previews</a> — derived data over the same chunks.',
      ])}`;

      /* ---------------------------------------------------------------- */
      /* Wiring                                                            */
      /* ---------------------------------------------------------------- */
      const Q = (s) => root.querySelector(s);
      const QA = (s) => [...root.querySelectorAll(s)];
      const UNIT = 8; // KiB per token
      const fmtK = (tok) => { const kb = tok * UNIT; return kb >= 1024 ? (kb / 1024).toFixed(2) + ' MiB' : kb + ' KiB'; };
      const hue = (id) => `hsl(${parseInt(id.slice(0, 4), 16) % 360}, 62%, 52%)`;

      /* ---- Lab 1 ---- */
      let rnd = A_RNG(5), hist, sel;
      function A_RNG(seed) { return mulberry(seed); }
      function resetHist() {
        rnd = mulberry(5);
        hist = new History();
        hist.commit(makeFile(rnd, 640), 'upload');
        sel = 1;
      }
      resetHist();
      function drawHist() {
        const view = Q('#vg-v-view').value;
        const seen = new Set();
        const rows = hist.versions.map((v) => {
          const man = view === 'cd' ? v.cd : v.fx;
          const key = view === 'cd' ? 'cdc' : 'fixed';
          const prevIds = new Set(); hist.versions.filter((x) => x.v < v.v).forEach((x) => (view === 'cd' ? x.cd : x.fx).forEach((m) => prevIds.add(m.id)));
          const blocks = man.map((m) => `<i class="${prevIds.has(m.id) ? '' : 'new'}" style="width:${(m.len / v.tokens.length) * 100}%;background:${hue(m.id)}" title="${m.id} · ${fmtK(m.len)}"></i>`).join('');
          return `<div class="vg-row ${v.v === sel ? 'sel' : ''}" data-v="${v.v}"><div class="lbl"><b>v${v.v}</b>${v.pinned ? ' 📌' : ''}<div class="small muted">${v.label}</div></div><div class="vg-man">${blocks}</div><div class="add">+${fmtK(v.added[key])}</div></div>`;
        });
        Q('#vg-hist').innerHTML = rows.join('');
        Q('#vg-hist').scrollTop = 1e6;
        QA('.vg-row').forEach((r) => r.addEventListener('click', () => { sel = +r.dataset.v; drawHist(); }));
        const P = hist.phys;
        Q('#vg-s-log .stat-value').textContent = fmtK(hist.logical);
        Q('#vg-s-full .stat-value').textContent = fmtK(P.full);
        Q('#vg-s-fx .stat-value').textContent = fmtK(P.fixed);
        Q('#vg-s-cd .stat-value').textContent = fmtK(P.cdc);
        Q('#vg-s-dl .stat-value').textContent = fmtK(P.delta);
        sim.barChart(Q('#vg-v-cv'), { labels: ['whole copies', 'fixed dedup', 'CDC dedup', 'CDC + delta'], values: [P.full, P.fixed, P.cdc, P.delta].map((x) => x * UNIT), colors: [sim.colors.miss, sim.colors.warn, sim.colors.cache || sim.colors.accent, sim.colors.hit], fmt: (v) => (v >= 1024 ? (v / 1024).toFixed(1) + ' MiB' : Math.round(v) + ' KiB') });
        const n = hist.versions.length;
        Q('#vg-v-note').innerHTML = `${n} version(s) · overhead vs 1 copy: whole <b class="bad">${(P.full / 640 * 100 - 100).toFixed(0)}%</b> · CDC <b class="warn">${(P.cdc / 640 * 100 - 100).toFixed(0)}%</b> · CDC+delta <b class="good">${(P.delta / 640 * 100 - 100).toFixed(0)}%</b>`;
      }
      QA('[data-vg-edit]').forEach((b) => b.addEventListener('click', () => {
        const h = hist.head(), k = b.dataset.vgEdit;
        hist.commit(applyEdit(h.tokens, k, rnd, 6), b.textContent.replace(/^\S+\s/, '').replace(/\s*\(.*$/, ''));
        sel = hist.versions.length; drawHist();
      }));
      Q('#vg-v-restore').addEventListener('click', () => { hist.restore(sel, rnd); sel = hist.versions.length; drawHist(); });
      Q('#vg-v-pin').addEventListener('click', () => { hist.versions[sel - 1].pinned = !hist.versions[sel - 1].pinned; drawHist(); });
      Q('#vg-v-reset').addEventListener('click', () => { resetHist(); drawHist(); });
      Q('#vg-v-view').addEventListener('change', drawHist);
      drawHist();

      /* ---- Lab 2 ---- */
      const COLORS = { active: '#22c55e', trashed: '#f59e0b', held: '#a78bfa', grace: '#fb923c', gone: '#64748b' };
      const items = [
        { name: 'A  report.pdf', deleteDay: 10, restoreDay: null, hold: false, emptyDay: null },
        { name: 'B  contract.docx', deleteDay: 25, restoreDay: null, hold: true, emptyDay: null },
        { name: 'C  photos/ (restored)', deleteDay: 5, restoreDay: 18, hold: false, emptyDay: null },
        { name: 'D  draft.mp4 (emptied)', deleteDay: 20, restoreDay: null, hold: false, emptyDay: 3 },
      ];
      Q('#vg-t-items').innerHTML = items.map((it, i) => `<div><b>${it.name}</b>
        <label>deleted on day <input type="number" min="0" max="100" value="${it.deleteDay}" data-i="${i}" data-f="deleteDay"></label>
        <label><input type="checkbox" ${it.restoreDay != null ? 'checked' : ''} data-i="${i}" data-f="restore"> restored 8 days later</label>
        <label><input type="checkbox" ${it.hold ? 'checked' : ''} data-i="${i}" data-f="hold"> legal hold (from day ${it.deleteDay + 3})</label>
        <label><input type="checkbox" ${it.emptyDay != null ? 'checked' : ''} data-i="${i}" data-f="empty"> user empties trash 3 days later</label></div>`).join('');
      function drawTrash() {
        const pol = { trashDays: +Q('#vg-t-trash').value, graceDays: +Q('#vg-t-grace').value, horizon: 120 };
        const today = +Q('#vg-t-today').value;
        Q('#vg-t-trashv').textContent = pol.trashDays; Q('#vg-t-gracev').textContent = pol.graceDays; Q('#vg-t-todayv').textContent = today;
        let html = '';
        items.forEach((it) => {
          const tl = trashTimeline({ deleteDay: it.deleteDay, restoreDay: it.restoreDay, holdFrom: it.hold ? it.deleteDay + 3 : null, emptyDay: it.emptyDay }, pol);
          const st = (tl.segs.find((s) => today >= s[0] && today < s[1]) || [0, 0, 'gone'])[2];
          const lbl = { active: 'active', trashed: 'in trash', held: 'on hold', grace: 'purged · in GC grace', gone: 'bytes reclaimed' }[st];
          html += `<div class="vg-tl"><div><b>${it.name}</b><div class="small" style="color:${COLORS[st]}">${lbl}</div></div><div class="vg-bar">${tl.segs.map((s) => `<span title="${s[2]} d${s[0]}–${s[1]}" style="left:${(s[0] / 120) * 100}%;width:${((s[1] - s[0]) / 120) * 100}%;background:${COLORS[s[2]]}">${s[1] - s[0] > 12 ? s[2] : ''}</span>`).join('')}<div class="today" style="left:${(today / 120) * 100}%"></div></div></div>`;
        });
        Q('#vg-t-bars').innerHTML = html;
        Q('#vg-t-note').innerHTML = `Quota is credited at <b>purge</b>; physical space at purge + ${pol.graceDays} d. Worst case for a normal delete: <b>${pol.trashDays + pol.graceDays} days</b> before the bytes are gone. A legal hold keeps the item (and its chunks) alive indefinitely.`;
      }
      QA('#vg-t-items input').forEach((el) => el.addEventListener('input', () => {
        const it = items[+el.dataset.i], f = el.dataset.f;
        if (f === 'deleteDay') it.deleteDay = +el.value || 0;
        if (f === 'restore') it.restoreDay = el.checked ? it.deleteDay + 8 : null;
        if (f === 'hold') it.hold = el.checked;
        if (f === 'empty') it.emptyDay = el.checked ? 3 : null;
        drawTrash();
      }));
      ['#vg-t-trash', '#vg-t-grace', '#vg-t-today'].forEach((s) => Q(s).addEventListener('input', drawTrash));
      drawTrash();

      /* ---- Lab 3 ---- */
      const glog = sim.logger(Q('#vg-g-log'));
      let gRun = 0;
      const gp = () => ({ mode: Q('#vg-g-mode').value, checkAt: +Q('#vg-g-at').value, delay: +Q('#vg-g-delay').value, graceH: +Q('#vg-g-grace').value, gcEvery: +Q('#vg-g-every').value, gcPhase: 0.5, pinTtlH: 48 });
      function gLabels() { Q('#vg-g-atv').textContent = Q('#vg-g-at').value; Q('#vg-g-delayv').textContent = Q('#vg-g-delay').value; Q('#vg-g-gracev').textContent = Q('#vg-g-grace').value; Q('#vg-g-everyv').textContent = Q('#vg-g-every').value; }
      function drawGC(res, p, upTo) {
        const pc = sim.prepCanvas(Q('#vg-g-cv')); if (!pc) return;
        const { ctx: g, w, h } = pc;
        const T = Math.max(res.tC, p.graceH, res.deletedAt || 0) * 1.12 + p.gcEvery * 2, L = 120, R = w - 12;
        const X = (t) => L + (Math.min(t, T) / T) * (R - L);
        g.clearRect(0, 0, w, h); g.font = '12px sans-serif'; g.textBaseline = 'middle';
        const lane = (y, label) => { g.fillStyle = sim.colors.muted; g.textAlign = 'left'; g.fillText(label, 6, y); g.fillStyle = '#1e293b'; g.fillRect(L, y - 9, R - L, 18); };
        lane(30, 'chunk X'); lane(78, 'GC sweeps'); lane(126, 'Client B upload'); lane(174, 'manifest B');
        // chunk lane: zero-ref (amber) until deleted/committed
        const endX = res.deletedAt != null ? res.deletedAt : res.tC;
        g.fillStyle = '#f59e0b'; g.fillRect(X(0), 21, X(endX) - X(0), 18);
        if (res.deletedAt != null) { g.fillStyle = '#ef4444'; g.fillRect(X(res.deletedAt), 21, R - X(res.deletedAt), 18); g.fillStyle = '#fff'; g.fillText('X deleted', X(res.deletedAt) + 6, 30); }
        else { g.fillStyle = '#22c55e'; g.fillRect(X(res.tC), 21, R - X(res.tC), 18); g.fillStyle = '#052e16'; g.fillText('referenced', X(res.tC) + 6, 30); }
        g.fillStyle = '#0b1020'; g.textAlign = 'left'; g.fillText('zero-ref', X(0) + 4, 30);
        // grace marker
        g.fillStyle = '#a78bfa55'; g.fillRect(X(0), 69, X(p.graceH) - X(0), 18);
        g.fillStyle = '#ddd'; g.fillText(`grace ${p.graceH} h`, X(0) + 4, 78);
        res.events.filter((e) => e.txt.startsWith('GC sweep')).forEach((e) => { g.fillStyle = e.k === 'err' ? '#ef4444' : '#94a3b8'; g.fillRect(X(e.t) - 1, 70, 2.5, 16); });
        g.fillStyle = '#60a5fa'; g.fillRect(X(res.tH), 117, 3, 18); g.fillText(res.hit ? 'HEAD: exists' : 'HEAD', X(res.tH) + 6, 126);
        g.fillStyle = '#3b82f6'; g.globalAlpha = 0.4; g.fillRect(X(res.tH), 120, X(res.tC) - X(res.tH), 12); g.globalAlpha = 1;
        g.fillStyle = '#fbbf24'; g.fillRect(X(res.tC) - 1, 117, 3, 18); g.textAlign = 'right'; g.fillText('commit', X(res.tC) - 6, 126);
        g.textAlign = 'left';
        if (res.outcome) { g.fillStyle = res.lost ? '#ef4444' : '#22c55e'; g.fillRect(X(res.tC), 165, 18, 18); g.fillText(res.lost ? '→ X (missing!)' : '→ X ✔', X(res.tC) + 24, 174); }
        g.strokeStyle = '#334155'; g.fillStyle = sim.colors.muted; g.textAlign = 'center';
        for (let i = 0; i <= 5; i++) { const t = (T * i) / 5; g.beginPath(); g.moveTo(X(t), 190); g.lineTo(X(t), 194); g.stroke(); g.fillText(t.toFixed(0) + ' h', X(t), 202); }
        if (upTo != null) { g.strokeStyle = '#fbbf24'; g.lineWidth = 2.5; g.beginPath(); g.moveTo(X(upTo), 6); g.lineTo(X(upTo), 190); g.stroke(); g.lineWidth = 1; }
      }
      function verdict(res) {
        const cls = res.lost ? 'no' : res.outcome === 'safe' ? 'ok' : 'mid';
        const txt = res.lost ? '💥 DATA LOSS — manifest references a deleted chunk' : res.outcome === 'safe' ? '✔ safe' : res.outcome === 'rejected' ? '✔ safe — commit rejected (session expired)' : '✔ safe — forced re-upload';
        Q('#vg-g-verdict').innerHTML = `<span class="vg-verdict ${cls}">${txt}</span>`;
      }
      function runGC() {
        gLabels();
        const p = gp(), res = simulateGC(p), my = ++gRun;
        glog.clear(); drawGC(res, p, 0);
        const ev = res.events.filter((e) => e.k !== 'dim' || true);
        const T = Math.max(res.tC, p.graceH, res.deletedAt || 0) * 1.12 + p.gcEvery * 2;
        Q('#vg-g-verdict').innerHTML = '';
        let i = 0; const t0 = performance.now();
        const total = 3200;
        const h = ctx.interval(() => {
          if (my !== gRun) { clearInterval(h); return; }
          const t = Math.min(T, ((performance.now() - t0) / total) * T);
          while (i < ev.length && ev[i].t <= t) { glog.log(`<span class="mono">t=${ev[i].t.toFixed(1)}h</span> ${ev[i].txt}`, ev[i].k === 'dim' ? 'dim' : ev[i].k); i++; }
          drawGC(res, p, t);
          if (t >= T) { while (i < ev.length) { glog.log(`<span class="mono">t=${ev[i].t.toFixed(1)}h</span> ${ev[i].txt}`, ev[i].k); i++; } clearInterval(h); drawGC(res, p, null); verdict(res); }
        }, 60);
      }
      ['#vg-g-mode', '#vg-g-at', '#vg-g-delay', '#vg-g-grace', '#vg-g-every'].forEach((s) => Q(s).addEventListener('input', gLabels));
      Q('#vg-g-run').addEventListener('click', runGC);
      Q('#vg-g-mc').addEventListener('click', () => {
        const base = { graceH: +Q('#vg-g-grace').value, gcEvery: +Q('#vg-g-every').value, pinTtlH: 48, meanDelayH: 6 };
        const res = GC_MODES.map((m) => monteCarlo(m, 8000, base, 42));
        sim.barChart(Q('#vg-g-mccv'), { labels: ['naive', 'grace', 'grace+touch', 'grace+pin', 'grace+verify'], values: res.map((r) => +(r.loss * 100).toFixed(1)), colors: [sim.colors.miss, sim.colors.warn, sim.colors.warn, sim.colors.hit, sim.colors.hit], fmt: (v) => v.toFixed(1) + '%' });
        Q('#vg-g-mctxt').innerHTML = `Per <b>dedup hit on a zero-ref chunk</b> (grace ${base.graceH} h, GC every ${base.gcEvery} h, mean commit delay 6 h, heavy tail): ` + res.map((r) => `<b>${r.mode}</b> ${(r.loss * 100).toFixed(1)}% lost${r.reupload ? ' / ' + (r.reupload * 100).toFixed(0) + '% re-uploaded' : ''}${r.rejected ? ' / ' + (r.rejected * 100).toFixed(1) + '% rejected' : ''}`).join(' · ');
      });
      gLabels();
      { const p = gp(); p.checkAt = 0.2; Q('#vg-g-at').value = 0.2; gLabels(); drawGC(simulateGC(p), p, null); }

      /* ---- Lab 4 ---- */
      const GB = 1;
      let L = new Ledger(15 * GB), qn = 0;
      const qlog = sim.logger(Q('#vg-q-log'));
      const qFmt = (x) => (Math.round(x * 10) / 10) + ' GB';
      function drawQ() {
        const lim = L.limit, truth = L.truth(), pct = (x) => Math.min(100, (x / lim) * 100);
        const over = L.counter > lim;
        Q('#vg-q-meter').innerHTML = `<div style="left:0;width:${pct(L.counter)}%;background:${over ? '#ef4444' : '#2563eb'}"></div><div style="left:${pct(L.counter)}%;width:${Math.max(0, pct(L.counter + L.reserved) - pct(L.counter))}%;background:#f59e0b"></div><span>${qFmt(L.counter)} used + ${qFmt(L.reserved)} reserved / ${lim} GB</span>`;
        Q('#vg-q-files').innerHTML = L.files.length ? L.files.map((f) => `<div class="${f.trashed ? 'tr' : ''}"><span>${f.trashed ? '🗑' : '📄'} ${f.name} <span class="muted">· ${f.versions.length} version(s)${f.versions.some((v) => v.pinned) ? ' 📌' : ''}</span></span><b>${qFmt(f.versions.reduce((a, v) => a + v.size, 0))}</b></div>`).join('') : '<div class="muted">no files</div>';
        Q('#vg-q-s1 .stat-value').textContent = qFmt(L.counter);
        Q('#vg-q-s2 .stat-value').textContent = qFmt(truth);
        Q('#vg-q-s3 .stat-value').textContent = qFmt(L.reserved);
        Q('#vg-q-s4 .stat-value').textContent = qFmt(truth * 0.7);
        const d = L.counter - truth;
        Q('#vg-q-s1').className = 'stat ' + (Math.abs(d) > 1e-9 ? 'stat-bad' : '');
      }
      const upload = (size, name, atomic) => { const r = L.reserve(size, atomic); if (!r) { qlog.log(`⛔ <b>${name}</b> (${size} GB) rejected at start: quotaExceeded (used ${qFmt(L.counter)} + reserved ${qFmt(L.reserved)})`, 'err'); return null; } return r; };
      Q('#vg-q-up').addEventListener('click', () => { const at = Q('#vg-q-atomic').checked; const r = upload(3, 'file' + (qn + 1), at); if (!r) return drawQ(); const out = L.commit(r, 'file' + ++qn + '.bin'); qlog.log(out.ok ? `⬆ committed file${qn}.bin 3 GB` : `⛔ commit failed`, out.ok ? 'ok' : 'err'); drawQ(); });
      Q('#vg-q-ver').addEventListener('click', () => { const f = [...L.files].reverse().find((x) => !x.trashed); if (!f) return qlog.log('no live file', 'warn'); const ok = L.addVersion(f, 2, Q('#vg-q-atomic').checked); qlog.log(ok ? `🕘 ${f.name}: new version +2 GB (old version still charged)` : '⛔ new version rejected: quotaExceeded', ok ? 'info' : 'err'); drawQ(); });
      Q('#vg-q-del').addEventListener('click', () => { const f = [...L.files].reverse().find((x) => !x.trashed); if (!f) return; L.trash(f); qlog.log(`🗑 ${f.name} → trash. <b>Quota unchanged</b> (${qFmt(L.counter)})`, 'warn'); drawQ(); });
      Q('#vg-q-empty').addEventListener('click', () => { const n = L.emptyTrash(); qlog.log(`🧹 purge: credited <b>${qFmt(n)}</b> immediately; physical bytes follow after GC grace`, 'ok'); drawQ(); });
      Q('#vg-q-prune').addEventListener('click', () => { const n = L.pruneOld(); qlog.log(`✂ pruned old versions: credited ${qFmt(n)} (pinned versions kept)`, n ? 'ok' : 'dim'); drawQ(); });
      Q('#vg-q-par').addEventListener('click', () => {
        const at = Q('#vg-q-atomic').checked;
        qlog.log(`⇉ starting 3 parallel 5 GB uploads (${at ? 'atomic reservation' : 'check against committed only'})`, 'info');
        const rs = [1, 2, 3].map((i) => upload(5, 'par' + i, at));
        rs.forEach((r, i) => { if (!r) return; const out = L.commit(r, `par${i + 1}.bin`); qlog.log(out.ok ? `✔ par${i + 1} committed` : `💸 par${i + 1}: 5 GB transferred then rejected at commit (wasted bandwidth)`, out.ok ? 'ok' : 'err'); });
        drawQ();
      });
      Q('#vg-q-crash').addEventListener('click', () => { const f = L.files[L.files.length - 1]; if (!f) return; L.counter -= f.versions[0].size; qlog.log(`💥 simulated crash: commit row written, counter update lost (−${f.versions[0].size} GB drift)`, 'err'); drawQ(); });
      Q('#vg-q-rec').addEventListener('click', () => { const d = L.reconcile(); qlog.log(`⚖ nightly recount: drift ${d > 0 ? '+' : ''}${qFmt(d)} fixed (counter = sum of versions)`, d ? 'warn' : 'ok'); drawQ(); });
      Q('#vg-q-reset').addEventListener('click', () => { L = new Ledger(15 * GB); qn = 0; qlog.clear(); drawQ(); });
      drawQ();
    },
  });
})();
