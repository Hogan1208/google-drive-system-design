/* Module 09 — Sync engine: change feed + cursors, notification channel, delta sync, local state DB, conflicts, rename detection, echo suppression */
(function () {
  const { c, sim } = CA;
  const M = '.m-sync-engine';

  /* ================================================================== */
  /* Engine (pure, DOM-free; also exported for node tests)               */
  /* ================================================================== */
  const rng32 = (seed) => { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
  const h32 = (s, seed) => { let h = (0x811c9dc5 ^ (seed || 0)) >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
  const hashOf = (s) => h32(s).toString(16).padStart(8, '0');   // stands in for SHA-256
  const dir = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
  const base = (p) => p.slice(p.lastIndexOf('/') + 1);
  const join = (d, n) => (d === '/' ? '' : d) + '/' + n;
  const depthOf = (p) => (p === '/' ? 0 : p.split('/').length - 1);
  const under = (p, pre) => p === pre || p.startsWith(pre + '/');

  const Eng = {};

  Eng.makeWorld = function (opt) {
    const W = {
      opt: Object.assign({ renameDetect: true, echoSuppress: true, serverNoop: true }, opt || {}),
      server: { files: new Map(), feed: [], nextId: 1, cid: 0 },
      devices: {}, onLog: null,
    };
    W.server.files.set('root', { id: 'root', parent: null, name: '', folder: true, hash: '', content: '', ver: 1, deleted: false });
    return W;
  };
  const wlog = (W, kind, msg) => { if (W.onLog) W.onLog(kind, msg); };

  /* ---------------- server: metadata + change feed ---------------- */
  const S = {};
  S.path = (W, id) => { const parts = []; let f = W.server.files.get(id); while (f && f.id !== 'root') { parts.unshift(f.name); f = W.server.files.get(f.parent); } return '/' + parts.join('/'); };
  S.child = (W, parent, name) => { for (const f of W.server.files.values()) if (!f.deleted && f.parent === parent && f.name === name) return f; return null; };
  S.isAnc = (W, anc, id) => { let f = W.server.files.get(id); while (f) { if (f.id === anc) return true; f = W.server.files.get(f.parent); } return false; };
  S.emit = (W, f, kind, by) => { f.ver++; const e = { cid: ++W.server.cid, id: f.id, kind, by, ver: f.ver }; W.server.feed.push(e); return e; };
  S.live = (W) => [...W.server.files.values()].filter((f) => f.id !== 'root' && !f.deleted);
  S.tree = (W) => { const o = {}; for (const f of S.live(W)) o[S.path(W, f.id)] = f.folder ? null : f.hash; return o; };

  /** commit(): the server-side metadata transaction. Optimistic concurrency on baseVer. */
  Eng.commit = function (W, dev, req) {
    const files = W.server.files;
    if (req.op === 'create') {
      const p = files.get(req.parent);
      if (!p || p.deleted || !p.folder) return { ok: false, code: 'bad_parent' };
      const ex = S.child(W, req.parent, req.name);
      if (ex) return { ok: false, code: 'name_taken', existing: ex };
      const id = 'f' + (W.server.nextId++);
      const f = { id, parent: req.parent, name: req.name, folder: !!req.folder, content: req.content || '', hash: req.folder ? '' : hashOf(req.content || ''), ver: 0, deleted: false };
      files.set(id, f);
      S.emit(W, f, 'create', dev);
      return { ok: true, file: f };
    }
    const f = files.get(req.id);
    if (!f || f.deleted) return { ok: false, code: 'gone' };
    if (req.op === 'update') {
      const h = hashOf(req.content);
      if (f.ver !== req.baseVer) return h === f.hash ? { ok: true, noop: true, file: f } : { ok: false, code: 'stale', file: f };
      if (h === f.hash && W.opt.serverNoop) return { ok: true, noop: true, file: f };
      f.content = req.content; f.hash = h; S.emit(W, f, 'update', dev);
      return { ok: true, file: f };
    }
    if (req.op === 'move') {
      const np = files.get(req.parent);
      if (!np || np.deleted || !np.folder) return { ok: false, code: 'bad_parent' };
      if (S.isAnc(W, f.id, np.id)) return { ok: false, code: 'cycle' };
      const ex = S.child(W, req.parent, req.name);
      if (ex && ex.id !== f.id) return { ok: false, code: 'name_taken', existing: ex };
      if (f.parent === req.parent && f.name === req.name) return { ok: true, noop: true, file: f };
      f.parent = req.parent; f.name = req.name; S.emit(W, f, 'move', dev);
      return { ok: true, file: f };
    }
    if (req.op === 'delete') {
      if (!f.folder && f.ver !== req.baseVer) return { ok: false, code: 'stale', file: f };
      const kill = (x) => { for (const y of files.values()) if (!y.deleted && y.parent === x.id) kill(y); x.deleted = true; S.emit(W, x, 'delete', dev); };
      kill(f);
      return { ok: true, file: f };
    }
    return { ok: false, code: 'bad_op' };
  };

  /* ---------------- device: local fs + state DB ---------------- */
  Eng.addDevice = function (W, name) {
    const d = { name, online: true, fs: new Map(), folders: new Set(), nodes: new Map(), cursor: 0, journal: [], jseq: 0,
      stats: { up: 0, down: 0, echo: 0, conflicts: 0, reupload: 0, calls: 0 } };
    W.devices[name] = d; return d;
  };
  const fsMove = (d, from, to) => {
    if (d.folders.has(from)) {
      d.folders = new Set([...d.folders].map((p) => (under(p, from) ? to + p.slice(from.length) : p)));
      for (const [p, v] of [...d.fs]) if (under(p, from)) { d.fs.delete(p); d.fs.set(to + p.slice(from.length), v); }
    } else if (d.fs.has(from)) { d.fs.set(to, d.fs.get(from)); d.fs.delete(from); }
  };
  const nodesRewrite = (d, from, to) => { for (const n of d.nodes.values()) if (under(n.path, from)) n.path = to + n.path.slice(from.length); };
  const mkdirp = (d, p) => { let cur = ''; for (const part of p.split('/').filter(Boolean)) { cur += '/' + part; d.folders.add(cur); } };
  const fsDelete = (d, p) => { if (d.folders.has(p)) { for (const x of [...d.folders]) if (under(x, p)) d.folders.delete(x); for (const x of [...d.fs.keys()]) if (under(x, p)) d.fs.delete(x); } else d.fs.delete(p); };
  const nodeByPath = (d, p) => { if (p === '/') return { id: 'root', path: '/', folder: true }; for (const n of d.nodes.values()) if (n.path === p) return n; return null; };
  const conflictName = (d, p) => {
    const dd = dir(p), b = base(p), i = b.lastIndexOf('.'), stem = i > 0 ? b.slice(0, i) : b, ext = i > 0 ? b.slice(i) : '';
    for (let k = 1; ; k++) { const q = join(dd, `${stem} (conflict copy ${d.name}${k > 1 ? ' ' + k : ''})${ext}`); if (!d.fs.has(q) && !d.folders.has(q)) return q; }
  };

  /* user actions (what the OS file watcher would observe) */
  Eng.user = {
    mkdir: (d, p) => mkdirp(d, p),
    write: (d, p, content) => { mkdirp(d, dir(p)); d.fs.set(p, content); },
    move: (d, from, to) => { mkdirp(d, dir(to)); fsMove(d, from, to); },
    del: (d, p) => fsDelete(d, p),
  };

  /** plan(): diff local fs against the state DB — what the next push would do */
  Eng.plan = function (W, d) {
    const byPath = new Map(); for (const n of d.nodes.values()) byPath.set(n.path, n);
    const exists = (n) => (n.folder ? d.folders.has(n.path) : d.fs.has(n.path));
    const created = [];
    for (const p of d.folders) if (!byPath.has(p)) created.push({ path: p, folder: true });
    for (const [p, v] of d.fs) if (!byPath.has(p)) created.push({ path: p, folder: false, hash: hashOf(v) });
    const mods = [];
    for (const [p, v] of d.fs) { const n = byPath.get(p); if (n && !n.folder && n.hash !== hashOf(v)) mods.push(n); }
    const missing = [...d.nodes.values()].filter((n) => !exists(n));
    const folderMoves = [], moves = [], used = new Set();
    if (W.opt.renameDetect) {
      const mf = missing.filter((n) => n.folder).sort((a, b) => depthOf(a.path) - depthOf(b.path));
      for (const m of mf) {
        const kids = [...d.nodes.values()].filter((n) => n.path.startsWith(m.path + '/'));
        for (const cf of created.filter((x) => x.folder && !used.has(x.path))) {
          const ok = kids.length ? kids.every((k) => { const np = cf.path + k.path.slice(m.path.length); return k.folder ? d.folders.has(np) : d.fs.has(np) && hashOf(d.fs.get(np)) === k.hash; })
            : (mf.filter((x) => !x.path.startsWith(m.path)).length === 0 && created.filter((x) => x.folder).length === 1);
          if (ok) { folderMoves.push({ node: m, to: cf.path }); used.add(cf.path); break; }
        }
        if (folderMoves.length) break;
      }
      if (!folderMoves.length) {
        for (const m of missing.filter((n) => !n.folder)) {
          const cands = created.filter((x) => !x.folder && !used.has(x.path) && x.hash === m.hash);
          const pick = cands.find((x) => base(x.path) === base(m.path)) || cands[0];
          if (pick) { moves.push({ node: m, to: pick.path }); used.add(pick.path); used.add('m:' + m.id); }
        }
      }
    }
    return {
      folderMoves, moves, mods,
      creates: created.filter((x) => !used.has(x.path)).sort((a, b) => depthOf(a.path) - depthOf(b.path)),
      deletes: missing.filter((n) => !used.has('m:' + n.id) && !folderMoves.some((f) => f.node === n)).sort((a, b) => depthOf(a.path) - depthOf(b.path)),
    };
  };

  Eng.push = function (W, d) {
    let act = 0;
    const st = d.stats;
    for (let guard = 0; guard < 20; guard++) {
      const pl = Eng.plan(W, d);
      if (!pl.folderMoves.length) break;
      const fm = pl.folderMoves[0], par = nodeByPath(d, dir(fm.to));
      const r = Eng.commit(W, d.name, { op: 'move', id: fm.node.id, parent: par ? par.id : 'root', name: base(fm.to) }); st.calls++;
      if (r.ok) { nodesRewrite(d, fm.node.path, fm.to); act++; wlog(W, 'ok', `${d.name}: detected folder move ${fm.node.path} → ${fm.to} (1 metadata call, 0 bytes)`); }
      else { fsMove(d, fm.to, fm.node.path); wlog(W, 'warn', `${d.name}: folder move rejected (${r.code}) — reverted locally`); }
    }
    const pl = Eng.plan(W, d);
    for (const cr of pl.creates) {
      let path = cr.path;
      for (let attempt = 0; attempt < 3; attempt++) {
        const par = nodeByPath(d, dir(path));
        if (!par) break;
        const content = cr.folder ? '' : d.fs.get(path);
        if (content === undefined && !cr.folder) break;
        const r = Eng.commit(W, d.name, { op: 'create', parent: par.id, name: base(path), folder: cr.folder, content }); st.calls++;
        if (r.ok) {
          d.nodes.set(r.file.id, { id: r.file.id, path, folder: cr.folder, hash: r.file.hash, ver: r.file.ver });
          if (!cr.folder) { st.up += content.length; wlog(W, 'ok', `${d.name}: upload ${path} (${content.length} B) → ${r.file.id}`); } else wlog(W, 'ok', `${d.name}: mkdir ${path} → ${r.file.id}`);
          act++; break;
        }
        if (r.code === 'name_taken') {
          const ex = r.existing;
          if (cr.folder === ex.folder && (cr.folder || ex.hash === hashOf(content))) { d.nodes.set(ex.id, { id: ex.id, path, folder: ex.folder, hash: ex.hash, ver: ex.ver }); wlog(W, 'info', `${d.name}: adopted existing ${path} (same ${cr.folder ? 'folder' : 'content'}, 0 bytes)`); act++; break; }
          const np = conflictName(d, path); fsMove(d, path, np); st.conflicts++; wlog(W, 'warn', `${d.name}: name clash on ${path} → keeping local as ${base(np)}`); path = np; continue;
        }
        break;
      }
    }
    for (const m of pl.moves) {
      const par = nodeByPath(d, dir(m.to));
      if (!par) continue;
      const r = Eng.commit(W, d.name, { op: 'move', id: m.node.id, parent: par.id, name: base(m.to) }); st.calls++;
      if (r.ok) { const old = m.node.path; m.node.path = m.to; if (!r.noop) { act++; wlog(W, 'ok', `${d.name}: detected move by content hash ${old} → ${m.to} (same file_id ${m.node.id}, 0 bytes uploaded)`); } }
      else { wlog(W, 'warn', `${d.name}: move rejected (${r.code})`); fsMove(d, m.to, m.node.path); }
    }
    for (const n of pl.mods) {
      const content = d.fs.get(n.path);
      const r = Eng.commit(W, d.name, { op: 'update', id: n.id, content, baseVer: n.ver }); st.calls++;
      if (r.ok) { n.hash = hashOf(content); n.ver = r.file.ver; if (!r.noop) { st.up += content.length; act++; wlog(W, 'ok', `${d.name}: upload new version of ${n.path} (v${n.ver}, ${content.length} B)`); } else wlog(W, 'dim', `${d.name}: ${n.path} content unchanged on server — no new version (no-op commit)`); }
      else if (r.code === 'stale') {
        const head = r.file, cp = conflictName(d, n.path), baseV = n.ver;
        fsMove(d, n.path, cp); st.conflicts++;
        d.fs.set(n.path, head.content); st.down += head.content.length; n.hash = head.hash; n.ver = head.ver; n.path = S.path(W, n.id);
        wlog(W, 'warn', `${d.name}: ⚠ CONFLICT on ${n.path} (base v${baseV} stale, server has v${head.ver}) → local edit kept as ${base(cp)}, server version restored`);
        act++;
      } else if (r.code === 'gone') { d.nodes.delete(n.id); wlog(W, 'warn', `${d.name}: ${n.path} was deleted remotely but edited here → re-created as new file`); act++; }
    }
    for (const n of pl.deletes) {
      if (!d.nodes.has(n.id)) continue;
      const r = Eng.commit(W, d.name, { op: 'delete', id: n.id, baseVer: n.ver }); st.calls++;
      if (r.ok || r.code === 'gone') {
        for (const k of [...d.nodes.values()]) if (under(k.path, n.path)) d.nodes.delete(k.id);
        d.nodes.delete(n.id); act++; wlog(W, 'ok', `${d.name}: delete ${n.path} → tombstone`);
      } else if (r.code === 'stale') { wlog(W, 'warn', `${d.name}: delete of ${n.path} lost to a newer remote edit → file restored`); }
    }
    return act;
  };

  Eng.pull = function (W, d, o) {
    o = o || {};
    const st = d.stats, feed = W.server.feed;
    const entries = feed.filter((e) => e.cid > d.cursor);
    if (!entries.length) return 0;
    const head = entries[entries.length - 1].cid;
    const ids = []; const seen = new Set();
    for (const e of entries) if (!seen.has(e.id)) { seen.add(e.id); ids.push(e.id); }
    let act = 0, applied = 0;
    for (const id of ids) {
      const f = W.server.files.get(id), n = d.nodes.get(id);
      const mine = entries.filter((e) => e.id === id).every((e) => e.by === d.name);
      if (o.crashAfter != null && applied >= o.crashAfter) {
        d.journal.push({ seq: ++d.jseq, op: 'download', id, state: 'started', tmp: (f ? S.path(W, id) : '?') + '.tmp' });
        if (f && !f.folder) d.fs.set(S.path(W, id) + '.tmp', f.content.slice(0, Math.floor(f.content.length / 2)));
        wlog(W, 'err', `${d.name}: 💥 process killed while downloading ${S.path(W, id)} — cursor NOT advanced (still ${d.cursor})`);
        return act;
      }
      if (!f) continue;
      const desired = f.deleted ? null : S.path(W, id);
      if (n && !f.deleted && n.ver >= f.ver && n.path === desired) {
        if (mine) {
          if (W.opt.echoSuppress) { st.echo++; continue; }
          d.fs.set(n.path, f.content); st.down += f.content.length; n.hash = '?'; act++; applied++;
          wlog(W, 'err', `${d.name}: ECHO — applied my own change ${n.path} again (watcher will see a write!)`);
        }
        continue;
      }
      applied++;
      if (f.deleted) {
        if (!n) continue;
        const local = n.folder ? null : d.fs.get(n.path);
        if (!n.folder && local !== undefined && hashOf(local) !== n.hash) { d.nodes.delete(id); wlog(W, 'warn', `${d.name}: remote deleted ${n.path} but local has unsynced edits → keeping local (will re-upload as new)`); }
        else if (n.folder) { const keep = [...d.fs.keys()].some((p) => under(p, n.path)) || [...d.folders].some((p) => p !== n.path && under(p, n.path)); if (!keep) d.folders.delete(n.path); d.nodes.delete(id); }
        else { d.fs.delete(n.path); d.nodes.delete(id); wlog(W, 'info', `${d.name}: applied remote delete ${n.path}`); }
        act++; continue;
      }
      if (!n) {
        if (f.folder) { mkdirp(d, desired); d.nodes.set(id, { id, path: desired, folder: true, hash: '', ver: f.ver }); act++; continue; }
        if (d.fs.has(desired) && hashOf(d.fs.get(desired)) !== f.hash) { const cp = conflictName(d, desired); fsMove(d, desired, cp); st.conflicts++; wlog(W, 'warn', `${d.name}: ⚠ local untracked ${desired} clashes with remote → local kept as ${base(cp)}`); }
        mkdirp(d, dir(desired)); d.fs.set(desired, f.content); st.down += f.content.length;
        d.nodes.set(id, { id, path: desired, folder: false, hash: f.hash, ver: f.ver }); act++;
        wlog(W, 'info', `${d.name}: download ${desired} (${f.content.length} B)`); continue;
      }
      if (n.path !== desired) {
        if (n.folder ? d.folders.has(n.path) : d.fs.has(n.path)) { mkdirp(d, dir(desired)); fsMove(d, n.path, desired); }
        nodesRewrite(d, n.path, desired);
        wlog(W, 'info', `${d.name}: applied remote move → ${desired}`);
      }
      if (!f.folder && f.ver > n.ver) {
        const local = d.fs.get(n.path);
        if (local !== undefined && hashOf(local) !== n.hash && hashOf(local) !== f.hash) {
          const cp = conflictName(d, n.path); fsMove(d, n.path, cp); st.conflicts++;
          wlog(W, 'warn', `${d.name}: ⚠ CONFLICT on ${n.path}: edited here and remotely → local kept as ${base(cp)}`);
        }
        d.fs.set(n.path, f.content); st.down += f.content.length; n.hash = f.hash;
        wlog(W, 'info', `${d.name}: download new version ${n.path} v${f.ver} (${f.content.length} B)`);
      }
      n.ver = f.ver; act++;
    }
    d.cursor = head;
    d.journal = d.journal.filter((j) => j.state !== 'started');
    return act;
  };

  Eng.recover = function (W, d) {
    let n = 0;
    for (const p of [...d.fs.keys()]) if (p.endsWith('.tmp')) { d.fs.delete(p); n++; }
    d.journal = [];
    wlog(W, 'info', `${d.name}: restart → removed ${n} partial .tmp file(s), journal cleared, re-pulling from cursor ${d.cursor}`);
  };

  Eng.syncOnce = function (W, d) {
    if (!d.online) return { rounds: 0, looped: false, offline: true };
    let rounds = 0, looped = false;
    for (; rounds < 8; rounds++) {
      const a = Eng.push(W, d), b = Eng.pull(W, d);
      if (!a && !b) break;
      if (rounds === 7) looped = true;
    }
    return { rounds, looped };
  };
  Eng.settle = function (W) {
    for (let i = 0; i < 6; i++) { let any = 0; for (const d of Object.values(W.devices)) if (d.online) { const r = Eng.syncOnce(W, d); any += r.rounds; } if (!any) break; }
  };
  Eng.localTree = (d) => { const o = {}; for (const p of d.folders) o[p] = null; for (const [p, v] of d.fs) o[p] = hashOf(v); return o; };
  Eng.serverTree = S.tree;
  Eng.S = S;

  /* ---------------- delta / block sync ---------------- */
  const D = {};
  D.gen = (n, seed) => { const r = rng32(seed), b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (r() * 256) | 0; return b; };
  D.hashBytes = (b, off, len) => { let h1 = 0x811c9dc5, h2 = 0x9747b28c; for (let i = off; i < off + len; i++) { h1 = Math.imul(h1 ^ b[i], 0x01000193); h2 = Math.imul(h2 ^ b[i], 0x85ebca6b) + i - off; } return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0'); };
  D.fixed = (b, B) => { const out = []; for (let o = 0; o < b.length; o += B) { const len = Math.min(B, b.length - o); out.push({ off: o, len, h: D.hashBytes(b, o, len) }); } return out; };
  const GEAR = (() => { const r = rng32(7), g = new Uint32Array(256); for (let i = 0; i < 256; i++) g[i] = (r() * 4294967296) >>> 0; return g; })();
  D.cdc = (b, avg) => {
    const min = avg >> 2, max = avg * 4; let bits = 0; while ((1 << bits) < avg) bits++;
    const mask = ((1 << bits) - 1) >>> 0, out = []; let start = 0, fp = 0;
    for (let i = 0; i < b.length; i++) {
      fp = ((fp << 1) + GEAR[b[i]]) >>> 0;
      const len = i - start + 1;
      if ((len >= min && (fp & mask) === 0) || len >= max || i === b.length - 1) { out.push({ off: start, len, h: D.hashBytes(b, start, len) }); start = i + 1; fp = 0; }
    }
    return out;
  };
  D.chunkDelta = (oldC, newC) => { const have = new Set(oldC.map((x) => x.h)); let bytes = 0, fresh = 0; for (const x of newC) if (!have.has(x.h)) { bytes += x.len; fresh++; } return { bytes: bytes + newC.length * 32, fresh, total: newC.length }; };
  D.rsyncSig = (b, B) => { const sig = new Map(), blocks = []; for (let o = 0; o + B <= b.length; o += B) { let a = 0, s = 0; for (let i = 0; i < B; i++) { a += b[o + i]; s += (B - i) * b[o + i]; } const k = ((s & 0xffff) << 16 | (a & 0xffff)) >>> 0; const e = { idx: blocks.length, strong: D.hashBytes(b, o, B) }; blocks.push(e); if (!sig.has(k)) sig.set(k, []); sig.get(k).push(e); } return { sig, B, nblocks: blocks.length, tail: b.length % B }; };
  D.rsyncDelta = (nb, S0) => {
    const B = S0.B, ops = []; let lit = 0, pos = 0, a = 0, s = 0, have = false;
    const flush = (end) => { if (end > lit) ops.push({ t: 'lit', bytes: nb.subarray(lit, end) }); };
    const win = (p) => { a = 0; s = 0; for (let i = 0; i < B; i++) { a += nb[p + i]; s += (B - i) * nb[p + i]; } have = true; };
    while (pos + B <= nb.length) {
      if (!have) win(pos);
      const k = ((s & 0xffff) << 16 | (a & 0xffff)) >>> 0, cand = S0.sig.get(k);
      let hit = null;
      if (cand) { const strong = D.hashBytes(nb, pos, B); hit = cand.find((e) => e.strong === strong) || null; }
      if (hit) { flush(pos); ops.push({ t: 'copy', idx: hit.idx }); pos += B; lit = pos; have = false; }
      else { const out = nb[pos], inn = pos + B < nb.length ? nb[pos + B] : 0; a = a - out + inn; s = s - B * out + a; pos++; }
    }
    flush(nb.length);
    return ops;
  };
  D.apply = (oldB, ops, B) => { let n = 0; for (const o of ops) n += o.t === 'copy' ? B : o.bytes.length; const out = new Uint8Array(n); let p = 0; for (const o of ops) { if (o.t === 'copy') { out.set(oldB.subarray(o.idx * B, o.idx * B + B), p); p += B; } else { out.set(o.bytes, p); p += o.bytes.length; } } return out; };
  D.deltaCost = (ops, sigBlocks) => { let lit = 0, copies = 0, lits = 0; for (const o of ops) { if (o.t === 'copy') copies++; else { lit += o.bytes.length; lits++; } } return { bytes: lit + copies * 5 + lits * 3 + sigBlocks * 12, lit, copies }; };
  D.edit = (b, kind, size, seed) => {
    const r = rng32(seed), ins = new Uint8Array(size).map(() => (r() * 256) | 0), mid = b.length >> 1;
    const cat = (...p) => { const n = p.reduce((s, x) => s + x.length, 0), o = new Uint8Array(n); let q = 0; for (const x of p) { o.set(x, q); q += x.length; } return o; };
    if (kind === 'append') return cat(b, ins);
    if (kind === 'prepend') return cat(ins, b);
    if (kind === 'insert') return cat(b.subarray(0, mid), ins, b.subarray(mid));
    if (kind === 'overwrite') { const o = b.slice(); o.set(ins.subarray(0, Math.min(size, o.length - mid)), mid); return o; }
    if (kind === 'delete') return cat(b.subarray(0, mid), b.subarray(mid + size));
    return b;
  };

  /* ---------------- reconnect-storm model ---------------- */
  const Storm = {};
  Storm.run = function (p) {
    const dt = 0.25, steps = Math.ceil(p.T / dt), rand = rng32(p.seed || 11), n = p.n;
    const buckets = Array.from({ length: steps + 400 }, () => []);
    const tries = new Uint16Array(n);
    const delay = (k) => {
      const cap = p.backoff ? Math.min(p.maxRetry, p.baseRetry * Math.pow(2, k)) : p.baseRetry;
      return p.jitter ? rand() * cap : cap;
    };
    for (let i = 0; i < n; i++) buckets[Math.max(0, Math.ceil((p.jitter ? rand() * 10 * p.baseRetry : p.baseRetry) / dt))].push(i);
    let connected = 0, queue = 0, totalAtt = 0, rejected = 0, peakAtt = 0, peakQ = 0, t99 = null, collapsed = false;
    const secs = { conn: [], att: [], cap: [], q: [] }; let accAtt = 0;
    for (let s = 0; s < steps; s++) {
      const list = buckets[s], A = list.length, capStep = p.cap * dt;
      const healthy = A <= 4 * capStep || !p.collapse;
      const acc = Math.min(A, Math.floor(capStep * (healthy ? 1 : 0.35)));
      if (!healthy) collapsed = true;
      for (let i = 0; i < A; i++) {
        const id = list[i];
        if (i < acc) { connected++; queue++; }
        else { rejected++; tries[id]++; const at = s + Math.max(1, Math.ceil(delay(tries[id]) / dt)); if (at < buckets.length) buckets[at].push(id); }
      }
      totalAtt += A; accAtt += A;
      const served = Math.min(queue, Math.floor(p.catchCap * dt)); queue -= served; peakQ = Math.max(peakQ, queue);
      if (t99 === null && (connected - queue) >= 0.99 * n) t99 = (s + 1) * dt;
      if ((s + 1) % 4 === 0) { secs.conn.push(100 * (connected - queue) / n); peakAtt = Math.max(peakAtt, accAtt); secs.att.push(accAtt); secs.cap.push(p.cap); secs.q.push(queue); accAtt = 0; }
    }
    return { secs, t99, totalAtt, rejected, peakAtt, peakQ, collapsed, catchupRows: n * p.missed, connected };
  };
  Storm.compare = function (n, evPerHr) {
    const lp = { reqs: n * (1 / 60 + evPerHr / 3600), hdr: 800, gw: Math.ceil(n / 50000), lat: 'RTT/2 + re-poll gap (~RTT)', mem: 30 };
    const ws = { reqs: n * evPerHr / 3600, ping: n / 30, gw: Math.ceil(n / 250000), lat: 'RTT/2', mem: 12 };
    return { lp, ws };
  };

  const api = { Eng, D, Storm, hashOf };
  if (typeof window !== 'undefined') { (window.GDEngines = window.GDEngines || {}).sync = api; }

  /* ================================================================== */
  /* Page                                                                */
  /* ================================================================== */
  const style = () => `<style>
    ${M} .sy-opts { display: flex; flex-wrap: wrap; gap: 6px 16px; margin: 6px 0; font-size: 13px; }
    ${M} .sy-opts label { display: inline-flex; gap: 6px; align-items: center; cursor: pointer; }
    ${M} .sy-scn { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; }
    ${M} .sy-devs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin: 8px 0; }
    @media (max-width: 1000px) { ${M} .sy-devs { grid-template-columns: 1fr; } }
    ${M} .sy-dev { background: var(--bg2); border: 2px solid var(--border); border-radius: 10px; padding: 8px 10px; font-size: 12.5px; }
    ${M} .sy-dev.off { border-color: var(--dim); opacity: .78; background: repeating-linear-gradient(45deg, var(--bg2), var(--bg2) 8px, #141c30 8px, #141c30 16px); }
    ${M} .sy-dev h5 { margin: 0 0 4px; display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 13.5px; }
    ${M} .sy-files { min-height: 128px; max-height: 190px; overflow: auto; border: 1px solid #1e293b; border-radius: 6px; margin: 6px 0; background: #0a1226; }
    ${M} .sy-f { display: flex; justify-content: space-between; gap: 6px; padding: 2px 6px; font-family: var(--mono); font-size: 11.5px; cursor: pointer; border-bottom: 1px solid #131c33; }
    ${M} .sy-f:hover { background: #16213a; } ${M} .sy-f.sel { background: #1e3a8a55; outline: 1px solid var(--accent); }
    ${M} .sy-f .h { color: var(--dim); } ${M} .sy-f.new .t { color: var(--warn); } ${M} .sy-f.mod .t { color: var(--orange); } ${M} .sy-f.del .t { color: var(--bad); text-decoration: line-through; } ${M} .sy-f.cc .t { color: #f0abfc; }
    ${M} .sy-bt { display: flex; flex-wrap: wrap; gap: 4px; }
    ${M} .sy-tag { display: inline-block; font-size: 10.5px; font-weight: 700; padding: 0 6px; border-radius: 8px; border: 1px solid var(--border); background: var(--panel2); }
    ${M} .sy-tag.g { color: #bbf7d0; background: #14532d; border-color: #166534; } ${M} .sy-tag.r { color: #fecaca; background: #7f1d1d; border-color: #991b1b; } ${M} .sy-tag.y { color: #fef08a; background: #422006; border-color: #854d0e; }
    ${M} .sy-srv { display: grid; grid-template-columns: 1.2fr 1fr; gap: 10px; margin: 8px 0; }
    @media (max-width: 1000px) { ${M} .sy-srv { grid-template-columns: 1fr; } }
    ${M} table.sy-t { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 11.5px; }
    ${M} table.sy-t td, ${M} table.sy-t th { padding: 2px 6px; border-bottom: 1px solid #1e293b; text-align: left; }
    ${M} table.sy-t th { color: var(--muted); font-weight: 600; }
    ${M} .sy-box { background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; font-size: 12.5px; }
    ${M} .sy-lag { height: 8px; background: #0a1226; border-radius: 4px; overflow: hidden; margin: 3px 0 6px; } ${M} .sy-lag i { display: block; height: 100%; background: var(--accent); transition: width .3s; }
    ${M} canvas.sy-ch { width: 100%; height: 170px; margin-top: 6px; }
    ${M} .sy-strip { display: flex; height: 22px; background: #0a1226; border: 1px solid var(--border); border-radius: 5px; overflow: hidden; margin: 3px 0 8px; }
    ${M} .sy-strip i { display: block; height: 100%; border-right: 1px solid #0a1226; box-sizing: border-box; min-width: 1px; }
    ${M} .sy-strip i.re { background: #166534; } ${M} .sy-strip i.nw { background: #dc2626; }
    ${M} .sy-bar { display: grid; grid-template-columns: 170px 1fr 120px; gap: 8px; align-items: center; margin: 5px 0; font-size: 12.5px; }
    ${M} .sy-bar .b { height: 16px; background: #0a1226; border-radius: 4px; overflow: hidden; } ${M} .sy-bar .b i { display: block; height: 100%; transition: width .3s; }
  </style>`;

  const fmtB = (b) => (b >= 1099511627776 ? (b / 1099511627776).toFixed(1) + ' TiB' : b >= 1073741824 ? (b / 1073741824).toFixed(1) + ' GiB' : b >= 1048576 ? (b / 1048576).toFixed(2) + ' MiB' : b >= 1024 ? (b / 1024).toFixed(1) + ' KiB' : Math.round(b) + ' B');

  const body = () => `
    <h2>Why sync is the hardest client problem</h2>
    <p>Upload and download are <em>one-shot</em>. Sync is a <b>never-ending two-way reconciliation</b> between a server tree and N
    device trees that can be offline for weeks, edited concurrently and killed mid-write. The engine must make every device converge to
    the server's tree <b>without losing a byte of user data</b> and without hammering the backend while idle.</p>
    ${c.table(['Invariant', 'What it means', 'Mechanism'], [
      ['Convergence', 'After quiescence every device == server tree', 'server is the single ordering authority; devices apply the feed'],
      ['No silent data loss', 'concurrent edits never overwrite each other', '<b>conflict copies</b> + optimistic concurrency (<span class="mono">baseVer</span>)'],
      ['Idempotent / at-least-once', 'a crash or replay never corrupts state', 'apply = "make local match server @ ver"; cursor advanced <i>after</i> apply'],
      ['Cheap when idle', 'S4: 50 M DAU ≈ 100 M devices, ~0 requests while nothing changes', 'push notification + cursor, not polling the tree'],
      ['Cheap when busy', 'edit 1 page of a 2 GB file ≠ re-upload 2 GB', 'content-defined chunks, delta, rename-by-hash'],
    ])}
    ${c.diagram(`  Device A (laptop)            Server (control plane)                 Device B (phone)
  ┌────────────────┐  push   ┌───────────────────────────┐  notify   ┌────────────────┐
  │ fs watcher     │ ──────▶ │ files (metadata, ver)      │ ────────▶ │ cursor = 4812  │
  │ state DB (SQL) │  commit │ changes  (cid, id, kind)   │ ◀──────── │ GET /changes   │
  │ cursor = 4812  │ ◀────── │ per-user monotonic log     │  pull     │  ?cursor=4812  │
  └────────────────┘  pull   └───────────────────────────┘           └────────────────┘
        bytes go direct to/from the blob store (signed URLs) — see the upload pipeline`, 'Sync = metadata feed (small) + blob transfer (big), kept separate')}

    <h2>The change feed and cursors</h2>
    <p>The server appends one row per mutation to a <b>per-user monotonic log</b>. A device remembers the last <span class="mono">change_id</span> it
    applied — its <b>cursor</b>. Catching up is <span class="mono">GET /changes?cursor=N</span>: a range scan on the primary key, O(missed changes), independent of tree size.</p>
    ${c.steps([
      { title: 'Commit appends to the feed', html: 'Same transaction that bumps <span class="mono">files.version</span> inserts <span class="mono">(owner_id, change_id, file_id, kind)</span>. No change without a feed row, no feed row without a change.' },
      { title: 'Notify, don\'t send data', html: 'A tiny "owner 42 advanced to 4813" ping goes to the sync fleet → devices. The ping can be lost; the cursor makes that harmless.' },
      { title: 'Device pulls from its cursor', html: '<span class="mono">GET /changes?cursor=4812&amp;limit=500</span> → entries + <span class="mono">next_cursor</span>. Entries are <b>compacted per file</b>: only the latest state of each file id matters.' },
      { title: 'Apply idempotently, then persist the cursor', html: 'Download missing chunks, rename/delete locally, update the state DB. Cursor is written <b>last</b> — crash before it ⇒ replay, and replay is a no-op.' },
      { title: 'Push local edits with a base version', html: 'Client sends <span class="mono">If-Match: baseVer</span>. Server rejects stale writes (412) → the client makes a <b>conflict copy</b>.' },
    ])}
    ${c.code(`-- the feed (S1..S3 per owner shard)
CREATE TABLE changes (
  owner_id  BIGINT NOT NULL,
  change_id BIGINT NOT NULL,          -- gap-free per owner, assigned by the owner's single writer
  file_id   UUID   NOT NULL,
  kind      TEXT   NOT NULL,          -- create|update|move|trash|delete|share
  actor_dev TEXT,                     -- device that caused it (echo suppression)
  ts        TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (owner_id, change_id));

-- GET /changes?cursor=4812&limit=500  → one index range scan
SELECT change_id, file_id, kind, actor_dev FROM changes
 WHERE owner_id = $1 AND change_id > $2 ORDER BY change_id LIMIT 500;`, { lang: 'sql', title: 'changes feed + pull query' })}
    ${c.code(`// client pull loop (JS) — compacts, applies idempotently, advances cursor last
async function pull(dev) {
  for (;;) {
    const { entries, next, more, gone } = await api.get('/changes', { cursor: dev.cursor, limit: 500 });
    if (gone) return fullResync(dev);                  // 410: cursor older than feed retention
    for (const id of new Set(entries.map(e => e.file_id))) {
      const remote = await api.getMeta(id);            // current truth, not the historical event
      await applyToLocal(dev, remote);                 // "make local match remote @ version"
    }
    await db.run('UPDATE kv SET v=? WHERE k="cursor"', next);   // persist AFTER applying
    dev.cursor = next;
    if (!more) return;
  }
}`, { lang: 'js', title: 'client/pull.js' })}
    ${c.details('Hard part: change_id assigned in one order, committed in another (cursor skips rows)', `
      <p>With a <span class="mono">BIGSERIAL</span> two concurrent transactions can take ids 101 and 102, and <b>102 commits first</b>. A device that reads
      <span class="mono">change_id &gt; 99</span> now sees 102, sets cursor = 102 — and <b>never sees 101</b> when it commits. A silent, permanent divergence.</p>
      <ul><li><b>Single writer per owner</b> (S3+): the owner's shard leader assigns <span class="mono">change_id</span> inside the commit critical section ⇒ ids become visible in order.</li>
      <li><b>Safe watermark</b>: serve only <span class="mono">change_id ≤ min(in-flight id) − 1</span> (Postgres: <span class="mono">pg_snapshot_xmin</span>); late rows get picked up on the next poll.</li>
      <li><b>Spanner</b> (S5): cursor = commit timestamp; reads at a timestamp are consistent by construction (TrueTime wait guarantees order).</li></ul>`)}

    ${c.lab('Lab 1 — Multi-device sync simulator', 'Three devices, one server with a change feed and a per-device cursor. Create / edit / rename / move / delete on any device, go offline, press <b>Sync</b>, and watch the feed, cursors, conflict copies and rename detection. The scenario buttons run scripted situations. Everything below is the real engine code that the node tests exercise (60 randomized convergence runs).', `
      <div class="sy-opts">
        <label><input type="checkbox" id="sy-o-rename" checked> rename/move detection by content hash</label>
        <label><input type="checkbox" id="sy-o-echo" checked> client echo suppression</label>
        <label><input type="checkbox" id="sy-o-noop" checked> server no-op detection</label>
        <label><input type="checkbox" id="sy-o-auto"> auto-sync (2 s)</label>
      </div>
      <div class="sy-scn">
        <button class="btn btn-sm btn-primary" id="sy-sc-conflict">▶ Offline conflict</button>
        <button class="btn btn-sm btn-primary" id="sy-sc-rename">▶ Rename a 40 KB file</button>
        <button class="btn btn-sm btn-primary" id="sy-sc-folder">▶ Move a whole folder</button>
        <button class="btn btn-sm btn-primary" id="sy-sc-echo">▶ Echo loop (protections off)</button>
        <button class="btn btn-sm btn-primary" id="sy-sc-offline">▶ Offline catch-up</button>
        <button class="btn btn-sm btn-ghost" id="sy-reset">↺ Reset</button>
      </div>
      <div class="sy-devs" id="sy-devs"></div>
      <div class="sy-srv" id="sy-srv"></div>
      <div id="sy-log" style="max-height:230px;overflow:auto"></div>`)}

    <h2>Conflicts, renames and echoes</h2>
    <p>Three behaviours separate a toy sync client from Drive: what happens when two devices edit, how a rename is recognised, and how the client avoids reacting to its own writes.</p>
    ${c.tabs([
      { label: 'Conflict copies', html: `
        <p>Two writers, one base version. The first commit wins; the second gets <b>412 stale</b>. The loser's bytes are <i>never</i> discarded:</p>
        ${c.diagram(`  v1 ── A edits offline ─────────▶ A pushes (baseVer=1) ✓ → v2
   └─ B edits offline ─────────▶ B pushes (baseVer=1) ✗ 412
                                  B: rename local  plan.txt → "plan (conflict copy B).txt"
                                  B: download v2  → plan.txt
                                  B: push the copy as a NEW file (v1)
  result everywhere: plan.txt (A's text)  +  plan (conflict copy B).txt (B's text)`)}
        <p>Merge-capable formats (Docs, Sheets) never reach this path — they use OT/CRDT. Opaque files (.psd, .zip) need the copy.</p>
        ${c.proscons(['Zero data loss, trivial to reason about', 'Works for any file type'], ['User must reconcile by hand', 'Conflict copies pile up if clients are sloppy about base versions'])}` },
      { label: 'Rename / move detection', html: `
        <p>A file watcher usually reports <i>delete + create</i>. Without detection a rename of a 10 GB video re-uploads 10 GB, assigns a <b>new file_id</b> (shares, comments and version history are lost). Detection matches the missing node with a new path of <b>identical content hash</b>:</p>
        ${c.code(`def plan(fs, state_db):
    by_path = {n.path: n for n in state_db}
    created = [p for p in fs if p not in by_path]                 # untracked paths
    missing = [n for n in state_db if n.path not in fs]            # tracked but gone
    moves = []
    for m in missing:
        cands = [p for p in created if fs[p].hash == m.hash and p not in used]
        if cands:                                                  # prefer same basename (a move over a rename)
            p = next((x for x in cands if basename(x) == basename(m.path)), cands[0])
            moves.append(Move(m.file_id, p)); used.add(p)
    # folders: a missing folder matches a created folder iff EVERY descendant maps to the same relative path + hash
    return moves, [p for p in created if p not in used], [n for n in missing if n.file_id not in moved]`, { lang: 'python', title: 'rename detection (state DB diff)' })}
        <p>Real clients also use inode / file-id (NTFS file reference, macOS fileID) when the OS exposes it; hash matching is the portable fallback. A folder move is <b>one</b> metadata call: children are implicit.</p>` },
      { label: 'Echo suppression & loops', html: `
        <p>The client writes a downloaded file → its own watcher fires → "modified!" → upload → server version bump → feed entry → pull → write… <b>an infinite loop</b> that burns battery, bandwidth and quota. Defence in depth:</p>
        ${c.table(['Layer', 'Where', 'How'], [
          ['1. Self-origin skip', 'client', 'feed entry carries <span class="mono">actor_dev</span>; if state DB already at that version, skip'],
          ['2. Applied-hash registry', 'client', 'before writing a downloaded file record <span class="mono">(path, hash)</span>; watcher events matching it are dropped'],
          ['3. No-op commit', 'server', 'update whose content hash == head ⇒ return 200, <b>no new version, no feed row</b>'],
          ['4. Rate limiter', 'server', 'per-device write budget; repeated identical writes trip the breaker'],
        ])}
        <p>Turn layers 1 and 3 off in <b>Lab 1</b> and run "Echo loop": the feed grows without any user edit.</p>` },
    ])}

    <h2>Delta / block-level sync</h2>
    <p>A 2 GB database file where one page changes should cost <b>kilobytes</b>, not 2 GB. Three techniques, increasing in cleverness:</p>
    ${c.table(['Technique', 'Idea', 'Weakness'], [
      ['Fixed-size blocks', 'split at 4 MiB boundaries, upload only blocks whose hash changed', '<b>insert 1 byte at the front → every boundary shifts → everything "changed"</b>'],
      ['Content-defined chunking (CDC)', 'cut where a rolling (Gear/Rabin) hash hits a pattern ⇒ boundaries follow content', 'avg ≈ 4 MiB; needs chunk-hash lookup (this is Drive\'s dedup unit, module 07)'],
      ['rsync-style delta', 'receiver sends weak+strong signatures per block, sender slides a rolling checksum over the new file → copy/literal ops', 'needs the old version + CPU; signature round-trip; best for in-place edits of large files'],
    ])}
    ${c.lab('Lab 2 — How many bytes does an edit cost?', 'A 256 KiB file (scaled 1:1000 — think of 256 MiB with 4 MiB chunks). Pick an edit; compare <b>whole file</b>, <b>fixed blocks</b>, <b>CDC</b> and <b>rsync delta</b>. Green = reused chunk, red = bytes that must be sent. The delta is applied and verified byte-for-byte.', `
      <div class="controls">
        <label>Edit <select id="sy-d-kind"><option value="append">append</option><option value="prepend" selected>insert at front</option><option value="insert">insert in middle</option><option value="overwrite">overwrite in place</option><option value="delete">delete a range</option></select></label>
        <label>Edit size <input type="range" id="sy-d-size" min="1" max="8192" value="100"> <span class="control-val" id="sy-d-sizev">100 B</span></label>
        <label>Block / avg chunk <select id="sy-d-blk"><option>512</option><option selected>1024</option><option>2048</option><option>4096</option></select> B</label>
        <button class="btn btn-sm btn-primary" id="sy-d-run">Re-roll edit</button>
      </div>
      <div id="sy-d-out"></div>`)}

    <h2>The notification channel: long-poll vs WebSocket</h2>
    <p>Pulling every 5 s from 100 M devices is 20 M req/s of mostly-empty responses. Instead the device keeps <b>one connection</b> to the sync fleet and the server pushes a
    <i>hint</i> ("your cursor is stale"). Two transports:</p>
    ${c.table(['', 'Long-poll (HTTP)', 'WebSocket / gRPC stream'], [
      ['Mechanism', 'GET /poll?cursor=N held ≤ 60 s; respond on change or timeout; client re-polls', 'one upgraded TCP connection; server pushes frames; ping every 30 s'],
      ['Firewall / proxy', 'works everywhere (plain HTTP)', 'some corporate proxies break upgrades → fall back to long-poll'],
      ['Idle cost / conn', 'one request per 60 s (headers ≈ 800 B, TLS session reuse)', 'one 2-byte ping per 30 s'],
      ['Event latency', 'RTT/2 + gap between polls', 'RTT/2'],
      ['Server state', 'held request (cheap, but LB timeouts / buffering matter)', '≈ 10–15 KB per socket in the gateway'],
    ])}
    <p>The dangerous moment is not steady state — it is <b>the reconnect storm</b>: a gateway deploy or zone blip drops 5 M sockets and every client reconnects at once. Each reconnect costs a TLS handshake + auth + presence write + a <b>cursor catch-up query</b>.</p>
    ${c.lab('Lab 3 — Reconnect storm & cursor catch-up', 'A gateway cluster dies at t = 0 and all N devices reconnect. The server can accept <i>cap</i> new connections per second and answer <i>catch-up</i> queries (<span class="mono">changes since cursor</span>) at a limited rate. Compare synchronized retries against exponential backoff + full jitter. "Congestion collapse" models the real effect: handshakes consume CPU, so overload reduces useful throughput.', `
      <div class="controls">
        <label>Devices <select id="sy-s-n"><option value="5000">5 K</option><option value="20000" selected>20 K</option><option value="100000">100 K</option></select></label>
        <label>Accept cap <input type="range" id="sy-s-cap" min="200" max="4000" step="100" value="1000"> <span class="control-val" id="sy-s-capv">1000 conn/s</span></label>
        <label>Catch-up cap <input type="range" id="sy-s-cu" min="500" max="8000" step="250" value="3000"> <span class="control-val" id="sy-s-cuv">3000 q/s</span></label>
      </div>
      <div class="sy-opts">
        <label><input type="checkbox" id="sy-s-jit"> full jitter</label>
        <label><input type="checkbox" id="sy-s-bo"> exponential backoff (1 s → 30 s)</label>
        <label><input type="checkbox" id="sy-s-col" checked> congestion collapse when overloaded</label>
        <button class="btn btn-sm btn-primary" id="sy-s-run">💥 Crash gateways &amp; reconnect</button>
        <button class="btn btn-sm btn-ghost" id="sy-s-both">Compare naive vs jitter+backoff</button>
      </div>
      <div class="grid-2"><div><div class="small muted">Devices fully caught up (%)</div><canvas class="sy-ch" id="sy-s-c1"></canvas></div>
      <div><div class="small muted">Connection attempts per second vs server capacity</div><canvas class="sy-ch" id="sy-s-c2"></canvas></div></div>
      <div id="sy-s-stats" style="margin-top:8px"></div>
      <h4 style="margin:12px 0 4px">Steady state at fleet scale <select id="sy-s-fleet"><option value="2e5">S2 · 200 K sockets</option><option value="5e6">S3 · 5 M</option><option value="5e7" selected>S4 · 50 M</option><option value="2.5e8">S5 · 250 M</option></select></h4>
      <div id="sy-s-cmp"></div>`)}
    ${c.code(`// reconnect with full jitter + cursor catch-up (client)
let attempt = 0;
async function connect() {
  const ws = new WebSocket(url);
  ws.onopen  = async () => { attempt = 0; await catchUp(); };       // cursor ⇒ nothing is lost while down
  ws.onmessage = (m) => { if (m.data.type === 'dirty') pull(); };    // hint only; data comes from /changes
  ws.onclose = () => setTimeout(connect, Math.random() * Math.min(30000, 1000 * 2 ** attempt++));
}
async function catchUp() { await pull(); }                            // GET /changes?cursor=<persisted>`, { lang: 'js', title: 'client/connect.js' })}
    ${c.code(`// gateway: shed load instead of collapsing (Go-flavoured pseudocode)
func (g *Gateway) Accept(c net.Conn) {
    if !g.limiter.Allow() {                    // token bucket on NEW connections
        c.Write(retryAfter(rand.Intn(30)+1))    // tell the client when to come back (server-side jitter!)
        c.Close(); return
    }
    go g.handshakeAndServe(c)                   // TLS + auth + presence + catch-up
}`, { lang: 'go', title: 'gateway/accept.go' })}

    <h2>The local state DB</h2>
    <p>The client's <b>truth about what it has already synced</b> lives in an embedded SQLite file — <i>not</i> in the file system. Everything the engine does is a diff between three views:
    <b>(fs now) vs (state DB = last synced state) vs (server feed)</b>.</p>
    ${c.code(`-- client-side SQLite (desktop) ; Core Data / Room on mobile
CREATE TABLE nodes (
  file_id    TEXT PRIMARY KEY,          -- server id ("f12")
  parent_id  TEXT, name TEXT NOT NULL,
  path       TEXT NOT NULL,             -- cached full path
  is_folder  INTEGER NOT NULL,
  hash       TEXT,                      -- content hash at last sync  (the BASE for 3-way diff + rename detection)
  version    INTEGER NOT NULL,          -- server version at last sync (baseVer for If-Match)
  inode      INTEGER, mtime_ns INTEGER, size INTEGER,   -- cheap "did it change?" pre-check, avoids re-hashing
  state      TEXT NOT NULL              -- synced | dirty | uploading | downloading | conflict
);
CREATE UNIQUE INDEX nodes_path ON nodes(path);
CREATE INDEX nodes_hash ON nodes(hash);                       -- rename detection
CREATE TABLE journal (seq INTEGER PRIMARY KEY, op TEXT, file_id TEXT, state TEXT, tmp_path TEXT);  -- crash recovery
CREATE TABLE kv (k TEXT PRIMARY KEY, v);                      -- cursor, account, last_full_scan`, { lang: 'sql', title: 'client state DB' })}
    ${c.lab('Lab 4 — State DB explorer + crash recovery', 'Reads the live devices from <b>Lab 1</b>. Pick a device and a table; the <span class="mono">pending_ops</span> view is what the next push would do. Press <b>kill -9 mid-download</b> to see a half-written <span class="mono">.tmp</span> file, a <span class="mono">started</span> journal row and a cursor that did not move — then <b>restart</b> and watch the replay converge.', `
      <div class="controls">
        <label>Device <select id="sy-x-dev"><option>A</option><option>B</option><option selected>C</option></select></label>
        <label>Table <select id="sy-x-tab"><option value="nodes">nodes</option><option value="pending">pending_ops (derived)</option><option value="hash">nodes GROUP BY hash (rename index)</option><option value="journal">journal</option><option value="kv">kv</option><option value="fs">files on disk</option></select></label>
        <button class="btn btn-sm btn-danger" id="sy-x-crash">💥 kill -9 mid-download</button>
        <button class="btn btn-sm btn-good" id="sy-x-restart">♻ restart &amp; recover</button>
      </div>
      <div id="sy-x-view" class="sy-box" style="overflow:auto;max-height:260px"></div>`)}

    <h2>Sync at every stage (S1 → S5)</h2>
    ${c.table(['Stage', 'Change feed', 'Notification', 'What breaks next'], [
      ['S1 · 10 K', '<span class="mono">changes</span> table in Postgres, devices poll <span class="mono">GET /changes</span> every 30 s (≈ 100 req/s)', 'none — polling', 'polling load grows linearly with devices; 30 s latency'],
      ['S2 · 1 M', 'same table, replicas serve reads (<span class="mono">min_change_id</span> token for read-your-writes)', 'long-poll service on Redis pub/sub (<span class="mono">notify:{owner}</span>)', 'one Redis, 200 K sockets; deploys drop everyone'],
      ['S3 · 20 M', 'per-owner log on the owner shard (single writer ⇒ ordered ids); Kafka for fan-out consumers', 'WebSocket gateways, fan-out by owner shard', 'hot shared drives: 10 K members ⇒ 10 K devices each time'],
      ['S4 · 200 M', 'compacted per-file feed, retention 30 d + <span class="mono">410 Gone</span> → full resync from snapshot', '<b>sync fleet</b>: millions of sockets, presence store (device → gateway, last_cursor), batching/coalescing', 'region outage, reconnect storms'],
      ['S5 · 1 B', 'Spanner: cursor = commit timestamp, change log interleaved under the user/drive', 'regional gateways, geo-DNS, server-directed backoff (Retry-After), cell-local fan-out', 'cost of idle sockets → mobile uses OS push (APNs/FCM) instead of sockets'],
    ])}

    <h2>Failure scenarios</h2>
    ${c.scenario({ title: 'Reconnect storm after a gateway deploy', severity: 'critical',
      context: 'S4. A rolling deploy restarts all 400 gateways in 2 minutes; 40 M sockets drop.',
      symptoms: ['Connection attempts spike to 20× steady state', 'Auth + presence store CPU 100 %, TLS handshake p99 > 10 s', 'Even after the deploy ends, sync latency stays at minutes'],
      rootCause: 'Clients retry on a fixed 1 s timer — retries are synchronised waves. Overload makes handshakes slower, so more clients time out and retry: a <b>metastable failure</b>.',
      impact: 'Sync is effectively down; devices that reconnect are re-queued behind retries; cursor catch-up queries pile on the feed DB.',
      solutions: [
        { name: 'Backoff + full jitter in the client', how: 'delay = rand(0, min(30 s, 1 s·2^attempt)). Spreads load over the window; demonstrated in Lab 3.', pros: ['Costs nothing', 'Self-stabilising'], cons: ['Slow tail for unlucky clients'], when: 'Always — ship it in v1.' },
        { name: 'Server-directed backoff + connection draining', how: 'Gateways drain in batches (1 % per minute), send <span class="mono">Retry-After</span> with random value, rate-limit NEW connections with a token bucket.', pros: ['Deterministic, no client update needed to retune'], cons: ['Needs gateway support'], when: 'Large fleets.' },
        { name: 'Cheap resume', how: 'Session tickets (TLS resumption), reconnect token that skips auth; catch-up served from a cache of per-owner head cursors (no DB hit when cursor == head).', pros: ['Cuts per-connect CPU 5–10×'], cons: ['Token revocation complexity'], when: 'S4+.' },
      ], takeaway: 'Idle is cheap; <b>reconnect is the expensive moment</b>. Design the fleet for the storm, not the steady state.' })}
    ${c.scenario({ title: 'Sync loop burns a user\'s quota and battery', severity: 'high',
      context: 'A new desktop client writes downloaded files with a temp-file + rename. The OS watcher reports a "create" for each.',
      symptoms: ['Version count of a 50 MB file reaches 4 000 overnight', 'Device CPU/fan constantly on, change feed grows with no user activity'],
      rootCause: 'No echo suppression: own writes are treated as user edits, the server bumps versions even for identical bytes.',
      impact: 'Quota consumed by versions, backend QPS multiplied, other devices re-download forever.',
      solutions: [
        { name: 'Applied-hash registry + self-origin skip', how: 'Record (path, hash) before writing; ignore watcher events that match; skip feed entries already at local version.', pros: ['Fixes the loop at the source'], cons: ['Registry must survive crashes (journal)'], when: 'Client — mandatory.' },
        { name: 'Server no-op commit + per-device write budget', how: 'Identical content hash ⇒ 200 with no new version. Budget: 30 writes/min/file then 429.', pros: ['Protects against buggy old clients'], cons: ['Extra hash compare per commit'], when: 'Server — mandatory second line.' },
      ], takeaway: 'Make "apply remote change" and "detect local change" agree on one definition of state: the state DB.' })}
    ${c.scenario({ title: 'Rename of a 10 GB folder re-uploads everything', severity: 'medium',
      context: 'A user renames <span class="mono">Footage/</span> (10 GB, 800 files). The client was written as "scan fs, diff by path".',
      symptoms: ['Upload progress 0 → 10 GB after a rename', 'All shares, comments, links on those files vanish (new file ids)'],
      rootCause: 'Path is used as identity, so a rename = delete + create.',
      impact: 'Hours of upload, broken sharing, duplicate version history.',
      solutions: [
        { name: 'Stable ids + hash/inode matching', how: 'Match missing nodes to new paths by inode or content hash; a folder matches if all descendants map. Emit ONE move per folder.', pros: ['0 bytes, ids stable'], cons: ['Ambiguity with duplicate files (pick same basename first)'], when: 'Always.' },
        { name: 'OS change journal', how: 'NTFS USN journal / FSEvents / inotify rename cookies give the rename directly.', pros: ['Exact'], cons: ['Not available for all volumes/network drives; events can overflow → fallback needed'], when: 'Primary signal, hash match as the fallback.' },
      ], takeaway: 'Identity must be the <b>file_id</b>, never the path.' })}
    ${c.scenario({ title: 'Cursor expired: the laptop was off for 6 weeks', severity: 'medium',
      context: 'Feed retention is 30 days (compaction). The device presents <span class="mono">cursor=1200</span>; the oldest retained entry is 90 000.',
      symptoms: ['Server answers 410 Gone', 'Naive client re-lists 1 M files and re-downloads what it already has'],
      rootCause: 'The log cannot answer "what changed since 1200" any more.',
      impact: 'Full resync storm if many devices come back after a holiday.',
      solutions: [
        { name: 'Snapshot resync using the state DB', how: 'Take cursor_now FIRST, page the full tree (keyset), diff against state DB by (file_id, version, hash); only transfer differences; then continue from cursor_now.', pros: ['Bytes transferred = real delta'], cons: ['O(tree) metadata reads'], when: 'Standard fallback.' },
        { name: 'Per-device checkpoints / longer retention for few-device users', how: 'Retain feed until every known device has passed it, capped at 90 d.', pros: ['Avoids most 410s'], cons: ['Storage for abandoned devices'], when: 'Cheap — feed rows are tiny.' },
      ], takeaway: 'Take the new cursor <b>before</b> listing, so changes during the listing are replayed, never missed.' })}

    <h2>Interview deep dive</h2>
    ${c.dialogue([
      { who: 'i', text: 'Design the sync between a desktop client and the server. Two laptops and a phone share one folder.' },
      { who: 'bad', text: 'Every few seconds the client asks the server for the list of files, compares timestamps, and uploads or downloads whatever is newer.' },
      { who: 'note', text: 'Polling the full tree: O(tree) per device per poll, and "newer timestamp wins" silently destroys concurrent edits and breaks on clock skew.' },
      { who: 'c', text: 'I would separate <b>ordering</b> from <b>bytes</b>. The server keeps a per-user append-only change feed: each metadata commit gets a monotonically increasing change_id in the same transaction. A device stores a cursor and pulls <i>changes since cursor</i>, compacted per file. Bytes move via chunk manifests directly to blob storage.' },
      { who: 'i', text: 'Two devices edit the same file offline. Then?' },
      { who: 'c', text: 'Every push carries the <b>base version</b> the edit was made from; the server does optimistic concurrency. Loser gets 412, the client keeps its bytes as a "conflict copy" and downloads the winner. For Docs-type files we would not get here: they merge. Silent overwrite is the one outcome I refuse to ship.' },
      { who: 'i', text: 'How does the phone learn about it within 3 seconds without polling?' },
      { who: 'c', text: 'A notification channel: long-lived WebSocket to a sync gateway (long-poll fallback behind hostile proxies; APNs/FCM on mobile). It carries only a "dirty" hint — the cursor makes lost hints harmless, so the channel can be best-effort. The real risk is the reconnect storm, so: jittered exponential backoff, token-bucket on new connections, Retry-After, and cheap catch-up where cursor == head costs no DB read.' },
      { who: 'i', text: 'Your change_id comes from a sequence. Is the cursor safe?' },
      { who: 'c', text: 'Not with a plain sequence: id 101 can commit after 102, and a device that moved its cursor to 102 never sees 101. I would assign ids from the owner shard\'s single writer inside the commit section, or serve only up to a safe low-watermark; on Spanner the cursor is a commit timestamp.' },
      { who: 'good', text: 'Names the exact anomaly, three mitigations, and ties each to a stage — that is the staff signal.' },
      { who: 'i', text: 'User renames a 10 GB folder. What goes over the wire?' },
      { who: 'c', text: 'One move op. Identity is file_id, not path; the client matches missing nodes to new paths by inode or content hash and only if all descendants map. The feed carries one entry; every other device does a local rename.' },
    ], 'Mock interview — sync engine')}
    ${c.details('Follow-up: Which gets you the lower p99 sync latency — pushing the change payload in the notification or just a hint?', `
      <p>Payload-in-notification saves one RTT (~50–150 ms) but breaks: ordering (two events cross), size limits, fan-out cost ×bytes, and the ACL/permission check at push time. Hint + pull keeps the channel stateless and idempotent. A hybrid: include <span class="mono">head_change_id</span> so a device already at head−1 can apply a tiny inline diff.</p>`)}
    ${c.details('Follow-up: How does the first sync of 1 M files work without losing changes made during it?', `
      <p>1) Read <span class="mono">cursor_now</span> from the feed head <b>first</b>. 2) Page the tree with keyset pagination (parents before children, 5 K per page), writing nodes into the state DB in batches. 3) Download blobs by priority (recent / on-demand placeholders on desktop). 4) Start the normal pull from <span class="mono">cursor_now</span>: anything modified during the listing shows up as a feed entry and is applied idempotently.</p>`)}
    ${c.details('Follow-up: A shared drive with 20 K members gets one edit. What does the feed cost?', `
      <p>Per-user feeds ⇒ write amplification 20 K. Alternative: <b>one feed per shared drive</b> and each device tracks <i>(drive, cursor)</i> pairs; fan-out happens in the notification layer (one event → batched push to members' sockets), and the ACL filter runs at read time. Hot drives are then sharded by drive id with the feed as the unit (module 14).</p>`)}
    ${c.details('Follow-up: Case-insensitive file systems, Unicode normalisation, locked files, mtime resolution?', `
      <ul><li><b>Case</b>: macOS/Windows treat <span class="mono">A.txt</span> == <span class="mono">a.txt</span>; the server is case-preserving and must reject or rename clashes (<span class="mono">name_taken</span> → conflict copy).</li>
      <li><b>Unicode</b>: normalise NFC on the wire (macOS stores NFD) or every accented file looks renamed.</li>
      <li><b>Locked / mid-write files</b>: wait for quiescence (mtime stable ≥ 2 s) and compare size+mtime before and after hashing.</li>
      <li><b>mtime</b> only as a pre-filter for re-hashing; never as a conflict arbiter (clock skew).</li></ul>`)}

    ${c.quiz([
      { q: 'Why is the cursor written to the state DB only AFTER the changes are applied?', options: ['Performance', 'A crash between apply and cursor-write replays changes; replay is idempotent, so nothing is lost', 'SQLite requires it', 'To detect conflicts'], answer: 1, explain: 'At-least-once delivery + idempotent apply gives exactly-once effect. Writing the cursor first would silently skip changes after a crash.' },
      { q: 'Device A edits a file offline from v3; meanwhile v4 is committed by B. A syncs. What is correct?', options: ['A overwrites v4', 'The server drops A\'s edit', 'A gets 412 on baseVer=3, keeps its bytes as a conflict copy and takes v4', 'Last-modified-time decides'], answer: 2, explain: 'Optimistic concurrency + conflict copy guarantees zero data loss for opaque files.' },
      { q: 'Which edit makes FIXED-size block sync look the worst?', options: ['Append 100 bytes', 'Overwrite 100 bytes in place', 'Insert 100 bytes at the front', 'Touch (no change)'], answer: 2, explain: 'Insertion shifts every later boundary; CDC and rsync resynchronise on content (try it in Lab 2).' },
      { q: 'What is the most effective single fix for a reconnect storm?', options: ['More gateways only', 'Longer TCP timeouts', 'Exponential backoff with full jitter (plus server-side rate limiting of new connections)', 'Disable WebSockets'], answer: 2, explain: 'It de-synchronises retries so offered load ≤ capacity; capacity alone is not enough because overload lowers goodput.' },
      { q: 'Why match renames by content hash (or inode) instead of path?', options: ['Hashes are shorter', 'Path-as-identity turns rename into delete+create: re-upload and lost shares/versions', 'To save disk', 'The server requires it'], answer: 1, explain: 'Identity must be file_id; hash matching recovers it from a watcher that reports delete+create.' },
      { q: 'A plain BIGSERIAL change_id is used as cursor. What is the failure?', options: ['Overflow', 'Higher id commits before a lower one; a device that advanced past the gap never sees the lower row', 'Duplicate ids', 'Slow range scans'], answer: 1, explain: 'Use single-writer assignment, a safe watermark or commit timestamps.' },
      { q: 'Cursor 1200 is older than the retained feed (410 Gone). Best recovery?', options: ['Wipe the device', 'Take head cursor first, page the full tree and diff against the state DB, then continue from the head', 'Ignore', 'Replay the whole log'], answer: 1, explain: 'Snapshot diff transfers only real differences; taking the cursor first prevents missed changes.' },
    ])}
    ${c.takeaways([
      'Sync = <b>ordered metadata feed + per-device cursor</b>; bytes travel separately as chunks.',
      'Cursor advances <b>after</b> apply; apply is idempotent ⇒ crashes are boring.',
      'Optimistic concurrency (<span class="mono">baseVer</span>) + <b>conflict copies</b>: never overwrite silently.',
      'Identity = <span class="mono">file_id</span>; detect rename/move by inode or content hash; one move op per folder.',
      'Echo suppression in <b>four layers</b> (client skip, applied-hash registry, server no-op, rate limit).',
      'Notification carries a <b>hint</b>; the reconnect storm — not steady state — sizes the fleet: jitter, backoff, token buckets, cheap catch-up.',
      'Next: how the folder hierarchy itself scales → <a href="#/metadata-folder-tree-scaling">Metadata &amp; Folder-Tree Scaling</a>. Previous: <a href="#/upload-download-pipeline">Upload &amp; Download Pipeline</a>.',
    ])}
  `;

  /* ================================================================== */
  /* Lab wiring                                                          */
  /* ================================================================== */
  function wire(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const lg = sim.logger($('#sy-log'));
    const NAMES = { A: '💻 Laptop A', B: '📱 Phone B', C: '🖥️ Desktop C' };
    let W, cnt = 0; const sel = { A: null, B: null, C: null };
    const words = 'alpha beta gamma delta sigma omega report budget photo draft final notes plan'.split(' ');
    const makeText = (r, n) => { let s = ''; while (s.length < n) s += words[(r() * words.length) | 0] + ' '; return s.slice(0, n); };
    const rnd = rng32(42);

    function reset() {
      W = Eng.makeWorld({ renameDetect: $('#sy-o-rename').checked, echoSuppress: $('#sy-o-echo').checked, serverNoop: $('#sy-o-noop').checked });
      W.onLog = (k, m) => lg.log(m, k === 'ok' ? 'ok' : k === 'warn' ? 'warn' : k === 'err' ? 'err' : k === 'dim' ? 'dim' : 'info');
      for (const n of ['A', 'B', 'C']) Eng.addDevice(W, n);
      const A = W.devices.A;
      Eng.user.write(A, '/docs/plan.txt', makeText(rnd, 900)); Eng.user.write(A, '/docs/budget.csv', makeText(rnd, 700)); Eng.user.mkdir(A, '/photos');
      Eng.user.write(A, '/photos/trip.jpg', makeText(rnd, 40000));
      W.onLog = null; Eng.settle(W); for (const d of Object.values(W.devices)) { d.stats.up = d.stats.down = d.stats.calls = d.stats.echo = d.stats.conflicts = 0; }
      W.onLog = (k, m) => lg.log(m, k === 'ok' ? 'ok' : k === 'warn' ? 'warn' : k === 'err' ? 'err' : k === 'dim' ? 'dim' : 'info');
      lg.clear(); lg.log('Seeded: /docs/plan.txt, /docs/budget.csv, /photos/trip.jpg (40 KB) synced to all 3 devices.', 'dim');
      redraw();
    }
    const applyOpts = () => { W.opt.renameDetect = $('#sy-o-rename').checked; W.opt.echoSuppress = $('#sy-o-echo').checked; W.opt.serverNoop = $('#sy-o-noop').checked; };

    function devCard(d) {
      const pl = Eng.plan(W, d), byPath = new Map([...d.nodes.values()].map((n) => [n.path, n]));
      const rows = [];
      for (const p of [...d.folders].sort()) rows.push({ p, k: byPath.has(p) ? '' : 'new', folder: true });
      for (const [p, v] of [...d.fs].sort()) { const n = byPath.get(p); rows.push({ p, k: !n ? 'new' : n.hash !== hashOf(v) ? 'mod' : '', h: hashOf(v).slice(0, 6) }); }
      for (const n of pl.deletes) rows.push({ p: n.path, k: 'del', folder: n.folder });
      rows.sort((a, b) => a.p.localeCompare(b.p));
      const lag = W.server.cid - d.cursor;
      return `<div class="sy-dev ${d.online ? '' : 'off'}" data-dev="${d.name}">
        <h5><span>${NAMES[d.name]}</span><span><span class="sy-tag ${d.online ? 'g' : 'r'}">${d.online ? 'online' : 'offline'}</span></span></h5>
        <div class="small muted">cursor <b class="mono">${d.cursor}</b> / head <span class="mono">${W.server.cid}</span> ${lag ? `<span class="sy-tag y">${lag} behind</span>` : '<span class="sy-tag g">up to date</span>'}</div>
        <div class="sy-lag"><i style="width:${W.server.cid ? (100 * d.cursor / W.server.cid) : 100}%"></i></div>
        <div class="sy-files">${rows.map((r) => `<div class="sy-f ${r.k} ${/conflict copy/.test(r.p) ? 'cc' : ''} ${sel[d.name] === r.p ? 'sel' : ''}" data-dev="${d.name}" data-path="${c.esc(r.p)}"><span class="t">${r.folder ? '📁' : '📄'} ${c.esc(r.p)}</span><span class="h">${r.k === 'new' ? 'new' : r.k === 'mod' ? 'modified' : r.k === 'del' ? 'deleted' : r.h || ''}</span></div>`).join('') || '<div class="dim small" style="padding:6px">empty</div>'}</div>
        <div class="sy-bt">
          <button class="btn btn-xs" data-act="new" data-dev="${d.name}">+ file</button><button class="btn btn-xs" data-act="edit" data-dev="${d.name}">✎ edit</button>
          <button class="btn btn-xs" data-act="rename" data-dev="${d.name}">rename</button><button class="btn btn-xs" data-act="move" data-dev="${d.name}">move</button>
          <button class="btn btn-xs btn-danger" data-act="del" data-dev="${d.name}">🗑</button>
          <button class="btn btn-xs btn-ghost" data-act="toggle" data-dev="${d.name}">${d.online ? '✈ go offline' : '📶 go online'}</button>
          <button class="btn btn-xs btn-primary" data-act="sync" data-dev="${d.name}">⇅ Sync</button></div>
        <div class="small muted" style="margin-top:4px">⬆ ${fmtB(d.stats.up)} · ⬇ ${fmtB(d.stats.down)} · conflicts ${d.stats.conflicts} · echo skipped ${d.stats.echo}</div>
      </div>`;
    }
    function redraw() {
      applyOpts();
      $('#sy-devs').innerHTML = Object.values(W.devices).map(devCard).join('');
      const live = Eng.S.live(W).sort((a, b) => Eng.S.path(W, a.id).localeCompare(Eng.S.path(W, b.id)));
      const feed = W.server.feed.slice(-9).reverse();
      $('#sy-srv').innerHTML = `<div class="sy-box"><b>☁️ Server metadata</b> <span class="muted small">(${live.length} live items, head cursor ${W.server.cid})</span>
        <table class="sy-t"><tr><th>id</th><th>path</th><th>ver</th><th>hash</th></tr>${live.map((f) => `<tr><td>${f.id}</td><td>${c.esc(Eng.S.path(W, f.id))}</td><td>${f.ver}</td><td class="dim">${f.folder ? '—' : f.hash.slice(0, 6)}</td></tr>`).join('')}</table></div>
        <div class="sy-box"><b>📜 Change feed</b> <span class="muted small">(latest first)</span>
        <table class="sy-t"><tr><th>cid</th><th>kind</th><th>id</th><th>by</th></tr>${feed.map((e) => `<tr><td>${e.cid}</td><td>${e.kind}</td><td>${e.id}</td><td>${e.by}</td></tr>`).join('')}</table></div>`;
      renderExplorer();
    }

    function act(dn, a) {
      const d = W.devices[dn], p = sel[dn]; cnt++;
      if (a === 'toggle') { d.online = !d.online; lg.log(`${dn}: ${d.online ? 'back online' : 'offline — local edits will queue'}`, 'info'); }
      else if (a === 'sync') {
        if (!d.online) { lg.log(`${dn} is offline — nothing happens (edits stay queued in the fs / state DB diff)`, 'warn'); }
        else { const r = Eng.syncOnce(W, d); lg.log(`${dn}: sync finished in ${r.rounds} round(s)${r.looped ? ' — ⚠ LOOP DETECTED, aborted after 8 rounds' : ''}`, r.looped ? 'err' : 'dim'); }
      }
      else if (a === 'new') {
        const folder = p && d.folders.has(p) ? p : p ? dir(p) : '/docs';
        Eng.user.write(d, join(folder, `note-${cnt}.txt`), makeText(rnd, 600 + ((rnd() * 1500) | 0))); lg.log(`${dn}: (user) created note-${cnt}.txt in ${folder}`, 'dim');
      }
      else if (!p) lg.log('Select a file or folder in the device list first.', 'warn');
      else if (a === 'edit') { if (d.fs.has(p)) { Eng.user.write(d, p, d.fs.get(p) + ' [edit ' + cnt + ' by ' + dn + ']'); lg.log(`${dn}: (user) edited ${p}`, 'dim'); } else lg.log('Pick a file, not a folder.', 'warn'); }
      else if (a === 'rename') {
        const b = base(p), i = b.lastIndexOf('.'), nb = i > 0 && !d.folders.has(p) ? b.slice(0, i) + '-r' + cnt + b.slice(i) : b + '-r' + cnt, q = join(dir(p), nb);
        Eng.user.move(d, p, q); sel[dn] = q; lg.log(`${dn}: (user) renamed ${p} → ${q}`, 'dim');
      }
      else if (a === 'move') {
        const dirs = ['/', ...[...d.folders].filter((f) => !under(f, p))].filter((f) => f !== dir(p)), t = dirs[cnt % Math.max(1, dirs.length)];
        if (!t) return; const q = join(t, base(p)); if (d.fs.has(q) || d.folders.has(q)) { lg.log('Target name already exists.', 'warn'); return; }
        Eng.user.move(d, p, q); sel[dn] = q; lg.log(`${dn}: (user) moved ${p} → ${q}`, 'dim');
      }
      else if (a === 'del') { Eng.user.del(d, p); sel[dn] = null; lg.log(`${dn}: (user) deleted ${p}`, 'dim'); }
      redraw();
    }
    function under(p, pre) { return p === pre || p.startsWith(pre + '/'); }
    function dir(p) { return p.slice(0, p.lastIndexOf('/')) || '/'; }
    function base(p) { return p.slice(p.lastIndexOf('/') + 1); }
    function join(d, n) { return (d === '/' ? '' : d) + '/' + n; }

    $('#sy-devs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]'); if (b) return act(b.dataset.dev, b.dataset.act);
      const f = e.target.closest('.sy-f'); if (f) { sel[f.dataset.dev] = f.dataset.path; redraw(); }
    });
    for (const id of ['#sy-o-rename', '#sy-o-echo', '#sy-o-noop']) $(id).addEventListener('change', () => { applyOpts(); lg.log('Options changed: ' + [W.opt.renameDetect ? 'rename-detect' : '—', W.opt.echoSuppress ? 'echo-suppress' : '—', W.opt.serverNoop ? 'server-noop' : '—'].join(' / '), 'dim'); });
    $('#sy-reset').addEventListener('click', reset);

    const script = (title) => { reset(); $('#sy-o-auto').checked = false; lg.clear(); lg.log('▶ ' + title, 'info'); };
    $('#sy-sc-conflict').addEventListener('click', () => {
      script('Offline conflict: B goes offline, both edit /docs/plan.txt, A syncs first');
      const A = W.devices.A, B = W.devices.B; B.online = false; lg.log('B is offline.', 'dim');
      Eng.user.write(A, '/docs/plan.txt', A.fs.get('/docs/plan.txt') + ' — A: moved launch to May.'); Eng.user.write(B, '/docs/plan.txt', B.fs.get('/docs/plan.txt') + ' — B: added budget line.');
      lg.log('A and B each edited plan.txt from the same base version.', 'dim');
      Eng.syncOnce(W, A); B.online = true; lg.log('B back online → syncs.', 'dim'); Eng.syncOnce(W, B); Eng.settle(W);
      lg.log('Result: plan.txt holds A\'s text on all devices; B\'s text survives as a conflict copy that every device now has.', 'ok'); redraw();
    });
    $('#sy-sc-rename').addEventListener('click', () => {
      script('Rename /photos/trip.jpg (40 KB) → /photos/paris.jpg  [rename detection: ' + (W.opt.renameDetect ? 'ON' : 'OFF') + ']');
      const A = W.devices.A, up0 = A.stats.up, id = [...W.server.files.values()].find((f) => f.name === 'trip.jpg').id;
      Eng.user.move(A, '/photos/trip.jpg', '/photos/paris.jpg'); Eng.syncOnce(W, A); Eng.settle(W);
      const f = [...W.server.files.values()].find((x) => !x.deleted && x.name === 'paris.jpg');
      lg.log(`Bytes uploaded: ${fmtB(A.stats.up - up0)} · file_id ${id} → ${f.id} (${f.id === id ? 'identity preserved — shares/versions kept' : 'NEW id — shares & history lost'}). Toggle the option and run again.`, f.id === id ? 'ok' : 'err'); redraw();
    });
    $('#sy-sc-folder').addEventListener('click', () => {
      script('Move the whole /photos folder → /docs/photos');
      const A = W.devices.A, up0 = A.stats.up, n0 = A.stats.calls;
      Eng.user.move(A, '/photos', '/docs/photos'); Eng.syncOnce(W, A); Eng.settle(W);
      lg.log(`Bytes uploaded: ${fmtB(A.stats.up - up0)} · metadata calls: ${A.stats.calls - n0} · every other device renamed locally.`, 'ok'); redraw();
    });
    $('#sy-sc-echo').addEventListener('click', () => {
      script('Echo loop: client echo suppression AND server no-op detection switched OFF, then A edits one file');
      $('#sy-o-echo').checked = false; $('#sy-o-noop').checked = false; applyOpts();
      const A = W.devices.A, n0 = W.server.cid;
      Eng.user.write(A, '/docs/plan.txt', A.fs.get('/docs/plan.txt') + ' tweak');
      const r = Eng.syncOnce(W, A);
      lg.log(`One user edit produced ${W.server.cid - n0} feed entries (should be 1). ${r.looped ? 'Loop never settled — the client is fighting itself.' : ''}`, 'err');
      $('#sy-o-echo').checked = true; $('#sy-o-noop').checked = true; applyOpts(); lg.log('Protections re-enabled. Run the same edit again with them ON to compare.', 'dim'); redraw();
    });
    $('#sy-sc-offline').addEventListener('click', () => {
      script('Offline catch-up: C is offline while A creates 3 files, renames one and deletes one');
      const A = W.devices.A, C = W.devices.C; C.online = false;
      for (let i = 1; i <= 3; i++) Eng.user.write(A, `/docs/offline-${i}.txt`, makeText(rnd, 800));
      Eng.syncOnce(W, A); Eng.user.move(A, '/docs/offline-1.txt', '/docs/renamed-1.txt'); Eng.user.del(A, '/docs/budget.csv'); Eng.syncOnce(W, A);
      lg.log(`C cursor = ${C.cursor}, head = ${W.server.cid} → ${W.server.cid - C.cursor} entries missed. Press C ▸ "go online" ▸ Sync (or auto-sync).`, 'info'); redraw();
    });
    ctx.interval(() => { if ($('#sy-o-auto').checked) { for (const d of Object.values(W.devices)) if (d.online) Eng.syncOnce(W, d); redraw(); } }, 2000);

    /* ---- Lab 4: explorer ---- */
    function renderExplorer() {
      const d = W.devices[$('#sy-x-dev').value], tab = $('#sy-x-tab').value, V = $('#sy-x-view');
      const tbl = (h, rows) => `<table class="sy-t"><tr>${h.map((x) => `<th>${x}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((x) => `<td>${c.esc(String(x))}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${h.length}" class="dim">(0 rows)</td></tr>`}</table>`;
      if (tab === 'nodes') V.innerHTML = '<div class="small muted">SELECT * FROM nodes ORDER BY path;</div>' + tbl(['file_id', 'path', 'is_folder', 'hash', 'version', 'state'], [...d.nodes.values()].sort((a, b) => a.path.localeCompare(b.path)).map((n) => [n.id, n.path, n.folder ? 1 : 0, n.folder ? '' : n.hash.slice(0, 8), n.version || n.ver, !(n.folder ? d.folders.has(n.path) : d.fs.has(n.path)) ? 'missing' : (!n.folder && hashOf(d.fs.get(n.path)) !== n.hash ? 'dirty' : 'synced')]));
      else if (tab === 'pending') {
        const pl = Eng.plan(W, d), r = [];
        pl.folderMoves.forEach((m) => r.push(['move_folder', m.node.id, m.node.path + ' → ' + m.to, 'base v' + m.node.ver, '0 B']));
        pl.moves.forEach((m) => r.push(['move', m.node.id, m.node.path + ' → ' + m.to, 'base v' + m.node.ver, '0 B']));
        pl.creates.forEach((x) => r.push(['create', '—', x.path, '—', x.folder ? '0 B' : fmtB(d.fs.get(x.path).length)]));
        pl.mods.forEach((n) => r.push(['update', n.id, n.path, 'base v' + n.ver, fmtB(d.fs.get(n.path).length)]));
        pl.deletes.forEach((n) => r.push(['delete', n.id, n.path, 'base v' + n.ver, '0 B']));
        V.innerHTML = '<div class="small muted">derived: diff(fs, nodes) — exactly what the next push executes</div>' + tbl(['op', 'file_id', 'path', 'If-Match', 'bytes'], r);
      }
      else if (tab === 'hash') {
        const g = {}; for (const n of d.nodes.values()) if (!n.folder) (g[n.hash] = g[n.hash] || []).push(n.path);
        V.innerHTML = '<div class="small muted">SELECT hash, count(*), group_concat(path) FROM nodes GROUP BY hash — rename detection looks missing paths up here (index nodes_hash)</div>' + tbl(['hash', 'count', 'paths'], Object.entries(g).map(([h, ps]) => [h.slice(0, 8), ps.length, ps.join(', ')]));
      }
      else if (tab === 'journal') V.innerHTML = '<div class="small muted">SELECT * FROM journal; — non-empty after a crash</div>' + tbl(['seq', 'op', 'file_id', 'state', 'tmp_path'], d.journal.map((j) => [j.seq, j.op, j.id, j.state, j.tmp]));
      else if (tab === 'kv') V.innerHTML = '<div class="small muted">SELECT * FROM kv;</div>' + tbl(['k', 'v'], [['cursor', d.cursor], ['server_head (not stored)', W.server.cid], ['account', 'user@example.com']]);
      else V.innerHTML = '<div class="small muted">$ ls -R ~/Drive  (what the OS shows)</div>' + tbl(['path', 'size', 'hash'], [...d.folders].sort().map((p) => [p + '/', '—', '']).concat([...d.fs].sort().map(([p, v]) => [p, v.length + ' B', hashOf(v).slice(0, 8)])));
    }
    $('#sy-x-dev').addEventListener('change', renderExplorer); $('#sy-x-tab').addEventListener('change', renderExplorer);
    $('#sy-x-crash').addEventListener('click', () => {
      const d = W.devices[$('#sy-x-dev').value], A = W.devices.A; d.online = true; if (d === A) { lg.log('Pick device B or C for the crash demo (A produces the changes).', 'warn'); return; }
      for (let i = 0; i < 3; i++) Eng.user.write(A, `/docs/big-${++cnt}.bin`, makeText(rnd, 3000)); Eng.syncOnce(W, A);
      lg.log(`A pushed 3 files. ${d.name} starts pulling…`, 'info'); Eng.pull(W, d, { crashAfter: 1 }); $('#sy-x-tab').value = 'journal'; redraw();
    });
    $('#sy-x-restart').addEventListener('click', () => {
      const d = W.devices[$('#sy-x-dev').value]; Eng.recover(W, d); Eng.syncOnce(W, d); lg.log(`${d.name} converged: cursor=${d.cursor} (head ${W.server.cid}). Replay was idempotent.`, 'ok'); $('#sy-x-tab').value = 'nodes'; redraw();
    });

    /* ---- Lab 2: delta ---- */
    const SIZE = 262144; let baseBytes = D.gen(SIZE, 1), seedEdit = 100;
    function runDelta() {
      const kind = $('#sy-d-kind').value, es = +$('#sy-d-size').value, B = +$('#sy-d-blk').value;
      $('#sy-d-sizev').textContent = es + ' B';
      const nb = D.edit(baseBytes, kind, es, seedEdit);
      const fo = D.fixed(baseBytes, B), fn = D.fixed(nb, B), co = D.cdc(baseBytes, B), cn = D.cdc(nb, B);
      const fx = D.chunkDelta(fo, fn), cd = D.chunkDelta(co, cn);
      const sig = D.rsyncSig(baseBytes, B), ops = D.rsyncDelta(nb, sig), rs = D.deltaCost(ops, sig.nblocks);
      const okApply = Buffer_eq(D.apply(baseBytes, ops, B), nb);
      const strip = (newC, oldC) => { const have = new Set(oldC.map((x) => x.h)); return `<div class="sy-strip">${newC.map((x) => `<i class="${have.has(x.h) ? 're' : 'nw'}" style="width:${100 * x.len / nb.length}%"></i>`).join('')}</div>`; };
      const bar = (label, v, col, extra) => `<div class="sy-bar"><span>${label}</span><span class="b"><i style="width:${Math.max(0.6, 100 * Math.min(1, v / nb.length))}%;background:${col}"></i></span><span class="mono">${fmtB(v)} <span class="dim">${(100 * v / nb.length).toFixed(1)}%</span></span></div>`;
      $('#sy-d-out').innerHTML = `
        <div class="small muted">fixed blocks (${fn.length}) — red = must upload</div>${strip(fn, fo)}
        <div class="small muted">content-defined chunks (${cn.length}, avg ${fmtB(nb.length / cn.length)})</div>${strip(cn, co)}
        ${bar('Whole file', nb.length, '#64748b')}
        ${bar('Fixed blocks (' + fx.fresh + '/' + fx.total + ' new)', fx.bytes, '#ef4444')}
        ${bar('CDC (' + cd.fresh + '/' + cd.total + ' new)', cd.bytes, '#22c55e')}
        ${bar('rsync delta (' + rs.copies + ' copies, ' + fmtB(rs.lit) + ' literal)', rs.bytes, '#60a5fa')}
        <div class="small muted">Costs include manifest/hash lists (32 B per chunk) and rsync signatures (12 B per block). Delta reconstruction verified byte-for-byte: <b class="${okApply ? 'good' : 'bad'}">${okApply ? 'identical ✔' : 'MISMATCH ✘'}</b></div>`;
    }
    function Buffer_eq(a, b) { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }
    for (const id of ['#sy-d-kind', '#sy-d-size', '#sy-d-blk']) { $(id).addEventListener('input', runDelta); $(id).addEventListener('change', runDelta); }
    $('#sy-d-run').addEventListener('click', () => { seedEdit = (seedEdit * 31 + 7) % 100000; runDelta(); });

    /* ---- Lab 3: storm ---- */
    let prev = null;
    const params = (jit, bo) => ({ n: +$('#sy-s-n').value, cap: +$('#sy-s-cap').value, catchCap: +$('#sy-s-cu').value, jitter: jit, backoff: bo, collapse: $('#sy-s-col').checked, baseRetry: 1, maxRetry: 30, T: 120, missed: 40 });
    function drawStorm(runs) {
      const colors = ['#ef4444', '#22c55e', '#60a5fa'];
      sim.lineChart($('#sy-s-c1'), { series: runs.map((r, i) => ({ name: r.name, color: colors[i], data: r.res.secs.conn })), yMax: 100, yLabel: '% caught up', xLabel: 'seconds after crash', fmtY: (v) => Math.round(v) + '%' });
      const ymax = Math.max(...runs.map((r) => Math.max(...r.res.secs.att)), runs[0].res.secs.cap[0]) * 1.05;
      sim.lineChart($('#sy-s-c2'), { series: runs.map((r, i) => ({ name: r.name, color: colors[i], data: r.res.secs.att })).concat([{ name: 'server capacity', color: '#eab308', data: runs[0].res.secs.cap }]), yMax: ymax, yLabel: 'attempts/s', xLabel: 'seconds after crash', fmtY: (v) => sim.fmt(Math.round(v)) });
      $('#sy-s-stats').innerHTML = c.table(['Run', 'Time to 99 % caught up', 'Total attempts', 'Wasted (rejected)', 'Peak attempts/s', 'Collapse?', 'Catch-up rows'], runs.map((r) => [r.name, r.res.t99 ? r.res.t99.toFixed(1) + ' s' : '<b class="bad">&gt; 120 s</b>', sim.fmt(r.res.totalAtt), sim.fmt(r.res.rejected), sim.fmt(Math.round(r.res.peakAtt)), r.res.collapsed ? '<span class="bad">yes</span>' : 'no', sim.fmt(r.res.catchupRows)]));
    }
    const label = (j, b) => (j ? 'jitter' : 'sync') + (b ? '+backoff' : ' fixed 1 s');
    $('#sy-s-run').addEventListener('click', () => { const j = $('#sy-s-jit').checked, b = $('#sy-s-bo').checked, res = Storm.run(params(j, b)); drawStorm([{ name: label(j, b), res }]); });
    $('#sy-s-both').addEventListener('click', () => { drawStorm([{ name: 'naive (fixed 1 s)', res: Storm.run(params(false, false)) }, { name: 'jitter + backoff', res: Storm.run(params(true, true)) }]); });
    const sv = () => { $('#sy-s-capv').textContent = $('#sy-s-cap').value + ' conn/s'; $('#sy-s-cuv').textContent = $('#sy-s-cu').value + ' q/s'; };
    $('#sy-s-cap').addEventListener('input', sv); $('#sy-s-cu').addEventListener('input', sv);
    function cmp() {
      const n = +$('#sy-s-fleet').value, x = Storm.compare(n, 6), f = sim.fmt;
      $('#sy-s-cmp').innerHTML = c.table(['At ' + f(n) + ' connected devices (6 events/device/h)', 'Long-poll', 'WebSocket'], [
        ['Requests / s hitting the fleet', f(Math.round(x.lp.reqs)) + ' <span class="dim">(1 per 60 s + 1 per event)</span>', f(Math.round(x.ws.reqs + x.ws.ping)) + ' <span class="dim">(pings are 2-byte frames; msgs ' + f(Math.round(x.ws.reqs)) + '/s)</span>'],
        ['Idle bandwidth', fmtB(x.lp.reqs * x.lp.hdr) + '/s', fmtB(x.ws.ping * 2 + 0) + '/s'],
        ['Gateways needed (≈ 50 K LP / 250 K WS conns per box)', f(x.lp.gw), f(x.ws.gw)],
        ['Socket memory', fmtB(n * x.lp.mem * 1024), fmtB(n * x.ws.mem * 1024)],
        ['Event latency', x.lp.lat, x.ws.lat],
      ]);
    }
    $('#sy-s-fleet').addEventListener('change', cmp);

    reset(); runDelta(); cmp(); sv(); $('#sy-s-both').click();
  }

  CA.register({
    id: 'sync-engine', section: 'core', order: 90,
    title: 'Sync Engine', level: 'Expert', minutes: 40, labs: 4,
    tags: ['sync', 'change-feed', 'cursor', 'conflict', 'delta', 'websocket', 'state-db'],
    summary: 'Change feed + cursors, conflict copies, rename detection, echo suppression, delta sync and the reconnect storm — with a runnable 3-device simulator.',
    render(root, ctx) { root.innerHTML = style() + body(); wire(root, ctx); },
  });
})();
