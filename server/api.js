'use strict';
/* HTTP API of the mini-Drive + background jobs (expiry, GC, scrubber, repair, tiering). */
const { Router, HttpError, readRaw, reply } = require('./lib/http');
const { runReadOnly } = require('./lib/db');
const { httpErr } = require('./lib/chunkstore');

const JOBS = ['expire', 'gc', 'scrubber', 'repair', 'tiering'];

class Jobs {
  constructor(drive, store, cfg, events) {
    this.drive = drive;
    this.store = store;
    this.cfg = cfg;
    this.events = events;
    this.paused = Object.fromEntries(JOBS.map((j) => [j, false]));
    this.last = {};
    this.timers = [];
    this.busy = new Set();
  }
  start() {
    const every = (name, ms) => {
      const t = setInterval(() => this.run(name, false).catch((e) => console.error('[job]', name, e)), ms);
      t.unref();
      this.timers.push(t);
    };
    every('expire', 5000);
    every('gc', this.cfg.gcEveryMs);
    every('scrubber', this.cfg.scrubEveryMs);
    every('repair', this.cfg.repairEveryMs);
    every('tiering', this.cfg.tierEveryMs);
    return this;
  }
  stop() {
    this.timers.forEach(clearInterval);
  }
  async run(name, manual = true, opts = {}) {
    if (!manual && this.paused[name]) return { paused: true };
    if (this.busy.has(name)) return { skipped: 'already running' };
    this.busy.add(name);
    try {
      let r;
      if (name === 'expire') r = { expired: this.drive.expireSessions() };
      else if (name === 'gc') r = await this.drive.gc(opts.grace_ms !== undefined ? { graceMs: Number(opts.grace_ms) } : {});
      else if (name === 'scrubber') r = await this.store.scrubAll({ repairAfterMs: manual ? 0 : this.cfg.repairAfterMs });
      else if (name === 'repair') r = await this.store.repairAll({ force: manual, repairAfterMs: this.cfg.repairAfterMs });
      else if (name === 'tiering') r = await this.tier(manual ? { ageMs: opts.age_ms !== undefined ? Number(opts.age_ms) : 0 } : {});
      else throw httpErr(404, 'no_such_job', name);
      this.last[name] = { at: Date.now(), manual, result: r };
      return r;
    } finally {
      this.busy.delete(name);
    }
  }
  async tier({ ageMs = this.cfg.coldAfterMs } = {}) {
    const cutoff = Date.now() - ageMs;
    const rows = this.drive.all("SELECT chunk_id FROM chunks WHERE scheme = '3x' AND last_access_at <= ? ORDER BY last_access_at LIMIT 200", cutoff);
    let moved = 0;
    for (const r of rows) if (await this.store.tier(r.chunk_id)) moved++;
    if (moved) this.events.push('tier', `❄ tiering: ${moved} cold chunk(s) moved 3x replication → erasure coding (${this.store.k}+1)`);
    return { candidates: rows.length, moved, age_ms: ageMs };
  }
}

