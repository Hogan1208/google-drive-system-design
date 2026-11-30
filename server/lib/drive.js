'use strict';
/* Drive core: users, folders/files, resumable uploads, commit (one SQLite transaction), versions, trash, GC, change feed, ACL. */
const crypto = require('node:crypto');
const { sha256, httpErr } = require('./chunkstore');

const now = () => Date.now();
const rid = (p) => p + crypto.randomBytes(6).toString('hex');
const HEX64 = /^[0-9a-f]{64}$/;

class Drive {
  constructor({ db, store, events, cfg }) {
    this.db = db;
    this.store = store;
    this.events = events;
    this.cfg = cfg;
    this.hooks = {};
    this.subs = new Map();
    this.inflight = new Map();
    this.stats = { uploadsCommitted: 0, chunksStored: 0, chunksDeduped: 0, bytesStored: 0, bytesDeduped: 0, commits: 0, commitMs: [] };
    this.chaos = { failUploadAfter: null, failCommitOnce: false, failUploadsLeft: 0 };
  }

  /* ---------- tiny helpers ---------- */
  get(sql, ...p) { return this.db.prepare(sql).get(...p); }
  all(sql, ...p) { return this.db.prepare(sql).all(...p); }
  run(sql, ...p) { return this.db.prepare(sql).run(...p); }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch (e2) { /* already rolled back */ }
      throw e;
    }
  }

  user(ref) {
    const row = /^\d+$/.test(String(ref)) ? this.get('SELECT * FROM users WHERE id = ?', Number(ref)) : this.get('SELECT * FROM users WHERE name = ? OR email = ?', String(ref), String(ref));
    if (!row) throw httpErr(404, 'unknown_user', `no such user: ${ref}`);
    return row;
  }

  file(id) {
    const f = this.get('SELECT * FROM files WHERE id = ?', id);
    if (!f) throw httpErr(404, 'file_not_found', `no such file: ${id}`);
    return f;
  }

  /** role of `userId` on a file: owner / editor / viewer / null. ACLs inherit down the folder tree. */
  role(userId, f) {
    if (f.owner_id === userId) return 'owner';
    let cur = f;
    let best = null;
    for (let depth = 0; cur && depth < 64; depth++) {
      const a = this.get("SELECT role FROM file_acl WHERE file_id = ? AND principal_type = 'user' AND principal_id = ?", cur.id, String(userId));
      if (a && (a.role === 'editor' || !best)) best = a.role;
      cur = cur.parent_id ? this.get('SELECT * FROM files WHERE id = ?', cur.parent_id) : null;
    }
    return best;
  }
  need(userId, f, level = 'viewer') {
    const r = this.role(userId, f);
    const ok = r === 'owner' || r === 'editor' || (level === 'viewer' && r === 'viewer');
    if (!ok) throw httpErr(r ? 403 : 404, r ? 'forbidden' : 'file_not_found', r ? `needs ${level} access` : `no such file: ${f.id}`);
    return r;
  }

  /* ---------- change feed + notifications ---------- */
  feedUsers(f) {
    const set = new Set([f.owner_id]);
    let cur = f;
    for (let d = 0; cur && d < 64; d++) {
      for (const a of this.all("SELECT principal_id FROM file_acl WHERE file_id = ? AND principal_type = 'user'", cur.id)) set.add(Number(a.principal_id));
      cur = cur.parent_id ? this.get('SELECT * FROM files WHERE id = ?', cur.parent_id) : null;
    }
    return [...set];
  }

  addChange(userId, fileId, kind, version, origin) {
    const next = this.get('SELECT COALESCE(MAX(change_id), 0) + 1 AS n FROM changes WHERE owner_id = ?', userId).n;
    this.run('INSERT INTO changes (owner_id, change_id, file_id, kind, version, origin, created_at) VALUES (?,?,?,?,?,?,?)', userId, next, fileId, kind, version ?? null, origin ?? null, now());
    return next;
  }

  /** Fan-out on write: one change row per user who can see the file. Returns users to notify after COMMIT. */
  recordChange(f, kind, origin, only) {
    const users = only || this.feedUsers(f);
    for (const u of users) this.addChange(u, f.id, kind, f.head_version, origin);
    return users;
  }

  notify(users) {
    for (const u of users) for (const fn of this.subs.get(u) || []) fn();
  }
  subscribe(userId, fn) {
    if (!this.subs.has(userId)) this.subs.set(userId, new Set());
    this.subs.get(userId).add(fn);
    return () => this.subs.get(userId).delete(fn);
  }

  changesSince(userId, cursor, limit = 200) {
    const rows = this.all(
      `SELECT c.change_id, c.file_id, c.kind, c.version, c.origin, c.created_at, f.name, f.parent_id, f.is_folder, f.head_version, f.size_bytes, f.trashed_at,
              (SELECT sha256 FROM file_versions v WHERE v.file_id = f.id AND v.version = f.head_version) AS sha256
         FROM changes c LEFT JOIN files f ON f.id = c.file_id WHERE c.owner_id = ? AND c.change_id > ? ORDER BY c.change_id LIMIT ?`,
      userId, Number(cursor) || 0, limit
    );
    const latest = this.get('SELECT COALESCE(MAX(change_id), 0) AS m FROM changes WHERE owner_id = ?', userId).m;
    const next = rows.length ? rows[rows.length - 1].change_id : Number(cursor) || 0;
    return { changes: rows, cursor: next, latest, has_more: next < latest };
  }

  async waitChanges(userId, cursor, waitMs) {
    let out = this.changesSince(userId, cursor);
    if (out.changes.length || !waitMs) return out;
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; clearTimeout(t); unsub(); resolve(); } };
      const unsub = this.subscribe(userId, fin);
      const t = setTimeout(fin, waitMs);
    });
    out = this.changesSince(userId, cursor);
    out.waited = true;
    return out;
  }

  /* ---------- folders & listing ---------- */
  mkdir(userId, name, parentId, origin) {
    const f = this.createNode(userId, name, parentId, true, origin);
    return f;
  }

  createNode(userId, name, parentId, isFolder, origin, mime) {
    name = String(name || '').trim();
    if (!name || name.includes('/')) throw httpErr(400, 'bad_name', 'name must be non-empty and contain no "/"');
    if (parentId) {
      const p = this.file(parentId);
      if (!p.is_folder) throw httpErr(400, 'parent_not_folder', 'parent is not a folder');
      this.need(userId, p, 'editor');
    }
    const owner = parentId ? this.file(parentId).owner_id : userId;
    const dup = this.get('SELECT id FROM files WHERE owner_id = ? AND COALESCE(parent_id, \'\') = ? AND name = ? AND trashed_at IS NULL', owner, parentId || '', name);
    if (dup) throw httpErr(409, 'name_exists', `"${name}" already exists here`, { file_id: dup.id });
    const id = rid('f_');
    const t = now();
    let users;
    this.tx(() => {
      this.run('INSERT INTO files (id, owner_id, parent_id, name, is_folder, mime, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, owner, parentId || null, name, isFolder ? 1 : 0, mime || null, t, t);
      users = this.recordChange(this.file(id), 'create', origin);
    });
    this.notify(users);
    return this.file(id);
  }

  /** Keyset-paginated folder listing: cursor = last "name\0id". */
  list(userId, parentId, { limit = 100, cursor, trashed = false } = {}) {
    limit = Math.min(Math.max(1, Number(limit) || 100), 1000);
    let owner = userId;
    if (parentId) {
      const p = this.file(parentId);
      this.need(userId, p, 'viewer');
      owner = p.owner_id;
    }
    let after = ['', ''];
    if (cursor) {
      try { after = Buffer.from(cursor, 'base64url').toString().split('\0'); } catch (e) { throw httpErr(400, 'bad_cursor', 'bad page cursor'); }
    }
    const rows = this.all(
      `SELECT f.*, (SELECT COUNT(*) FROM file_versions v WHERE v.file_id = f.id) AS versions FROM files f
        WHERE f.owner_id = ? AND COALESCE(f.parent_id, '') = ? AND (f.trashed_at IS NOT NULL) = ? AND (f.name > ? OR (f.name = ? AND f.id > ?))
        ORDER BY f.name, f.id LIMIT ?`,
      owner, parentId || '', trashed ? 1 : 0, after[0], after[0], after[1], limit + 1
    );
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { items: page, next_cursor: rows.length > limit && last ? Buffer.from(`${last.name}\0${last.id}`).toString('base64url') : null };
  }

  sharedWithMe(userId) {
    return this.all(
      `SELECT f.*, a.role, u.name AS owner_name FROM file_acl a JOIN files f ON f.id = a.file_id JOIN users u ON u.id = f.owner_id
        WHERE a.principal_type = 'user' AND a.principal_id = ? AND f.trashed_at IS NULL ORDER BY f.name`, String(userId));
  }

  path(f) {
    const parts = [];
    for (let cur = f, d = 0; cur && d < 64; d++) {
      parts.unshift(cur.name);
      cur = cur.parent_id ? this.get('SELECT * FROM files WHERE id = ?', cur.parent_id) : null;
    }
    return '/' + parts.join('/');
  }

  descendants(id) {
    return this.all('WITH RECURSIVE d(id) AS (SELECT id FROM files WHERE parent_id = ? UNION ALL SELECT f.id FROM files f JOIN d ON f.parent_id = d.id) SELECT id FROM d', id).map((r) => r.id);
  }

  move(userId, id, { parent_id, name }, origin) {
    const f = this.file(id);
    this.need(userId, f, 'editor');
    const newParent = parent_id === undefined ? f.parent_id : parent_id || null;
    const newName = name === undefined ? f.name : String(name).trim();
    if (!newName || newName.includes('/')) throw httpErr(400, 'bad_name', 'bad name');
    if (newParent) {
      const p = this.file(newParent);
      if (!p.is_folder) throw httpErr(400, 'parent_not_folder', 'target is not a folder');
      if (newParent === id || this.descendants(id).includes(newParent)) throw httpErr(400, 'cycle', 'cannot move a folder into itself');
    }
    const dup = this.get("SELECT id FROM files WHERE owner_id = ? AND COALESCE(parent_id,'') = ? AND name = ? AND trashed_at IS NULL AND id != ?", f.owner_id, newParent || '', newName, id);
    if (dup) throw httpErr(409, 'name_exists', `"${newName}" already exists in the target folder`);
    let users;
    const before = this.feedUsers(f);
    this.tx(() => {
      this.run('UPDATE files SET parent_id = ?, name = ?, updated_at = ? WHERE id = ?', newParent, newName, now(), id);
      const nf = this.file(id);
      users = [...new Set([...before, ...this.feedUsers(nf)])];
      this.recordChange(nf, 'move', origin, users);
    });
    this.notify(users);
    return this.file(id);
  }

  /* ---------- uploads ---------- */
  normDeclared(chunks) {
    return (chunks || []).map((c) => {
      const id = typeof c === 'string' ? c : c.id;
      if (!HEX64.test(id)) throw httpErr(400, 'bad_chunk_id', 'chunk ids are lowercase hex SHA-256');
      return { id, bytes: typeof c === 'string' ? null : Number(c.bytes) || null };
    });
  }

  createUpload(userId, b) {
    const user = this.user(userId);
    const name = String(b.name || '').trim();
    if (!name || name.includes('/')) throw httpErr(400, 'bad_name', 'name required');
    let fileId = b.file_id || null;
    let parent = b.parent_id || null;
    if (fileId) {
      const f = this.file(fileId);
      this.need(user.id, f, 'editor');
      parent = f.parent_id;
    } else if (parent) {
      const p = this.file(parent);
      if (!p.is_folder) throw httpErr(400, 'parent_not_folder', 'parent is not a folder');
      this.need(user.id, p, 'editor');
    }
    const size = Number(b.size) || 0;
    if (size < 0 || size > 5 * 2 ** 40) throw httpErr(400, 'bad_size', 'size must be 0..5 TB');
    if (user.used_bytes + size > user.quota_bytes) throw httpErr(413, 'quota_exceeded', `quota ${user.quota_bytes} B, used ${user.used_bytes} B`, { used: user.used_bytes, quota: user.quota_bytes });
    const declared = this.normDeclared(b.chunks);
    const id = rid('up_');
    const t = now();
    this.run(
      'INSERT INTO upload_sessions (id, owner_id, file_id, name, parent_id, total_bytes, declared, received, state, base_version, storage_class, device, mime, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, user.id, fileId, name, parent, size, JSON.stringify(declared), '[]', 'open', b.base_version ?? null, b.storage_class === 'warm' ? 'warm' : 'hot', b.device || null, b.mime || null, t, t + this.cfg.sessionTtlMs
    );
    const present = new Set();
    for (const d of declared) {
      const r = this.get('SELECT 1 AS x FROM chunks WHERE chunk_id = ?', d.id);
      if (r) {
        present.add(d.id);
        this.run('UPDATE chunks SET last_seen_at = ?, last_access_at = ? WHERE chunk_id = ?', t, t, d.id); // dedup hit: "I need this chunk" — protects it from GC for the grace period
      }
    }
    const missing = [...new Set(declared.map((d) => d.id).filter((h) => !present.has(h)))];
    this.stats.chunksDeduped += declared.length - missing.length;
    this.events.push('upload', `session ${id} for "${name}": ${declared.length} chunks declared, ${missing.length} missing, ${declared.length - missing.length} dedup hits`);
    return { upload_id: id, state: 'open', chunk_count: declared.length, missing, dedup_hits: declared.length - missing.length, expires_at: t + this.cfg.sessionTtlMs, chunk_size_hint: this.cfg.chunkSize };
  }

  session(id) {
    const s = this.get('SELECT * FROM upload_sessions WHERE id = ?', id);
    if (!s) throw httpErr(404, 'upload_not_found', `no such upload session: ${id}`);
    return s;
  }

  uploadStatus(id) {
    const s = this.session(id);
    const declared = JSON.parse(s.declared);
    const received = new Set(JSON.parse(s.received));
    const have = (h) => received.has(h) || !!this.get('SELECT 1 AS x FROM chunks WHERE chunk_id = ?', h);
    const bitmap = declared.map((d) => (have(d.id) ? '1' : '0')).join('');
    return {
      upload_id: s.id, state: s.state, name: s.name, file_id: s.file_id, total_bytes: s.total_bytes, chunk_count: declared.length,
      received_count: bitmap.split('1').length - 1, bitmap, missing: declared.filter((d) => !have(d.id)).map((d) => d.id),
      expires_at: s.expires_at, created_at: s.created_at, committed_at: s.committed_at,
    };
  }

  async putChunk(uploadId, hash, buf, cls) {
    const s = this.session(uploadId);
    if (s.state !== 'open') throw httpErr(409, 'upload_closed', `session is ${s.state}`);
    if (s.expires_at < now()) throw httpErr(410, 'upload_expired', 'upload session expired');
    if (!HEX64.test(hash)) throw httpErr(400, 'bad_chunk_id', 'chunk id must be the SHA-256 hex of the body');
    if (buf.length > this.cfg.chunkMax) throw httpErr(413, 'chunk_too_large', `max ${this.cfg.chunkMax} bytes per chunk`);
    const declared = JSON.parse(s.declared);
    if (declared.length && !declared.some((d) => d.id === hash)) throw httpErr(400, 'chunk_not_in_manifest', 'chunk was not declared when the session was created');
    if (sha256(buf) !== hash) throw httpErr(400, 'hash_mismatch', 'body does not hash to the chunk id (corrupted in transit)');
    let stored = false;
    if (!this.get('SELECT 1 AS x FROM chunks WHERE chunk_id = ?', hash)) {
      if (!this.inflight.has(hash)) {
        const p = (async () => {
          const put = await this.store.put(hash, buf, cls === 'warm' || cls === 'hot' ? cls : s.storage_class);
          const t = now();
          this.run('INSERT OR IGNORE INTO chunks (chunk_id, bytes, refcount, storage_class, scheme, stripe_id, locations, created_at, last_seen_at, last_access_at) VALUES (?,?,?,?,?,?,?,?,?,?)', hash, buf.length, 0, put.storage_class, put.scheme, put.stripe_id, JSON.stringify(put.locations), t, t, t);
          return true;
        })().finally(() => this.inflight.delete(hash));
        this.inflight.set(hash, p);
        stored = await p;
        this.stats.chunksStored++;
        this.stats.bytesStored += buf.length;
      } else await this.inflight.get(hash);
    } else {
      this.run('UPDATE chunks SET last_seen_at = ? WHERE chunk_id = ?', now(), hash);
      this.stats.chunksDeduped++;
      this.stats.bytesDeduped += buf.length;
    }
    const cur = JSON.parse(this.session(uploadId).received);
    if (!cur.includes(hash)) this.run('UPDATE upload_sessions SET received = ? WHERE id = ?', JSON.stringify([...cur, hash]), uploadId);
    return { chunk_id: hash, bytes: buf.length, stored, dedup: !stored };
  }

  commit(userId, uploadId, body = {}) {
    const t0 = performance.now();
    const s = this.session(uploadId);
    if (String(s.owner_id) !== String(this.user(userId).id)) throw httpErr(403, 'forbidden', 'not your upload session');
    if (s.state === 'committed') return { file_id: s.file_id, version: s.result_version, idempotent_replay: true };
    if (s.state !== 'open') throw httpErr(409, 'upload_closed', `session is ${s.state}`);
    if (s.expires_at < now()) throw httpErr(410, 'upload_expired', 'upload session expired');
    const list = body.chunks && body.chunks.length ? this.normDeclared(body.chunks) : JSON.parse(s.declared);
    let users = [];
    const result = this.tx(() => {
      const missing = [];
      let total = 0;
      const bytesOf = new Map();
      for (const c of list) {
        const r = this.get('SELECT bytes FROM chunks WHERE chunk_id = ?', c.id);
        if (!r) missing.push(c.id);
        else { bytesOf.set(c.id, r.bytes); total += r.bytes; }
      }
      if (missing.length) throw httpErr(409, 'chunks_missing', `${[...new Set(missing)].length} chunk(s) not stored — upload them, then commit again`, { missing: [...new Set(missing)] });
      if (s.total_bytes && s.total_bytes !== total) throw httpErr(400, 'size_mismatch', `declared ${s.total_bytes} B but chunks add up to ${total} B`);
      const user = this.user(s.owner_id);
      let f;
      if (s.file_id) f = this.file(s.file_id);
      else {
        f = this.get("SELECT * FROM files WHERE owner_id = ? AND COALESCE(parent_id,'') = ? AND name = ? AND trashed_at IS NULL", user.id, s.parent_id || '', s.name);
        if (f && f.is_folder) throw httpErr(409, 'name_exists', 'a folder with that name exists');
      }
      if (f && s.base_version != null && f.head_version !== s.base_version) {
        throw httpErr(409, 'version_conflict', `file is at version ${f.head_version}, upload was based on ${s.base_version}`, { head_version: f.head_version, file_id: f.id });
      }
      if (user.used_bytes + total > user.quota_bytes) throw httpErr(413, 'quota_exceeded', 'quota exceeded', { used: user.used_bytes, quota: user.quota_bytes });
      const t = now();
      let kind = 'update';
      if (!f) {
        const id = rid('f_');
        this.run('INSERT INTO files (id, owner_id, parent_id, name, is_folder, mime, created_at, updated_at) VALUES (?,?,?,?,0,?,?,?)', id, s.owner_id, s.parent_id, s.name, s.mime, t, t);
        f = this.file(id);
        kind = 'create';
      }
      const version = f.head_version + 1;
      const manifestId = 'm_' + rid('').slice(0, 12);
      const ins = this.db.prepare('INSERT INTO manifest_chunks (manifest_id, idx, chunk_id) VALUES (?,?,?)');
      const inc = this.db.prepare('UPDATE chunks SET refcount = refcount + 1, last_seen_at = ? WHERE chunk_id = ?');
      const fileSha = body.sha256 || sha256(Buffer.from(list.map((c) => c.id).join('')));
      this.run('INSERT INTO manifests (manifest_id, file_id, version, chunk_count, bytes) VALUES (?,?,?,?,?)', manifestId, f.id, version, list.length, total);
      list.forEach((c, i) => { ins.run(manifestId, i, c.id); inc.run(t, c.id); });
      this.hooks.afterRefcount?.();
      if (this.chaos.failCommitOnce) { this.chaos.failCommitOnce = false; throw httpErr(500, 'injected_commit_failure', 'chaos: commit transaction aborted — nothing was written'); }
      for (const c of new Set(list.map((x) => x.id))) this.run('DELETE FROM gc_candidates WHERE chunk_id = ?', c);
      this.run('INSERT INTO file_versions (file_id, version, size_bytes, sha256, manifest_id, created_by, created_at) VALUES (?,?,?,?,?,?,?)', f.id, version, total, fileSha, manifestId, s.owner_id, t);
      this.run('UPDATE files SET head_version = ?, size_bytes = ?, updated_at = ?, mime = COALESCE(?, mime) WHERE id = ?', version, total, t, s.mime, f.id);
      this.run('UPDATE users SET used_bytes = used_bytes + ? WHERE id = ?', total, s.owner_id);
      this.run("UPDATE upload_sessions SET state = 'committed', file_id = ?, result_version = ?, committed_at = ? WHERE id = ?", f.id, version, t, uploadId);
      users = this.recordChange(this.file(f.id), kind, s.device);
      return { file_id: f.id, version, size: total, chunks: list.length, kind };
    });
    this.notify(users);
    const ms = performance.now() - t0;
    this.stats.commits++;
    this.stats.commitMs.push(ms);
    if (this.stats.commitMs.length > 500) this.stats.commitMs.shift();
    this.events.push('commit', `✔ committed "${s.name}" as v${result.version} (${result.chunks} chunks, ${result.size} B) in ${ms.toFixed(1)} ms`);
    return result;
  }

  /** Convenience for seeding / tests: chunk in-process, upload every missing chunk, commit. */
  async uploadBuffer(userId, name, parentId, buf, { chunks, cls, mime, fileId, base_version, device } = {}) {
    const parts = chunks || [buf];
    const list = parts.map((p) => ({ id: sha256(p), bytes: p.length }));
    const up = this.createUpload(userId, { name, parent_id: parentId, size: buf.length, chunks: list, storage_class: cls, mime, file_id: fileId, base_version, device });
    const byId = new Map(parts.map((p) => [sha256(p), p]));
    for (const h of up.missing) await this.putChunk(up.upload_id, h, byId.get(h), cls);
    return this.commit(userId, up.upload_id, { sha256: sha256(buf) });
  }

  expireSessions() {
    const r = this.run("UPDATE upload_sessions SET state = 'expired' WHERE state = 'open' AND expires_at < ?", now());
    if (r.changes) this.events.push('upload', `expired ${r.changes} abandoned upload session(s) — their stored chunks are now garbage for GC`);
    return r.changes;
  }

  /* ---------- manifests / reads ---------- */
  manifestFor(fileId, version) {
    const f = this.file(fileId);
    const v = version ?? f.head_version;
    const ver = this.get('SELECT * FROM file_versions WHERE file_id = ? AND version = ?', fileId, v);
    if (!ver) throw httpErr(404, 'version_not_found', `no version ${v}`);
    const chunks = this.all('SELECT m.idx, m.chunk_id, c.bytes, c.scheme, c.storage_class, c.locations, c.refcount FROM manifest_chunks m JOIN chunks c USING (chunk_id) WHERE m.manifest_id = ? ORDER BY m.idx', ver.manifest_id);
    return { file: f, version: ver, chunks };
  }

  versions(fileId) {
    return this.all('SELECT v.version, v.size_bytes, v.sha256, v.created_at, v.created_by, u.name AS created_by_name, m.chunk_count FROM file_versions v JOIN users u ON u.id = v.created_by JOIN manifests m USING (manifest_id) WHERE v.file_id = ? ORDER BY v.version DESC', fileId);
  }

  restoreVersion(userId, fileId, version, origin) {
    const f = this.file(fileId);
    this.need(userId, f, 'editor');
    const src = this.manifestFor(fileId, version);
    let users;
    const out = this.tx(() => {
      const nv = f.head_version + 1;
      const t = now();
      const mid = 'm_' + rid('').slice(0, 12);
      this.run('INSERT INTO manifests (manifest_id, file_id, version, chunk_count, bytes) VALUES (?,?,?,?,?)', mid, fileId, nv, src.chunks.length, src.version.size_bytes);
      for (const c of src.chunks) {
        this.run('INSERT INTO manifest_chunks (manifest_id, idx, chunk_id) VALUES (?,?,?)', mid, c.idx, c.chunk_id);
        this.run('UPDATE chunks SET refcount = refcount + 1, last_seen_at = ? WHERE chunk_id = ?', t, c.chunk_id);
        this.run('DELETE FROM gc_candidates WHERE chunk_id = ?', c.chunk_id);
      }
      this.run('INSERT INTO file_versions (file_id, version, size_bytes, sha256, manifest_id, created_by, created_at) VALUES (?,?,?,?,?,?,?)', fileId, nv, src.version.size_bytes, src.version.sha256, mid, userId, t);
      this.run('UPDATE files SET head_version = ?, size_bytes = ?, updated_at = ? WHERE id = ?', nv, src.version.size_bytes, t, fileId);
      this.run('UPDATE users SET used_bytes = used_bytes + ? WHERE id = ?', src.version.size_bytes, f.owner_id);
      users = this.recordChange(this.file(fileId), 'update', origin);
      return { file_id: fileId, version: nv, restored_from: version };
    });
    this.notify(users);
    this.events.push('versions', `restored ${f.name} v${version} as new v${out.version} (manifest copied, refcounts +1 — no bytes moved)`);
    return out;
  }

  /** Drop one version's manifest: refcount-- per chunk; chunks reaching 0 become GC candidates. */
  releaseVersion(fileId, version) {
    const ver = this.get('SELECT * FROM file_versions WHERE file_id = ? AND version = ?', fileId, version);
    if (!ver) return 0;
    const f = this.file(fileId);
    const t = now();
    for (const c of this.all('SELECT chunk_id FROM manifest_chunks WHERE manifest_id = ?', ver.manifest_id)) {
      this.run('UPDATE chunks SET refcount = refcount - 1 WHERE chunk_id = ?', c.chunk_id);
      const r = this.get('SELECT refcount FROM chunks WHERE chunk_id = ?', c.chunk_id);
      if (r && r.refcount <= 0) this.run('INSERT OR IGNORE INTO gc_candidates (chunk_id, first_zero_ref_at) VALUES (?,?)', c.chunk_id, t);
    }
    this.run('DELETE FROM manifest_chunks WHERE manifest_id = ?', ver.manifest_id);
    this.run('DELETE FROM manifests WHERE manifest_id = ?', ver.manifest_id);
    this.run('DELETE FROM file_versions WHERE file_id = ? AND version = ?', fileId, version);
    this.run('UPDATE users SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?', ver.size_bytes, f.owner_id);
    return ver.size_bytes;
  }

  deleteVersion(userId, fileId, version) {
    const f = this.file(fileId);
    this.need(userId, f, 'editor');
    if (Number(version) === f.head_version) throw httpErr(400, 'head_version', 'cannot delete the current version — restore another one first');
    this.tx(() => this.releaseVersion(fileId, Number(version)));
    return { ok: true };
  }

  /* ---------- trash / purge ---------- */
  trash(userId, id, origin) {
    const f = this.file(id);
    this.need(userId, f, 'editor');
    const ids = [id, ...this.descendants(id)];
    const users = new Set();
    this.tx(() => {
      const t = now();
      for (const i of ids) {
        this.run('UPDATE files SET trashed_at = ? WHERE id = ? AND trashed_at IS NULL', t, i);
        this.recordChange(this.file(i), 'trash', origin).forEach((u) => users.add(u));
      }
    });
    this.notify([...users]);
    return { trashed: ids.length };
  }

  untrash(userId, id, origin) {
    const f = this.file(id);
    this.need(userId, f, 'editor');
    const ids = [id, ...this.descendants(id)];
    const users = new Set();
    this.tx(() => {
      for (const i of ids) {
        const x = this.file(i);
        let name = x.name;
        while (this.get("SELECT 1 AS y FROM files WHERE owner_id = ? AND COALESCE(parent_id,'') = ? AND name = ? AND trashed_at IS NULL", x.owner_id, x.parent_id || '', name)) name += ' (restored)';
        this.run('UPDATE files SET trashed_at = NULL, name = ?, updated_at = ? WHERE id = ?', name, now(), i);
        this.recordChange(this.file(i), 'create', origin).forEach((u) => users.add(u));
      }
    });
    this.notify([...users]);
    return { restored: ids.length };
  }

  purgeOne(id, origin) {
    const f = this.get('SELECT * FROM files WHERE id = ?', id);
    if (!f) return 0;
    let freed = 0;
    for (const v of this.all('SELECT version FROM file_versions WHERE file_id = ?', id)) freed += this.releaseVersion(id, v.version);
    const users = this.feedUsers(f);
    for (const u of users) this.addChange(u, id, 'delete', null, origin);
    this.run('DELETE FROM file_acl WHERE file_id = ?', id);
    this.run('DELETE FROM files WHERE id = ?', id);
    return { freed, users };
  }

  purge(userId, id, origin) {
    const f = this.file(id);
    this.need(userId, f, 'owner');
    if (!f.trashed_at) throw httpErr(400, 'not_trashed', 'move it to trash first');
    return this.emptyTrashFor(f.owner_id, [id, ...this.descendants(id)], origin);
  }

  emptyTrash(userId, origin) {
    const ids = this.all('SELECT id FROM files WHERE owner_id = ? AND trashed_at IS NOT NULL ORDER BY is_folder', userId).map((r) => r.id);
    return this.emptyTrashFor(userId, ids, origin);
  }

  emptyTrashFor(userId, ids, origin) {
    let freed = 0;
    const users = new Set();
    this.tx(() => {
      for (const id of ids) {
        const r = this.purgeOne(id, origin);
        if (r) { freed += r.freed; r.users.forEach((u) => users.add(u)); }
      }
    });
    this.notify([...users]);
    this.events.push('trash', `🗑 emptied trash: ${ids.length} item(s) purged, ${freed} logical bytes released (refcounts decremented; chunks at 0 queue for GC)`);
    return { purged: ids.length, freed_bytes: freed };
  }

  /* ---------- sharing ---------- */
  share(userId, id, targetRef, role = 'viewer', origin) {
    const f = this.file(id);
    this.need(userId, f, 'owner');
    if (!['viewer', 'editor'].includes(role)) throw httpErr(400, 'bad_role', 'role must be viewer or editor');
    const target = this.user(targetRef);
    if (target.id === f.owner_id) throw httpErr(400, 'bad_target', 'owner already has access');
    let users;
    this.tx(() => {
      this.run("INSERT OR REPLACE INTO file_acl (file_id, principal_type, principal_id, role) VALUES (?, 'user', ?, ?)", id, String(target.id), role);
      users = [target.id];
      this.recordChange(f, 'share', origin, [target.id]);
      for (const d of this.descendants(id)) this.recordChange(this.file(d), 'share', origin, [target.id]);
    });
    this.notify(users);
    this.events.push('share', `shared "${f.name}" with ${target.name} as ${role} → row in file_acl + 'share' change in ${target.name}'s feed`);
    return { file_id: id, user: target.name, role };
  }

  unshare(userId, id, targetRef, origin) {
    const f = this.file(id);
    this.need(userId, f, 'owner');
    const target = this.user(targetRef);
    this.run("DELETE FROM file_acl WHERE file_id = ? AND principal_type = 'user' AND principal_id = ?", id, String(target.id));
    this.recordChange(f, 'unshare', origin, [target.id]);
    this.notify([target.id]);
    return { ok: true };
  }

  acl(id) {
    return this.all("SELECT a.principal_type, a.principal_id, a.role, u.name FROM file_acl a LEFT JOIN users u ON CAST(u.id AS TEXT) = a.principal_id WHERE a.file_id = ?", id);
  }

  /* ---------- GC ---------- */
  /** Mark & sweep. mark: chunks referenced by NO manifest become candidates (timestamped). sweep: delete candidates that stayed
   *  unreferenced AND unseen for graceMs (a dedup hit refreshes last_seen_at). Re-validated inside the delete transaction. */
  async gc({ graceMs = this.cfg.gcGraceMs, pinSessions = this.cfg.pinSessions } = {}) {
    const t = now();
    const out = { marked: 0, candidates: 0, rescued: 0, swept: 0, bytes_freed: 0, skipped_grace: 0, skipped_pinned: 0, refcount_fixed: 0, grace_ms: graceMs };
    const unref = this.all('SELECT chunk_id FROM chunks c WHERE NOT EXISTS (SELECT 1 FROM manifest_chunks m WHERE m.chunk_id = c.chunk_id)');
    out.marked = unref.length;
    for (const r of unref) this.run('INSERT OR IGNORE INTO gc_candidates (chunk_id, first_zero_ref_at) VALUES (?,?)', r.chunk_id, t);
    out.rescued = this.run('DELETE FROM gc_candidates WHERE chunk_id IN (SELECT chunk_id FROM manifest_chunks)').changes;
    out.refcount_fixed = this.run('UPDATE chunks SET refcount = (SELECT COUNT(*) FROM manifest_chunks m WHERE m.chunk_id = chunks.chunk_id) WHERE refcount != (SELECT COUNT(*) FROM manifest_chunks m WHERE m.chunk_id = chunks.chunk_id)').changes;
    const pinned = new Set();
    if (pinSessions) for (const s of this.all("SELECT declared FROM upload_sessions WHERE state = 'open' AND expires_at >= ?", t)) for (const d of JSON.parse(s.declared)) pinned.add(d.id);
    const cands = this.all('SELECT g.chunk_id, g.first_zero_ref_at, c.last_seen_at FROM gc_candidates g JOIN chunks c USING (chunk_id)');
    out.candidates = cands.length;
    this.run('DELETE FROM gc_candidates WHERE chunk_id NOT IN (SELECT chunk_id FROM chunks)');
    for (const c of cands) {
      if (c.first_zero_ref_at > t - graceMs || c.last_seen_at > t - graceMs) { out.skipped_grace++; continue; }
      if (pinned.has(c.chunk_id)) { out.skipped_pinned++; continue; }
      const row = this.tx(() => {
        if (this.get('SELECT 1 AS x FROM manifest_chunks WHERE chunk_id = ? LIMIT 1', c.chunk_id)) return null;
        const r = this.get('SELECT * FROM chunks WHERE chunk_id = ?', c.chunk_id);
        this.run('DELETE FROM chunks WHERE chunk_id = ?', c.chunk_id);
        this.run('DELETE FROM gc_candidates WHERE chunk_id = ?', c.chunk_id);
        return r;
      });
      if (!row) { out.rescued++; continue; }
      await this.store.remove(row);
      out.swept++;
      out.bytes_freed += row.bytes;
    }
    this.lastGc = { ...out, at: t };
    if (out.swept || out.candidates) this.events.push('gc', `GC: ${out.candidates} candidate(s), swept ${out.swept} (${out.bytes_freed} B), ${out.skipped_grace} still inside grace (${graceMs} ms), ${out.skipped_pinned} pinned by open uploads`);
    return out;
  }

  /** Reproduce the dedup/GC race end to end (used by the dashboard + lab). Returns a step-by-step narrative. */
  async gcRaceDemo(userId, graceMs) {
    const steps = [];
    const user = this.user(userId);
    const buf = crypto.randomBytes(120 * 1024);
    const id = sha256(buf);
    const a = await this.uploadBuffer(user.id, `race-${id.slice(0, 6)}.bin`, null, buf);
    steps.push(`A uploaded ${a.size} B; chunk ${id.slice(0, 8)} refcount=1`);
    this.trash(user.id, a.file_id);
    this.emptyTrash(user.id);
    this.run('UPDATE gc_candidates SET first_zero_ref_at = ? WHERE chunk_id = ?', now() - graceMs - 5000, id);
    this.run('UPDATE chunks SET last_seen_at = ? WHERE chunk_id = ?', now() - graceMs - 5000, id);
    steps.push(`A deleted + emptied trash → refcount=0, chunk queued in gc_candidates (zero-ref for > ${graceMs} ms)`);
    const up = this.createUpload(user.id, { name: `race-b-${id.slice(0, 6)}.bin`, size: buf.length, chunks: [{ id, bytes: buf.length }] });
    steps.push(`B starts the same content: dedup check says "have it" (missing=${up.missing.length}) — B will NOT re-upload`);
    const savedPin = this.cfg.pinSessions;
    this.cfg.pinSessions = false;
    const g = await this.gc({ graceMs });
    this.cfg.pinSessions = savedPin;
    steps.push(`GC sweep (grace ${graceMs} ms, session pinning off): swept=${g.swept}, skipped_grace=${g.skipped_grace}`);
    let outcome;
    try {
      this.commit(user.id, up.upload_id, {});
      outcome = 'B commit OK — the grace period (last_seen refreshed by the dedup hit) saved the chunk';
    } catch (e) {
      outcome = `B commit REJECTED: ${e.code} — the chunk was swept between the dedup check and commit; B must re-upload (the commit-time existence check is the safety net, never a dangling manifest)`;
    }
    steps.push(outcome);
    return { grace_ms: graceMs, swept: g.swept, ok: g.swept === 0, steps };
  }

  /* ---------- stats ---------- */
  dedupStats() {
    const logical = this.get('SELECT COALESCE(SUM(c.bytes), 0) AS b FROM manifest_chunks m JOIN chunks c USING (chunk_id)').b;
    const unique = this.get('SELECT COALESCE(SUM(bytes), 0) AS b FROM chunks').b;
    const k = this.store.k;
    const rep = this.get("SELECT COALESCE(SUM(bytes), 0) AS b, COUNT(*) AS n FROM chunks WHERE scheme = '3x'");
    const ec = this.get("SELECT COALESCE(SUM(bytes), 0) AS b, COUNT(*) AS n FROM chunks WHERE scheme != '3x'");
    const ecPhysical = this.all("SELECT bytes FROM chunks WHERE scheme != '3x'").reduce((a, r) => a + Math.ceil(r.bytes / k) * (k + 1), 0);
    const physical = rep.b * 3 + ecPhysical;
    return {
      logical_bytes: logical, unique_bytes: unique, physical_bytes: physical, dedup_ratio: unique ? +(logical / unique).toFixed(2) : 1,
      replicated_chunks: rep.n, ec_chunks: ec.n, replicated_bytes: rep.b, ec_bytes: ec.b,
      ec_physical_bytes: ecPhysical, ec_if_replicated_bytes: ec.b * 3, ec_savings_bytes: ec.b * 3 - ecPhysical,
      overhead_factor: unique ? +(physical / unique).toFixed(2) : 0, physical_vs_logical: logical ? +(physical / logical).toFixed(2) : 0,
    };
  }
}

module.exports = { Drive };
