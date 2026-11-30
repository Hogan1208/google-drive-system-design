/* Module 10 — Metadata & folder-tree scaling: adjacency vs closure vs materialized path, huge-folder pagination, hot shards, consistent moves */
(function () {
  const { c, sim } = CA;
  const M = '.m-metadata-folder-tree-scaling';

  /* ================================================================== */
  /* Engines (pure; exported for node tests)                             */
  /* ================================================================== */
  const rng32 = (seed) => { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
  const h32 = (s) => { s = String(s); let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; return h >>> 0; };

  /* ---------------- 1. tree representations ---------------- */
  const Tree = {};
  Tree.gen = function (shape, seed) {
    const r = rng32(seed || 1), nodes = [{ id: 0, parent: null, name: 'root', folder: true, depth: 0 }];
    const add = (p, name, folder) => { const n = { id: nodes.length, parent: p, name, folder, depth: nodes[p].depth + 1 }; nodes.push(n); return n.id; };
    if (shape === 'balanced') {
      let level = [0];
      for (let d = 0; d < 4; d++) { const nx = []; for (const p of level) for (let i = 0; i < 5; i++) nx.push(add(p, 'dir' + d + '_' + i, true)); level = nx; }
      for (const p of level) for (let i = 0; i < 4; i++) add(p, 'file' + i + '.txt', false);
    } else if (shape === 'deep') {
      let p = 0; for (let d = 0; d < 45; d++) { p = add(p, 'lvl' + d, true); for (let i = 0; i < 25; i++) add(p, 'f' + i, false); }
    } else if (shape === 'wide') {
      const a = add(0, 'Camera Uploads', true); for (let i = 0; i < 2500; i++) add(a, 'IMG_' + i + '.jpg', false);
      for (let k = 0; k < 8; k++) { const f = add(0, 'Folder' + k, true); for (let i = 0; i < 20; i++) add(f, 'doc' + i, false); }
    } else {
      const folders = [0];
      for (let i = 0; i < 160; i++) { let p; do { p = folders[(r() * folders.length) | 0]; } while (nodes[p].depth > 9 || r() < nodes[p].depth * 0.07); folders.push(add(p, 'folder' + i, true)); }
      for (let i = 0; i < 2400; i++) { const p = folders[Math.floor(Math.pow(r(), 2) * folders.length)]; add(p, 'file' + i, false); }
    }
    return nodes;
  };
  const sizeOfSubtree = (kids, id) => { let n = 1; for (const k of kids.get(id) || []) n += sizeOfSubtree(kids, k); return n; };

  Tree.build = function (nodes) {
    const parent = new Map(), kids = new Map();
    for (const n of nodes) { parent.set(n.id, n.parent); if (!kids.has(n.id)) kids.set(n.id, []); if (n.parent !== null) { if (!kids.has(n.parent)) kids.set(n.parent, []); kids.get(n.parent).push(n.id); } }
    const adj = { parent, kids };
    const byDesc = new Map(), byAnc = new Map();
    const ensure = (m, k) => { if (!m.has(k)) m.set(k, new Map()); return m.get(k); };
    for (const n of nodes) { let a = n.id, d = 0; while (a !== null) { ensure(byDesc, n.id).set(a, d); ensure(byAnc, a).set(n.id, d); a = parent.get(a); d++; } }
    const path = new Map();
    const walk = (id, pre) => { const p = pre + id + '/'; path.set(id, p); for (const k of kids.get(id)) walk(k, p); };
    walk(0, '/');
    return { nodes, adj, clo: { byDesc, byAnc }, mp: { path }, acl: new Set([0]) };
  };
  Tree.setAcl = (T, ids) => { T.acl = new Set([0, ...ids]); };
  Tree.pathOf = (T, id) => { const parts = []; let x = id; while (x !== null) { parts.unshift(T.nodes[x].name); x = T.adj.parent.get(x); } return '/' + parts.slice(1).join('/'); };
  Tree.subtreeSize = (T, id) => sizeOfSubtree(T.adj.kids, id);
  Tree.closureRows = (T) => { let n = 0; for (const m of T.clo.byDesc.values()) n += m.size; return n; };
  Tree.depth = (T, id) => T.clo.byDesc.get(id).size - 1;

  const cost = (o) => { o.ms = o.seeks * 0.4 + o.rows * 0.005 + o.writes * 0.05; return o; };
  const subtreeAdj = (T, id) => { const out = []; const st = [id]; while (st.length) { const x = st.pop(); out.push(x); for (const k of T.adj.kids.get(x)) st.push(k); } return out; };
  const sorted = (a) => a.slice().sort((x, y) => x - y);

  Tree.ops = {
    children(T, id) {
      const kids = T.adj.kids.get(id);
      return {
        adjacency: cost({ rows: kids.length, writes: 0, seeks: 1, result: sorted(kids), sql: 'SELECT id FROM files WHERE parent_id=$1' }),
        closure: cost({ rows: kids.length, writes: 0, seeks: 1, result: sorted(kids), sql: 'SELECT descendant FROM closure WHERE ancestor=$1 AND depth=1' }),
        path: cost({ rows: Tree.subtreeSize(T, id) - 1, writes: 0, seeks: 1, result: sorted(kids), sql: "SELECT id FROM files WHERE path LIKE $1||'%' AND depth=$2+1   -- scans the whole subtree range" }),
      };
    },
    subtree(T, id) {
      const all = sorted(subtreeAdj(T, id).filter((x) => x !== id)), n = all.length;
      return {
        adjacency: cost({ rows: n, writes: 0, seeks: Tree.depthBelow ? 0 : 1 + (function lv(i) { let m = 0; for (const k of T.adj.kids.get(i)) m = Math.max(m, 1 + lv(k)); return m; })(id), result: all, sql: 'WITH RECURSIVE t AS (… UNION ALL …) SELECT …   -- 1 seek per level' }),
        closure: cost({ rows: n, writes: 0, seeks: 1, result: all, sql: 'SELECT descendant FROM closure WHERE ancestor=$1 AND depth>0' }),
        path: cost({ rows: n, writes: 0, seeks: 1, result: all, sql: "SELECT id FROM files WHERE path LIKE $1||'%'   -- one range scan" }),
      };
    },
    isAncestor(T, a, d) {
      let steps = 0, x = T.adj.parent.get(d), found = false;
      while (x !== null) { steps++; if (x === a) { found = true; break; } x = T.adj.parent.get(x); }
      const truth = a !== d && T.clo.byDesc.get(d).has(a);
      return {
        adjacency: cost({ rows: steps, writes: 0, seeks: steps, result: found, sql: 'recursive walk up from d  -- 1 PK lookup per level' }),
        closure: cost({ rows: 1, writes: 0, seeks: 1, result: truth, sql: 'SELECT 1 FROM closure WHERE ancestor=$a AND descendant=$d' }),
        path: cost({ rows: 1, writes: 0, seeks: 1, result: T.mp.path.get(d).startsWith(T.mp.path.get(a)) && a !== d, sql: "path(d) LIKE path(a)||'%'   -- string prefix, no extra read" }),
      };
    },
    acl(T, id) {
      let steps = 0, x = id, hit = null;
      while (x !== null) { steps++; if (T.acl.has(x)) { hit = x; break; } x = T.adj.parent.get(x); }
      const anc = T.clo.byDesc.get(id), best = [...anc].filter(([a]) => T.acl.has(a)).sort((p, q) => p[1] - q[1])[0];
      const depth = T.clo.byDesc.get(id).size;
      return {
        adjacency: cost({ rows: steps, writes: 0, seeks: steps, result: hit, sql: 'walk parents until a node with an ACL row is found' }),
        closure: cost({ rows: depth, writes: 0, seeks: 2, result: best[0], sql: 'SELECT a.ancestor FROM closure c JOIN acl a ON a.node=c.ancestor WHERE c.descendant=$1 ORDER BY c.depth LIMIT 1' }),
        path: cost({ rows: 1 + depth, writes: 0, seeks: 2, result: best[0], sql: 'ids = split(path,"/") ; SELECT node FROM acl WHERE node = ANY(ids)  -- 1 batched probe' }),
      };
    },
  };

  /** move(): applies the move to all three stores, returning each one's real cost */
  Tree.move = function (T, id, np) {
    const res = {};
    let steps = 0, x = np, cyc = false;
    while (x !== null) { steps++; if (x === id) { cyc = true; break; } x = T.adj.parent.get(x); }
    if (cyc || id === 0) return { error: id === 0 ? 'cannot move root' : 'cycle: target is inside the moved subtree', checked: steps };
    const sub = subtreeAdj(T, id);
    // adjacency: one row
    const oldP = T.adj.parent.get(id);
    T.adj.kids.set(oldP, T.adj.kids.get(oldP).filter((k) => k !== id)); T.adj.kids.get(np).push(id); T.adj.parent.set(id, np);
    res.adjacency = cost({ rows: steps, writes: 1, seeks: steps + 1, sql: 'UPDATE files SET parent_id=$np WHERE id=$id   -- cycle check walks ' + steps + ' ancestors' });
    // closure: delete old ancestor links, insert new ones
    const { byDesc, byAnc } = T.clo;
    const strictAnc = [...byDesc.get(id).keys()].filter((a) => a !== id);
    let writes = 0;
    for (const d of sub) for (const a of strictAnc) { byDesc.get(d).delete(a); byAnc.get(a).delete(d); writes++; }
    const newAnc = [...byDesc.get(np)];
    for (const d of sub) { const dd = byAnc.get(id).get(d); for (const [a, da] of newAnc) { byDesc.get(d).set(a, da + 1 + dd); byAnc.get(a).set(d, da + 1 + dd); writes++; } }
    res.closure = cost({ rows: sub.length * (strictAnc.length + 1), writes, seeks: 3, sql: 'DELETE … WHERE descendant IN (subtree) AND ancestor IN (old ancestors); INSERT … (new ancestors × subtree)' });
    // materialized path: rewrite every path in the subtree
    const oldPre = T.mp.path.get(id), newPre = T.mp.path.get(np) + id + '/';
    for (const d of sub) T.mp.path.set(d, newPre + T.mp.path.get(d).slice(oldPre.length));
    res.path = cost({ rows: sub.length, writes: sub.length, seeks: 2, sql: "UPDATE files SET path = $new || substr(path, $len) WHERE path LIKE $old||'%'" });
    T.nodes[id].parent = np; T.nodes[id].depth = T.nodes[np].depth + 1;
    return { subtree: sub.length, res };
  };

  Tree.verify = function (T) {
    const errs = [];
    const ref = Tree.build(T.nodes.map((n) => ({ id: n.id, parent: T.adj.parent.get(n.id), name: n.name, folder: n.folder, depth: 0 })));
    for (const n of T.nodes) {
      const a = sorted(T.adj.kids.get(n.id)), b = sorted(ref.adj.kids.get(n.id));
      if (a.join() !== b.join()) errs.push('kids ' + n.id);
      const ca = JSON.stringify([...T.clo.byDesc.get(n.id)].sort((x, y) => x[0] - y[0])), cb = JSON.stringify([...ref.clo.byDesc.get(n.id)].sort((x, y) => x[0] - y[0]));
      if (ca !== cb) errs.push('closure desc ' + n.id);
      const ka = JSON.stringify([...T.clo.byAnc.get(n.id)].sort((x, y) => x[0] - y[0])), kb = JSON.stringify([...ref.clo.byAnc.get(n.id)].sort((x, y) => x[0] - y[0]));
      if (ka !== kb) errs.push('closure anc ' + n.id);
      if (T.mp.path.get(n.id) !== ref.mp.path.get(n.id)) errs.push('path ' + n.id);
    }
    return errs;
  };

  /* ---------------- 2. pagination ---------------- */
  const Pg = {};
  const cmpItem = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id);
  Pg.make = function (n, seed) {
    const r = rng32(seed || 5), items = [];
    for (let i = 0; i < n; i++) items.push({ name: 'IMG_' + String(Math.floor(r() * 1e8)).padStart(8, '0') + '.jpg', id: i + 1 });
    items.sort(cmpItem);
    return { items, nextId: n + 1 };
  };
  Pg.height = (n) => Math.max(1, Math.ceil(Math.log(Math.max(2, n)) / Math.log(200)));
  Pg.offsetPage = (F, off, L) => ({ items: F.items.slice(off, off + L), scanned: Math.min(F.items.length, off + L), seeks: Pg.height(F.items.length) });
  Pg.lowerBound = (F, after) => { let lo = 0, hi = F.items.length; while (lo < hi) { const m = (lo + hi) >> 1; if (cmpItem(F.items[m], after) <= 0) lo = m + 1; else hi = m; } return lo; };
  Pg.keysetPage = (F, after, L) => { const i = after ? Pg.lowerBound(F, after) : 0; const items = F.items.slice(i, i + L); return { items, scanned: items.length, seeks: Pg.height(F.items.length), token: items.length ? items[items.length - 1] : after }; };
  Pg.insert = (F, name) => { const it = { name, id: F.nextId++ }; let lo = 0, hi = F.items.length; while (lo < hi) { const m = (lo + hi) >> 1; if (cmpItem(F.items[m], it) < 0) lo = m + 1; else hi = m; } F.items.splice(lo, 0, it); return it; };
  Pg.removeAt = (F, i) => F.items.splice(i, 1)[0];
  Pg.encodeToken = (it) => (typeof btoa === 'function' ? btoa(JSON.stringify([it.name, it.id])) : Buffer.from(JSON.stringify([it.name, it.id])).toString('base64'));
  Pg.walk = function (F0, mode, L, muts, seed) {
    const F = { items: F0.items.slice(), nextId: F0.nextId }, r = rng32(seed || 3);
    const initial = new Set(F.items.map((x) => x.id)), deleted = new Set(), seen = new Map();
    let page = 0, off = 0, after = null, scanned = 0, dups = 0, done = false;
    while (!done && page < 100000) {
      const pg = mode === 'offset' ? Pg.offsetPage(F, off, L) : Pg.keysetPage(F, after, L);
      scanned += pg.scanned;
      for (const it of pg.items) { if (seen.has(it.id)) dups++; seen.set(it.id, 1); }
      if (pg.items.length < L) done = true;
      off += L; if (mode === 'keyset') after = pg.token;
      page++;
      for (const m of muts || []) if (m.afterPage === page || (m.every && page % m.every === 0)) {
        for (let k = 0; k < m.n; k++) {
          if (m.kind === 'insertFront') Pg.insert(F, 'AAA_new_' + (F.nextId));
          else if (m.kind === 'insertRandom') Pg.insert(F, 'IMG_' + String(Math.floor(r() * 1e8)).padStart(8, '0') + 'n.jpg');
          else if (m.kind === 'deleteSeen') { const idx = Math.max(0, Math.min(F.items.length - 1, Math.floor(off * 0.5 * r()))); const x = F.items[idx]; if (x && seen.has(x.id)) { Pg.removeAt(F, idx); deleted.add(x.id); } }
        }
      }
    }
    let skipped = 0; for (const id of initial) if (!deleted.has(id) && !seen.has(id)) skipped++;
    return { pages: page, scanned, dups, skipped, returned: seen.size };
  };

  /* ---------------- 3. hot shards ---------------- */
  const Hot = {};
  Hot.drives = function (bigSize) {
    const out = [{ id: 'D0', size: bigSize }];
    for (let i = 1; i < 2000; i++) out.push({ id: 'D' + i, size: Math.max(20, Math.round(300000 * Math.pow(i, -1.2))) });
    return out;
  };
  const zipfCdf = (n, s) => { const cdf = new Float64Array(n); let t = 0; for (let i = 0; i < n; i++) { t += 1 / Math.pow(i + 1, s); cdf[i] = t; } for (let i = 0; i < n; i++) cdf[i] /= t; return cdf; };
  const pick = (cdf, u) => { let lo = 0, hi = cdf.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m] < u) lo = m + 1; else hi = m; } return lo; };
  Hot.strategies = {
    owner: 'shard = hash(drive_id) — a drive lives on ONE shard',
    fileid: 'shard = hash(file_id) — rows spread uniformly',
    parent: 'shard = hash(parent_id) — a folder\'s children are co-located',
    range: 'range splits by (drive_id, path, name) — auto-split at ~100 K rows or hot QPS',
  };
  Hot.simulate = function (o) {
    const S = o.shards || 64, N = o.ops || 100000, r = rng32(o.seed || 9), drives = Hot.drives(o.bigSize);
    const w = drives.map((d) => Math.pow(d.size, 0.7)), tw = w.reduce((a, b) => a + b, 0), cum = []; let acc = 0; for (const x of w) { acc += x / tw; cum.push(acc); }
    const folderCdf = {}, nF = (d) => Math.max(5, Math.min(125000, Math.round(d.size / 40)));
    const fz = (d, i) => { const n = Math.min(nF(d), 5000); return folderCdf[d.id] || (folderCdf[d.id] = zipfCdf(n, 1.1)); };
    const perShard = new Float64Array(S), rows = new Float64Array(S);
    let lists = 0, listHits = 0, moves = 0, cross = 0, bigOps = 0;
    const hit = (s, n) => { perShard[s] += n || 1; };
    const SPLIT_ROWS = 100000;
    for (let i = 0; i < N; i++) {
      const u = r(); let di = pick(cum.length ? Float64Array.from(cum) : [], u); if (di >= drives.length) di = drives.length - 1;
      const d = drives[di], cdf = fz(d), pos = pick(cdf, r()), pos2 = pick(cdf, r()), k = r();
      if (di === 0) bigOps++;
      const kind = k < 0.5 ? 'list' : k < 0.8 ? 'stat' : k < 0.92 ? 'create' : 'move';
      if (o.strategy === 'owner') { hit(h32(d.id) % S); if (kind === 'list') { lists++; listHits++; } if (kind === 'move') moves++; }
      else if (o.strategy === 'fileid') {
        if (kind === 'list') { lists++; for (let s = 0; s < S; s++) hit(s); listHits += S; }
        else if (kind === 'move') { moves++; const a = (r() * S) | 0, b = h32(d.id + ':' + pos2) % S; hit(a); hit(b); if (a !== b) cross++; }
        else hit((r() * S) | 0);
      } else if (o.strategy === 'parent') {
        const s1 = h32(d.id + ':' + pos) % S;
        if (kind === 'list') { lists++; listHits++; hit(s1); }
        else if (kind === 'move') { moves++; const s2 = h32(d.id + ':' + pos2) % S; hit(s1); hit(s2); if (s1 !== s2) cross++; }
        else hit(s1);
      } else {
        const splits = Math.min(128, Math.max(1, Math.ceil(d.size / SPLIT_ROWS))), fn = Math.min(nF(d), 5000), sp = (p) => Math.floor(((h32(d.id + '#' + p) % fn) / fn) * splits);
        const s1 = h32(d.id + '/' + (pos < 8 && splits > 1 && kind !== 'stat' ? (r() * splits) | 0 : sp(pos))) % S;
        if (kind === 'list') { lists++; listHits++; hit(s1); }
        else if (kind === 'move') { moves++; const s2 = h32(d.id + '/' + sp(pos2)) % S; hit(s1); hit(s2); if (s1 !== s2) cross++; }
        else hit(s1);
      }
    }
    for (const d of drives) {
      if (o.strategy === 'owner') rows[h32(d.id) % S] += d.size;
      else if (o.strategy === 'fileid') for (let s = 0; s < S; s++) rows[s] += d.size / S;
      else if (o.strategy === 'parent') { const f = nF(d); const per = d.size / f; for (let p = 0; p < f; p++) rows[h32(d.id + ':' + p) % S] += per * (p === 0 ? 1 : 1); }
      else { const splits = Math.min(128, Math.max(1, Math.ceil(d.size / SPLIT_ROWS))); for (let sp = 0; sp < splits; sp++) rows[h32(d.id + '/' + sp) % S] += d.size / splits; }
    }
    const tot = perShard.reduce((a, b) => a + b, 0), mean = tot / S, max = Math.max(...perShard), tr = rows.reduce((a, b) => a + b, 0), maxR = Math.max(...rows);
    return { perShard: Array.from(perShard), rows: Array.from(rows), hot: max / mean, hottest: perShard.indexOf(max), hotShare: max / tot, listFanout: lists ? listHits / lists : 0, crossMoves: moves ? cross / moves : 0, maxRows: maxR, meanRows: tr / S, bigShare: bigOps / N, totalHits: tot };
  };

  /* ---------------- 4. consistent moves ---------------- */
  const Mv = {};
  Mv.tree = () => { const m = new Map(); const add = (id, p) => m.set(id, { id, parent: p, ver: 1 }); add('R', null); add('X', 'R'); add('Y', 'R'); add('Z', 'R'); add('X1', 'X'); add('Y1', 'Y'); return m; };
  Mv.reachable = (t) => { const ok = new Set(); for (const [id] of t) { let x = id, g = 0; const path = []; while (x && g++ < 50) { path.push(x); x = t.get(x).parent; } if (x === null && path[path.length - 1] === 'R') ok.add(id); } return ok; };
  Mv.render = (t) => { const ok = Mv.reachable(t), kids = {}; for (const [id, n] of t) if (n.parent) (kids[n.parent] = kids[n.parent] || []).push(id); const lines = []; const rec = (id, d) => { lines.push('  '.repeat(d) + (d ? '└ ' : '') + id); for (const k of (kids[id] || []).sort()) rec(k, d + 1); }; rec('R', 0); const lost = [...t.keys()].filter((x) => !ok.has(x)); return { lines, lost }; };
  Mv.PRESETS = {
    swap: { label: 'T1: move X under Y · T2: move Y under X', txs: [{ id: 1, node: 'X', np: 'Y' }, { id: 2, node: 'Y', np: 'X' }] },
    chain: { label: 'T1: move X under Z · T2: move Z under X1', txs: [{ id: 1, node: 'X', np: 'Z' }, { id: 2, node: 'Z', np: 'X1' }] },
  };
  Mv.SCHEDULES = {
    serial: ['1r', '1w', '1c', '2r', '2w', '2c'],
    interleaved: ['1r', '2r', '1w', '2w', '1c', '2c'],
    reverse: ['1r', '2r', '2w', '1w', '2c', '1c'],
  };
  Mv.run = function (mode, preset, schedule) {
    const t = Mv.tree(), log = [], txs = {}; for (const x of Mv.PRESETS[preset].txs) txs[x.id] = { ...x, readSet: new Map(), state: 'new', pending: [] };
    let lock = null; const waiting = [];
    const chain = (id) => { const out = []; let x = id, g = 0; while (x && g++ < 50) { out.push(x); x = t.get(x).parent; } return out; };
    const exec = (tx, st) => {
      if (tx.state === 'aborted' || tx.state === 'done') return;
      if (st === 'r') {
        if (mode === 'lock') { if (lock && lock !== tx.id) { waiting.push([tx, st]); log.push({ k: 'dim', m: `T${tx.id}: waits for the move lock (held by T${lock})` }); tx.state = 'blocked'; return; } lock = tx.id; log.push({ k: 'info', m: `T${tx.id}: acquires the drive move-lock` }); }
        const ch = chain(tx.np); for (const id of ch) tx.readSet.set(id, t.get(id).ver); tx.readSet.set(tx.node, t.get(tx.node).ver);
        if (ch.includes(tx.node)) { tx.state = 'aborted'; log.push({ k: 'warn', m: `T${tx.id}: cycle check FAILED (${tx.np} is inside ${tx.node}) → rejected` }); if (lock === tx.id) release(); return; }
        tx.state = 'checked'; log.push({ k: 'ok', m: `T${tx.id}: read ancestors of ${tx.np} = [${ch.join('→')}] → no cycle, safe to move ${tx.node} under ${tx.np}` });
      } else if (st === 'w') { if (tx.state === 'blocked') { waiting.push([tx, st]); return; } tx.pending.push(['parent', tx.node, tx.np]); log.push({ k: 'dim', m: `T${tx.id}: buffered write ${tx.node}.parent = ${tx.np}` }); }
      else if (st === 'c') {
        if (tx.state === 'blocked') { waiting.push([tx, st]); return; }
        if (mode === 'occ') { for (const [id, ver] of tx.readSet) if (t.get(id).ver !== ver) { tx.state = 'aborted'; log.push({ k: 'warn', m: `T${tx.id}: validation failed — ${id} changed since read (v${ver}→v${t.get(id).ver}) → ABORT, retry` }); return; } }
        for (const [, id, np] of tx.pending) { const n = t.get(id); n.parent = np; n.ver++; }
        tx.state = 'done'; log.push({ k: 'ok', m: `T${tx.id}: COMMIT  ${tx.node}.parent = ${tx.np}` });
        if (lock === tx.id) release();
      }
    };
    const release = () => { lock = null; log.push({ k: 'info', m: 'move-lock released' }); const w = waiting.splice(0); for (const [tx] of w) if (tx.state === 'blocked') tx.state = 'new'; const replay = []; const seen = new Set(); for (const [tx, st] of w) replay.push([tx, st]); for (const [tx, st] of replay) exec(tx, st); };
    for (const s of schedule) exec(txs[+s[0]], s[1]);
    const view = Mv.render(t);
    return { log, final: t, lines: view.lines, lost: view.lost, cycle: view.lost.length > 0 };
  };

  /* cross-shard move: 2PC vs saga with crash injection + recovery */
  const Cross = {};
  Cross.init = () => ({ shards: { 1: [{ id: 'n', parent: 'P', state: 'live' }], 2: [] }, lock: false, coord: { log: [] }, op: null, events: [] });
  const vis = (st, folder) => {
    const out = [];
    for (const s of [1, 2]) for (const r of st.shards[s]) {
      if (r.parent !== folder) continue;
      const committed = st.op && st.op.state === 'COMMITTED';
      if (st.mode === 'saga') { if (r.state === 'live') out.push(r.id); else if (r.state === 'moving' && !committed) out.push(r.id); else if (r.state === 'incoming' && committed) out.push(r.id); }
      else if (r.state === 'live') out.push(r.id);
    }
    return out;
  };
  Cross.visible = (st) => ({ P: vis(st, 'P'), Q: vis(st, 'Q') });
  Cross.steps = {
    '2pc': [
      ['coordinator: log PREPARE(op1)', (st) => st.coord.log.push('PREPARE')],
      ['shard1.prepare: lock row n, stage DELETE (vote YES)', (st) => { st.shards[1][0].state = 'prepared'; st.lock = true; }],
      ['shard2.prepare: stage INSERT n under Q (vote YES)', (st) => { st.shards[2].push({ id: 'n', parent: 'Q', state: 'prepared' }); }],
      ['coordinator: log COMMIT(op1)  ← the commit point', (st) => st.coord.log.push('COMMIT')],
      ['shard1.commit: apply DELETE, release lock', (st) => { st.shards[1] = st.shards[1].filter((r) => r.id !== 'n'); st.lock = false; }],
      ['shard2.commit: apply INSERT (row becomes live)', (st) => { st.shards[2][0].state = 'live'; }],
    ],
    saga: [
      ['S2: INSERT n under Q as state=incoming (invisible)', (st) => { st.shards[2].push({ id: 'n', parent: 'Q', state: 'incoming' }); st.op = { state: 'PENDING' }; }],
      ['S1: mark n state=moving (still visible in P, blocks other writers)', (st) => { st.shards[1][0].state = 'moving'; }],
      ['op record: PENDING → COMMITTED  ← single-row commit point', (st) => { st.op.state = 'COMMITTED'; }],
      ['S2: flip incoming → live', (st) => { st.shards[2][0].state = 'live'; }],
      ['S1: DELETE old row', (st) => { st.shards[1] = st.shards[1].filter((r) => r.id !== 'n'); }],
    ],
  };
  Cross.recover = function (st, mode, ev) {
    if (mode === '2pc') {
      const decision = st.coord.log.includes('COMMIT') ? 'COMMIT' : 'ABORT';
      ev.push({ k: 'info', m: `recovery: coordinator log = [${st.coord.log.join(', ') || 'empty'}] → decision ${decision}` });
      if (decision === 'COMMIT') { st.shards[1] = st.shards[1].filter((r) => r.id !== 'n'); const r2 = st.shards[2].find((r) => r.id === 'n'); if (r2) r2.state = 'live'; else st.shards[2].push({ id: 'n', parent: 'Q', state: 'live' }); }
      else { const r1 = st.shards[1].find((r) => r.id === 'n'); if (r1) r1.state = 'live'; st.shards[2] = st.shards[2].filter((r) => r.id !== 'n'); }
      st.lock = false;
    } else {
      const committed = st.op && st.op.state === 'COMMITTED';
      ev.push({ k: 'info', m: `recovery: op record = ${st.op ? st.op.state : 'none'} → ${committed ? 'roll FORWARD' : 'compensate (roll back)'}` });
      if (committed) { const r2 = st.shards[2].find((r) => r.id === 'n'); if (r2) r2.state = 'live'; st.shards[1] = st.shards[1].filter((r) => r.id !== 'n'); }
      else { const r1 = st.shards[1].find((r) => r.id === 'n'); if (r1) r1.state = 'live'; st.shards[2] = st.shards[2].filter((r) => r.id !== 'n'); if (st.op) st.op.state = 'ABORTED'; }
    }
  };
  Cross.run = function (mode, crashAt, recover) {
    const st = Cross.init(); st.mode = mode; const ev = [], steps = Cross.steps[mode], snap = [];
    for (let i = 0; i < steps.length; i++) {
      if (crashAt === i) { ev.push({ k: 'err', m: `💥 coordinator crashes BEFORE step ${i + 1}` }); break; }
      steps[i][1](st); ev.push({ k: 'ok', m: `${i + 1}. ${steps[i][0]}` }); snap.push(Cross.visible(st));
    }
    const before = { ...Cross.visible(st), lock: st.lock };
    if (crashAt != null && recover) Cross.recover(st, mode, ev);
    return { st, ev, visBefore: before, visAfter: Cross.visible(st), snaps: snap };
  };

  const api = { Tree, Pg, Hot, Mv, Cross };
  if (typeof window !== 'undefined') { (window.GDEngines = window.GDEngines || {}).tree = api; }

  /* ================================================================== */
  /* Page                                                                */
  /* ================================================================== */
  const fmtN = (n) => (n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + ' M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + ' K' : String(Math.round(n)));
  const style = () => `<style>
    ${M} .tr-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin: 8px 0; }
    @media (max-width: 1000px) { ${M} .tr-row { grid-template-columns: 1fr; } }
    ${M} .tr-card { background: var(--bg2); border: 2px solid var(--border); border-radius: 10px; padding: 8px 10px; font-size: 12.5px; }
    ${M} .tr-card h5 { margin: 0 0 4px; font-size: 13.5px; display: flex; justify-content: space-between; }
    ${M} .tr-card.best { border-color: var(--good); } ${M} .tr-card.worst { border-color: var(--bad); }
    ${M} .tr-bar { height: 12px; background: #0a1226; border-radius: 4px; overflow: hidden; margin: 3px 0 6px; } ${M} .tr-bar i { display: block; height: 100%; transition: width .3s; }
    ${M} .tr-sql { font-family: var(--mono); font-size: 11px; color: var(--muted); margin-top: 4px; word-break: break-word; }
    ${M} .tr-two { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin: 8px 0; }
    @media (max-width: 1000px) { ${M} .tr-two { grid-template-columns: 1fr; } }
    ${M} .tr-box { background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; font-size: 12.5px; }
    ${M} .tr-box.off { border-color: #7f1d1d; } ${M} .tr-box.on { border-color: #166534; }
    ${M} table.tr-t { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 11.5px; }
    ${M} table.tr-t td, ${M} table.tr-t th { padding: 2px 6px; border-bottom: 1px solid #1e293b; text-align: left; } ${M} table.tr-t th { color: var(--muted); font-weight: 600; }
    ${M} pre.tr-tree { margin: 0; font-family: var(--mono); font-size: 12px; line-height: 1.35; } ${M} .tr-lost { color: #fca5a5; }
    ${M} canvas.tr-ch { width: 100%; height: 200px; margin-top: 6px; }
    ${M} .tr-tag { display: inline-block; font-size: 10.5px; font-weight: 700; padding: 0 6px; border-radius: 8px; border: 1px solid var(--border); background: var(--panel2); }
    ${M} .tr-tag.g { color: #bbf7d0; background: #14532d; border-color: #166534; } ${M} .tr-tag.r { color: #fecaca; background: #7f1d1d; border-color: #991b1b; } ${M} .tr-tag.y { color: #fef08a; background: #422006; border-color: #854d0e; }
    ${M} .tr-shard { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; } ${M} .tr-shard > div { background: #0a1226; border: 1px solid var(--border); border-radius: 8px; padding: 6px 8px; min-height: 70px; font-family: var(--mono); font-size: 12px; }
    ${M} .tr-shard .locked { border-color: var(--bad); box-shadow: 0 0 0 2px #ef444433; }
    ${M} .tr-vis { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 4px; } ${M} .tr-vis span { font-family: var(--mono); font-size: 11px; padding: 1px 6px; border-radius: 6px; background: #14532d; color: #bbf7d0; } ${M} .tr-vis span.bad { background: #7f1d1d; color: #fecaca; }
  </style>`;

  const body = () => `
    <h2>Why the folder tree is the hard metadata problem</h2>
    <p>Blobs are easy to shard: a chunk id is a random key. The <b>folder tree is the opposite</b> — a deeply connected structure where one user action touches many rows
    (move a folder = re-parent 100 K descendants), and permissions, quota, trash and search all flow <i>down</i> the hierarchy.</p>
    ${c.table(['Operation', 'Frequency', 'What it needs', 'Budget'], [
      ['List a folder (page)', '★★★★★ (≈ 50 % of metadata ops)', 'children of one node, sorted, paginated', 'p99 &lt; 300 ms for 10 K children'],
      ['Resolve path / breadcrumb', '★★★★', 'ancestors of a node', '&lt; 20 ms'],
      ['ACL check (inheritance)', '★★★★★ (every read)', '"nearest ancestor with an explicit grant"', '&lt; 5 ms (cached)'],
      ['Move / rename', '★★', 'change one parent pointer, <b>prevent cycles</b>, stay atomic', '&lt; 1 s even for 100 K-item folders'],
      ['Subtree ops (trash, share, quota, copy)', '★', 'enumerate all descendants', 'async job, resumable'],
      ['Create / upload', '★★★★', 'insert child; name-unique within parent', 'part of the 1 s upload ack'],
    ])}
    ${c.callout('key', 'The design question', 'Which representation makes <b>move O(1)</b> <i>and</i> <b>ancestor/ACL lookups cheap</b> <i>and</i> <b>shards cleanly</b>? You cannot have all three for free — the lab below measures exactly where each one pays.')}
    ${c.stats([{ label: 'Items / shared drive (limit)', value: '5 M' }, { label: 'Largest folder seen', value: '~2 M children', tone: 'warn' }, { label: 'Typical depth', value: '4–8' }, { label: 'Max depth allowed', value: '100–500', tone: 'good' }])}

    <h2>Three ways to store a tree</h2>
    ${c.tabs([
      { label: 'Adjacency list', html: `
        <p>Each row stores its <b>parent pointer</b>. It is also the natural source of truth: <b>one row = one fact</b>, so a move is a single-row update.</p>
        ${c.code(`CREATE TABLE files (id UUID PRIMARY KEY, owner_id BIGINT NOT NULL, parent_id UUID REFERENCES files(id),
                    name TEXT NOT NULL, is_folder BOOLEAN NOT NULL, version INT NOT NULL DEFAULT 1);
CREATE UNIQUE INDEX files_children ON files (parent_id, name) WHERE trashed_at IS NULL;   -- list + name-uniqueness

-- children (one index range scan)           SELECT id, name FROM files WHERE parent_id = $1 ORDER BY name, id LIMIT 100;
-- move (ONE row, optimistic concurrency)    UPDATE files SET parent_id=$new, name=$n, version=version+1 WHERE id=$id AND version=$v;
-- ancestors (1 PK lookup per level)
WITH RECURSIVE a AS (SELECT id, parent_id, 0 d FROM files WHERE id = $1
                     UNION ALL SELECT f.id, f.parent_id, a.d+1 FROM files f JOIN a ON f.id = a.parent_id)
SELECT id FROM a ORDER BY d;`, { lang: 'sql', title: 'adjacency list' })}
        ${c.proscons(['Move = 1 row write', 'Smallest storage, trivially shardable by owner', 'Easy to keep correct'], ['Ancestor / ACL walk = depth round-trips (cache it!)', 'Subtree = recursive query, 1 seek per level'])}` },
      { label: 'Closure table', html: `
        <p>Store <b>every (ancestor, descendant, depth)</b> pair. Reads become single index probes; writes pay.</p>
        ${c.code(`CREATE TABLE file_closure (ancestor UUID, descendant UUID, depth INT, PRIMARY KEY (ancestor, descendant));
CREATE INDEX closure_desc ON file_closure (descendant, depth);

-- is $a an ancestor of $d ?            SELECT 1 FROM file_closure WHERE ancestor=$a AND descendant=$d;       -- 1 probe
-- nearest ACL ancestor                 SELECT c.ancestor FROM file_closure c JOIN acl ON acl.node = c.ancestor
--                                      WHERE c.descendant = $1 ORDER BY c.depth LIMIT 1;
-- insert leaf                          INSERT INTO file_closure SELECT ancestor, $new, depth+1 FROM file_closure WHERE descendant=$parent
--                                      UNION ALL SELECT $new, $new, 0;
-- MOVE subtree: delete links from OLD ancestors, insert links from NEW ancestors — |subtree| × depth rows each`, { lang: 'sql', title: 'closure table' })}
        ${c.proscons(['Ancestor check O(1), subtree = range scan', 'ACL lookup = 1 join'], ['Storage ≈ N × (avg depth + 1)', 'Move = |subtree| × (old depth + new depth) row writes — long transaction, hot rows', 'Rows for one subtree span shards if sharded by ancestor'])}` },
      { label: 'Materialized path', html: `
        <p>Each row stores its <b>full path of ids</b> (<span class="mono">/root/a/b/</span> or Postgres <span class="mono">ltree</span>). Ancestry is string arithmetic; subtree = prefix range.</p>
        ${c.code(`ALTER TABLE files ADD COLUMN path TEXT NOT NULL;     -- '/0/17/204/'   (ids, so renames don't touch it)
CREATE INDEX files_path ON files (path text_pattern_ops);

-- subtree (one range scan)       SELECT id FROM files WHERE path LIKE '/0/17/%';
-- ancestors: split(path,'/')  → ids; ACL: SELECT … FROM acl WHERE node = ANY(ids)        -- 0 extra reads for the chain
-- MOVE: rewrite the prefix of EVERY descendant
UPDATE files SET path = $newprefix || substr(path, length($oldprefix)+1) WHERE path LIKE $oldprefix || '%';`, { lang: 'sql', title: 'materialized path' })}
        ${c.proscons(['Ancestor/ACL lookups need no joins', 'Subtree = prefix scan'], ['Move rewrites the whole subtree (and its index entries)', 'Path length grows with depth; "children" needs a parent_id index too'])}` },
    ])}
    ${c.table(['Operation', 'Adjacency', 'Closure', 'Materialized path'], [
      ['List children', 'k rows (index on parent)', 'k rows', 'k rows <i>if</i> parent_id indexed, else subtree scan'],
      ['Subtree', 'recursive, 1 seek / level', '1 range scan', '1 range scan'],
      ['Is A an ancestor of D?', 'depth(D) lookups', '<b>1 lookup</b>', '<b>0–1</b> (string prefix)'],
      ['Nearest ACL ancestor', 'depth walk', '1 join (depth rows)', '1 batched probe'],
      ['Move subtree of n items at depth d', '<b>1 write</b> (+ cycle check walk)', 'n × (d_old + d_new + 1) writes', 'n writes'],
      ['Storage', 'N rows', '≈ N × (depth+1) rows', 'N rows × path bytes'],
    ])}
    ${c.callout('tip', 'What production systems do (public vs inferred)', '<b>Inferred, not publicly documented:</b> large systems keep the <b>adjacency list as the single source of truth</b> (a move must be O(1) and atomic) and make everything else <i>derived and cacheable</i>: ancestor chains in a cache keyed by <span class="mono">(file_id, tree_version)</span>, ACL inheritance resolved by walking <span class="mono">parent</span> relation tuples with memoisation (Zanzibar-style, module 11), depth as a stored column, subtree counters computed asynchronously. Closure/path tables are used where subtree reads dominate and moves are rare (e.g., a search/permission index).')}
    ${c.lab('Lab 1 — Folder-tree representation lab', 'The three representations are built <i>for real</i> from the same tree (≈ 1–3 K nodes) and every operation actually executes against each of them; the numbers are <b>rows touched</b>, <b>rows written</b> and <b>index seeks</b> (a toy latency model = 0.4 ms/seek + 5 µs/row + 50 µs/write). Moves mutate all three stores and then re-verify that they still agree.', `
      <div class="controls">
        <label>Tree <select id="tr-shape"><option value="real">realistic (random folders, skewed files)</option><option value="balanced">balanced (5-ary, depth 5)</option><option value="deep">deep chain (45 levels)</option><option value="wide">wide (one 2 500-file folder)</option></select></label>
        <label>Operation <select id="tr-op"><option value="children">list children of SRC</option><option value="subtree">list whole subtree of SRC</option><option value="isAncestor">is SRC an ancestor of DST?</option><option value="acl">ACL inheritance lookup for SRC</option><option value="move" selected>move SRC under DST</option></select></label>
      </div>
      <div class="controls">
        <label>SRC <select id="tr-src" style="max-width:360px"></select></label>
        <label>DST <select id="tr-dst" style="max-width:360px"></select></label>
        <button class="btn btn-sm btn-primary" id="tr-run">▶ Run on all three</button>
        <button class="btn btn-sm btn-ghost" id="tr-reset">↺ New tree</button>
      </div>
      <div class="small muted" id="tr-info"></div>
      <div class="tr-row" id="tr-out"></div>
      <div id="tr-verdict" class="small" style="margin-top:6px"></div>`)}
    ${c.details('Worked numbers: moving a 100 K-item folder at depth 6 in a 5 M-item drive', `
      <ul><li><b>Adjacency</b>: 1 row write + cycle check (≤ 8 ancestor lookups) ≈ <b>2 ms</b>.</li>
      <li><b>Materialized path</b>: 100 K row updates + 100 K index entry rewrites ≈ at ~20 K writes/s/shard ⇒ <b>≈ 5 s</b>, holding row locks on the whole subtree.</li>
      <li><b>Closure</b>: delete 100 K × 6 + insert 100 K × (new depth + 1 ≈ 8) = <b>≈ 1.4 M row writes ≈ 70 s</b> in one transaction (or an unsafe multi-step job). Storage for the drive: 5 M × ~7 ≈ <b>35 M closure rows</b> (≈ 1.4 GB at 40 B/row).</li></ul>
      <p>That is why "move is O(1)" decides the source of truth: the user expects the folder to jump in &lt; 1 s.</p>`)}

    <h2>Listing a huge folder: offset vs keyset</h2>
    <p>A "Camera Uploads" folder has <b>2 M children</b>. <span class="mono">LIMIT 100 OFFSET 1900000</span> makes the database read and discard 1.9 M index entries <b>for every page</b> —
    walking the folder costs O(N²/page) and the same item can be skipped or repeated if someone uploads in between. <b>Keyset (seek) pagination</b> resumes from the last key.</p>
    ${c.code(`-- OFFSET: page 19 000 scans 1.9 M rows, returns 100
SELECT id, name FROM files WHERE parent_id = $1 ORDER BY name, id LIMIT 100 OFFSET 1900000;

-- KEYSET: seek to (name,id) > last seen → always ~100 rows, O(log N) seek
SELECT id, name FROM files
 WHERE parent_id = $1 AND (name, id) > ($last_name, $last_id)        -- row-value comparison uses the index
 ORDER BY name, id LIMIT 100;

-- Index: (parent_id, name, id) — the sort key MUST be unique (add id as tiebreaker) and match ORDER BY
-- Other sorts ("modified time"): index (parent_id, modified_at DESC, id) and a token that carries the sort key`, { lang: 'sql', title: 'listing queries' })}
    ${c.code(`// opaque page token = base64(sort key of last row + snapshot hint); client never builds it
{ "nextPageToken": "WyJJTUdfMDAwMTIzNDUuanBnIiw5MTc3Ml0=" }   // ["IMG_00012345.jpg", 91772]
// Never return total counts for huge folders (COUNT(*) = another full scan) — return "approximate" or omit.`, { lang: 'json', title: 'API shape' })}
    ${c.lab('Lab 2 — Offset vs keyset on a 100 000-item folder', 'Two panels page through the <i>same</i> folder (real sorted array, binary-search seeks). Step through pages, then press <b>+3 at the top</b> (someone uploads) or <b>delete 3 seen</b> and keep paging: offset repeats or skips items, keyset does not. <b>Finish walk</b> reports the anomalies; the chart shows rows scanned per page.', `
      <div class="controls">
        <label>Page size <select id="pg-l"><option>50</option><option selected>100</option><option>500</option></select></label>
        <button class="btn btn-sm btn-primary" id="pg-next">Next page</button>
        <button class="btn btn-sm" id="pg-x10">+10 pages</button>
        <button class="btn btn-sm btn-good" id="pg-ins">👤 +3 uploads at the top</button>
        <button class="btn btn-sm btn-danger" id="pg-del">🗑 delete 3 already-seen</button>
        <button class="btn btn-sm btn-primary" id="pg-fin">⏩ Finish walk</button>
        <button class="btn btn-sm btn-ghost" id="pg-reset">↺ Reset</button>
      </div>
      <div class="tr-two"><div class="tr-box off" id="pg-o"></div><div class="tr-box on" id="pg-k"></div></div>
      <div class="small muted">Rows scanned per page while walking the folder (page size 100, 100 K items)</div>
      <canvas class="tr-ch" id="pg-chart"></canvas>
      <div id="pg-sum" class="small" style="margin-top:6px"></div>`)}

    <h2>Hot shards and the big shared drive</h2>
    <p>S3 shards metadata by <span class="mono">owner_id</span>. A <b>shared drive</b> is owned by an org, has 5 M items and 10 K collaborators — it is <i>one owner</i>, so <b>one shard</b> takes all its traffic,
    its storage and its change feed. Choosing the shard key is a trade between <b>hot spots</b>, <b>list fan-out</b> and <b>cross-shard moves</b>:</p>
    ${c.table(['Shard key', 'Hot spot', 'List folder', 'Move', 'Verdict'], [
      ['<span class="mono">hash(drive/owner)</span>', '🔥 one drive = one shard', '1 shard', 'always 1 shard (atomic)', 'fine for users, breaks for giant drives'],
      ['<span class="mono">hash(file_id)</span>', 'none', '<b>scatter-gather all N shards</b>', 'row stays; global index on parent', 'great balance, awful listing'],
      ['<span class="mono">hash(parent_id)</span>', 'one huge folder = one shard', '1 shard', '<b>cross-shard</b> almost always', 'listing-optimal; needs saga/2PC for moves'],
      ['<span class="mono">range (drive, path, name)</span>', 'auto-splits hot ranges', '1 split (huge folders: a few)', 'cross-split only across ranges', 'Spanner/Bigtable style — best, needs range engine'],
    ])}
    ${c.lab('Lab 3 — Hot-shard & big-shared-drive explorer', '2 000 drives (one giant, the rest Zipf-sized) generate 100 K metadata ops (50 % list, 30 % stat, 12 % create, 8 % move) with Zipf-popular folders, routed by the chosen shard key over 64 shards. Compare the busiest shard to the average, list fan-out and the share of moves that are cross-shard.', `
      <div class="controls">
        <label>Shard key <select id="ht-s"><option value="owner">hash(drive_id)</option><option value="fileid">hash(file_id)</option><option value="parent">hash(parent_id)</option><option value="range">range split (drive, path, name)</option></select></label>
        <label>Giant drive size <select id="ht-big"><option value="100000">100 K items</option><option value="1000000">1 M items</option><option value="5000000" selected>5 M items (the limit)</option></select></label>
        <button class="btn btn-sm btn-primary" id="ht-run">Re-run</button>
      </div>
      <canvas class="tr-ch" id="ht-chart" style="height:220px"></canvas>
      <div id="ht-out"></div>`)}
    ${c.details('How a hot folder or drive is actually mitigated', `
      <ul><li><b>Range sharding with load-based splitting</b> (Spanner/Bigtable): the key is <span class="mono">(drive_id, folder_path, name)</span>; a range that exceeds ~100 K rows or a QPS threshold splits at the median key, even <i>inside</i> one huge folder.</li>
      <li><b>Read replicas / follower reads</b> for listing a hot folder (bounded staleness 1–2 s is within the SLO), with the folder version in the cache key.</li>
      <li><b>Cache the head pages</b> of huge folders and write-through new children; keyset tokens make the tail cacheable per page.</li>
      <li><b>Write batching/aggregation</b> for counters (folder child_count, quota) — never a synchronous hot row.</li>
      <li><b>Admission control</b> on the drive (per-drive QPS budget) so one tenant cannot starve a shard.</li></ul>`)}

    <h2>Moves: atomicity and cycle prevention</h2>
    <p>A move changes one parent pointer, but it has an <b>invariant that spans many rows</b>: the graph must stay a tree. A single transaction can check "is the target inside me?" — two
    concurrent transactions can each pass the check and together create a cycle (a classic <b>write skew</b>). The whole subtree becomes unreachable from the root.</p>
    ${c.steps([
      { title: 'Check', html: 'Walk the new parent\'s ancestors; if the moved node appears → reject (<span class="mono">409 cycle</span>).' },
      { title: 'Make the check part of the transaction', html: 'Read-set = every node on the ancestor chain. Commit validates their versions are unchanged (OCC / SSI), or take a <b>per-drive move lock</b> (moves are rare; listings do not take it).' },
      { title: 'Write', html: 'Single-shard: one row, <span class="mono">WHERE version = $v</span>. Cross-shard: saga or 2PC (next section).' },
      { title: 'Emit', html: 'Change-feed entry <b>in the same transaction</b> (outbox); one entry for the folder — sync clients move children locally.' },
    ])}
    ${c.lab('Lab 4 — Concurrent moves & cycle prevention', 'Two transactions move folders concurrently. Choose the isolation approach and the interleaving, then run. With <b>no protection</b> (check-then-write) the interleaved schedule creates a cycle and detaches the subtree (red). <b>OCC</b> aborts the loser at commit; the <b>move lock</b> serialises them.', `
      <div class="controls">
        <label>Scenario <select id="cy-pre"><option value="swap">swap: X→Y and Y→X</option><option value="chain">chain: X→Z and Z→X1</option></select></label>
        <label>Protection <select id="cy-mode"><option value="none">none (check, then write)</option><option value="occ">OCC: validate ancestor versions at commit</option><option value="lock">per-drive move lock</option></select></label>
        <label>Interleaving <select id="cy-sch"><option value="interleaved">T1.read, T2.read, T1.write, T2.write, T1.commit, T2.commit</option><option value="serial">serial: T1 then T2</option><option value="reverse">reverse commit order</option></select></label>
        <button class="btn btn-sm btn-primary" id="cy-run">▶ Run</button>
      </div>
      <div class="tr-two"><div class="tr-box"><b>Execution log</b><div id="cy-log" style="margin-top:4px"></div></div><div class="tr-box" id="cy-tree"></div></div>`)}

    <h2>Cross-shard moves: saga vs 2PC</h2>
    <p>With <span class="mono">shard = hash(parent_id)</span> a move from folder P (shard 1) to Q (shard 2) must <b>delete a row on one shard and insert on another</b> atomically.
    Listing must never show the file twice or <i>zero</i> times.</p>
    ${c.table(['', 'Two-phase commit', 'Saga with a commit record'], [
      ['How', 'prepare on both shards (locks) → durable COMMIT decision → commit both', 'stage invisible copy → mark old row → <b>flip ONE op record</b> → finish both sides (idempotent)'],
      ['Atomic visibility', 'yes — locks hide intermediate state', 'yes — readers consult the op record only for <span class="mono">moving/incoming</span> rows'],
      ['Coordinator crash', '<b>participants hold locks (in-doubt) until recovery</b>', 'no locks held; recovery rolls forward/back from the op record'],
      ['Latency', '2 round-trips + 2 log forces', 'similar; async completion after the commit point'],
      ['Used when', 'Spanner (Paxos-replicated coordinator ⇒ in-doubt window is short)', 'sharded MySQL/Postgres, Vitess-style, outbox workers'],
    ])}
    ${c.lab('Lab 5 — Cross-shard move: crash anywhere, recover', 'Move file <span class="mono">n</span> from folder P (shard 1) to folder Q (shard 2). Pick the protocol and <b>where the coordinator crashes</b>; run with and without recovery. Watch the rows on each shard, locks, and what a listing of P and Q shows at that moment.', `
      <div class="controls">
        <label>Protocol <select id="cx-mode"><option value="2pc">two-phase commit</option><option value="saga" selected>saga + commit record</option></select></label>
        <label>Crash <select id="cx-crash"></select></label>
        <label><input type="checkbox" id="cx-rec" checked> run recovery</label>
        <button class="btn btn-sm btn-primary" id="cx-run">▶ Run</button>
      </div>
      <div class="tr-two"><div class="tr-box"><b>Timeline</b><div id="cx-log" style="margin-top:4px"></div></div><div class="tr-box"><b>State</b><div id="cx-state" style="margin-top:4px"></div></div></div>
      <div id="cx-snaps" class="small" style="margin-top:6px"></div>`)}
    ${c.code(`# saga worker (Python) — every step idempotent, driven by the durable op record
def move(op):                                   # op = (op_id, file, from_folder, to_folder)
    s2.upsert(op.file, parent=op.to, state="incoming", op=op.id)       # 1 (invisible)
    s1.update(op.file, state="moving", op=op.id)                       # 2 (soft lock: other writers see 'moving' → 409/retry)
    ops.cas(op.id, "PENDING", "COMMITTED")                             # 3 ★ commit point: ONE row, strongly consistent
    finish(op)

def finish(op):                                 # also what the recovery sweeper calls for COMMITTED ops
    s2.update(op.file, state="live");  s1.delete(op.file)              # 4, 5  (safe to repeat)

def recover(op):                                # sweeper: ops older than 30 s that are still PENDING
    if ops.get(op.id) == "COMMITTED": finish(op)
    else: s1.update(op.file, state="live"); s2.delete(op.file); ops.cas(op.id, "PENDING", "ABORTED")`, { lang: 'python', title: 'cross-shard move saga' })}
    ${c.details('The cycle check across shards', `
      <p>The ancestor walk now crosses shards (each hop may be a different shard). Options: (1) keep a <b>denormalised ancestor chain / path</b> on every folder row (rewritten asynchronously, used only as a <i>hint</i>), then verify authoritatively with the per-drive move lock; (2) put <b>all folders of a drive on one shard</b> and shard only the files (folders are 1–2 % of rows) — the cycle check stays single-shard and the move lock is a row lock on the drive; (3) on Spanner, the read of the ancestor chain is a serializable multi-split transaction.</p>`)}

    <h2>Caching the tree</h2>
    <p>Listing and ACL checks are ~10× the writes, so they are served from cache. The trick is cheap, <b>correct invalidation</b>: every folder carries a <span class="mono">children_version</span> bumped in the same transaction as any child mutation.</p>
    ${c.code(`// cache key embeds the version → no explicit invalidation, stale entries just stop being read
key  = \`ls:\${folderId}:\${folder.children_version}:\${sort}:\${pageToken}\`      // Redis, TTL 5 min
meta = await redis.get(\`meta:\${folderId}\`)         // {children_version, acl_version, depth}  ← tiny hot record, TTL 5 s
hit  = meta && await redis.get(key(meta.children_version))
if (!hit) { rows = await db.listKeyset(folderId, token, 100); await redis.setex(key, 300, rows); }
// Thundering herd on a viral folder: single-flight per key + 'stale-while-revalidate' for 2 s
// Ancestor chain / effective ACL: cache by (fileId, tree_version of the drive) — a move bumps drive.tree_version`, { lang: 'js', title: 'listing cache' })}

    <h2>The tree at every stage (S0 → S5)</h2>
    ${c.table(['Stage', 'Tree storage', 'Listing', 'Move', 'Breaks next'], [
      ['S0 · 10 K files', '<span class="mono">files.parent_id</span> on one Postgres, recursive CTE for breadcrumbs', 'ORDER BY name LIMIT (index)', 'UPDATE one row; cycle check in app', 'no uniqueness on name, no sync'],
      ['S1 · 1 M', 'adjacency + partial unique <span class="mono">(parent_id,name)</span>; <span class="mono">version</span> column; <span class="mono">changes</span> feed', 'keyset pagination introduced', 'txn: cycle check + update + change row', 'listing CPU, big folders'],
      ['S2 · 100 M', 'same + Redis <span class="mono">meta:{id}</span> and listing cache; replicas for listing', 'replica reads, <span class="mono">min_change_id</span> RYW', 'primary only', 'single primary: 100 M rows, ancestors for ACL'],
      ['S3 · 5 B', '<b>sharded by owner</b> (64 shards) + <span class="mono">file_dir</span>; Zanzibar parent tuples for ACL', 'single shard per owner', 'single-shard txn; cross-owner moves (shared drives) via saga', '<b>hot shard: giant shared drive</b>'],
      ['S4 · 80 B', 'shared drives get <b>range splits</b> (drive,path,name); folders co-located, files spread', 'follower reads + head-page cache', 'move lock per drive; saga across splits', 'cross-region latency'],
      ['S5 · 500 B', 'Spanner interleaved: <span class="mono">files</span> keyed by <span class="mono">(drive_id, parent_id, name)</span>; home region leader', 'stale reads in nearest replica (≤ 10 s)', 'serializable multi-split txn (2PC inside Spanner)', 'cost of cross-region moves ⇒ keep a drive in one region'],
    ])}

    <h2>Failure scenarios</h2>
    ${c.scenario({ title: 'Page 19 000 of Camera Uploads times out', severity: 'high',
      context: 'S2. A user with 2 M photos opens the web UI; the app loads "all pages" to compute a total.',
      symptoms: ['p99 listing latency 8 s for that one user', 'Replica CPU spikes, replication lag grows', 'Duplicates and missing photos while paginating during an upload burst'],
      rootCause: '<span class="mono">LIMIT/OFFSET</span> scans and discards N×page rows; offsets are positions, not identities.',
      impact: 'A single user degrades a shared replica; incorrect listings erode trust.',
      solutions: [
        { name: 'Keyset pagination + opaque tokens', how: 'Index <span class="mono">(parent_id, name, id)</span>; token = last key; API refuses client-supplied offsets.', pros: ['Constant cost per page', 'Stable under inserts/deletes'], cons: ['No jump-to-page-N (use alphabet/date jump index)', 'Sort changes need matching indexes'], when: 'Always for big collections.' },
        { name: 'Virtualised UI + approximate counts', how: 'Fetch only visible window; show "about 2 M items" from a counter updated asynchronously.', pros: ['No COUNT(*)'], cons: ['Counter drift'], when: 'Web/mobile clients.' },
      ], takeaway: 'Offsets are positions; keys are identities. Paginate by key.' })}
    ${c.scenario({ title: 'Two concurrent moves orphan a department\'s folder', severity: 'critical',
      context: 'Admin A moves "Marketing" into "Sales" while admin B moves "Sales" into "Marketing" (a reorg script).',
      symptoms: ['Both requests return 200', 'Both folders vanish from the drive listing; files still exist and are billable', 'Recursive CTE on the pair loops forever'],
      rootCause: 'Check-then-write cycle check under READ COMMITTED: each transaction saw a valid tree (write skew).',
      impact: 'Subtrees unreachable; support must repair by hand; recursive queries without a depth guard melt the DB.',
      solutions: [
        { name: 'Validate ancestor versions at commit (OCC / SERIALIZABLE)', how: 'Read-set includes every node on the new parent\'s ancestor chain; commit fails if any version changed.', pros: ['No global lock; reads never block'], cons: ['Retry loop; hot ancestors (root) conflict often'], when: 'Default.' },
        { name: 'Per-drive move lock', how: 'Row lock / lease on <span class="mono">drives.tree_lock</span> for the duration of move (ms).', pros: ['Simple and obviously correct'], cons: ['Serialises all moves in a drive (rare, so fine)'], when: 'Shared drives, cross-shard moves.' },
        { name: 'Defence in depth', how: 'Max depth 100 and cycle guard in every recursive query; nightly fsck finds unreachable nodes.', pros: ['Limits blast radius'], cons: ['Does not prevent'], when: 'Always as a safety net.' },
      ], takeaway: 'A tree invariant spans rows: make the check part of the commit, not a prelude to it.' })}
    ${c.scenario({ title: 'The giant shared drive melts shard 17', severity: 'critical',
      context: 'S3. A 4 M-item company drive is created; all of it lives on shard 17 (sharded by owner = the drive).',
      symptoms: ['Shard 17 CPU 100 % while 63 shards idle', 'Every user in other tenants on shard 17 sees 2 s listings', 'Rebalancing cannot split an owner'],
      rootCause: 'Shard key = tenant; the tenant is larger than a shard.',
      impact: 'Noisy-neighbour outage; the biggest customers get the worst experience.',
      solutions: [
        { name: 'Range-shard shared drives', how: 'Key <span class="mono">(drive_id, parent_path, name)</span>; auto-split by size/QPS; directory service maps ranges → shards.', pros: ['Splits hot ranges, even inside a folder'], cons: ['Cross-range moves need saga/2PC', 'Range directory is critical'], when: 'S4+ for drives &gt; 100 K items.' },
        { name: 'Dedicated cell for mega-tenants', how: 'Move the drive to its own shard group; per-drive admission control.', pros: ['Isolation is immediate'], cons: ['Manual, cost'], when: 'Stop-gap while range sharding lands.' },
      ], takeaway: 'Shard by something smaller than your largest tenant.' })}
    ${c.scenario({ title: 'Coordinator dies mid-2PC: a folder is "locked" for an hour', severity: 'high',
      context: 'A cross-shard move coordinator pod is OOM-killed after both shards voted YES but before it logged the decision.',
      symptoms: ['Edits to the file return 409 "in transaction"', 'Lock-wait alarms on shards 1 and 2', 'Retries pile up'],
      rootCause: 'In-doubt participants cannot decide alone — 2PC blocks until the coordinator (or its log) returns.',
      impact: 'Availability loss for the moved file and its siblings sharing the lock.',
      solutions: [
        { name: 'Replicated coordinator log + recovery sweeper', how: 'Decision log on a Paxos/Raft group; sweeper resolves in-doubt ops older than N seconds (commit if COMMIT logged, else abort).', pros: ['Bounded in-doubt window (seconds)'], cons: ['More moving parts'], when: 'Any 2PC.' },
        { name: 'Saga with a single commit record', how: 'No participant locks; recovery rolls forward/back from one row (Lab 5).', pros: ['Never blocks readers'], cons: ['Need idempotent steps + visibility rules'], when: 'Sharded SQL without a global transaction manager.' },
      ], takeaway: 'Decide who owns the commit point, make it durable and replicated — then everything else is retryable.' })}

    <h2>Interview deep dive</h2>
    ${c.dialogue([
      { who: 'i', text: 'How would you store the folder hierarchy for a Drive-scale system?' },
      { who: 'bad', text: 'A folders table with a path string like /a/b/c, and queries use LIKE. Moves just update the path.' },
      { who: 'note', text: 'Materialized path makes a move O(subtree): moving a 100 K folder rewrites 100 K rows and indexes, and renames corrupt every path if names are stored in it.' },
      { who: 'c', text: 'I start from the operations. Listing and ACL checks dominate reads; moves are rare but must be instant and atomic. So the <b>adjacency list is the source of truth</b> — one row per node with a parent id — because move is a single-row update. Everything else is derived: depth as a column, ancestor chains and effective ACLs in a cache keyed by tree version, subtree counters asynchronously. I would reach for a closure table only for a read-heavy derived index like permissions-by-subtree, never as the truth.' },
      { who: 'i', text: 'A user has 2 million files in one folder. How do you list it?' },
      { who: 'c', text: 'Keyset pagination on a unique composite index (parent_id, name, id), an opaque token carrying the last key, no total count. Cost per page is constant and it is stable under concurrent uploads, which offsets are not. For jumping, I provide jump anchors (first letter / date buckets).' },
      { who: 'i', text: 'You shard by owner. A shared drive has 5 million items. Now?' },
      { who: 'c', text: 'Tenant larger than a shard is the failure. For shared drives I would range-shard by (drive, path, name) with load-based splitting so even a hot folder splits, and keep folder rows co-located so the cycle check stays cheap. The price: moves across ranges become cross-shard, so I need a saga or 2PC.' },
      { who: 'i', text: 'Two admins move A into B and B into A at the same time.' },
      { who: 'c', text: 'Classic write skew. The cycle check must be part of the commit: the read-set includes the new parent\'s ancestor chain and the commit validates their versions, or a per-drive move lock because moves are rare. I would also add a max depth and a cycle guard to every recursive query, and an fsck job that looks for unreachable nodes.' },
      { who: 'good', text: 'Starts from operations, picks the truth by the hardest requirement (atomic O(1) move), derives the rest, names the write-skew anomaly and the fix — staff level.' },
      { who: 'i', text: 'And a cross-shard move: 2PC or saga?' },
      { who: 'c', text: 'It depends on the platform. On Spanner, 2PC is built in with a replicated coordinator. On sharded SQL I prefer a saga with a <b>single commit record</b>: stage an invisible copy, mark the old row as moving, flip one op row, then finish idempotently. Readers only consult the op record for rows in a transitional state, so the file is visible exactly once at every instant and no locks survive a crash.' },
    ], 'Mock interview — folder tree at scale')}
    ${c.details('Follow-up: Rename a folder that 100 K clients are syncing. What happens to the feed?', `
      <p>One feed entry (<span class="mono">move</span> for the folder). Children are not rewritten; clients that store paths rewrite their local prefix (Module 09). With a materialized-path <i>derived index</i> (search, ACL) the update is asynchronous and tolerates a short staleness because the authoritative check uses the adjacency chain.</p>`)}
    ${c.details('Follow-up: Name uniqueness inside a folder — how do you enforce it across a saga/shard boundary?', `
      <p>The unique index <span class="mono">(parent_id, name)</span> lives on the shard that owns the <i>destination</i> folder, so step 1 of the saga (insert <span class="mono">incoming</span>) enforces it — the insert fails with <span class="mono">name_taken</span> before anything else was touched. Drive allows duplicate names in one folder (it identifies by id); if you choose that product behaviour, uniqueness disappears but listings need a stable (name, id) order.</p>`)}
    ${c.details('Follow-up: How do you compute folder size / item count without scanning the subtree?', `
      <p>Maintain counters incrementally from the change feed (create +1, delete −1, move: −subtree at old ancestors, +subtree at new) into a rollup table <span class="mono">folder_stats</span>, aggregated per ancestor via the cached chain; reconcile nightly with a scan (counters drift). Never synchronous: it would make every upload a hot write on the root.</p>`)}
    ${c.details('Follow-up: What is the maximum depth, and why limit it?', `
      <p>Enforce ≤ 100–500 levels: bounds recursive CTE cost, path length, ACL walk cost, UI breadcrumb and the cycle-check read-set. The limit is checked on create and on move (<span class="mono">depth(new_parent) + height(subtree) ≤ MAX</span>; height is a cached column).</p>`)}

    ${c.quiz([
      { q: 'Which representation makes a folder move a single-row write?', options: ['Closure table', 'Materialized path', 'Adjacency list', 'Nested sets'], answer: 2, explain: 'Only the parent pointer changes; the others store derived ancestry that must be rewritten for the whole subtree.' },
      { q: 'Why does OFFSET pagination get slower with each page?', options: ['Bigger responses', 'The DB reads and discards offset rows every time', 'Cache misses', 'Token size'], answer: 1, explain: 'Cost is O(offset + limit) per page, so a full walk is O(N²/page). Keyset is O(limit).' },
      { q: 'Two concurrent moves X→Y and Y→X both pass the cycle check. What went wrong?', options: ['Deadlock', 'Write skew: the check and the write were not validated together', 'Index corruption', 'Clock skew'], answer: 1, explain: 'Each saw a valid tree. Validate the ancestor chain versions at commit (OCC) or take a per-drive move lock.' },
      { q: 'Sharding by hash(file_id) gives perfect balance. What is the cost?', options: ['Hot shard', 'Listing a folder scatters to every shard', 'Moves are always cross-shard', 'No cost'], answer: 1, explain: 'Children of one folder spread over all shards; a list is a scatter-gather and p99 is the max of N shards.' },
      { q: 'In the saga with a commit record, where is the commit point?', options: ['Inserting the incoming row', 'Flipping the op record PENDING→COMMITTED', 'Deleting the old row', 'The ack to the client'], answer: 1, explain: 'Before it recovery rolls back; after it recovery rolls forward. Readers use it to hide the old row/show the new row atomically.' },
      { q: 'What is the main operational risk of 2PC across shards?', options: ['Extra latency only', 'In-doubt participants hold locks until the coordinator recovers', 'Duplicate rows', 'Lost writes'], answer: 1, explain: 'A coordinator crash between prepare and decision blocks the locked rows; replicate the decision log and sweep.' },
      { q: 'A closure table for a 5 M-item drive with average depth 6 has about how many rows?', options: ['5 M', '10 M', '35 M', '500 M'], answer: 2, explain: 'N × (depth + 1) ≈ 5 M × 7 ≈ 35 M.' },
      { q: 'Best cache key for a folder listing page?', options: ['folder_id only, TTL 1 s', 'folder_id + children_version + sort + page token', 'user_id', 'file name'], answer: 1, explain: 'The version in the key makes invalidation implicit: any child mutation bumps it and old pages are never read again.' },
    ])}
    ${c.takeaways([
      'Pick the <b>source of truth</b> by the hardest write (atomic O(1) move) → <b>adjacency list</b>; derive ancestors/ACL/depth/counters and cache them by version.',
      'Closure and path tables turn <b>reads</b> into lookups by making <b>moves</b> O(subtree) — use them only as derived indexes.',
      'Paginate by <b>key</b>, never by offset: constant cost, stable under concurrent writes; no total counts.',
      'Shard key must be smaller than your largest tenant: range-split shared drives; weigh hot spots vs list fan-out vs cross-shard moves.',
      'Cycle prevention = part of the commit (OCC on the ancestor chain or a per-drive move lock) + depth limit + fsck.',
      'Cross-shard move: <b>one durable commit record</b>; saga rolls forward/back idempotently, 2PC needs a replicated coordinator log.',
      'Next: who may see which node → <a href="#/permissions-sharing">Permissions &amp; Sharing</a>. Previous: <a href="#/sync-engine">Sync Engine</a>.',
    ])}
  `;

  /* ================================================================== */
  /* Lab wiring                                                          */
  /* ================================================================== */
  function wire(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const esc = c.esc;

    /* ---------- Lab 1: representations ---------- */
    let T, seed = 1;
    const sizes = () => { const m = new Map(); const rec = (id) => { let n = 1; for (const k of T.adj.kids.get(id)) n += rec(k); m.set(id, n); return n; }; rec(0); return m; };
    const label = (id, sz) => `${id === 0 ? '/ (root)' : Tree.pathOf(T, id)} · ${sz.get(id)} items · depth ${Tree.depth(T, id)}`.slice(0, 90);
    function newTree() {
      T = Tree.build(Tree.gen($('#tr-shape').value, seed++));
      const r = rng32(seed), fol = T.nodes.filter((n) => n.folder && n.depth >= 2 && n.depth <= 3).map((n) => n.id); Tree.setAcl(T, [0, 1, 2].map(() => fol[(r() * fol.length) | 0]).filter((x) => x !== undefined));
      fill(); $('#tr-out').innerHTML = '<div class="muted small" style="grid-column:1/-1">Press <b>Run on all three</b>.</div>'; $('#tr-verdict').innerHTML = ''; info();
    }
    function fill() {
      const sz = sizes(), fol = T.nodes.filter((n) => n.folder && n.id !== 0).sort((a, b) => sz.get(b.id) - sz.get(a.id));
      const deep = T.nodes.slice().sort((a, b) => Tree.depth(T, b.id) - Tree.depth(T, a.id)).slice(0, 3).map((n) => n.id);
      const ids = [0, ...fol.slice(0, 3).map((n) => n.id), ...fol.slice(Math.floor(fol.length / 2), Math.floor(fol.length / 2) + 3).map((n) => n.id), ...deep, ...(fol.length > 8 ? [fol[fol.length - 1].id] : [])];
      const uniq = [...new Set(ids)], html = uniq.map((id) => `<option value="${id}">${esc(label(id, sz))}</option>`).join('');
      const ps = $('#tr-src').value || '-1', pd = $('#tr-dst').value || '-1';
      $('#tr-src').innerHTML = html; $('#tr-dst').innerHTML = html;
      $('#tr-src').value = uniq.includes(+ps) ? ps : String(uniq[1] !== undefined ? uniq[1] : 0);
      const srcId = +$('#tr-src').value, dstPick = uniq.find((id) => id !== 0 && T.nodes[id].folder && !T.clo.byDesc.get(id).has(srcId) && Tree.depth(T, id) >= 2) ?? uniq.find((id) => !T.clo.byDesc.get(id).has(srcId)) ?? 0;
      $('#tr-dst').value = uniq.includes(+pd) && !T.clo.byDesc.get(+pd).has(srcId) ? pd : String(dstPick);
    }
    function info() {
      const N = T.nodes.length, cr = Tree.closureRows(T), amp = cr / N;
      $('#tr-info').innerHTML = `${N} nodes · <b>closure rows ${fmtN(cr)}</b> (${amp.toFixed(1)}× the node table) · at 5 M items this shape ≈ <b>${fmtN(amp * 5e6)} closure rows</b> · ACL entries on: ${[...T.acl].map((i) => esc(i === 0 ? '/' : Tree.pathOf(T, i))).join(', ')}`;
    }
    function run1() {
      const op = $('#tr-op').value, src = +$('#tr-src').value; let dst = +$('#tr-dst').value;
      let res, extra = '';
      if (op === 'children') res = Tree.ops.children(T, src);
      else if (op === 'subtree') res = Tree.ops.subtree(T, src);
      else if (op === 'acl') res = Tree.ops.acl(T, src);
      else if (op === 'isAncestor') res = Tree.ops.isAncestor(T, src, dst);
      else {
        if (!T.nodes[dst].folder) dst = T.adj.parent.get(dst);
        const mv = Tree.move(T, src, dst);
        if (mv.error) { $('#tr-out').innerHTML = `<div class="tr-card worst" style="grid-column:1/-1"><h5>❌ Rejected: ${esc(mv.error)}</h5><div class="small">The cycle check walked ${mv.checked} ancestors from the target. Every representation must refuse this — pick a DST outside the SRC subtree.</div></div>`; return; }
        res = mv.res; extra = `Moved a subtree of <b>${mv.subtree}</b> node(s). `; const errs = Tree.verify(T); extra += errs.length ? `<span class="bad">✘ stores diverged: ${errs.slice(0, 3).join(', ')}</span>` : '<span class="good">✔ adjacency, closure and path stores re-verified consistent</span>';
        fill(); info();
      }
      const names = { adjacency: 'Adjacency list', closure: 'Closure table', path: 'Materialized path' }, ks = ['adjacency', 'closure', 'path'];
      const mx = Math.max(...ks.map((k) => res[k].ms)), mn = Math.min(...ks.map((k) => res[k].ms));
      $('#tr-out').innerHTML = ks.map((k) => { const r = res[k], cls = mx > mn * 1.5 ? (r.ms === mn ? 'best' : r.ms === mx ? 'worst' : '') : '';
        const rv = Array.isArray(r.result) ? r.result.length + ' ids' : r.result === undefined ? '' : String(r.result);
        return `<div class="tr-card ${cls}"><h5><span>${names[k]}</span><span class="tr-tag ${cls === 'best' ? 'g' : cls === 'worst' ? 'r' : ''}">${r.ms.toFixed(2)} ms</span></h5>
          <div class="tr-bar"><i style="width:${Math.max(2, 100 * r.ms / mx)}%;background:${cls === 'worst' ? '#ef4444' : cls === 'best' ? '#22c55e' : '#60a5fa'}"></i></div>
          <div class="mono small">rows read <b>${fmtN(r.rows)}</b> · rows written <b>${fmtN(r.writes)}</b> · seeks <b>${r.seeks}</b></div>
          ${rv ? `<div class="small muted">result: ${esc(rv)}</div>` : ''}<div class="tr-sql">${esc(r.sql)}</div></div>`; }).join('');
      $('#tr-verdict').innerHTML = extra;
    }
    $('#tr-run').addEventListener('click', run1); $('#tr-reset').addEventListener('click', newTree); $('#tr-shape').addEventListener('change', newTree);

    /* ---------- Lab 2: pagination ---------- */
    const N = 100000, F0 = Pg.make(N, 2); let P = {}, deleted = new Set();
    const L = () => +$('#pg-l').value;
    const mkP = (mode) => ({ mode, F: { items: F0.items.slice(), nextId: F0.nextId }, page: 0, off: 0, after: null, scanned: 0, dups: 0, seen: new Map(), pageScanned: 0, first: null, last: null, done: false, skipped: null });
    function pgReset() { P = { o: mkP('offset'), k: mkP('keyset') }; deleted = new Set(); pgRender(); drawChart(); }
    function pgNext(p) {
      if (p.done) return;
      const pg = p.mode === 'offset' ? Pg.offsetPage(p.F, p.off, L()) : Pg.keysetPage(p.F, p.after, L());
      p.pageScanned = pg.scanned; p.scanned += pg.scanned; for (const it of pg.items) { if (p.seen.has(it.id)) p.dups++; p.seen.set(it.id, 1); }
      p.page++; p.off += L(); if (p.mode === 'keyset') p.after = pg.token; if (pg.items.length < L()) p.done = true;
      p.first = pg.items[0]; p.last = pg.items[pg.items.length - 1];
    }
    function pgRender() {
      const initial = F0.items.map((x) => x.id);
      for (const [key, p] of [['o', P.o], ['k', P.k]]) {
        let skip = ''; if (p.done) { let s = 0; for (const id of initial) if (!deleted.has(id) && !p.seen.has(id)) s++; p.skipped = s; }
        const q = p.mode === 'offset' ? `SELECT … ORDER BY name,id <b>LIMIT ${L()} OFFSET ${p.off}</b>` : `SELECT … WHERE (name,id) &gt; (${p.after ? esc("'" + p.after.name + "'") + ', ' + p.after.id : 'NULL'}) ORDER BY name,id <b>LIMIT ${L()}</b>`;
        $('#pg-' + key).innerHTML = `<b>${p.mode === 'offset' ? '🅾 OFFSET pagination' : '🔑 KEYSET pagination'}</b> <span class="muted small">page ${p.page}${p.done ? ' · end' : ''}</span>
          <div class="mono small" style="margin:4px 0">${q}</div>
          <div class="small">this page scanned <b>${fmtN(p.pageScanned)}</b> rows · total scanned <b>${fmtN(p.scanned)}</b></div>
          <div class="small muted mono">${p.first ? esc(p.first.name) + ' … ' + esc(p.last.name) : '—'}</div>
          <div class="small" style="margin-top:4px">duplicates returned: <b class="${p.dups ? 'bad' : 'good'}">${p.dups}</b>${p.skipped !== null ? ` · items skipped: <b class="${p.skipped ? 'bad' : 'good'}">${p.skipped}</b>` : ' · skipped: (finish walk to compute)'}</div>`;
      }
    }
    function drawChart() {
      const l = L(), pages = Math.ceil(N / l), o = [], k = []; for (let i = 0; i < pages; i++) { o.push(Math.min(N, (i + 1) * l)); k.push(l); }
      sim.lineChart($('#pg-chart'), { series: [{ name: 'OFFSET', color: '#ef4444', data: o }, { name: 'KEYSET', color: '#22c55e', data: k }], yLabel: 'rows scanned', xLabel: 'page number', fmtY: (v) => fmtN(v) });
      const so = o.reduce((a, b) => a + b, 0), sk = k.reduce((a, b) => a + b, 0), big = (1e6 * 1e6) / (2 * l);
      $('#pg-sum').innerHTML = `Full walk of 100 K items @ ${l}/page: OFFSET scans <b>${fmtN(so)}</b> rows vs KEYSET <b>${fmtN(sk)}</b> (<b>${Math.round(so / sk)}×</b>). Extrapolating to a 1 M-item folder: OFFSET ≈ <b>${fmtN(big)}</b> rows scanned in total (≈ ${Math.round(big / 2e6 / 60)} min of pure index scanning at 2 M rows/s) vs 1 M for keyset.`;
    }
    $('#pg-next').addEventListener('click', () => { pgNext(P.o); pgNext(P.k); pgRender(); });
    $('#pg-x10').addEventListener('click', () => { for (let i = 0; i < 10; i++) { pgNext(P.o); pgNext(P.k); } pgRender(); });
    $('#pg-ins').addEventListener('click', () => { for (let i = 0; i < 3; i++) { const nm = 'AAA_new_upload_' + (P.o.F.nextId); Pg.insert(P.o.F, nm); Pg.insert(P.k.F, nm); } pgRender(); });
    $('#pg-del').addEventListener('click', () => { const base = Math.max(3, Math.floor(P.o.off * 0.5)); for (let i = 0; i < 3; i++) { const x = P.o.F.items[Math.min(P.o.F.items.length - 1, base + i * 7)]; if (!x) continue; deleted.add(x.id); for (const p of [P.o, P.k]) { const ix = p.F.items.findIndex((y) => y.id === x.id); if (ix >= 0) p.F.items.splice(ix, 1); } } pgRender(); });
    $('#pg-fin').addEventListener('click', () => { for (const p of [P.o, P.k]) for (let g = 0; g < 5000 && !p.done; g++) pgNext(p); pgRender(); });
    $('#pg-reset').addEventListener('click', pgReset); $('#pg-l').addEventListener('change', pgReset);

    /* ---------- Lab 3: hot shards ---------- */
    function htRun() {
      const strat = $('#ht-s').value, big = +$('#ht-big').value, r = Hot.simulate({ strategy: strat, bigSize: big, ops: 60000, seed: 9 }), mean = r.totalHits / 64;
      sim.barChart($('#ht-chart'), { labels: r.perShard.map((_, i) => (i % 8 === 0 ? String(i) : '')), values: r.perShard, colors: r.perShard.map((v) => (v > 2 * mean ? '#ef4444' : v > 1.4 * mean ? '#eab308' : '#60a5fa')), fmt: (v) => fmtN(v) });
      const tone = r.hot > 3 ? 'bad' : r.hot > 1.6 ? 'warn' : 'good';
      $('#ht-out').innerHTML = c.table(['Metric', 'Value', 'What it means'], [
        ['Busiest shard vs mean', `<b class="${tone}">×${r.hot.toFixed(1)}</b> (shard ${r.hottest}, ${(100 * r.hotShare).toFixed(1)} % of all requests)`, 'a shard sized for the mean falls over at the max'],
        ['Giant drive\'s share of ops', (100 * r.bigShare).toFixed(0) + ' %', 'one tenant\'s traffic'],
        ['Requests per list', `<b class="${r.listFanout > 8 ? 'bad' : 'good'}">${r.listFanout.toFixed(1)}</b> shard(s)`, 'scatter-gather ⇒ p99 = slowest of N'],
        ['Moves that are cross-shard', `<b class="${r.crossMoves > 0.5 ? 'warn' : 'good'}">${(100 * r.crossMoves).toFixed(0)} %</b>`, 'each needs a saga / 2PC'],
        ['Rows on the biggest shard', `${fmtN(r.maxRows)} (mean ${fmtN(r.meanRows)})`, strat === 'owner' && big >= 1e6 ? '<span class="bad">≥ the whole drive — cannot be split</span>' : 'storage balance'],
      ]) + `<div class="small muted" style="margin-top:4px">${esc(Hot.strategies[strat])}</div>`;
    }
    $('#ht-s').addEventListener('change', htRun); $('#ht-big').addEventListener('change', htRun); $('#ht-run').addEventListener('click', htRun);

    /* ---------- Lab 4: cycle prevention ---------- */
    const logHtml = (lines) => lines.map((l) => `<div class="small ${l.k === 'warn' ? 'warn' : l.k === 'ok' ? 'good' : l.k === 'err' ? 'bad' : 'muted'}">${esc(l.m)}</div>`).join('');
    function cyRun() {
      const pre = $('#cy-pre').value, mode = $('#cy-mode').value, sch = $('#cy-sch').value, r = Mv.run(mode, pre, Mv.SCHEDULES[sch]), before = Mv.render(Mv.tree());
      $('#cy-log').innerHTML = `<div class="small muted">${esc(Mv.PRESETS[pre].label)}</div><div class="small muted mono">schedule: ${Mv.SCHEDULES[sch].join(' → ')}</div>` + logHtml(r.log);
      $('#cy-tree').innerHTML = `<div class="tr-two" style="margin:0"><div><b>Before</b><pre class="tr-tree">${esc(before.lines.join('\n'))}</pre></div><div><b>After</b><pre class="tr-tree">${esc(r.lines.join('\n'))}</pre>
        ${r.cycle ? `<div class="tr-lost" style="margin-top:6px"><b>💥 CYCLE — unreachable from root:</b> ${r.lost.join(', ')}<br>These folders (and everything below them) have vanished from the drive.</div>` : '<div class="good small" style="margin-top:6px">✔ tree invariant holds (every node reachable from R)</div>'}</div></div>`;
    }
    $('#cy-run').addEventListener('click', cyRun);

    /* ---------- Lab 5: cross-shard ---------- */
    function cxFill() { const m = $('#cx-mode').value; $('#cx-crash').innerHTML = '<option value="-1">no crash (happy path)</option>' + Cross.steps[m].map((s, i) => `<option value="${i}">crash BEFORE step ${i + 1}: ${esc(s[0].slice(0, 54))}</option>`).join(''); }
    function cxRun() {
      const m = $('#cx-mode').value, cr = +$('#cx-crash').value, rec = $('#cx-rec').checked, r = Cross.run(m, cr < 0 ? null : cr, rec), st = r.st;
      $('#cx-log').innerHTML = logHtml(r.ev);
      const rows = (s) => st.shards[s].map((x) => `${x.id}@${x.parent} <span class="tr-tag ${x.state === 'live' ? 'g' : 'y'}">${x.state}</span>`).join('<br>') || '<span class="dim">(empty)</span>';
      const vis = (v) => `<div class="tr-vis">${v.map((x) => `<span>${x}</span>`).join('') || '<i class="dim small">empty</i>'}</div>`;
      const atCrash = cr >= 0 && rec ? `<div class="small muted" style="margin-top:4px">At the crash (before recovery): P shows [${r.visBefore.P.join(', ')}], Q shows [${r.visBefore.Q.join(', ')}]${r.visBefore.lock ? ' · <span class="bad">row locked (in-doubt)</span>' : ''}</div>` : '';
      const total = r.visAfter.P.length + r.visAfter.Q.length;
      $('#cx-state').innerHTML = `<div class="tr-shard"><div class="${st.lock ? 'locked' : ''}"><b>shard 1</b> (folder P)<br>${rows(1)}</div><div><b>shard 2</b> (folder Q)<br>${rows(2)}</div></div>
        <div class="small" style="margin-top:6px">lock: ${st.lock ? '<b class="bad">HELD (blocked until recovery)</b>' : 'none'} · ${m === '2pc' ? 'coordinator log: [' + st.coord.log.join(', ') + ']' : 'op record: ' + (st.op ? st.op.state : 'none')}</div>
        <div class="small" style="margin-top:6px">Listing of <b>P</b>:${vis(r.visAfter.P)} Listing of <b>Q</b>:${vis(r.visAfter.Q)}</div>${atCrash}
        <div class="small" style="margin-top:6px">${total === 1 ? '<b class="good">✔ file visible exactly once</b>' : '<b class="bad">✘ visible ' + total + ' times</b>'}${st.lock ? ' — but <b class="bad">writes to it are blocked</b>' : ''}</div>`;
      $('#cx-snaps').innerHTML = r.snaps.length ? '<b>Visibility after every executed step</b> ' + r.snaps.map((s, i) => `<span class="tr-tag ${s.P.length + s.Q.length === 1 ? 'g' : 'r'}">step ${i + 1}: P=${s.P.length} Q=${s.Q.length}</span>`).join(' ') : '';
    }
    $('#cx-mode').addEventListener('change', () => { cxFill(); cxRun(); }); $('#cx-crash').addEventListener('change', cxRun); $('#cx-rec').addEventListener('change', cxRun); $('#cx-run').addEventListener('click', cxRun);

    newTree(); pgReset(); htRun(); cyRun(); cxFill(); $('#cx-crash').value = '3'; cxRun();
    $('#tr-op').value = 'move'; run1();
  }

  CA.register({
    id: 'metadata-folder-tree-scaling', section: 'core', order: 100,
    title: 'Metadata & Folder-Tree Scaling', level: 'Expert', minutes: 45, labs: 5,
    tags: ['folder-tree', 'closure-table', 'materialized-path', 'pagination', 'sharding', 'saga', '2pc', 'cycle'],
    summary: 'Adjacency vs closure vs materialized path with real row counts, keyset pagination of 2 M-item folders, hot shared-drive shards, and cycle-safe, crash-safe cross-shard moves.',
    render(root, ctx) { root.innerHTML = style() + body(); wire(root, ctx); },
  });
})();