function buildApi({ drive, store, events, cfg, jobs, ro, startedAt, port }) {
  const r = new Router();
  const who = (ctx) => drive.user(ctx.query.get('user') || ctx.headers['x-user'] || (ctx.body && ctx.body.user) || 'alice');
  const dev = (ctx) => ctx.query.get('device') || ctx.headers['x-device'] || (ctx.body && ctx.body.device) || null;
  const view = (f) => f && { id: f.id, name: f.name, parent_id: f.parent_id, is_folder: !!f.is_folder, owner_id: f.owner_id, head_version: f.head_version, size_bytes: f.size_bytes, mime: f.mime, trashed_at: f.trashed_at, created_at: f.created_at, updated_at: f.updated_at, versions: f.versions, role: f.role, owner_name: f.owner_name };
  const streams = new Set();

  /* ---- status / config ---- */
  r.add('GET', '/favicon.ico', (ctx, req, res) => { res.writeHead(204); res.end(); }, { raw: true });
  r.add('GET', '/api/status', () => {
    const usage = store.nodeUsage();
    const users = drive.all('SELECT id, name, email, quota_bytes, used_bytes FROM users ORDER BY id');
    const counts = drive.get("SELECT (SELECT COUNT(*) FROM files WHERE is_folder = 0 AND trashed_at IS NULL) AS files, (SELECT COUNT(*) FROM files WHERE trashed_at IS NOT NULL) AS trashed, (SELECT COUNT(*) FROM chunks) AS chunks, (SELECT COUNT(*) FROM gc_candidates) AS gc_candidates, (SELECT COUNT(*) FROM upload_sessions WHERE state = 'open') AS open_uploads, (SELECT COUNT(*) FROM changes) AS changes");
    const ms = drive.stats.commitMs.slice().sort((a, b) => a - b);
    const p = (q) => (ms.length ? +ms[Math.min(ms.length - 1, Math.floor(q * ms.length))].toFixed(2) : 0);
    return {
      ok: true, app: 'mini-drive', port, uptime_ms: Date.now() - startedAt, node_version: process.version,
      nodes: [...store.nodes.values()].map((n) => ({ id: n.id, up: n.up, slow_ms: n.slowMs, down_since: n.downSince, ...usage.get(n.id), reads: n.reads, writes: n.writes })),
      ec: { scheme: 'ec4_1', k: store.k, parity: 1, production: 'RS(10,4)' },
      users, counts, dedup: drive.dedupStats(),
      counters: { ...store.counters, ...drive.stats, commitMs: undefined, commit_p50_ms: p(0.5), commit_p95_ms: p(0.95) },
      scrub: store.scrub, repair: { ...store.repair, under_replicated: store.underReplicated() },
      gc: { last: drive.lastGc || null, grace_ms: cfg.gcGraceMs, pin_sessions: cfg.pinSessions },
      jobs: { paused: jobs.paused, last: jobs.last }, chaos: drive.chaos, config: cfg,
    };
  });
  r.add('GET', '/api/config', () => cfg);
  r.add('POST', '/api/config', (ctx) => {
    const allow = { gc_grace_ms: 'gcGraceMs', pin_sessions: 'pinSessions', cold_after_ms: 'coldAfterMs', repair_after_ms: 'repairAfterMs', session_ttl_ms: 'sessionTtlMs' };
    for (const [k, v] of Object.entries(ctx.body)) if (allow[k]) cfg[allow[k]] = typeof cfg[allow[k]] === 'boolean' ? !!v : Math.max(0, Number(v));
    events.push('config', `config updated: ${JSON.stringify(ctx.body)}`);
    return cfg;
  });
  r.add('GET', '/api/users', () => drive.all('SELECT id, name, email, quota_bytes, used_bytes FROM users'));
  r.add('GET', '/api/log', (ctx) => events.since(Number(ctx.query.get('since')) || 0, Number(ctx.query.get('limit')) || 150));

  /* ---- uploads ---- */
  r.add('POST', '/api/uploads', (ctx) => reply(201, drive.createUpload(who(ctx).id, { ...ctx.body, device: ctx.body.device || dev(ctx) })));
  r.add('GET', '/api/uploads', () => drive.all('SELECT id, owner_id, name, state, total_bytes, created_at, expires_at, json_array_length(declared) AS chunks, json_array_length(received) AS received FROM upload_sessions ORDER BY created_at DESC LIMIT 50'));
  r.add('GET', '/api/uploads/:id', (ctx) => drive.uploadStatus(ctx.params.id));
  r.add('PUT', '/api/uploads/:id/chunks/:hash', async (ctx, req, res) => {
    const body = await readRaw(req, cfg.chunkMax + 1024);
    const c = drive.chaos;
    if (c.failUploadAfter !== null) {
      if (c.failUploadAfter <= 0) {
        c.failUploadAfter = c.failUploadsLeft > 1 ? 0 : null;
        c.failUploadsLeft = Math.max(0, c.failUploadsLeft - 1);
        events.push('chaos', `💥 dropped connection during chunk PUT ${ctx.params.hash.slice(0, 8)} (injected upload failure) — client should resume`);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 64, 'Access-Control-Allow-Origin': '*' });
        res.write('{"chunk_id":"');
        return void setTimeout(() => req.socket.destroy(), 5);
      }
      c.failUploadAfter--;
    }
    const out = await drive.putChunk(ctx.params.id, ctx.params.hash, body, ctx.query.get('class') || undefined);
    const body2 = JSON.stringify(out);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body2), 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range' });
    res.end(body2);
  }, { raw: true });
  r.add('POST', '/api/uploads/:id/commit', (ctx) => drive.commit(who(ctx).id, ctx.params.id, ctx.body));
  r.add('POST', '/api/chunks/missing', (ctx) => {
    const have = new Set();
    const ids = drive.normDeclared(ctx.body.chunks).map((c) => c.id);
    for (const id of ids) if (drive.get('SELECT 1 AS x FROM chunks WHERE chunk_id = ?', id)) have.add(id);
    return { missing: ids.filter((i) => !have.has(i)), have: have.size };
  });

  /* ---- files ---- */
  r.add('GET', '/api/files', (ctx) => {
    const u = who(ctx);
    const parent = ctx.query.get('parent');
    const out = drive.list(u.id, parent && parent !== 'root' ? parent : null, { limit: ctx.query.get('limit'), cursor: ctx.query.get('cursor'), trashed: ctx.query.get('trashed') === '1' });
    return { items: out.items.map(view), next_cursor: out.next_cursor };
  });
  r.add('POST', '/api/files', (ctx) => {
    const u = who(ctx);
    if (!ctx.body.is_folder) throw new HttpError(400, 'use_uploads', 'files are created by committing an upload; POST /api/files only creates folders ({is_folder:true})');
    return reply(201, view(drive.mkdir(u.id, ctx.body.name, ctx.body.parent_id || null, dev(ctx))));
  });
  r.add('GET', '/api/shared', (ctx) => drive.sharedWithMe(who(ctx).id).map(view));
  r.add('GET', '/api/trash', (ctx) => drive.list(who(ctx).id, null, { trashed: true, limit: 1000 }).items.map(view));
  r.add('POST', '/api/trash/empty', (ctx) => drive.emptyTrash(who(ctx).id, dev(ctx)));
  r.add('GET', '/api/files/:id', (ctx) => {
    const f = drive.file(ctx.params.id);
    drive.need(who(ctx).id, f, 'viewer');
    return { ...view(f), path: drive.path(f), role: drive.role(who(ctx).id, f), acl: drive.acl(f.id) };
  });
  r.add('POST', '/api/files/:id/move', (ctx) => view(drive.move(who(ctx).id, ctx.params.id, ctx.body, dev(ctx))));
  r.add('POST', '/api/files/:id/trash', (ctx) => drive.trash(who(ctx).id, ctx.params.id, dev(ctx)));
  r.add('DELETE', '/api/files/:id', (ctx) => drive.trash(who(ctx).id, ctx.params.id, dev(ctx)));
  r.add('POST', '/api/files/:id/untrash', (ctx) => drive.untrash(who(ctx).id, ctx.params.id, dev(ctx)));
  r.add('POST', '/api/files/:id/purge', (ctx) => drive.purge(who(ctx).id, ctx.params.id, dev(ctx)));
  r.add('GET', '/api/files/:id/versions', (ctx) => {
    drive.need(who(ctx).id, drive.file(ctx.params.id), 'viewer');
    return drive.versions(ctx.params.id);
  });
  r.add('POST', '/api/files/:id/versions/:v/restore', (ctx) => drive.restoreVersion(who(ctx).id, ctx.params.id, Number(ctx.params.v), dev(ctx)));
  r.add('DELETE', '/api/files/:id/versions/:v', (ctx) => drive.deleteVersion(who(ctx).id, ctx.params.id, ctx.params.v));
  r.add('GET', '/api/files/:id/manifest', (ctx) => {
    drive.need(who(ctx).id, drive.file(ctx.params.id), 'viewer');
    const m = drive.manifestFor(ctx.params.id, ctx.query.get('version') ? Number(ctx.query.get('version')) : undefined);
    return { file_id: m.file.id, name: m.file.name, version: m.version.version, size: m.version.size_bytes, sha256: m.version.sha256, chunks: m.chunks.map((c) => ({ idx: c.idx, chunk_id: c.chunk_id, bytes: c.bytes, refcount: c.refcount })) };
  });
  r.add('GET', '/api/files/:id/placement', (ctx) => {
    const m = drive.manifestFor(ctx.params.id, ctx.query.get('version') ? Number(ctx.query.get('version')) : undefined);
    return {
      file: m.file.name, version: m.version.version,
      chunks: m.chunks.map((c) => {
        const locs = JSON.parse(c.locations);
        const stripe = c.scheme === '3x' ? null : JSON.parse(drive.get('SELECT shards FROM stripes WHERE chunk_id = ?', c.chunk_id)?.shards || '[]');
        return { idx: c.idx, chunk_id: c.chunk_id, bytes: c.bytes, scheme: c.scheme, storage_class: c.storage_class, refcount: c.refcount, locations: locs, shards: stripe, nodes_up: locs.map((id) => !!store.node(id)?.up), readable: store.plan(c).readable, degraded: store.plan(c).degraded };
      }),
    };
  });
  r.add('POST', '/api/files/:id/share', (ctx) => drive.share(who(ctx).id, ctx.params.id, ctx.body.with || ctx.body.target, ctx.body.role || 'viewer', dev(ctx)));
  r.add('POST', '/api/files/:id/unshare', (ctx) => drive.unshare(who(ctx).id, ctx.params.id, ctx.body.with || ctx.body.target, dev(ctx)));
  r.add('GET', '/api/files/:id/acl', (ctx) => drive.acl(ctx.params.id));

  /* ---- download with Range, degraded reads ---- */
  r.add('GET', '/api/files/:id/content', async (ctx, req, res) => {
    const u = who(ctx);
    const f = drive.file(ctx.params.id);
    drive.need(u.id, f, 'viewer');
    if (f.is_folder) throw new HttpError(400, 'is_folder', 'folders have no content');
    const m = drive.manifestFor(f.id, ctx.query.get('version') ? Number(ctx.query.get('version')) : undefined);
    const total = m.version.size_bytes;
    let start = 0;
    let end = total - 1;
    let status = 200;
    const range = ctx.headers.range;
    if (range) {
      const mm = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!mm || (mm[1] === '' && mm[2] === '')) throw new HttpError(416, 'bad_range', 'malformed Range header');
      if (mm[1] === '') { start = Math.max(0, total - Number(mm[2])); } else { start = Number(mm[1]); if (mm[2] !== '') end = Math.min(end, Number(mm[2])); }
      if (start > end || start >= total) { res.writeHead(416, { 'Content-Range': `bytes */${total}`, 'Access-Control-Allow-Origin': '*' }); return void res.end(); }
      status = 206;
    }
    const plan = [];
    let off = 0;
    for (const c of m.chunks) {
      const cs = off;
      off += c.bytes;
      if (off - 1 < start || cs > end) continue;
      plan.push({ c, cs });
    }
    const degraded = plan.filter((p) => store.plan(p.c).degraded).length;
    const unreadable = plan.filter((p) => !store.plan(p.c).readable).length;
    if (unreadable) throw new HttpError(503, 'chunk_unavailable', `${unreadable} chunk(s) of this range have no readable copy right now`);
    const headers = {
      'Content-Type': f.mime || 'application/octet-stream', 'Content-Length': Math.max(0, end - start + 1), 'Accept-Ranges': 'bytes', ETag: `"${m.version.sha256.slice(0, 32)}-v${m.version.version}"`,
      'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range,Accept-Ranges,Content-Length,ETag,X-Drive-Degraded,X-Drive-Chunks', 'X-Drive-Degraded': String(degraded), 'X-Drive-Chunks': String(plan.length), 'Cache-Control': 'no-store',
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    if (ctx.query.get('download') === '1') headers['Content-Disposition'] = `attachment; filename="${f.name.replace(/"/g, '')}"`;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || total === 0) return void res.end();
    let closed = false;
    res.on('close', () => { closed = true; });
    for (const { c, cs } of plan) {
      if (closed) return;
      const got = await store.get(c.chunk_id);
      drive.run('UPDATE chunks SET last_access_at = ? WHERE chunk_id = ?', Date.now(), c.chunk_id);
      if (got.degraded) events.push('read', `degraded read: ${f.name} chunk #${c.idx} served via ${got.from === 'parity' ? 'XOR reconstruction' : 'surviving replica ' + got.from}`);
      const slice = got.data.subarray(Math.max(0, start - cs), Math.min(c.bytes, end - cs + 1));
      if (!res.write(slice)) await new Promise((ok) => res.once('drain', ok).once('close', ok));
    }
    res.end();
  }, { raw: true });

  /* ---- sync ---- */
  r.add('GET', '/api/changes', async (ctx) => {
    const u = drive.user(ctx.query.get('owner') || ctx.query.get('user') || 'alice');
    const wait = Math.min(25, Number(ctx.query.get('wait')) || 0) * 1000;
    const out = await drive.waitChanges(u.id, ctx.query.get('cursor') || 0, wait);
    const d = ctx.query.get('device');
    if (d) drive.run('INSERT INTO devices (device_id, user_id, cursor, last_seen_at) VALUES (?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET last_seen_at = excluded.last_seen_at', d, u.id, Number(ctx.query.get('cursor')) || 0, Date.now());
    return out;
  });
  r.add('POST', '/api/devices/:id/cursor', (ctx) => {
    const u = who(ctx);
    drive.run('INSERT INTO devices (device_id, user_id, cursor, last_seen_at) VALUES (?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET cursor = excluded.cursor, last_seen_at = excluded.last_seen_at', ctx.params.id, u.id, Number(ctx.body.cursor) || 0, Date.now());
    return { device: ctx.params.id, cursor: Number(ctx.body.cursor) || 0 };
  });
  r.add('GET', '/api/devices', () => drive.all('SELECT * FROM devices ORDER BY last_seen_at DESC'));
  r.add('GET', '/api/notify', (ctx, req, res) => {
    const u = drive.user(ctx.query.get('user') || 'alice');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*' });
    res.write(`event: hello\ndata: ${JSON.stringify({ user: u.name, latest: drive.changesSince(u.id, 1e12).latest })}\n\n`);
    const unsub = drive.subscribe(u.id, () => res.write(`event: change\ndata: ${JSON.stringify({ user: u.name, latest: drive.changesSince(u.id, 1e12).latest })}\n\n`));
    const ka = setInterval(() => res.write(': keepalive\n\n'), 15000);
    const rec = { res, ka, unsub };
    streams.add(rec);
    req.on('close', () => { clearInterval(ka); unsub(); streams.delete(rec); });
  }, { raw: true });

  /* ---- jobs, tiering, gc ---- */
  r.add('POST', '/api/jobs/:name/run', async (ctx) => jobs.run(ctx.params.name, true, Object.fromEntries(ctx.query)));
  r.add('GET', '/api/gc', () => ({ last: drive.lastGc || null, grace_ms: cfg.gcGraceMs, pin_sessions: cfg.pinSessions, candidates: drive.all('SELECT g.chunk_id, g.first_zero_ref_at, c.bytes, c.refcount, c.last_seen_at FROM gc_candidates g JOIN chunks c USING (chunk_id) ORDER BY g.first_zero_ref_at LIMIT 100') }));
  r.add('POST', '/api/gc/race-demo', async (ctx) => drive.gcRaceDemo(who(ctx).id, Number(ctx.body.grace_ms ?? ctx.query.get('grace_ms') ?? 0)));

  /* ---- chaos ---- */
  r.add('GET', '/api/chaos/state', () => ({ chaos: drive.chaos, nodes: [...store.nodes.values()].map((n) => ({ id: n.id, up: n.up, slow_ms: n.slowMs })), paused: jobs.paused }));
  r.add('POST', '/api/chaos/kill', (ctx) => ({ node: store.setNode(ctx.body.node, { up: false }).id, up: false }));
  r.add('POST', '/api/chaos/revive', (ctx) => ({ node: store.setNode(ctx.body.node, { up: true }).id, up: true }));
  r.add('POST', '/api/chaos/slow', (ctx) => ({ node: store.setNode(ctx.body.node, { slowMs: ctx.body.ms }).id, slow_ms: store.node(ctx.body.node).slowMs }));
  r.add('POST', '/api/chaos/corrupt', (ctx) => store.corrupt(ctx.body.chunk_id, ctx.body.node));
  r.add('POST', '/api/chaos/fail-uploads', (ctx) => {
    drive.chaos.failUploadAfter = Math.max(0, Number(ctx.body.after) || 0);
    drive.chaos.failUploadsLeft = Math.max(1, Number(ctx.body.times) || 1);
    events.push('chaos', `armed: connection will drop after ${drive.chaos.failUploadAfter} more chunk PUT(s)`);
    return drive.chaos;
  });
  r.add('POST', '/api/chaos/fail-commit', () => {
    drive.chaos.failCommitOnce = true;
    events.push('chaos', 'armed: next commit transaction will abort before COMMIT');
    return drive.chaos;
  });
  r.add('POST', '/api/chaos/pause', (ctx) => {
    if (!JOBS.includes(ctx.body.job)) throw new HttpError(400, 'no_such_job', `job must be one of ${JOBS.join(', ')}`);
    jobs.paused[ctx.body.job] = ctx.body.paused !== false;
    events.push('chaos', `${ctx.body.job} ${jobs.paused[ctx.body.job] ? 'PAUSED' : 'resumed'}`);
    return jobs.paused;
  });
  r.add('POST', '/api/chaos/reset', () => {
    for (const n of store.nodes.values()) store.setNode(n.id, { up: true, slowMs: 0 });
    drive.chaos.failUploadAfter = null;
    drive.chaos.failCommitOnce = false;
    for (const j of JOBS) jobs.paused[j] = false;
    return { ok: true };
  });

  /* ---- read-only SQL ---- */
  r.add('POST', '/api/sql', (ctx) => {
    const t = performance.now();
    const out = runReadOnly(ro, ctx.body.sql);
    return { ...out, ms: +(performance.now() - t).toFixed(2) };
  });

  r.closeStreams = () => { for (const s of streams) { clearInterval(s.ka); s.unsub(); s.res.end(); } streams.clear(); };
  return r;
}

module.exports = { buildApi, Jobs };
