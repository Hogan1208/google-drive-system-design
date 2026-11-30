'use strict';
/*
 * Chunk store: content-addressed blobs on N simulated storage nodes (directories under data/nodes/nX).
 *   - hot  chunks: 3x replication            scheme '3x'     (copies on 3 nodes)
 *   - warm chunks: erasure coding            scheme 'ec4_1'  (k=4 data shards + 1 XOR parity, survives ONE lost shard)
 * Production uses Reed-Solomon RS(10,4) (4 parities, 1.4x). XOR parity (k+1) shows the same mechanics at 1.25x.
 * Placement = rendezvous (highest-random-weight) hashing over the nodes that are UP. Metadata lives in SQLite (chunks, stripes).
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpErr = (status, code, message, extra) => Object.assign(new Error(message || code), { status, code, extra });

class StorageNode {
  constructor(id, dir) {
    this.id = id;
    this.dir = dir;
    this.up = true;
    this.slowMs = 0;
    this.downSince = null;
    this.reads = 0;
    this.writes = 0;
    fs.mkdirSync(dir, { recursive: true });
  }
  file(key) {
    return path.join(this.dir, key.slice(0, 2), key);
  }
  async put(key, buf) {
    if (!this.up) throw httpErr(503, 'node_down', `${this.id} is down`);
    if (this.slowMs) await sleep(this.slowMs);
    const f = this.file(key);
    await fs.promises.mkdir(path.dirname(f), { recursive: true });
    const tmp = f + '.tmp' + process.pid + Math.random().toString(36).slice(2, 6);
    await fs.promises.writeFile(tmp, buf);
    await fs.promises.rename(tmp, f);
    this.writes++;
  }
  async get(key) {
    if (!this.up) throw httpErr(503, 'node_down', `${this.id} is down`);
    if (this.slowMs) await sleep(this.slowMs);
    this.reads++;
    return fs.promises.readFile(this.file(key));
  }
  has(key) {
    return fs.existsSync(this.file(key));
  }
  async del(key) {
    await fs.promises.rm(this.file(key), { force: true });
  }
}

function xor(bufs, len) {
  const out = Buffer.alloc(len);
  for (const b of bufs) for (let i = 0; i < b.length; i++) out[i] ^= b[i];
  return out;
}

class ChunkStore {
  constructor(db, root, { nodes = 6, k = 4, events, hooks = {} } = {}) {
    this.db = db;
    this.root = root;
    this.k = k;
    this.events = events;
    this.nodes = new Map();
    for (let i = 1; i <= nodes; i++) this.nodes.set('n' + i, new StorageNode('n' + i, path.join(root, 'n' + i)));
    this.locks = new Map();
    this.counters = { degradedReads: 0, reads: 0, repaired: 0, scrubbed: 0, corruptFound: 0, tiered: 0, unrecoverable: 0 };
    this.scrub = { running: false, scanned: 0, total: 0, corrupt: 0, repaired: 0, lastRun: null };
    this.repair = { running: false, underReplicated: 0, repaired: 0, lastRun: null, unrecoverable: 0 };
    this.q = {
      stripe: db.prepare('SELECT * FROM stripes WHERE stripe_id = ?'),
      upd: db.prepare('UPDATE chunks SET scheme=?, storage_class=?, stripe_id=?, locations=? WHERE chunk_id=?'),
      setLoc: db.prepare('UPDATE chunks SET locations=? WHERE chunk_id=?'),
      setStripe: db.prepare('UPDATE stripes SET shards=?, state=? WHERE stripe_id=?'),
      insStripe: db.prepare('INSERT OR REPLACE INTO stripes (stripe_id, chunk_id, scheme, k, shards, state) VALUES (?,?,?,?,?,?)'),
      delStripe: db.prepare('DELETE FROM stripes WHERE stripe_id = ?'),
      all: db.prepare('SELECT * FROM chunks ORDER BY chunk_id'),
      one: db.prepare('SELECT * FROM chunks WHERE chunk_id = ?'),
    };
  }

  node(id) {
    return this.nodes.get(id);
  }
  upNodes() {
    return [...this.nodes.values()].filter((n) => n.up);
  }
  rank(key) {
    return [...this.nodes.values()]
      .map((n) => ({ n, s: crypto.createHash('sha256').update(key + '|' + n.id).digest().readUInt32BE(0) }))
      .sort((a, b) => b.s - a.s)
      .map((x) => x.n);
  }

  async withLock(id, fn) {
    while (this.locks.has(id)) await this.locks.get(id).catch(() => {});
    const p = (async () => fn())();
    this.locks.set(id, p);
    try {
      return await p;
    } finally {
      this.locks.delete(id);
    }
  }

  /* ---------- write ---------- */
  /** Store bytes for chunk_id. cls: 'hot' → 3x replication, 'warm'/'cold' → erasure coding. Returns the row fields to persist. */
  async put(chunkId, buf, cls = 'hot') {
    const wantEc = cls !== 'hot';
    if (wantEc && this.upNodes().length >= this.k + 1) return this._putEc(chunkId, buf, cls);
    if (wantEc) this.events?.push('store', `not enough nodes for EC (${this.upNodes().length} up) — falling back to 3x for ${chunkId.slice(0, 8)}`);
    return this._putRep(chunkId, buf, 'hot');
  }

  async _putRep(chunkId, buf, cls) {
    const targets = this.rank(chunkId).filter((n) => n.up).slice(0, 3);
    if (targets.length < 2) throw httpErr(503, 'not_enough_nodes', `only ${targets.length} storage node(s) up`);
    const res = await Promise.allSettled(targets.map((n) => n.put(chunkId, buf)));
    const ok = targets.filter((_, i) => res[i].status === 'fulfilled').map((n) => n.id);
    if (ok.length < 2) throw httpErr(503, 'write_quorum_failed', 'fewer than 2 replicas written');
    return { scheme: '3x', storage_class: cls, stripe_id: null, locations: ok };
  }

  _split(buf) {
    const k = this.k;
    const sz = Math.max(1, Math.ceil(buf.length / k));
    const shards = [];
    for (let i = 0; i < k; i++) {
      const s = Buffer.alloc(sz);
      if (i * sz < buf.length) buf.copy(s, 0, i * sz, Math.min(buf.length, (i + 1) * sz));
      shards.push(s);
    }
    shards.push(xor(shards, sz));
    return shards;
  }

  async _putEc(chunkId, buf, cls) {
    const shards = this._split(buf);
    const targets = this.rank(chunkId).filter((n) => n.up).slice(0, shards.length);
    const stripeId = 'st_' + chunkId.slice(0, 16);
    const res = await Promise.allSettled(targets.map((n, i) => n.put(`${chunkId}.s${i}`, shards[i])));
    if (res.some((r) => r.status === 'rejected')) throw httpErr(503, 'write_quorum_failed', 'EC shard write failed');
    const meta = shards.map((s, i) => ({ i, node: targets[i].id, sha: sha256(s), bytes: s.length }));
    this.q.insStripe.run(stripeId, chunkId, 'ec4_1', this.k, JSON.stringify(meta), 'ok');
    return { scheme: 'ec4_1', storage_class: cls, stripe_id: stripeId, locations: meta.map((m) => m.node) };
  }

  /* ---------- read ---------- */
  /** Cheap pre-flight for headers: is a read degraded / possible? */
  plan(row) {
    const locs = JSON.parse(row.locations);
    if (row.scheme === '3x') {
      const live = locs.filter((id) => this.node(id)?.up).length;
      return { degraded: live < locs.length, readable: live > 0 };
    }
    const dataDown = locs.slice(0, this.k).filter((id) => !this.node(id)?.up).length;
    const anyDown = locs.filter((id) => !this.node(id)?.up).length;
    return { degraded: dataDown > 0, readable: anyDown <= 1 };
  }

  async get(chunkId) {
    const row = this.q.one.get(chunkId);
    if (!row) throw httpErr(404, 'chunk_not_found', chunkId);
    this.counters.reads++;
    const out = row.scheme === '3x' ? await this._getRep(row) : await this._getEc(row);
    if (out.degraded) this.counters.degradedReads++;
    return out;
  }

  async _getRep(row) {
    const locs = JSON.parse(row.locations).map((id) => this.node(id)).filter(Boolean).sort((a, b) => (a.up ? 0 : 1) - (b.up ? 0 : 1) || a.slowMs - b.slowMs);
    let degraded = locs.some((n) => !n.up);
    for (const n of locs) {
      if (!n.up) continue;
      try {
        const buf = await n.get(row.chunk_id);
        if (sha256(buf) === row.chunk_id) return { data: buf, degraded, from: n.id };
        this.events?.push('corrupt', `checksum mismatch on ${n.id} for ${row.chunk_id.slice(0, 8)} — trying next replica`);
        this.counters.corruptFound++;
      } catch (e) {
        /* missing file / node died: try the next replica */
      }
      degraded = true;
    }
    this.counters.unrecoverable++;
    throw httpErr(503, 'chunk_unavailable', `no readable replica for ${row.chunk_id.slice(0, 12)}`);
  }

  async _readShard(meta, chunkId) {
    const n = this.node(meta.node);
    if (!n || !n.up) return null;
    try {
      const b = await n.get(`${chunkId}.s${meta.i}`);
      return sha256(b) === meta.sha ? b : null;
    } catch (e) {
      return null;
    }
  }

  async _getEc(row) {
    const st = this.q.stripe.get(row.stripe_id);
    const metas = JSON.parse(st.shards);
    const k = st.k;
    const data = await Promise.all(metas.slice(0, k).map((m) => this._readShard(m, row.chunk_id)));
    let degraded = false;
    const missing = data.map((d, i) => (d ? -1 : i)).filter((i) => i >= 0);
    if (missing.length) {
      degraded = true;
      const parity = await this._readShard(metas[k], row.chunk_id);
      if (missing.length > 1 || !parity) {
        this.counters.unrecoverable++;
        throw httpErr(503, 'chunk_unavailable', `EC stripe ${st.stripe_id} lost ${missing.length + (parity ? 0 : 1)} shards (can lose 1)`);
      }
      data[missing[0]] = xor([parity, ...data.filter(Boolean)], parity.length);
    }
    const buf = Buffer.concat(data).subarray(0, row.bytes);
    if (sha256(buf) !== row.chunk_id) throw httpErr(503, 'chunk_unavailable', 'reconstructed bytes fail checksum');
    return { data: buf, degraded, from: degraded ? 'parity' : 'shards' };
  }

  /* ---------- delete / tier / repair / scrub ---------- */
  async remove(row) {
    const locs = JSON.parse(row.locations);
    if (row.scheme === '3x') await Promise.all(locs.map((id) => this.node(id)?.del(row.chunk_id)));
    else {
      await Promise.all(locs.map((id, i) => this.node(id)?.del(`${row.chunk_id}.s${i}`)));
      this.q.delStripe.run(row.stripe_id);
    }
  }

  /** Move a hot 3x chunk to warm erasure-coded storage (cold tiering job). */
  async tier(chunkId) {
    return this.withLock(chunkId, async () => {
      const row = this.q.one.get(chunkId);
      if (!row || row.scheme !== '3x' || this.upNodes().length < this.k + 1) return false;
      const { data } = await this._getRep(row);
      const put = await this._putEc(chunkId, data, 'warm');
      const old = { ...row };
      this.q.upd.run(put.scheme, 'warm', put.stripe_id, JSON.stringify(put.locations), chunkId);
      await this.remove({ ...old, scheme: '3x' });
      this.counters.tiered++;
      return true;
    });
  }

  _deadAfter(node, force, repairAfterMs) {
    if (!node) return true;
    if (node.up) return false;
    return force || Date.now() - (node.downSince || 0) >= repairAfterMs;
  }

  /** Re-create copies/shards that are missing (file gone) or sit on a node that has been down longer than repairAfterMs. */
  async repairChunk(chunkId, { force = false, repairAfterMs = 0 } = {}) {
    return this.withLock(chunkId, async () => {
      const row = this.q.one.get(chunkId);
      if (!row) return { action: 'gone' };
      return row.scheme === '3x' ? this._repairRep(row, force, repairAfterMs) : this._repairEc(row, force, repairAfterMs);
    });
  }

  async _repairRep(row, force, repairAfterMs) {
    const locs0 = JSON.parse(row.locations);
    let locs = locs0;
    const bad = (id) => { const n = this.node(id); return this._deadAfter(n, force, repairAfterMs) || (n.up && !n.has(row.chunk_id)); };
    const good = locs.filter((id) => !bad(id));
    if (good.length >= 3) return { action: 'ok' };
    if (!good.length) {
      const anyUp = locs.some((id) => this.node(id)?.up);
      if (!anyUp) return { action: 'wait' };
      this.repair.unrecoverable++;
      return { action: 'unrecoverable' };
    }
    let src = null;
    for (const id of good) {
      const n = this.node(id);
      if (!n.up) continue;
      try {
        const b = await n.get(row.chunk_id);
        if (sha256(b) === row.chunk_id) { src = b; break; }
      } catch (e) { /* try next */ }
    }
    if (!src) return { action: 'unrecoverable' };
    const targets = this.rank(row.chunk_id).filter((n) => n.up && !good.includes(n.id)).slice(0, 3 - good.length);
    if (!targets.length) return { action: 'no_target' };
    await Promise.all(targets.map((n) => n.put(row.chunk_id, src)));
    locs = [...good, ...targets.map((n) => n.id)];
    this.q.setLoc.run(JSON.stringify(locs), row.chunk_id);
    this.counters.repaired += targets.length;
    this.repair.repaired += targets.length;
    this.events?.push('repair', `re-replicated ${row.chunk_id.slice(0, 8)} → ${targets.map((n) => n.id).join(',')} (copies ${good.length}→${locs.length})`);
    return { action: 'repaired', added: targets.map((n) => n.id) };
  }

  async _repairEc(row, force, repairAfterMs) {
    const st = this.q.stripe.get(row.stripe_id);
    const metas = JSON.parse(st.shards);
    const badIdx = metas.map((m, i) => {
      const n = this.node(m.node);
      return this._deadAfter(n, force, repairAfterMs) || (n.up && !n.has(`${row.chunk_id}.s${i}`)) ? i : -1;
    }).filter((i) => i >= 0);
    if (!badIdx.length) return { action: 'ok' };
    if (badIdx.length > 1) {
      const anyUp = metas.some((m) => this.node(m.node)?.up);
      if (anyUp && badIdx.every((i) => this.node(metas[i].node)?.up)) { this.repair.unrecoverable++; return { action: 'unrecoverable' }; }
      return { action: 'wait' };
    }
    const j = badIdx[0];
    const others = await Promise.all(metas.map((m, i) => (i === j ? null : this._readShard(m, row.chunk_id))));
    if (others.some((o, i) => i !== j && !o)) return { action: 'unrecoverable' };
    const rebuilt = xor(others.filter(Boolean), metas[j].bytes);
    if (sha256(rebuilt) !== metas[j].sha) return { action: 'unrecoverable' };
    const used = new Set(metas.map((m) => m.node));
    const target = this.rank(row.chunk_id).find((n) => n.up && !used.has(n.id));
    if (!target) return { action: 'no_target' };
    await target.put(`${row.chunk_id}.s${j}`, rebuilt);
    metas[j] = { ...metas[j], node: target.id };
    this.q.setStripe.run(JSON.stringify(metas), 'ok', st.stripe_id);
    this.q.setLoc.run(JSON.stringify(metas.map((m) => m.node)), row.chunk_id);
    this.counters.repaired++;
    this.repair.repaired++;
    this.events?.push('repair', `rebuilt shard s${j} of ${row.chunk_id.slice(0, 8)} from the other ${this.k} shards → ${target.id}`);
    return { action: 'repaired', added: [target.id] };
  }

  /** Scan all chunks and repair what is repairable. */
  async repairAll({ force = false, repairAfterMs = 0 } = {}) {
    if (this.repair.running) return { skipped: true };
    this.repair.running = true;
    const out = { checked: 0, repaired: 0, unrecoverable: 0, waiting: 0 };
    try {
      let under = 0;
      for (const row of this.q.all.all()) {
        out.checked++;
        const r = await this.repairChunk(row.chunk_id, { force, repairAfterMs });
        if (r.action === 'repaired') out.repaired++;
        if (r.action === 'unrecoverable') out.unrecoverable++;
        if (r.action === 'wait' || r.action === 'no_target') { out.waiting++; under++; }
      }
      this.repair.underReplicated = under;
      this.repair.lastRun = Date.now();
    } finally {
      this.repair.running = false;
    }
    return out;
  }

  /** Count chunks that currently have fewer healthy copies/shards than their scheme requires (for the dashboard). */
  underReplicated() {
    let n = 0;
    for (const row of this.q.all.all()) {
      const locs = JSON.parse(row.locations);
      const live = locs.filter((id, i) => this.node(id)?.up && this.node(id).has(row.scheme === '3x' ? row.chunk_id : `${row.chunk_id}.s${i}`)).length;
      if (live < (row.scheme === '3x' ? 3 : this.k + 1)) n++;
    }
    return n;
  }

  /** Verify every copy/shard checksum on up nodes; delete bad files and repair them from good ones. */
  async scrubAll({ repairAfterMs = 0 } = {}) {
    if (this.scrub.running) return { skipped: true };
    const rows = this.q.all.all();
    Object.assign(this.scrub, { running: true, scanned: 0, total: rows.length, corrupt: 0, repaired: 0 });
    const out = { scanned: 0, corrupt: 0, repaired: 0, unrecoverable: 0 };
    try {
      for (const row of rows) {
        const bad = await this._scrubOne(row);
        out.scanned++;
        this.scrub.scanned++;
        this.counters.scrubbed++;
        if (bad) {
          out.corrupt += bad;
          this.scrub.corrupt += bad;
          this.counters.corruptFound += bad;
          const r = await this.repairChunk(row.chunk_id, { repairAfterMs });
          if (r.action === 'repaired') { out.repaired++; this.scrub.repaired++; }
          if (r.action === 'unrecoverable') out.unrecoverable++;
        }
      }
      this.scrub.lastRun = Date.now();
    } finally {
      this.scrub.running = false;
    }
    return out;
  }

  async _scrubOne(row) {
    return this.withLock(row.chunk_id, async () => {
      const cur = this.q.one.get(row.chunk_id);
      if (!cur) return 0;
      const locs = JSON.parse(cur.locations);
      let bad = 0;
      if (cur.scheme === '3x') {
        for (const id of locs) {
          const n = this.node(id);
          if (!n?.up || !n.has(cur.chunk_id)) continue;
          const b = await n.get(cur.chunk_id).catch(() => null);
          if (!b || sha256(b) !== cur.chunk_id) {
            bad++;
            this.events?.push('scrub', `⚠ corrupt replica of ${cur.chunk_id.slice(0, 8)} on ${id} — deleting it, will re-replicate`);
            await n.del(cur.chunk_id);
          }
        }
      } else {
        const metas = JSON.parse(this.q.stripe.get(cur.stripe_id).shards);
        for (const m of metas) {
          const n = this.node(m.node);
          const key = `${cur.chunk_id}.s${m.i}`;
          if (!n?.up || !n.has(key)) continue;
          const b = await n.get(key).catch(() => null);
          if (!b || sha256(b) !== m.sha) {
            bad++;
            this.events?.push('scrub', `⚠ corrupt shard s${m.i} of ${cur.chunk_id.slice(0, 8)} on ${m.node} — deleting it, will rebuild from parity`);
            await n.del(key);
          }
        }
      }
      return bad;
    });
  }

  /* ---------- chaos ---------- */
  setNode(id, { up, slowMs }) {
    const n = this.node(id);
    if (!n) throw httpErr(404, 'no_such_node', id);
    if (up !== undefined && up !== n.up) {
      n.up = !!up;
      n.downSince = n.up ? null : Date.now();
      this.events?.push('chaos', n.up ? `node ${id} revived` : `💥 node ${id} killed`);
    }
    if (slowMs !== undefined) {
      n.slowMs = Math.max(0, Number(slowMs) || 0);
      this.events?.push('chaos', `node ${id} latency → ${n.slowMs} ms`);
    }
    return n;
  }

  /** Flip bytes of one on-disk copy/shard. Returns where. */
  corrupt(chunkId, which) {
    const row = chunkId ? this.q.one.get(chunkId) : (this.q.all.all().filter((r) => JSON.parse(r.locations).some((id) => this.node(id)?.up))[0]);
    if (!row) throw httpErr(404, 'chunk_not_found', 'no chunk to corrupt');
    const locs = JSON.parse(row.locations);
    const idx = which !== undefined ? locs.indexOf(which) : locs.findIndex((id) => this.node(id)?.up);
    if (idx < 0) throw httpErr(400, 'bad_node', 'chunk has no copy there');
    const n = this.node(locs[idx]);
    const key = row.scheme === '3x' ? row.chunk_id : `${row.chunk_id}.s${idx}`;
    const f = n.file(key);
    const buf = fs.readFileSync(f);
    for (let i = 0; i < Math.min(8, buf.length); i++) buf[i] ^= 0xff;
    fs.writeFileSync(f, buf);
    this.events?.push('chaos', `🧨 bit rot: corrupted ${key.slice(0, 12)}… on ${n.id}`);
    return { chunk_id: row.chunk_id, node: n.id, key };
  }

  nodeUsage() {
    const usage = new Map([...this.nodes.keys()].map((id) => [id, { chunks: 0, bytes: 0 }]));
    for (const row of this.q.all.all()) {
      const locs = JSON.parse(row.locations);
      const per = row.scheme === '3x' ? row.bytes : Math.ceil(row.bytes / this.k);
      for (const id of locs) {
        const u = usage.get(id);
        if (u) { u.chunks++; u.bytes += per; }
      }
    }
    return usage;
  }
}

module.exports = { ChunkStore, StorageNode, sha256, httpErr };
