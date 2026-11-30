/* Whiteboard HLD — interactive high-level diagrams for every scaling stage S0–S5 of a Google-Drive-like system,
   the final interview HLD and five deep-dive boards. One SVG engine (fixed grid, NEW/CHANGED diff badges, 🔥 hot
   spots, sync/async/stream/repl edges, animated request flows, drawing coach, SVG export, recall drill) plus a
   "🗄️ Database & storage at this stage" panel (table cards with keys, diff vs previous stage, sizes, key queries;
   cards light up as a flow step touches them). */
(function () {
  const { c } = CA;
  const L = (id, t) => `<a href="#/${id}">${t || id}</a>`;

  /* ------------------------------------------------------------------ */
  /* Component encyclopedia (by node id; diagrams may override with o.i) */
  /* ------------------------------------------------------------------ */
  const INFO = {
    web: { what: 'The browser app (drive.google.com): folder UI, upload widget, previews. It chunks big files in JS and PUTs chunks straight to storage via signed URLs.', why: 'The client is half of the upload protocol: it knows how to resume, retry and parallelise.', num: '~4 MiB chunks, 3–6 in parallel; a 2 GB file = ~500 chunk PUTs.', fail: 'Tab closed mid-upload → on reopen it asks the server which chunks it already has (resume).', say: 'The client chunks the file and uploads chunks directly to storage; the API only coordinates.' },
    desk: { what: 'Desktop sync client (Drive for desktop): a local state DB, a file watcher, content-defined chunker and a cursor into the change feed.', why: 'Sync is a two-way, long-lived relationship; the cursor makes catch-up cheap and idempotent.', num: '50 M DAU × ~2 devices; idle devices hold one long-lived connection.', fail: 'Echo loops (our own upload comes back as a change) → compare content hashes, tag changes with device id.', say: 'The sync client keeps a cursor into the change feed and a local DB of what it has seen.' },
    mob: { what: 'Mobile app: offline-capable, battery-conscious; push notification wakes it instead of a held socket.', why: 'Mobile OSes kill background sockets; a push says "something changed", then it pulls /changes.', num: 'Camera-roll backup is a big upload source: bursts of 10–100 MB photos/videos.', fail: 'Flaky networks → small chunks, resume tokens, Wi-Fi-only policies.', say: 'Mobile uses push plus pull-by-cursor, not a permanent socket.' },
    lb: { what: 'L7 load balancer: TLS, health checks, routes REST to the API tier; later anycast + regional.', why: 'Stateless API tier behind it ⇒ any request to any node.', num: '8 K metadata ops/s at S2; ~1.5 M/s globally at S5.', fail: 'Retry storms when a node dies → retry budgets + jitter.', say: 'An L7 LB in front of a stateless API tier.' },
    cdn: { what: 'CDN / edge: caches downloads (hot, < 30 days, popular), terminates TLS near users and fronts chunk PUT/GET with signed URLs.', why: 'Bytes should not touch the API tier; 70 % of reads hit recent blobs, so edge caches absorb most of them.', num: '1.5 K downloads/s at S2 → 300 K/s at S4; 80–90 % edge hit rate on hot objects.', fail: 'Cached object after revoke: signed URLs are short-lived (≤ 15 min) and bound to a version.', say: 'Downloads go through a CDN with signed URLs; the API only authorises.' },
    gw: { what: 'Sync / notification gateways: millions of long-lived connections (WebSocket / long-poll). They map device → gateway and push "cursor advanced" hints.', why: 'Connections scale with devices, not with metadata CPU — separate them so a reconnect storm never touches the DB.', num: '50 M DAU × 2 devices ≈ 60–100 M idle connections ⇒ ~100–200 gateways at 500 K each.', fail: 'Gateway dies → 500 K devices reconnect: jittered backoff, resume with the last cursor.', say: 'A gateway fleet holds the connections; it pushes a hint and the device pulls the changes.' },
    notif: { what: 'Notification service (S2/S3): long-poll / WebSocket endpoint that wakes clients when their change feed advances.', why: 'Polling every 30 s from 200 K DAU wastes the API; one hanging request per device is cheaper.', num: '200 K DAU × 1.5 devices ≈ 300 K open polls at S2; push hint is ~100 B.', fail: 'Missed notification → the client still polls every ~5 min as a safety net.', say: 'Notifications are only hints; correctness comes from the cursor.' },
    api: { what: 'Stateless API tier: folders, upload sessions (`/uploads`), commit, list, share, changes, signed URLs.', why: 'All request/response logic that is not byte transfer. Scales on QPS.', num: '~8 K metadata ops/s at S2, 150 K at S3, 1.5 M at S4.', fail: 'Read-your-writes after commit → read primary or send min_change_id token.', say: 'A stateless API tier does metadata and coordination, never bytes.' },
    authz: { what: 'Zanzibar-style authorization: relation tuples (`file:f1#viewer@user:42`, `file:f1#parent@folder:f0`), Check/Expand, check cache, zookies.', why: 'Folders, groups, domains and link sharing make "can Bob read f1?" a graph question.', num: '~10× more checks than opens (listing a folder checks every child); >95 % served from cache.', fail: 'New-enemy problem: revoke then a stale cache says yes → zookies bound staleness.', say: 'ACL checks go to a Zanzibar-style service with tuples and zookies.' },
    redis: { what: 'Redis: upload-session received-set `upl:{upload_id}` (TTL 24 h), hot metadata `meta:{file_id}` (TTL 5 min), rate limits `rl:{user}`.', why: 'Fast, ephemeral state that would hammer Postgres: chunk bitmaps and hot-file metadata.', num: '~150 uploads/s × ~100 chunks ⇒ thousands of SADD/s; hit rate on meta ~90 %.', fail: 'Redis loss ⇒ rebuild from upload_sessions / DB; never the source of truth.', say: 'Redis holds only rebuildable state: chunk bitmaps, hot metadata, rate limits.' },
    chunksvc: { what: 'Chunk service: `POST /chunks:missing` (which hashes do we lack?), allocates storage, writes the chunk index, increments refcounts at commit.', why: 'Dedup needs one authority on "do we already have sha256 X?" before bytes move.', num: '3 K uploads/s × ~4 chunks ⇒ ~12 K index lookups/s at S3, 120 K at S4.', fail: 'Hash probing leaks "someone has this file" → only answer for chunks the caller proved they hold (hash of file + auth).', say: 'The client sends hashes first; the chunk service says which ones are missing.' },
    bg: { what: 'Background fleet: scrubber (re-read + checksum), repair (rebuild lost shards), rebalancer, GC (mark-and-sweep with a grace period), tiering mover.', why: 'At 80 PB some disk dies every minute; durability is a continuous process, not a property.', num: '~1–2 % of drives fail/year ⇒ hundreds of repairs/hour at 80 PB; repair traffic budgeted ≤ 30 % of fabric.', fail: 'Repair storm after a rack loss starves foreground reads → throttled, prioritised by remaining redundancy.', say: 'Scrubber, repair and GC run continuously and are rate-limited.' },
    meta: { what: 'Metadata database: files, versions, manifests, upload sessions, change log.', why: 'The metadata commit is THE commit point — a file exists when this transaction commits.', num: 'S2: ~100 M files ≈ 50 GB; S3: 5 B files across 64 shards; S5: 500 B+ in Spanner.', fail: 'Hot shard (huge shared drive), 5 M-item folder listings, cross-shard moves.', say: 'Metadata commit is the commit point; chunks are only referenced afterwards.' },
    replicas: { what: 'Two async Postgres read replicas for listings and metadata reads.', why: 'The primary also absorbs every commit; listing is read-heavy.', num: 'Lag < 100 ms normally; budget 2 s; read-your-writes by min_change_id.', fail: 'Never read ACLs from a replica for a revoke path.', say: 'Replicas serve listings; read-your-writes uses a change-id token.' },
    shares: { what: '`shares_by_principal(principal_id, file_id, role)` sharded by principal — powers "Shared with me".', why: 'Files are sharded by owner; "what is shared with me" is keyed by the recipient.', num: '~5 shares per user ⇒ ~100 M rows at S3.', fail: 'Fed asynchronously → a just-shared file appears seconds later.', say: 'A second index sharded by principal serves "Shared with me" in one shard.' },
    chunkidx: { what: 'Chunk index (Bigtable/Cassandra): row key `{chunk_id}` → refcount, bytes, storage_class, locations, created_at, last_seen.', why: 'Dedup check, location lookup and GC all key on chunk_id; wide-column scales to billions of tiny rows.', num: 'S3: ~4.5 B rows ≈ 450 GB; S4: ~60 B rows ≈ 6 TB; point lookups p99 < 10 ms.', fail: 'Refcount drift (double commit, crash after increment) → GC deletes live data; always reconcile with mark-and-sweep.', say: 'The chunk index maps sha256 to refcount and location; it drives dedup and GC.' },
    blob: { what: 'Blob store: object storage for bytes. S1 whole objects → S3 content-addressed chunks (3× replicated) → S4 tiers (hot 3× SSD, warm RS(10,4), cold RS(14,4)).', why: 'Bytes are immutable and huge; they belong in an object store, not in a database.', num: 'S1 1.5 TB → S3 ~4 PB unique → S4 ~64 PB unique (≈ 100 PB raw with EC vs 192 PB all-3×).', fail: 'Rack/zone loss, bit rot, slow disks.', say: 'Immutable, content-addressed chunks in a tiered blob store.' },
    ec: { what: 'Erasure-coding tier: stripes of RS(10,4) (14 shards across ≥ 3 zones) for warm, RS(14,4)/archive for cold; the stripe table lists shard locations.', why: '1.4× instead of 3× storage with the same durability class — at PB scale that is hundreds of millions of dollars.', num: 'RS(10,4) tolerates any 4 lost shards; reading a stripe = 10 shard reads; repair reads 10 to rebuild 1.', fail: 'Degraded read latency (reconstruct), repair bandwidth amplification ×10.', say: 'Cold data is erasure-coded RS(10,4) for 1.4× overhead instead of 3×.' },
    kafka: { what: 'Kafka: `file-changes` (key file_id), `scan-requests`, `preview-requests`, `index-requests`, `notifications` — fed from the outbox.', why: 'Decouples thumbnails, malware scan, search indexing, notifications and activity from the commit path.', num: '~150 K commits/s at S4 ⇒ ~150 K events/s; per-key ordering by file_id.', fail: 'Consumers lag silently → alert on lag seconds; consumers must be idempotent.', say: 'Everything downstream hangs off a change stream via the outbox — never dual writes.' },
    search: { what: 'Elasticsearch: file_id, name, content_text, mime, acl_principals[], owner, modified_at.', why: 'Name + full-text search over files you can access.', num: '5 B files × ~2 KB indexed text ⇒ ~10 TB at S3.', fail: 'ACL change must reach the index fast or search leaks names → separate high-priority topic.', say: 'Search is an async consumer with ACL principals denormalised.' },
    workers: { what: 'Async workers: thumbnails/previews, malware scan, content extraction/OCR, search indexing, activity feed.', why: 'Keep everything that is not "commit the file" off the request path.', num: 'One preview + one scan per committed version: 3 K/s at S3.', fail: 'Poison file crashes a worker forever → DLQ + attempt caps.', say: 'Workers consume the change stream; none of them are on the upload ack path.' },
    app: { what: 'One web app process on one VM: serves the UI, receives uploads, reads/writes the disk.', why: 'Simplest thing that works for 50 DAU.', num: '0.1 uploads/s, 1 download/s, 5 metadata ops/s.', fail: 'A 2 GB upload through one request times out and restarts from zero.', say: 'At S0 everything is one box: app, Postgres and the disk.' },
    pg: { what: 'Postgres: users, files (folder tree), versions, sessions, ACL, change log.', why: 'Transactions make "version row + head pointer + change row" atomic.', num: 'One primary ≈ 10–20 K small writes/s; plenty until ~S2.', fail: 'Listing queries and the tree walks eat CPU; single primary.', say: 'Postgres is the metadata source of truth; bytes live elsewhere.' },
    disk: { what: 'The VM\'s local disk: `/data/uploads/ab/cd/<uuid>`.', why: 'Zero-ops storage for the first 15 GB.', num: '10 K files ≈ 15 GB.', fail: 'No redundancy: disk dies ⇒ data gone; disk fills ⇒ uploads fail.', say: 'Bytes on the VM\'s disk are the first thing to move out.' },
  };

  const N = (id, x, y, kind, label, sub, o) => Object.assign({ id, x, y, kind, label, sub: sub || '', w: 172, h: 56 }, o || {});
  const E = (f, t, kind, label, o) => Object.assign({ f, t, kind: kind || 'sync', label: label || '' }, o || {});

  /* One fixed grid for S0–S4 and the ⭐ HLD: a box never moves between stages, so the diff is what you add. */
  const G = {
    web: [95, 130], desk: [95, 300], mob: [95, 470],
    lb: [340, 130], cdn: [340, 390], gw: [340, 490], notif: [340, 490],
    authz: [610, 60], api: [610, 200], chunksvc: [610, 350], redis: [610, 520], bg: [610, 660],
    meta: [890, 200], chunkidx: [890, 350], blob: [890, 520], ec: [890, 670],
    shares: [1165, 200], kafka: [1165, 350], workers: [1165, 520], search: [1165, 670],
    app: [610, 200], pg: [890, 200], disk: [890, 350], replicas: [1165, 200],
  };
  const at = (id, kind, label, sub, o) => N(id, G[id][0], G[id][1], kind, label, sub, Object.assign(kind === 'client' ? { w: 150 } : {}, o || {}));
  const D = {};

  /* ---------------- S0 — one server, local disk ---------------- */
  D.s0 = {
    group: 'stage', title: 'S0 — One server, local disk', short: 'S0 · 50 DAU', W: 1260, H: 460, prev: null,
    nodes: [
      at('web', 'client', 'Browser', 'form upload · download'),
      at('app', 'svc', 'Web app (1 VM)', 'POST /upload · GET /files/:id'),
      at('pg', 'data', 'Postgres (same VM)', 'users · files'),
      at('disk', 'store', 'Local disk', '/data/uploads/ab/cd/<uuid>'),
    ],
    edges: [E('web', 'app', 'sync', 'multipart POST', { bi: true, lt: 0.5 }), E('app', 'pg', 'sync', 'INSERT files', { lt: 0.5 }), E('app', 'disk', 'sync', 'write bytes', { lt: 0.45 })],
    hot: { disk: 'no redundancy · fills up', app: '2 GB upload times out' },
    order: ['web', 'app', 'pg', 'disk'],
    flows: [
      { name: 'Upload a 2 GB file (one request)', steps: [
        ['web', 'app', 'POST /upload (multipart, 2 GB) — one long request over home Wi-Fi'],
        ['app', 'disk', 'stream body to /data/uploads/ab/cd/<uuid> (tmp file)', 'disk'],
        ['web', 'app', 'connection drops at 1.7 GB → the whole request fails; the user starts again from byte 0'],
        ['app', 'pg', 'only on success: INSERT INTO files (owner_id, parent_id, name, size_bytes, disk_path)', 'files'],
      ] },
      { name: 'Download', steps: [
        ['web', 'app', 'GET /files/812'],
        ['app', 'pg', 'SELECT disk_path, size_bytes, name FROM files WHERE id=812 AND owner_id=$me', 'files'],
        ['app', 'disk', 'read the file from local disk', 'disk'],
        ['app', 'web', 'stream the bytes through the app process (it is the bandwidth bottleneck)'],
      ] },
      { name: 'List a folder', steps: [
        ['web', 'app', 'GET /folders/77'],
        ['app', 'pg', 'SELECT id,name,is_folder,size_bytes FROM files WHERE owner_id=$me AND parent_id=77 ORDER BY name (index files_parent)', 'files'],
      ] },
    ],
    notes: {
      traffic: '100 MAU / 50 DAU · 0.1 uploads/s · 1 download/s · 5 metadata ops/s · 10 K files · 15 GB',
      say: ['One VM: web app + Postgres + <b>local disk</b>. The browser POSTs the whole file in one request.', '<code>files</code> holds the folder tree (<code>parent_id</code>) and <code>disk_path</code>; bytes live on the VM.', 'Load is irrelevant here; <i>durability and big uploads</i> are what break.'],
      numbers: ['10 K files × 1.5 MB ≈ 15 GB', '1 download/s × 1.5 MB = 1.5 MB/s through the app'],
      breaks: 'The disk is a single point of loss, a 2 GB upload cannot resume, and the app serves every byte. Next: move bytes to an object store and make uploads <b>chunked + resumable</b>.',
      cost: '≈ $40/month',
    },
  };

  /* ---------------- S1 — object store + resumable uploads ---------------- */
  D.s1 = {
    group: 'stage', title: 'S1 — Object store + chunked resumable uploads', short: 'S1 · 3K DAU', W: 1260, H: 600, prev: 's0',
    nodes: [
      at('web', 'client', 'Browser', 'chunker · resumable'),
      at('desk', 'client', 'Desktop client', 'polls /changes?cursor'),
      at('app', 'svc', 'App server', 'sessions · sign URLs · commit', { i: { what: 'One app server: creates upload sessions, hands out signed chunk URLs, and runs the commit transaction. It does not touch bytes any more.', why: 'Taking bytes off the app is the biggest single win: it can now be small and fast.', num: '3 uploads/s, 30 downloads/s, 150 metadata ops/s peak.', fail: 'Still one app VM and one Postgres: a deploy = brief outage.', say: 'The app coordinates; bytes go client ⇄ object store through signed URLs.' } }),
      at('pg', 'data', 'Postgres primary', 'files · versions · changes', { i: { what: 'Postgres: files, file_versions, upload_sessions, file_acl, changes (per-owner change feed).', why: 'Commit = one transaction: INSERT version, UPDATE head_version, INSERT change, UPDATE used_bytes.', num: '1 M files ≈ 400 MB; changes ≈ 3 M rows/month.', fail: 'Listing + changes polling concentrate on one primary.', say: 'Postgres holds metadata; commit is one transaction.' } }),
      at('blob', 'store', 'Object store (S3/GCS)', 'whole objects · multipart', { i: { what: 'S3/GCS-like object store holding whole objects at `{file_id}/{version}`; each chunk is a multipart part.', why: '11 nines durability for free; no more disk fills.', num: '1 M files ≈ 1.5 TB.', fail: 'Same bytes uploaded twice are stored twice (no dedup yet).', say: 'Bytes live in an object store, one object per file version.' } }),
    ],
    edges: [E('web', 'app', 'sync', 'REST · sessions', { lt: 0.4 }), E('desk', 'app', 'sync', 'poll', { lt: 0.5 }), E('app', 'pg', 'sync', 'commit txn', { lt: 0.5 }), E('web', 'blob', 'sync', 'PUT chunk (signed URL)', { lt: 0.7, bend: 70 }), E('app', 'blob', 'sync', 'create multipart · sign', { lt: 0.5 })],
    hot: { pg: 'listing CPU', blob: 'duplicate bytes' },
    order: ['web', 'desk', 'app', 'pg', 'blob'],
    flows: [
      { name: 'Resumable upload (2 GB)', steps: [
        ['web', 'app', 'POST /uploads {name, size:2 GB, parent} → upload_id, chunk_size 4 MiB', 'upload_sessions'],
        ['app', 'blob', 'create multipart upload; sign a URL per part (15 min)'],
        ['web', 'blob', 'PUT part 1…N in parallel (idempotent: same part number = overwrite)'],
        ['web', 'app', 'Wi-Fi drops at part 410 → GET /uploads/{id} → "have parts 1–409" → resume from 410', 'upload_sessions'],
        ['web', 'app', 'POST /uploads/{id}:commit'],
        ['app', 'pg', 'BEGIN; INSERT file_versions; UPDATE files SET head_version, size; INSERT changes; UPDATE users.used_bytes; COMMIT', 'file_versions,files,changes,users'],
      ] },
      { name: 'Download (signed URL)', steps: [
        ['web', 'app', 'GET /files/f1:download'],
        ['app', 'pg', 'ACL + head version: SELECT … FROM files JOIN file_versions JOIN file_acl', 'files,file_versions,file_acl'],
        ['app', 'web', '302 → signed URL (5 min), bound to s3://drive-blobs/f1/3'],
        ['web', 'blob', 'GET with Range: bytes=… straight from the object store', 'objs'],
      ] },
      { name: 'Sync by polling', steps: [
        ['desk', 'app', 'GET /changes?cursor=1041 (every 30 s)'],
        ['app', 'pg', 'SELECT change_id,file_id,kind FROM changes WHERE owner_id=$me AND change_id>1041 ORDER BY change_id LIMIT 500', 'changes'],
        ['app', 'desk', 'changes 1042–1047 + new cursor 1047; client downloads what changed'],
      ] },
    ],
    notes: {
      traffic: '10 K MAU / 3 K DAU · 3 uploads/s · 30 downloads/s · 150 metadata ops/s · 1 M files · 1.5 TB',
      say: ['<b>Bytes → object store</b>, metadata → Postgres. The app never carries file bytes (signed URLs).', '<b>Upload session</b>: 4 MiB chunks, idempotent chunk PUT, <code>Content-Range</code>; <b>commit</b> = one metadata transaction.', 'Sync = polling <code>GET /changes?cursor</code> against a per-owner <code>change_id</code> log.', 'A file is not visible until commit; half-uploaded parts are garbage (lifecycle rule aborts after 7 d).'],
      numbers: ['1 M files × 1.5 MB = 1.5 TB', '150 ops/s × 1 KB = trivial for one primary', 'Poll 3 K DAU / 30 s = 100 req/s'],
      breaks: 'Listings and change polls hammer one Postgres; no CDN; duplicate uploads waste space; one app VM. Next: stateless API tier, CDN, replicas, Redis and async workers.',
      cost: '≈ $600/month',
    },
  };

  /* ---------------- S2 — stateless API, CDN, replicas, workers ---------------- */
  const S2_PG = { what: 'Postgres primary: files (+ thumb_state, scan_state), versions, sessions, ACL, changes, previews, activity, outbox.', why: 'Still one transactional store; writes stay on the primary, listings move to replicas.', num: '150 uploads/s + 8 K metadata ops/s peak; ~100 M files ≈ 50 GB.', fail: 'Writes, the 100 M-row files table and folder-tree queries concentrate on one primary.', say: 'Postgres is still the truth; reads fan out to replicas, async work leaves through the outbox.' };
  D.s2 = {
    group: 'stage', title: 'S2 — Stateless API tier, CDN, replicas, async workers', short: 'S2 · 200K DAU', W: 1260, H: 740, prev: 's1',
    nodes: [
      at('web', 'client', 'Browser', 'chunker · resumable'),
      at('desk', 'client', 'Desktop client', 'long-poll /changes'),
      at('mob', 'client', 'Mobile app', 'push + pull'),
      at('lb', 'edge', 'L7 load balancer', 'TLS · health checks'),
      at('cdn', 'edge', 'CDN / upload edge', 'cached GETs · signed URLs'),
      at('notif', 'stream', 'Notification service', 'long-poll · WebSocket hints'),
      at('api', 'svc', 'API tier ×N', 'stateless · sessions · commit', { i: { what: 'N stateless API servers behind the LB: folders, upload sessions, commit, list, share, changes, signed URLs.', why: 'Any request can hit any node; scale by adding nodes.', num: '8 K metadata ops/s peak ⇒ ~10–20 nodes at ~500 ops/s each.', fail: 'Retries after a timeout may double-commit → commit is idempotent by upload_id.', say: 'A stateless API tier — bytes never pass through it.' } }),
      at('redis', 'cache', 'Redis', 'upl:{id} · meta:{id} · rl:{user}'),
      at('meta', 'data', 'Postgres primary', 'files · versions · outbox', { i: S2_PG }),
      at('replicas', 'data', 'Read replicas ×2', 'async · listings'),
      at('blob', 'store', 'Object store', 'whole objects · multipart'),
      at('kafka', 'queue', 'Kafka', 'file-changes · scan · preview'),
      at('workers', 'svc', 'Async workers', 'thumbs · scan · index'),
    ],
    edges: [
      E('web', 'lb', 'sync', 'HTTPS', { lt: 0.4 }), E('desk', 'lb'), E('mob', 'lb'),
      E('web', 'cdn', 'sync', 'chunks', { lt: 0.8 }), E('desk', 'cdn'),
      E('lb', 'api', 'sync', 'REST'), E('api', 'redis', 'sync', 'sessions · meta', { lt: 0.5 }), E('api', 'meta', 'sync', 'commit · writes', { lt: 0.5 }), E('api', 'replicas', 'sync', 'list reads', { bend: -110, lt: 0.5 }),
      E('meta', 'replicas', 'repl', 'async', { lt: 0.5 }), E('cdn', 'blob', 'sync', 'origin · PUT', { lt: 0.28 }),
      E('meta', 'kafka', 'async', 'outbox relay', { lt: 0.5, bend: -40 }), E('kafka', 'workers', 'async', 'events', { lt: 0.5 }), E('kafka', 'notif', 'async', 'notify', { lt: 0.45 }),
      E('desk', 'notif', 'stream', 'long-poll', { lt: 0.5 }),
    ],
    hot: { meta: '100 M files · 1 primary', blob: 'duplicate bytes' },
    order: ['web', 'desk', 'mob', 'lb', 'api', 'redis', 'meta', 'replicas', 'cdn', 'blob', 'kafka', 'workers', 'notif'],
    flows: [
      { name: 'Upload (CDN edge + commit)', steps: [
        ['web', 'lb', 'POST /uploads → upload_id; session stored in Redis + upload_sessions'],
        ['lb', 'api', 'any API node; creates multipart + signed URLs'],
        ['api', 'redis', 'upl:{id} = empty set (TTL 24 h)', 'upl'],
        ['web', 'cdn', 'PUT chunks via the nearest edge (signed URL, idempotent)'],
        ['cdn', 'blob', 'edge forwards parts to the object store'],
        ['web', 'api', 'POST :commit → verify all parts present (HEAD / list parts)'],
        ['api', 'meta', 'one txn: version + files head + change + used_bytes + outbox row', 'file_versions,files,changes,outbox'],
        ['meta', 'kafka', 'outbox relay → file-changes (scan, thumbnail, index, notify)', 'outbox'],
      ] },
      { name: 'Download via CDN', steps: [
        ['web', 'lb', 'GET /files/f1:download'],
        ['lb', 'api', 'authorise (Redis meta cache → replica on miss)'],
        ['api', 'redis', 'meta:{file_id} hit? → skip the DB', 'metac'],
        ['web', 'cdn', 'GET signed URL — edge hit for hot objects (80–90 %)'],
        ['cdn', 'blob', 'miss → origin fetch, cache for next time'],
      ] },
      { name: 'Sync (long-poll)', steps: [
        ['desk', 'notif', 'hanging GET /changes/wait?cursor=1047 (60 s)'],
        ['meta', 'kafka', 'phone uploads a photo → commit → outbox → file-changes', 'changes'],
        ['kafka', 'notif', 'notification for owner 42'],
        ['notif', 'desk', 'wake: "cursor > 1047"'],
        ['desk', 'lb', 'GET /changes?cursor=1047 → rows 1048…', 'changes'],
      ] },
      { name: 'Share a file', steps: [
        ['web', 'lb', 'POST /files/f1/permissions {email, role:"viewer"}'],
        ['lb', 'api', 'check caller is owner/editor'],
        ['api', 'meta', 'INSERT INTO file_acl … ON CONFLICT DO UPDATE; INSERT INTO changes (kind=share); outbox', 'file_acl,changes,outbox'],
        ['meta', 'kafka', 'notification + activity + index update (async)'],
      ] },
    ],
    notes: {
      traffic: '1 M MAU / 200 K DAU · 150 uploads/s · 1.5 K downloads/s · 8 K metadata ops/s · 100 M files · 150 TB',
      say: ['<b>L7 LB → stateless API tier</b>; <b>CDN</b> serves downloads and fronts chunk PUT/GET with signed URLs.', '<b>Postgres primary + 2 replicas</b>; Redis for upload sessions, hot metadata and rate limits.', '<b>Async workers</b> off Kafka (via an outbox): thumbnails, malware scan, search index, activity.', '<b>Notification service</b>: long-poll/WebSocket hints so sync is seconds, not a 30 s poll.'],
      numbers: ['150 uploads/s × 1.5 MB = 225 MB/s ingest', '1.5 K downloads/s, ~85 % CDN hit', '100 M files × ~500 B ≈ 50 GB metadata'],
      breaks: 'One Postgres primary (writes, 100 M-row files, folder-tree queries), and the same bytes stored again and again. Next: shard metadata and content-address the blobs (dedup).',
      cost: '≈ $25–40K/month',
    },
  };

  /* ---------------- S3 — sharded metadata + content-addressed chunk store ---------------- */
  const s3Nodes = () => [
    at('web', 'client', 'Browser', 'CDC chunker · SHA-256'),
    at('desk', 'client', 'Desktop client', 'chunker · local state DB'),
    at('mob', 'client', 'Mobile app', 'push + pull'),
    at('lb', 'edge', 'L7 load balancer', 'TLS · health checks'),
    at('cdn', 'edge', 'CDN / upload edge', 'cached GETs · signed URLs'),
    at('notif', 'stream', 'Notification service', 'long-poll · WebSocket hints'),
    at('authz', 'svc', 'Authz (Zanzibar)', 'tuples · Check · zookies'),
    at('api', 'svc', 'API tier ×N', 'stateless · manifests · commit'),
    at('redis', 'cache', 'Redis', 'upl · meta · rl'),
    at('chunksvc', 'svc', 'Chunk service', 'chunks:missing · refcounts', { i: { what: 'The dedup authority: `POST /chunks:missing {hashes[]}` returns the hashes not yet stored; allocates upload URLs for those only; at commit it bumps refcounts.', why: 'Moving fewer bytes is the cheapest optimisation: 30 % of bytes are duplicates.', num: '3 K uploads/s × ~4 chunks ⇒ ~12 K lookups/s; one batched call per file.', fail: 'Side channel: answering "I have this hash" to anyone leaks existence. Require the client to prove possession (e.g. HMAC over a server nonce) before skipping upload.', say: 'Hashes first, bytes only for missing chunks — and prove possession to avoid the dedup side channel.' } }),
    at('meta', 'data', 'Sharded SQL ×64', 'shard = owner_id · Vitess/Citus', { i: { what: 'Metadata sharded by `owner_id` over 64 shards (Vitess/Citus): files, versions, manifests, manifest_chunks, upload_sessions, changes, plus `file_dir(file_id → shard)`.', why: 'Single-owner operations (upload, list, move within a drive) stay on one shard; the directory service answers shared-item lookups.', num: '5 B files ⇒ ~78 M per shard; 150 K metadata ops/s ⇒ ~2.3 K/s per shard.', fail: 'Hot shard (a huge shared drive owned by one org), cross-shard move = 2PC or saga.', say: 'Metadata is sharded by owner; a directory maps file_id to shard for shared items.' } }),
    at('shares', 'data', 'shares_by_principal', 'shard = principal_id', { i: INFO.shares }),
    at('chunkidx', 'data', 'Chunk index (Bigtable)', 'chunk_id → refcount · location'),
    at('blob', 'store', 'Chunk store (CAS)', 'gs://chunks/ab/cdef… · 3×', { i: { what: 'Content-addressed object store: key = sha256 of the chunk; immutable; 3× replicated across zones.', why: 'Identical chunks collapse to one object across users and versions (30 % saving); no overwrite ⇒ no read-modify-write races.', num: '5 PB logical ⇒ ~3.5 PB unique + version overhead ≈ 4 PB ⇒ ~12 PB raw at 3×.', fail: '3× replication cost at PB scale; GC must prove a chunk is unreferenced.', say: 'Content-addressed chunks, refcounted in the chunk index.' } }),
    at('kafka', 'queue', 'Kafka', 'file-changes · outbox relay'),
    at('search', 'analytics', 'Elasticsearch', 'name + content · ACL-aware'),
    at('workers', 'svc', 'Async workers', 'preview · AV · OCR · index'),
  ];
  const s3Edges = [
    E('web', 'lb', 'sync', 'HTTPS', { lt: 0.4 }), E('desk', 'lb'), E('mob', 'lb'),
    E('web', 'cdn', 'sync', 'chunks', { lt: 0.8 }), E('desk', 'cdn'),
    E('lb', 'api', 'sync', 'REST'), E('api', 'authz', 'sync', 'Check', { lt: 0.5 }),
    E('api', 'chunksvc', 'sync', 'chunks:missing', { lt: 0.5 }), E('chunksvc', 'redis', 'sync', 'sessions', { lt: 0.3 }),
    E('api', 'meta', 'sync', 'commit txn', { lt: 0.5 }), E('api', 'shares', 'sync', 'shared-with-me', { bend: -110, lt: 0.5 }),
    E('chunksvc', 'chunkidx', 'sync', 'lookup · refcount', { lt: 0.5 }), E('cdn', 'blob', 'sync', 'chunk PUT · GET', { lt: 0.28 }), E('chunksvc', 'blob', 'sync', 'allocate', { lt: 0.9 }),
    E('meta', 'kafka', 'async', 'outbox relay', { lt: 0.5, bend: -40 }), E('kafka', 'workers', 'async', 'events', { lt: 0.5 }), E('workers', 'search', 'async', 'index', { lt: 0.5 }), E('kafka', 'shares', 'async', 'share events', { lt: 0.5 }), E('kafka', 'notif', 'async', 'notify', { lt: 0.45, bend: -40 }),
    E('desk', 'notif', 'stream', 'long-poll', { lt: 0.5 }),
  ];
  const s3Flows = [
    { name: 'Upload with dedup', steps: [
      ['web', 'api', 'client chunks (CDC, avg 4 MiB) and hashes: [h1, h2, h3]; POST /uploads {size, manifest_hashes}', 'upload_sessions'],
      ['api', 'chunksvc', 'POST /chunks:missing [h1,h2,h3] (after authz Check on the target folder)'],
      ['chunksvc', 'chunkidx', 'MultiGet h1,h2,h3 → h2 exists (refcount 41); h1, h3 missing', 'chunk_index'],
      ['web', 'cdn', 'PUT only h1 and h3 (signed URLs, idempotent: same hash = same bytes)'],
      ['cdn', 'blob', 'store gs://chunks/ab/cdef… (3× replicated)', 'chunk_blobs'],
      ['web', 'api', 'POST :commit {manifest:[h1,h2,h3]}'],
      ['api', 'meta', 'txn: manifests + manifest_chunks + file_versions + files.head + changes + outbox', 'manifests,manifest_chunks,file_versions,files,changes,outbox'],
      ['chunksvc', 'chunkidx', 'refcount += 1 for h1,h2,h3 (idempotent per manifest_id); written after the commit', 'chunk_index'],
    ] },
    { name: 'Download (manifest → chunks)', steps: [
      ['web', 'lb', 'GET /files/f1:download'],
      ['lb', 'api', 'authz Check(user, viewer, file:f1)'],
      ['api', 'authz', 'tuples + cache; allowed', 'tuples'],
      ['api', 'meta', 'head version → manifest_id → manifest_chunks ordered by idx', 'files,file_versions,manifest_chunks'],
      ['web', 'cdn', 'GET chunk URLs (parallel, Range-aware); CDN hit for hot chunks'],
      ['cdn', 'blob', 'miss → read gs://chunks/h1 …', 'chunk_blobs'],
    ] },
    { name: 'Share (Zanzibar tuple)', steps: [
      ['web', 'lb', 'POST /files/f1/permissions {user:bob, role:viewer}'],
      ['lb', 'api', 'caller must be editor/owner'],
      ['api', 'authz', 'Write(+ file:f1#viewer@user:bob) → zookie', 'tuples'],
      ['api', 'meta', 'changes(kind=share) + outbox in the same txn', 'changes,outbox'],
      ['meta', 'kafka', 'share event'],
      ['kafka', 'shares', 'INSERT shares_by_principal(bob, f1, viewer) → "Shared with me" (seconds later)', 'shares_by_principal'],
    ] },
    { name: 'Sync (cursor + push)', steps: [
      ['desk', 'notif', 'long-poll with cursor 90112'],
      ['meta', 'kafka', 'a commit on another device → changes row (owner shard) → outbox', 'changes'],
      ['kafka', 'notif', 'hint for owner 42 (and for each sharee)'],
      ['notif', 'desk', 'wake: cursor advanced'],
      ['desk', 'lb', 'GET /changes?cursor=90112 → [update f1 v4, move f9]'],
      ['lb', 'api', 'read changes from the owner shard (one shard, one index range)', 'changes'],
    ] },
  ];
  D.s3 = {
    group: 'stage', title: 'S3 — Sharded metadata + content-addressed chunk store', short: 'S3 · 5M DAU', W: 1260, H: 740, prev: 's2',
    nodes: s3Nodes(), edges: s3Edges, flows: s3Flows,
    hot: { meta: 'hot shard · shared drives', blob: '3× at PB scale', chunkidx: 'refcount drift → GC' },
    order: ['web', 'desk', 'mob', 'lb', 'api', 'authz', 'redis', 'meta', 'shares', 'chunksvc', 'chunkidx', 'cdn', 'blob', 'kafka', 'search', 'workers', 'notif'],
    notes: {
      traffic: '20 M MAU / 5 M DAU · 3 K uploads/s · 30 K downloads/s · 150 K metadata ops/s · 5 B files · 5 PB',
      say: ['<b>Metadata sharded ×64</b> by <code>owner_id</code>; <code>file_dir</code> maps file → shard; <code>shares_by_principal</code> sharded by principal.', '<b>Chunk = sha256(content)</b>: files become <b>manifests</b> (ordered chunk ids); client sends hashes first, uploads only missing chunks → <b>dedup</b>.', '<b>Chunk index</b> (Bigtable) holds refcount + location; the blob store is immutable CAS.', '<b>Zanzibar authz</b> replaces <code>file_acl</code>; change feed = Kafka + per-user log; ACL-aware search.'],
      numbers: ['30 % of bytes dedup ⇒ 5 PB → ~3.5 PB unique', '~4 PB with version overhead (15 %) ⇒ ~12 PB raw at 3×', '5 B files / 64 shards ≈ 78 M files per shard'],
      breaks: '3× replication at PB scale is the bill, hot shards (a huge shared drive), and refcount GC is risky. Next: tier the data, erasure-code the cold 90 %, build a sync fleet.',
      cost: '≈ $0.5–1.5M/month',
    },
  };

  /* ---------------- S4 — tiering, erasure coding, sync fleet ---------------- */
  const s4Nodes = (hld) => s3Nodes().map((n) => {
    if (n.id === 'notif') return null;
    if (n.id === 'meta') return Object.assign(n, hld ? { label: 'Sharded metadata', sub: 'owner shards · resharding' } : { label: 'Sharded SQL ×N', sub: 'resharded online · Vitess/Citus' });
    if (n.id === 'chunkidx') return Object.assign(n, { label: 'Chunk index', sub: 'refcount · tier · stripe' });
    if (n.id === 'blob') return Object.assign(n, hld ? { label: 'Blob store (tiers)', sub: 'hot 3× · warm RS(10,4) · cold' } : { label: 'Blob store tiers', sub: 'hot 3× SSD · warm/cold EC' });
    return n;
  }).filter(Boolean).concat([
    at('gw', 'stream', 'Sync gateways', '100 M connections · cursors', { i: INFO.gw }),
    at('ec', 'store', 'EC stripes', 'RS(10,4) · 14 shards · 3+ zones', { i: INFO.ec }),
    at('bg', 'svc', 'Scrub · repair · GC', 'checksums · rebuild · mark-sweep', { i: INFO.bg }),
  ]);
  const s4Edges = [
    E('web', 'lb', 'sync', 'HTTPS', { lt: 0.4 }), E('desk', 'lb'), E('mob', 'lb'),
    E('web', 'cdn', 'sync', 'chunks', { lt: 0.8 }), E('desk', 'cdn'),
    E('desk', 'gw', 'stream', '', { bi: true }), E('mob', 'gw', 'stream', 'push', { lt: 0.5 }),
    E('lb', 'api', 'sync', 'REST'), E('api', 'authz', 'sync', 'Check', { lt: 0.5 }),
    E('api', 'chunksvc', 'sync', 'chunks:missing', { lt: 0.5 }), E('chunksvc', 'redis', 'sync', 'sessions', { lt: 0.3 }),
    E('api', 'meta', 'sync', 'commit txn', { lt: 0.5 }), E('api', 'shares', 'sync', 'shared-with-me', { bend: -110, lt: 0.5 }),
    E('chunksvc', 'chunkidx', 'sync', 'lookup · refcount', { lt: 0.5 }), E('cdn', 'blob', 'sync', 'chunk PUT · GET', { lt: 0.28 }), E('chunksvc', 'blob', 'sync', 'allocate', { lt: 0.9 }),
    E('blob', 'ec', 'repl', 'tier down', { lt: 0.5 }), E('bg', 'ec', 'sync', 'scrub · repair', { lt: 0.5 }), E('bg', 'chunkidx', 'sync', 'mark · sweep', { lt: 0.8 }),
    E('meta', 'kafka', 'async', 'outbox relay', { lt: 0.5, bend: -40 }), E('kafka', 'workers', 'async', 'events', { lt: 0.5 }), E('workers', 'search', 'async', 'index', { lt: 0.5 }), E('kafka', 'shares', 'async', 'share events', { lt: 0.5 }),
    E('kafka', 'gw', 'async', 'cursor hints', { lt: 0.9 }),
  ];
  const s4Flows = [
    { name: 'Upload (dedup + hot tier)', steps: s3Flows[0].steps },
    { name: 'Download (hot / cold)', steps: [
      ['web', 'lb', 'GET /files/f1:download (a 9-month-old video)'],
      ['lb', 'api', 'authz + manifest'],
      ['api', 'meta', 'manifest_chunks → 120 chunk ids', 'file_versions,manifest_chunks'],
      ['web', 'cdn', 'range requests for the first chunks; edge miss (cold)'],
      ['cdn', 'blob', 'chunk index says storage_class=cold, ec_scheme=rs14_4', 'chunk_index'],
      ['blob', 'ec', 'read any 14 of 18 shards in parallel, decode → chunk (≈ 1.0–1.5 s TTFB cold)', 'stripes,tier_cold'],
    ] },
    { name: 'Sync via gateway', steps: [
      ['desk', 'gw', 'persistent connection; presence: device d7 → gateway gw-114, last_cursor 90112', 'sync_sessions'],
      ['meta', 'kafka', 'commit on another device → changes + outbox', 'changes'],
      ['kafka', 'gw', 'cursor hint routed to gw-114 (presence lookup)', 'sync_sessions'],
      ['gw', 'desk', 'push {cursor: 90113} (~100 B)'],
      ['desk', 'lb', 'GET /changes?cursor=90112'],
      ['lb', 'api', 'read the owner shard change log', 'changes'],
    ] },
    { name: 'Node failure → degraded read', steps: [
      ['web', 'cdn', 'GET chunk h9 (warm tier, RS(10,4))'],
      ['cdn', 'blob', 'index lookup: stripe 77, shards on 14 nodes', 'chunk_index,stripes'],
      ['blob', 'ec', 'node n6 (shard 6) is down; read 10 of the remaining 13 shards', 'tier_warm'],
      ['ec', 'blob', 'decode in memory → chunk bytes (+20–50 ms); stripe now has 13/14 shards'],
      ['bg', 'ec', 'repair: rebuild shard 6 on a new node, update stripes.shards[6]', 'stripes'],
    ] },
    { name: 'GC (mark & sweep)', steps: [
      ['bg', 'chunkidx', 'candidates: refcount = 0 for > 7 days → gc_candidates', 'chunk_index,gc_candidates'],
      ['bg', 'meta', 'mark: scan manifest_chunks (snapshot at T) for any manifest still referencing the chunk', 'manifest_chunks'],
      ['bg', 'chunkidx', 're-check refcount and last_seen > T (a concurrent dedup may have revived it)', 'chunk_index'],
      ['bg', 'blob', 'sweep: delete the object / stripe, then the index row', 'tier_hot,tier_warm,gc_candidates'],
    ] },
  ];
  D.s4 = {
    group: 'stage', title: 'S4 — Tiers, erasure coding, sync fleet', short: 'S4 · 50M DAU', W: 1260, H: 740, prev: 's3',
    nodes: s4Nodes(false), edges: s4Edges, flows: s4Flows,
    hot: { lb: '1 region', blob: '64 PB unique', chunkidx: '60 B rows' },
    order: ['web', 'desk', 'mob', 'lb', 'gw', 'api', 'authz', 'redis', 'meta', 'shares', 'chunksvc', 'chunkidx', 'cdn', 'blob', 'ec', 'bg', 'kafka', 'search', 'workers'],
    notes: {
      traffic: '200 M MAU / 50 M DAU · 30 K uploads/s · 300 K downloads/s · 1.5 M metadata ops/s · 80 B files · 80 PB',
      say: ['<b>Tiering</b>: hot (SSD, 3×, < 30 days) → warm (HDD, <b>RS(10,4)</b>, 1.4×) → cold (RS(14,4)/archive, ~1.29×); 90 % of bytes are cold.', '<b>Sync gateways</b> hold ~100 M connections; Kafka routes cursor hints to the right gateway via presence.', '<b>Scrubber, repair, rebalancer, GC</b> (mark-and-sweep + 7-day grace) run continuously; quotas, abuse and malware pipelines.', 'Chunk index gains <code>storage_class</code>, <code>ec_scheme</code>, <code>stripe_id</code>; new <code>stripes</code>, <code>gc_candidates</code>, <code>quotas</code>.'],
      numbers: ['64 PB unique ⇒ ~100 PB raw with tiers vs 192 PB all-3×', 'RS(10,4): 14 shards, 1.4×, survives any 4 losses', '100 M connections ⇒ ~100–200 gateways at 500 K'],
      breaks: 'Region outage = global outage, far-away users pay cross-continent latency, and cost. Next: regions, cells, Spanner metadata, geo-replicated EC.',
      cost: '≈ $15–30M/month',
    },
  };
  D.hld = {
    group: 'hld', title: '⭐ Interview HLD — draw this', short: '⭐ Interview HLD', W: 1260, H: 740, prev: null,
    nodes: s4Nodes(true), edges: s4Edges, flows: s4Flows, hot: {},
    order: ['web', 'desk', 'mob', 'lb', 'gw', 'api', 'authz', 'meta', 'chunksvc', 'chunkidx', 'cdn', 'blob', 'ec', 'bg', 'redis', 'shares', 'kafka', 'search', 'workers'],
    notes: {
      traffic: 'Design target: 1 B MAU · 250 M DAU · 150 K uploads/s · 1.5 M downloads/s · 8 M metadata ops/s · 500 B+ files · 1 EB+',
      say: ['<b>Left → right:</b> clients · edge · services · stores · async. Two traffic shapes: <b>metadata</b> (small, transactional) and <b>bytes</b> (huge, immutable).', 'Draw the <b>upload path first</b>: chunk + hash on the client → <code>chunks:missing</code> → PUT missing chunks → <b>commit = one metadata txn</b> → outbox → async.', 'Say the invariants: <b>acked ⇒ durable</b> (chunks first, commit last), <b>idempotent</b> chunk PUT/commit, <b>refcounts reconciled</b> by GC.', 'Then download (authz → manifest → CDN/blob), then sync (cursor + gateway hint), then tiers/EC and repair.', 'Finish: "globally each user has a home region; Spanner holds metadata; blobs are EC-striped across zones with a geo-replica."'],
      numbers: ['150 K uploads/s × 1.5 MB ≈ 225 GB/s ingest', '30 % dedup, 15 % version overhead, ~1.4× EC', '11 nines durability · 99.99 % availability'],
      breaks: 'Expect the deep dive to land on: the upload/dedup/commit path, download & CDN, the sync/change-feed path, erasure coding & repair, or multi-region failover. Each has a board in the picker.',
      cost: '',
    },
  };

  /* ---------------- S5 — global: home regions, cells, Spanner (zoomed out) ---------------- */
  const CELL_I = { what: 'A cell ≈ one complete S4 stack (API tier, chunk service, gateways, caches, workers) serving a slice of users/shared drives, with its own blob zones.', why: 'Bounds the blast radius: a bad deploy, poison file or overload hits one cell, not the planet; capacity grows a cell at a time.', num: '250 M DAU over ~3 regions × ~8 cells ⇒ ~10 M DAU per cell.', fail: 'Cell down ⇒ placement re-homes its users (epoch bump) to another cell in the region.', say: 'Each cell is the whole S4 diagram for a slice of users.' };
  const RB_I = { what: 'Regional blob store: chunks EC-striped across 3+ zones in the home region, with a geo-replica of every stripe (or of the chunk) in the paired region.', why: 'Zone loss must not lose data (EC across zones); region loss must not either (geo-replica).', num: '1 EB logical ⇒ ~1.2–1.4 EB raw in-region + a replicated copy ⇒ ~2.5 EB raw.', fail: 'Replica lag: RPO ≈ minutes for the newest chunks; metadata commit waits for the in-region quorum only.', say: 'EC across zones in-region, plus an async geo-replica in the paired region.' };
  D.s5 = {
    group: 'stage', title: 'S5 — Global: home regions, cells, Spanner', short: 'S5 · 250M DAU', W: 1260, H: 780, prev: 's4', zoomOut: true,
    groups: [
      { x: 40, y: 232, w: 390, h: 262, label: 'US-East · home of user A', color: '#60a5fa' },
      { x: 445, y: 232, w: 390, h: 262, label: 'US-Central · paired with US-East', color: '#60a5fa' },
      { x: 850, y: 232, w: 390, h: 262, label: 'EU-West · EU orgs stay in EU', color: '#60a5fa' },
      { x: 40, y: 600, w: 1200, h: 158, label: 'Global plane', color: '#a78bfa' },
    ],
    nodes: [
      N('users', 520, 60, 'client', 'Users worldwide', '250 M DAU · desktop · mobile · web', { w: 300 }),
      N('edge', 520, 165, 'edge', 'Edge / CDN (every region)', 'TLS · cached chunks · forward to home region', { w: 420 }),
      N('ctrl', 1050, 165, 'svc', 'Placement / routing', 'user/drive → home region, cell, epoch', { w: 250 }),
      N('c1', 140, 315, 'cell', 'Cell us-e1', 'S4 stack · user A home', { w: 160, i: CELL_I }),
      N('c1b', 330, 315, 'cell', 'Cells us-e2..8', 'more users', { w: 160, i: CELL_I }),
      N('rd1', 235, 435, 'store', 'US-East blobs', 'EC across 3 zones', { w: 200, i: RB_I }),
      N('c2', 545, 315, 'cell', 'Cell us-c1', 'standby for user A', { w: 160, i: CELL_I }),
      N('c2b', 735, 315, 'cell', 'Cells us-c2..8', 'users homed here', { w: 160, i: CELL_I }),
      N('rd2', 640, 435, 'store', 'US-Central blobs', '+ geo-replica of US-East', { w: 200, i: RB_I }),
      N('c3', 950, 315, 'cell', 'Cell eu-w1', 'EU-homed users', { w: 160, i: CELL_I }),
      N('c3b', 1140, 315, 'cell', 'Cells eu-w2..8', 'residency: EU only', { w: 160, i: CELL_I }),
      N('rd3', 1045, 435, 'store', 'EU-West blobs', 'pairs with EU-North', { w: 200, i: RB_I }),
      N('spanner', 250, 690, 'data', 'Spanner (global)', 'metadata · ACL tuples · placement', { w: 250 }),
      N('chidx', 640, 690, 'data', 'Chunk index (per region)', 'refcount · replica_region', { w: 250 }),
      N('xrep', 1020, 690, 'queue', 'Cross-region replication', 'chunks + stripes → paired region (async)', { w: 270 }),
    ],
    edges: [
      E('users', 'edge', 'stream', 'nearest edge', { bi: true }),
      E('ctrl', 'edge', 'async', 'routing map'),
      E('edge', 'c1', 'stream', 'user A → US-East', { lt: 0.3 }), E('edge', 'c2', 'sync', 'US-Central', { lt: 0.4 }), E('edge', 'c3', 'sync', 'EU users', { lt: 0.3 }),
      E('c1', 'rd1'), E('c1b', 'rd1'), E('c2', 'rd2'), E('c2b', 'rd2'), E('c3', 'rd3'), E('c3b', 'rd3'),
      E('rd1', 'xrep', 'repl', 'async', { lt: 0.2 }), E('rd2', 'xrep', 'repl', 'async', { lt: 0.4 }), E('rd3', 'xrep', 'repl', 'async'),
      E('rd1', 'spanner', 'sync', 'metadata · ACL'), E('rd2', 'chidx', 'sync', 'chunk lookups', { lt: 0.25 }),
    ],
    hot: {},
    order: ['users', 'edge', 'ctrl', 'c1', 'c1b', 'rd1', 'c2', 'c2b', 'rd2', 'c3', 'c3b', 'rd3', 'spanner', 'chidx', 'xrep'],
    flows: [
      { name: 'Upload from Tokyo to a US-homed user', steps: [
        ['users', 'edge', 'Tokyo client: PUT chunks to the Tokyo edge (~5 ms RTT)'],
        ['edge', 'c1', 'chunks forwarded over the backbone to the home region US-East (~150 ms RTT) — parallel chunks hide it'],
        ['c1', 'rd1', 'chunks EC-striped across 3 zones: RS(10,4) with ≤ 5 shards per zone', 'stripes'],
        ['c1', 'spanner', 'commit = one Spanner txn (files + versions + manifest + change); ack to the client', 'files,file_versions'],
        ['rd1', 'xrep', 'async geo-copy of new stripes to US-Central (RPO ≈ minutes)', 'chunk_index'],
        ['xrep', 'rd2', 'replica registered: chunk_index.replica_region = us-central', 'chunk_index'],
      ] },
      { name: 'Region failover (US-East down)', steps: [
        ['ctrl', 'c1', 'health: US-East cells unreachable > 60 s (declared by an operator/automation)'],
        ['ctrl', 'spanner', 'one txn: re-home users/drives: home_region=us-central, epoch+1', 'files'],
        ['edge', 'c2', 'edges re-route; US-Central cells serve metadata from the Spanner replica'],
        ['c2', 'rd2', 'reads use the geo-replica stripes; chunks newer than the lag window are missing → files marked "uploading/retry"', 'chunk_index'],
      ] },
      { name: 'EU user stays in the EU', steps: [
        ['users', 'edge', 'Berlin client'],
        ['edge', 'c3', 'org policy EU-only ⇒ home_region=eu-west'],
        ['c3', 'rd3', 'EC stripes in EU zones; geo-replica pinned to EU-North (never leaves the EU)', 'stripes'],
        ['c3', 'spanner', 'metadata rows constrained to EU placement (Spanner placement)', 'files'],
      ] },
    ],
    notes: {
      traffic: '1 B MAU / 250 M DAU · 150 K uploads/s · 1.5 M downloads/s · 8 M metadata ops/s · 500 B+ files · 1 EB+',
      say: ['Zoom out: each user/shared drive has a <b>home region</b> (metadata leader) and a <b>cell</b> (an S4 stack).', '<b>Spanner</b> for globally consistent metadata + ACL tuples; <code>files</code> children <b>interleaved</b> under their parent.', 'Blobs: <b>EC-striped across ≥ 3 zones in-region + async geo-replica</b> in a paired region (RPO ≈ minutes for region loss).', 'Edge/CDN worldwide; data-residency policy per org; cells bound the blast radius.'],
      numbers: ['1 EB logical ⇒ ~2.5 EB raw incl. geo-copy', '~3 zones per commit (2–5 ms)', 'Cross-continent RTT ~150 ms ⇒ parallel chunks'],
      breaks: 'Placement and residency rules are now the riskiest code; moving a hot shared drive between regions must be an epoch-fenced handoff.',
      cost: '≈ $100M+/month',
    },
  };

  /* ---------------- Deep-dive boards ---------------- */
  D.dup = {
    group: 'deep', title: 'Deep dive — upload path: chunking → dedup → commit', short: '⬆️ Upload path', W: 1180, H: 600,
    nodes: [
      N('cli', 100, 140, 'client', 'Sync client', 'CDC chunks · sha256 each', { w: 170 }),
      N('api', 330, 140, 'svc', 'Upload API', 'session · authz · commit'),
      N('quota', 100, 320, 'cache', 'Quota + authz', 'used_bytes · Check(editor)'),
      N('sess', 330, 320, 'cache', 'Upload session', 'upl:{id} received set'),
      N('csvc', 620, 140, 'svc', 'Chunk service', 'chunks:missing · refcount'),
      N('idx', 620, 320, 'data', 'Chunk index', 'sha256 → refcount · location'),
      N('edge', 330, 500, 'edge', 'Upload edge', 'signed URL · verify sha256'),
      N('blob', 620, 500, 'store', 'Blob store (hot)', 'gs://chunks/ab/cdef…'),
      N('meta', 910, 140, 'data', 'Metadata shard', 'manifest · version · change'),
      N('outbox', 910, 320, 'queue', 'Outbox → Kafka', 'file-changes', { w: 160 }),
      N('gc', 910, 500, 'svc', 'GC (mark-sweep)', 'grace 7 d', { w: 150 }),
    ],
    edges: [
      E('cli', 'api', 'sync', '① session', { lt: 0.5 }), E('api', 'quota', 'sync', 'quota', { lt: 0.5 }), E('api', 'sess', 'sync', 'received set', { lt: 0.5 }),
      E('api', 'csvc', 'sync', '② missing?', { lt: 0.5 }), E('csvc', 'idx', 'sync', 'MultiGet · ⑤ refcount+1', { lt: 0.5 }),
      E('cli', 'edge', 'sync', '③ PUT missing', { lt: 0.85 }), E('edge', 'blob', 'sync', 'store · verify', { lt: 0.5 }),
      E('api', 'meta', 'sync', '④ commit txn', { bend: -80, lt: 0.5 }), E('meta', 'outbox', 'async', 'outbox', { lt: 0.5 }),
      E('gc', 'idx', 'sync', 'refcount = 0?', { lt: 0.5 }), E('gc', 'blob', 'sync', 'sweep', { lt: 0.5 }),
    ],
    hot: { meta: 'the commit point', idx: 'refcount drift' },
    order: ['cli', 'api', 'quota', 'sess', 'csvc', 'idx', 'edge', 'blob', 'meta', 'outbox', 'gc'],
    flows: [
      { name: 'New 12 MB file: 3 chunks, 1 duplicate', steps: [
        ['cli', 'api', 'CDC (min 1, avg 4, max 16 MiB) → [h1,h2,h3]; POST /uploads {parent, name, size, hashes}'],
        ['api', 'quota', 'Check(user, editor, folder) + quota: used + 12 MB ≤ limit?', 'users,quotas'],
        ['api', 'sess', 'create upload_id; received = {} (resumable)', 'upl,upload_sessions'],
        ['api', 'csvc', 'chunks:missing [h1,h2,h3]'],
        ['csvc', 'idx', 'h2 exists (refcount 41, hot) → missing = [h1, h3]', 'chunk_index'],
        ['cli', 'edge', 'PUT h1, h3 with signed URLs, 4 in parallel; the edge re-hashes the body and rejects a mismatch'],
        ['edge', 'blob', 'write gs://chunks/h1, h3 (3× replicated); idempotent — same hash = same bytes', 'tier_hot'],
        ['cli', 'api', 'POST :commit {manifest:[h1,h2,h3]}'],
        ['api', 'meta', 'ONE txn: manifests, manifest_chunks (3 rows), file_versions v1, files.head_version, changes, used_bytes, outbox', 'manifests,manifest_chunks,file_versions,files,changes,outbox'],
        ['csvc', 'idx', 'after commit: refcount += 1 for h1,h2,h3 (keyed by manifest_id ⇒ idempotent)', 'chunk_index'],
        ['meta', 'outbox', 'relay → file-changes: scan, thumbnail, index, notify', 'outbox'],
      ] },
      { name: 'Resume after the laptop slept', steps: [
        ['cli', 'api', 'GET /uploads/{id} (token still valid, TTL 24 h)'],
        ['api', 'sess', 'received = {h1}; h3 missing → "send chunk 3"', 'upl'],
        ['cli', 'edge', 'PUT h3 only; the upload resumes at chunk granularity'],
        ['edge', 'blob', 'write h3', 'tier_hot'],
        ['cli', 'api', 'commit as before — a retried commit returns the same version (idempotency key = upload_id)', 'upload_sessions'],
      ] },
      { name: 'Crash between chunk PUT and commit', steps: [
        ['cli', 'edge', 'chunks uploaded; client dies before commit'],
        ['edge', 'blob', 'orphan chunks exist but have refcount 0 — not referenced by any manifest', 'tier_hot,chunk_index'],
        ['gc', 'idx', 'after the 7-day grace period: refcount still 0 → candidate', 'gc_candidates'],
        ['gc', 'blob', 'sweep deletes them; nothing visible ever changed (commit is the only visibility point)', 'tier_hot'],
      ] },
    ],
    notes: {
      traffic: 'Per upload: 1 session create, 1 batched chunks:missing, K chunk PUTs, 1 commit',
      say: ['<b>Order is the invariant:</b> chunks durable → metadata commit → refcount. A file never points at a chunk that does not exist.', '<b>Idempotency everywhere:</b> chunk PUT by hash, commit by <code>upload_id</code>, refcount by <code>manifest_id</code>.', 'The <b>commit transaction</b> is the one place that makes the file visible and bumps <code>change_id</code>.', 'Dedup is a <i>privacy</i> issue too: require proof of possession before skipping an upload.'],
      numbers: ['chunk ≈ 4 MiB avg (1–16)', '30 % of bytes dedupe', 'commit p99 ≤ 3 s after the last byte'],
      breaks: 'Refcount drift: a crash after the commit but before the refcount increment ⇒ GC deletes a live chunk. Fix: refcount is advisory, GC re-verifies by marking from manifests.',
      cost: '',
    },
  };

  D.ddown = {
    group: 'deep', title: 'Deep dive — download & CDN path (hot / cold)', short: '⬇️ Download path', W: 1180, H: 680,
    nodes: [
      N('cli', 100, 300, 'client', 'Client', 'Range: bytes=…', { w: 150 }),
      N('authz', 330, 120, 'svc', 'Authz (Zanzibar)', 'Check(viewer) · zookie'),
      N('api', 330, 300, 'svc', 'Download API', 'authz · manifest · sign'),
      N('mc', 330, 480, 'cache', 'Metadata cache', 'meta:{file_id} TTL 5 min'),
      N('meta', 600, 120, 'data', 'Metadata shard', 'file → manifest → chunks'),
      N('idx', 600, 300, 'data', 'Chunk index', 'tier · stripe · locations'),
      N('cdn', 600, 500, 'edge', 'CDN edge', 'cache by signed URL + chunk'),
      N('hot', 880, 400, 'store', 'Hot tier', '3× SSD · < 30 days', { w: 160 }),
      N('warm', 880, 500, 'store', 'Warm EC RS(10,4)', 'HDD · read 10 of 14', { w: 170 }),
      N('cold', 880, 600, 'store', 'Cold RS(14,4)', 'archive · restore ~1.5 s', { w: 170 }),
    ],
    edges: [
      E('cli', 'api', 'sync', '① GET :download', { lt: 0.5 }), E('api', 'authz', 'sync', '② Check', { lt: 0.5 }), E('api', 'mc', 'sync', 'cache', { lt: 0.25 }), E('api', 'meta', 'sync', '③ manifest', { lt: 0.5 }),
      E('cli', 'cdn', 'sync', '④ GET chunks', { lt: 0.78 }), E('cdn', 'idx', 'sync', 'locate', { lt: 0.5 }),
      E('cdn', 'hot', 'sync', 'hot read', { lt: 0.55 }), E('cdn', 'warm', 'sync', 'EC decode', { lt: 0.5 }), E('cdn', 'cold', 'sync', 'restore', { lt: 0.55 }),
    ],
    hot: { cdn: '80–90 % hit', cold: 'TTFB ~1.5 s' },
    order: ['cli', 'api', 'authz', 'mc', 'meta', 'cdn', 'idx', 'hot', 'warm', 'cold'],
    flows: [
      { name: 'Hot file (CDN hit)', steps: [
        ['cli', 'api', 'GET /files/f1:download'],
        ['api', 'mc', 'meta:{f1} hit → manifest [h1,h2], size', 'metac'],
        ['api', 'authz', 'Check(user, viewer, file:f1) — cache hit (zookie ≥ last revoke)', 'tuples'],
        ['api', 'cli', 'manifest + signed URLs (15 min, bound to the version)'],
        ['cli', 'cdn', 'GET h1 (Range) → edge HIT, TTFB ~30 ms'],
      ] },
      { name: 'Cold 2 GB video (range reads)', steps: [
        ['cli', 'api', 'GET /files/f9:download (9 months old)'],
        ['api', 'meta', 'head version → manifest_chunks: 480 chunk ids', 'files,file_versions,manifest_chunks'],
        ['cli', 'cdn', 'Range: bytes=0-8M → chunks 1–2; edge MISS'],
        ['cdn', 'idx', 'chunk_index: storage_class=cold, ec_scheme=rs14_4, stripe_id=…', 'chunk_index,stripes'],
        ['idx', 'cold', 'read 14 of 18 shards, decode ≈ 1–1.5 s; promote to warm if touched twice in 7 d', 'tier_cold'],
        ['cli', 'cdn', 'playback starts; the client prefetches the next chunks in parallel'],
      ] },
      { name: 'Revoked link (stale URL)', steps: [
        ['cli', 'cdn', 'GET with an old signed URL after the owner revoked sharing'],
        ['cdn', 'api', 'URL expired (≤ 15 min) or version/ACL epoch mismatch → 403; refresh requires a new Check'],
        ['api', 'authz', 'Check at_least=zookie(revoke) → denied', 'tuples'],
      ] },
    ],
    notes: {
      traffic: '300 K downloads/s at S4; 70 % hit blobs < 30 days; 90 % of bytes are cold',
      say: ['<b>Control plane vs data plane:</b> the API authorises and returns a manifest + signed URLs; bytes flow client ⇄ CDN ⇄ storage.', 'CDN keys on <code>chunk_id</code>: identical chunks of different files share cache entries.', 'The chunk index tells the reader which <b>tier</b> and which shards to read.', 'Range requests map to chunk boundaries — a 2 GB video starts after fetching 1–2 chunks.'],
      numbers: ['TTFB p50 < 150 ms, p99 < 600 ms; cold < 1.5 s', 'Signed URL ≤ 15 min', 'Hot tier ≈ 10 % of bytes, ≈ 70 % of reads'],
      breaks: 'Revocation vs cached/signed URLs: short TTL + version binding; for instant revoke, send the user through the API each time (no public caching).',
      cost: '',
    },
  };

  D.dsync = {
    group: 'deep', title: 'Deep dive — sync / change-feed path', short: '🔄 Sync path', W: 1180, H: 600,
    nodes: [
      N('a', 100, 150, 'client', 'Device A (laptop)', 'edits report.docx', { w: 170 }),
      N('b', 100, 450, 'client', 'Device B (phone)', 'cursor = 90112', { w: 170 }),
      N('gw', 370, 450, 'stream', 'Sync gateway', 'conn · cursor hints'),
      N('api', 370, 150, 'svc', 'Upload / changes API', 'commit · GET /changes'),
      N('pres', 370, 300, 'cache', 'Presence store', 'device → gateway · last_cursor', { w: 190 }),
      N('log', 650, 150, 'data', 'Change log (shard)', 'PK (owner_id, change_id)'),
      N('kafka', 650, 300, 'queue', 'Kafka', 'file-changes', { w: 150 }),
      N('fan', 650, 450, 'svc', 'Notifier', 'owner + sharees → gateways'),
      N('share', 920, 300, 'data', 'Sharee devices', 'via shares_by_principal', { w: 190 }),
      N('push', 920, 450, 'ext', 'APNs / FCM', 'mobile wake-ups', { w: 150 }),
    ],
    edges: [
      E('a', 'api', 'sync', '① commit', { lt: 0.5 }), E('api', 'log', 'sync', '② change row', { lt: 0.5 }), E('log', 'kafka', 'async', 'outbox'), E('kafka', 'fan', 'async', '③ fan-out', { lt: 0.5 }),
      E('fan', 'pres', 'sync', 'where is B?', { bend: -50, lt: 0.5 }), E('fan', 'gw', 'async', '④ hint', { lt: 0.5 }), E('gw', 'b', 'stream', '⑤ cursor hint', { bi: true, lt: 0.5 }),
      E('b', 'api', 'sync', '⑥ GET /changes', { bend: -90, lt: 0.55 }), E('fan', 'share', 'async', 'sharees', { bend: -50, lt: 0.5 }), E('fan', 'push', 'async', 'mobile', { lt: 0.5 }),
    ],
    hot: { gw: '500 K conns each', log: 'per-owner ordering' },
    order: ['a', 'api', 'log', 'kafka', 'fan', 'pres', 'gw', 'b', 'share', 'push'],
    flows: [
      { name: 'A edits → B syncs', steps: [
        ['a', 'api', 'A commits report.docx v4 (chunks first, then the commit txn)', 'file_versions,files'],
        ['api', 'log', 'INSERT changes (owner 42, change_id 90113, kind=update, file f1) — same txn as the commit', 'changes'],
        ['log', 'kafka', 'outbox relay → file-changes (key owner_id)', 'outbox'],
        ['kafka', 'fan', 'notifier consumes; targets = owner devices + sharees'],
        ['fan', 'pres', 'lookup device B → gateway gw-114', 'sync_sessions'],
        ['fan', 'gw', 'send hint {owner:42, cursor ≥ 90113} (~100 B)'],
        ['gw', 'b', 'push over the held connection'],
        ['b', 'api', 'GET /changes?cursor=90112 → [update f1 v4]; B downloads only the chunks it lacks', 'changes'],
      ] },
      { name: 'Reconnect after a week offline', steps: [
        ['b', 'api', 'GET /changes?cursor=88000 (a week ago)', 'changes'],
        ['api', 'log', 'range scan (owner, 88001…), page 500; compacted: only the latest change per file', 'changes'],
        ['b', 'api', 'cursor older than retention (30 d)? → 410 → full resync from the folder tree', 'files'],
      ] },
      { name: 'Gateway dies → reconnect storm', steps: [
        ['gw', 'b', 'gw-114 crashes: 500 K devices lose their connection'],
        ['b', 'gw', 'each reconnects with jittered backoff (0–60 s) to another gateway; handshake rate-limited', 'sync_sessions'],
        ['gw', 'pres', 'register device → new gateway, last_cursor', 'sync_sessions'],
        ['b', 'api', 'one cheap GET /changes?cursor per device — not a full resync'],
      ] },
    ],
    notes: {
      traffic: '50 M DAU × ~2 devices ≈ 100 M connections; ~300 K downloads/s',
      say: ['<b>The change log is the source of truth</b>; the push is just a hint. Lose the hint and the periodic poll still converges.', '<code>change_id</code> is monotonic <i>per owner</i> (one shard), written in the commit txn — no gaps, no reordering.', 'Notification path is async via the outbox; the device pulls with its cursor (idempotent, resumable).', 'Echo suppression: ignore changes authored by this device; compare content hash before re-downloading.'],
      numbers: ['hint ≈ 100 B', '500 K connections per gateway', 'sync p50 < 3 s, p99 < 15 s'],
      breaks: 'Reconnect storms and shared drives (one change fans out to 10 K sharees): batch + coalesce hints per gateway, rate-limit per owner.',
      cost: '',
    },
  };

  D.dec = {
    group: 'deep', title: 'Deep dive — erasure-coded storage & repair', short: '🧱 EC & repair', W: 1180, H: 680,
    groups: [
      { x: 560, y: 55, w: 590, h: 110, label: 'Zone A · shards 1–4', color: '#60a5fa' },
      { x: 560, y: 175, w: 590, h: 110, label: 'Zone B · shards 5–8 (n6 = DOWN)', color: '#60a5fa' },
      { x: 560, y: 295, w: 590, h: 110, label: 'Zone C · shards 9–11', color: '#60a5fa' },
      { x: 560, y: 415, w: 590, h: 110, label: 'Zone D · shards 12–14 (11–14 = parity)', color: '#60a5fa' },
    ],
    nodes: [
      N('cs', 100, 250, 'svc', 'Chunk service', 'write/read path', { w: 160 }),
      N('enc', 330, 250, 'svc', 'Stripe encoder', 'RS(10,4) · 14 shards'),
      N('idx', 330, 90, 'data', 'Stripes + chunk index', 'stripe_id → shards[14]'),
      N('za', 800, 110, 'store', 'Nodes n1–n4', '4 shards of the stripe', { w: 200 }),
      N('zb', 800, 230, 'store', 'Nodes n5–n8', '4 shards (n6 down)', { w: 200 }),
      N('zc', 800, 350, 'store', 'Nodes n9–n11', '3 shards', { w: 200 }),
      N('zd', 800, 470, 'store', 'Nodes n12–n14', '3 shards (parity)', { w: 200 }),
      N('rd', 100, 470, 'client', 'Reader', 'degraded read', { w: 150 }),
      N('scrub', 330, 470, 'svc', 'Scrubber', 'checksum every shard / 30 d'),
      N('rep', 330, 610, 'svc', 'Repair service', 'rebuild · prioritised'),
      N('new', 800, 610, 'store', 'Spare node n99', 'receives rebuilt shard', { w: 200 }),
    ],
    edges: [
      E('cs', 'enc', 'sync', '① encode', { lt: 0.5 }), E('enc', 'idx', 'sync', '② register', { lt: 0.5 }),
      E('enc', 'za', 'sync', 'shards 1–4', { lt: 0.62 }), E('enc', 'zb', 'sync', 'shards 5–8', { lt: 0.62 }), E('enc', 'zc', 'sync', 'shards 9–11', { lt: 0.62 }), E('enc', 'zd', 'sync', 'shards 12–14', { lt: 0.62 }),
      E('rd', 'cs', 'sync', 'GET chunk', { lt: 0.5 }), E('scrub', 'zd', 'sync', 'verify', { lt: 0.4 }),
      E('scrub', 'rep', 'async', 'bad shard', { lt: 0.5 }), E('rep', 'new', 'sync', '③ rebuild shard', { lt: 0.5 }),
    ],
    hot: { rep: 'repair ×10 read amp', zb: 'node down' },
    order: ['cs', 'enc', 'idx', 'za', 'zb', 'zc', 'zd', 'rd', 'scrub', 'rep', 'new'],
    flows: [
      { name: 'Write a warm stripe RS(10,4)', steps: [
        ['cs', 'enc', 'tiering mover reads a chunk (4 MiB) from the hot tier and sends it to the encoder'],
        ['enc', 'idx', 'allocate stripe_id 77; place 14 shards over 4 zones, ≤ 4 per zone ⇒ losing a whole zone is still ≤ 4 shards', 'stripes'],
        ['enc', 'za', 'write 4 shards (10 data splits + 4 Reed-Solomon parity splits = 14 total)', 'tier_warm'],
        ['enc', 'zb', 'write 4 shards', 'tier_warm'],
        ['enc', 'zc', 'write 3 shards', 'tier_warm'],
        ['enc', 'zd', 'write 3 shards', 'tier_warm'],
        ['enc', 'idx', 'flip chunk_index.storage_class=warm, ec_scheme=rs10_4, stripe_id=77; then delete the 3 hot copies', 'chunk_index,stripes'],
      ] },
      { name: 'Node n6 fails → degraded read + repair', steps: [
        ['rd', 'cs', 'GET chunk h9'],
        ['cs', 'idx', 'stripe 77 → 14 shard locations; n6 marked DOWN by health checks', 'chunk_index,stripes'],
        ['cs', 'zb', 'read any 10 healthy shards (13 available), decode the lost one in RAM (+20–50 ms)', 'tier_warm'],
        ['scrub', 'rep', 'stripe 77 now has 13/14 — enqueue repair with priority = fewest remaining shards'],
        ['rep', 'new', 'read 10 shards (10× amplification), recompute shard 6, write it to spare n99', 'tier_warm'],
        ['rep', 'idx', 'stripes.shards[6] = n99; state = HEALTHY', 'stripes'],
      ] },
      { name: 'Silent corruption (bit rot)', steps: [
        ['scrub', 'zd', 'background scrub reads shard 12 and checks its checksum → mismatch', 'tier_warm'],
        ['scrub', 'rep', 'mark shard 12 corrupt, never serve it, open a repair ticket', 'stripes'],
        ['rep', 'new', 'rebuild shard 12 from 10 good shards and write it elsewhere', 'tier_warm'],
      ] },
    ],
    notes: {
      traffic: '64 PB unique at S4; hot ≈ 10 %, warm/cold ≈ 90 %',
      say: ['<b>RS(10,4):</b> 10 data + 4 parity shards ⇒ 1.4× storage; any 10 of 14 reconstruct, so 4 simultaneous losses are survivable.', '<b>Placement:</b> ≤ 4 shards per zone (so ≥ 4 zones) — with 3 zones a zone loss kills 5 shards and the stripe.', '<b>Degraded read</b> costs extra reads + CPU; <b>repair</b> reads ~10× the shard size (LRC codes cut it).', '<b>Scrubbing</b> catches bit rot before a second failure makes it fatal.'],
      numbers: ['3×: 192 PB raw vs ≈ 100 PB with tiers', 'RS(10,4) = 1.4×, RS(14,4) = 1.29×', 'repair read amplification ≈ 10×'],
      breaks: 'Correlated failures (a rack/zone batch) and repair storms: throttle, prioritise the stripes with the fewest remaining shards, use local-reconstruction codes.',
      cost: '',
    },
  };

  D.dregion = {
    group: 'deep', title: 'Deep dive — multi-region & home-region failover', short: '🌍 Region failover', W: 1180, H: 560,
    groups: [
      { x: 20, y: 40, w: 250, h: 470, label: 'Tokyo (users)', color: '#94a3b8' },
      { x: 560, y: 40, w: 340, h: 470, label: 'US-East · home region', color: '#60a5fa' },
      { x: 920, y: 40, w: 240, h: 470, label: 'US-Central · paired', color: '#60a5fa' },
    ],
    nodes: [
      N('user', 145, 260, 'client', 'Mei (Tokyo)', 'drive homed in US-East', { w: 170 }),
      N('edge', 360, 260, 'edge', 'Tokyo edge / CDN', 'TLS · cache · forward'),
      N('ctrl', 360, 100, 'svc', 'Placement (Spanner)', 'user → home, cell, epoch'),
      N('cell', 730, 270, 'cell', 'Cell us-e1', 'API · chunk svc · workers', { w: 190 }),
      N('span', 730, 120, 'data', 'Spanner leader', 'files · versions · tuples'),
      N('blob', 730, 430, 'store', 'Blob EC (3 zones)', 'RS(10,4) ≤ 4/zone', { w: 190 }),
      N('xrep', 1040, 270, 'queue', 'Async geo-copy', 'stripes + chunk index', { w: 190 }),
      N('stby', 1040, 120, 'cell', 'Cell us-c1 (standby)', 'serves after failover', { w: 190 }),
      N('rblob', 1040, 430, 'store', 'Geo-replica blobs', 'lag ≈ minutes', { w: 190 }),
    ],
    edges: [
      E('user', 'edge', 'stream', '5 ms', { bi: true }), E('edge', 'cell', 'sync', 'to home ~150 ms', { lt: 0.5 }), E('ctrl', 'edge', 'async', 'routing map', { lt: 0.5 }),
      E('cell', 'span', 'sync', 'txn commit'), E('cell', 'blob', 'sync', 'chunks', { lt: 0.5 }), E('blob', 'xrep', 'repl', 'async', { lt: 0.5 }), E('span', 'xrep', 'repl', 'Paxos replicas', { lt: 0.5 }),
      E('xrep', 'rblob', 'repl', 'copy', { lt: 0.5 }), E('stby', 'xrep', 'sync', 'metadata replica', { lt: 0.5 }), E('ctrl', 'stby', 'async', 'failover', { bend: -55, lt: 0.5 }),
    ],
    hot: { stby: 'RPO ≈ minutes', ctrl: 'residency rules' },
    order: ['user', 'edge', 'ctrl', 'cell', 'span', 'blob', 'xrep', 'rblob', 'stby'],
    flows: [
      { name: 'Tokyo upload to a US-East drive', steps: [
        ['user', 'edge', 'PUT 8 chunks in parallel to the Tokyo edge'],
        ['edge', 'cell', 'forward to the home region (150 ms RTT hidden by parallelism)'],
        ['cell', 'blob', 'EC-stripe into 3 US-East zones', 'stripes'],
        ['cell', 'span', 'commit = Spanner txn (quorum across 3 zones ≈ 2–5 ms)', 'files,file_versions,manifests'],
        ['blob', 'xrep', 'async: stripes → US-Central; chunk_index.replica_region=us-central', 'chunk_index'],
      ] },
      { name: 'US-East region outage', steps: [
        ['ctrl', 'cell', 'US-East unreachable: heartbeats fail > 60 s; declare failover (automation + human)'],
        ['ctrl', 'stby', 'ONE txn: home_region=us-central, cell_id=us-c1, epoch+1 for affected users', 'files'],
        ['edge', 'stby', 'edges re-route; metadata from Spanner replicas (zero loss: synchronous quorum)'],
        ['stby', 'rblob', 'reads use geo-replicas; chunks inside the lag window are missing ⇒ clients re-upload (they still hold the files)', 'chunk_index'],
      ] },
      { name: 'Fail back after recovery', steps: [
        ['ctrl', 'cell', 'US-East healthy again; do NOT flip immediately (flapping)'],
        ['xrep', 'blob', 'reverse-replicate new chunks to US-East; wait until lag ≈ 0', 'chunk_index'],
        ['ctrl', 'span', 'planned, epoch-fenced handoff txn back to us-east', 'files'],
      ] },
    ],
    notes: {
      traffic: '1 B MAU across ~3 regions × ~8 cells',
      say: ['<b>One home region per user/shared drive</b> = single metadata leader; no active-active writes for the same item.', '<b>Metadata</b> (Spanner) is synchronously replicated across zones (and, for failover, to the paired region) ⇒ RPO ≈ 0 for committed files.', '<b>Blobs</b> replicate asynchronously ⇒ RPO ≈ minutes for the newest chunks; a client that still holds the file can re-upload.', '<b>Failover is a placement change</b>: txn that bumps the epoch; clients and gateways cache the map and re-resolve.'],
      numbers: ['commit 2–5 ms in-region', 'cross-continent RTT 100–200 ms', 'geo-copy lag: minutes'],
      breaks: 'Data residency (EU orgs never replicate outside the EU), split-brain on failover (epoch fencing), and failback flapping.',
      cost: '',
    },
  };

  const STAGES = ['s0', 's1', 's2', 's3', 's4', 's5'];
  const DEEP = ['dup', 'ddown', 'dsync', 'dec', 'dregion'];
  const ALL = ['hld'].concat(STAGES, DEEP);

  /* ------------------------------------------------------------------ */
  /* 🗄️ Database & storage at every stage (DESIGN.md canonical schemas)  */
  /* Column syntax: 'name TYPE flag flag' — flags: pk sk fk idx uq part rk */
  /* ------------------------------------------------------------------ */
  const T = (k, name, cols, o) => Object.assign({ k, name, cols }, o || {});
  const SK = { sql: ['#38bdf8', 'SQL'], wide: ['#f97316', 'Wide-column'], obj: ['#fb923c', 'Blob / object store'], kv: ['#f43f5e', 'In-memory KV'], authz: ['#a78bfa', 'Authz'], log: ['#eab308', 'Log'], search: ['#10b981', 'Search'], span: ['#818cf8', 'Spanner'] };
  const USERS0 = ['id BIGSERIAL pk', 'email TEXT uq', 'quota_bytes BIGINT', 'used_bytes BIGINT'];
  const FILES0 = ['id BIGSERIAL pk', 'owner_id BIGINT fk idx', 'parent_id BIGINT fk idx', 'name TEXT idx', 'is_folder BOOLEAN', 'size_bytes BIGINT', 'mime TEXT', 'disk_path TEXT', 'created_at TIMESTAMPTZ', 'updated_at TIMESTAMPTZ'];
  const FILES1 = ['id UUID pk', 'owner_id BIGINT idx', 'parent_id UUID idx', 'name TEXT idx', 'is_folder BOOLEAN', 'head_version INT', 'size_bytes BIGINT', 'mime TEXT', 'trashed_at TIMESTAMPTZ', 'created_at TIMESTAMPTZ', 'updated_at TIMESTAMPTZ'];
  const VERS1 = ['file_id UUID pk fk', 'version INT pk', 'size_bytes BIGINT', 'sha256 BYTEA', 'object_key TEXT', 'created_by BIGINT', 'created_at TIMESTAMPTZ'];
  const SESS = ['id UUID pk', 'file_id UUID', 'owner_id BIGINT', 'total_bytes BIGINT', 'chunk_size INT', 'received_bitmap BYTEA', 'state TEXT', 'expires_at TIMESTAMPTZ'];
  const ACL1 = ['file_id UUID pk fk', 'principal_type TEXT pk', 'principal_id TEXT pk', 'role TEXT'];
  const CHG = ['owner_id BIGINT pk sk', 'change_id BIGINT pk', 'file_id UUID', 'kind TEXT', 'created_at TIMESTAMPTZ'];
  const OUTBOX = ['id BIGSERIAL pk', 'aggregate_id UUID', 'type TEXT', 'payload JSONB', 'created_at TIMESTAMPTZ'];
  const TOPIC = (k, key) => T(k, k, [`key ${key} pk`, 'value PROTO'], { kind: 'topic' });
  const KAFKA = (rate, size) => ({ id: 'kafka', name: 'Kafka', kind: 'log', sub: 'change stream (outbox relay)', tables: [
    T('file-changes', 'file-changes', ['key file_id pk', 'value PROTO'], { kind: 'topic', key: 'key file_id · per-key order', rows: rate, per: '/day', size }),
    TOPIC('scan-requests', 'file_id'), TOPIC('preview-requests', 'file_id'), TOPIC('index-requests', 'file_id'), TOPIC('notifications', 'principal_id')] });
  const UPL = T('upl', 'upl:{upload_id}', ['key SET pk', 'received chunk idx MEMBER', 'TTL 24h'], { kind: 'kv', key: 'SADD per chunk · SCARD = progress', rows: 3e4, size: '~30 MB' });
  const METAC = T('metac', 'meta:{file_id}', ['key HASH pk', 'name,size,head_version,acl_hash FIELD', 'TTL 5m'], { kind: 'kv', key: 'hot metadata, invalidate on change', rows: 5e6, size: '~2 GB' });
  const RL = T('rl', 'rl:{user}', ['key STRING pk', 'count INT', 'TTL 1s'], { kind: 'kv', key: 'sliding-window rate limit', rows: 2e5, size: '~20 MB' });

  const DB = {};
  DB.s0 = {
    glance: '2 stores · 3 tables/dirs · ~15 GB on one disk',
    stores: [
      { id: 'pg', name: 'Postgres (same VM)', kind: 'sql', sub: 'one database, no replicas · nightly pg_dump', tables: [
        T('users', 'users', USERS0, { key: 'PK id · UNIQUE email', rows: 100, size: '~20 KB' }),
        T('files', 'files', FILES0, { key: 'PK id · INDEX (owner_id, parent_id, name)', rows: 1e4, size: '~5 MB', note: 'folders are rows with is_folder; disk_path points at the VM disk' }),
      ] },
      { id: 'disk', name: 'Local disk /data/uploads', kind: 'obj', sub: 'ext4 · no redundancy', tables: [
        T('disk', '/data/uploads/ab/cd/<uuid>', ['path PATH pk', 'bytes BLOB'], { kind: 'obj', key: 'uuid sharded into 2-level dirs', rows: 1e4, size: '~15 GB' }),
      ] },
    ],
    queries: [
      { t: 'Upload (whole file) — insert after the bytes are on disk', sql: "INSERT INTO files (owner_id, parent_id, name, size_bytes, mime, disk_path)\nVALUES ($1,$2,$3,$4,$5,'/data/uploads/ab/cd/'||$uuid);", touches: 'files,disk' },
      { t: 'List a folder', sql: 'SELECT id, name, is_folder, size_bytes FROM files\nWHERE owner_id=$1 AND parent_id=$2 ORDER BY name;   -- index files_parent', touches: 'files' },
      { t: 'Download', sql: 'SELECT disk_path, size_bytes, mime FROM files WHERE id=$1 AND owner_id=$2;\n-- then read disk_path from the local disk', touches: 'files,disk' },
    ],
    pain: 'The disk is the only copy: one failure = permanent loss, and a full disk stops uploads. A 2 GB upload that drops at 1.7 GB restarts from zero. No version history, no sync.',
  };
  DB.s1 = {
    glance: '2 stores · 7 tables · 1.5 TB in the object store',
    stores: [
      { id: 'pg', name: 'Postgres primary', kind: 'sql', sub: 'one primary · WAL archive · PITR', tables: [
        T('users', 'users', USERS0, { key: 'PK id', rows: 1e4, size: '~2 MB' }),
        T('files', 'files', FILES1, { key: 'PK id · UNIQUE (owner_id, parent_id, name) WHERE trashed_at IS NULL', rows: 1e6, size: '~400 MB', note: 'disk_path gone; head_version points at file_versions; UUID ids' }),
        T('file_versions', 'file_versions', VERS1, { key: 'PK (file_id, version)', rows: 1.2e6, size: '~300 MB', note: 'object_key = s3://drive-blobs/{file_id}/{version} (whole object)' }),
        T('upload_sessions', 'upload_sessions', SESS, { key: 'PK id', rows: 5e4, size: '~20 MB', note: 'multipart upload id lives in the object store; this row tracks progress' }),
        T('file_acl', 'file_acl', ACL1, { key: 'PK (file_id, principal_type, principal_id)', rows: 2e5, size: '~30 MB' }),
        T('changes', 'changes', CHG.map((x) => x.replace(' sk', '')), { key: 'PK (owner_id, change_id) — the sync cursor', rows: 3e6, size: '~300 MB', note: 'per-owner monotonically increasing change_id' }),
      ] },
      { id: 'blob', name: 'Object store (S3/GCS)', kind: 'obj', sub: 'whole objects · 11 nines', tables: [
        T('objs', 's3://drive-blobs/{file_id}/{version}', ['object_key PATH pk', 'bytes BLOB'], { kind: 'obj', from: 'disk', key: 'one object per version; multipart parts = 4 MiB chunks', rows: 1.2e6, size: '~1.5 TB' }),
      ] },
    ],
    queries: [
      { t: 'Commit an upload (one txn = the commit point)', sql: "BEGIN;\nINSERT INTO file_versions (file_id, version, size_bytes, sha256, object_key, created_by)\n  VALUES ($f, $v, $size, $sha, 's3://drive-blobs/'||$f||'/'||$v, $u);\nUPDATE files SET head_version=$v, size_bytes=$size, updated_at=now() WHERE id=$f;\nINSERT INTO changes (owner_id, file_id, kind) VALUES ($o, $f, 'update');\nUPDATE users SET used_bytes = used_bytes + $size WHERE id=$o;\nUPDATE upload_sessions SET state='committed' WHERE id=$upload_id;\nCOMMIT;", touches: 'file_versions,files,changes,users,upload_sessions' },
      { t: 'Sync: changes since my cursor', sql: 'SELECT change_id, file_id, kind FROM changes\nWHERE owner_id=$1 AND change_id > $cursor ORDER BY change_id LIMIT 500;', touches: 'changes' },
      { t: 'Resume: which chunks do you have?', sql: 'SELECT received_bitmap, total_bytes, chunk_size, state\nFROM upload_sessions WHERE id=$1;   -- + ListParts on the object store', touches: 'upload_sessions' },
    ],
    pain: 'Listings and /changes polling concentrate on one Postgres. Duplicate uploads store the same bytes again; whole-object versions copy 100 % of a 2 GB file for a 1 KB edit.',
  };
  const S2SQL = [
    T('users', 'users', USERS0, { key: 'PK id', rows: 1e6, size: '~150 MB' }),
    T('files', 'files', FILES1.concat(['thumb_state TEXT', 'scan_state TEXT']), { key: 'PK id · INDEX (owner_id, parent_id, name)', rows: 1e8, size: '~40 GB', note: 'async workers set thumb_state / scan_state' }),
    T('file_versions', 'file_versions', VERS1, { key: 'PK (file_id, version)', rows: 1.2e8, size: '~30 GB' }),
    T('upload_sessions', 'upload_sessions', SESS, { key: 'PK id', rows: 1e6, size: '~400 MB' }),
    T('file_acl', 'file_acl', ACL1, { key: 'PK (file_id, principal_type, principal_id)', rows: 2e7, size: '~3 GB' }),
    T('changes', 'changes', CHG.map((x) => x.replace(' sk', '')), { key: 'PK (owner_id, change_id)', rows: 1e9, size: '~100 GB', note: 'retention 30 days → older rows compacted' }),
    T('previews', 'previews', ['file_id UUID pk fk', 'version INT pk', 'kind TEXT pk', 'object_key TEXT', 'state TEXT'], { key: 'PK (file_id, version, kind)', rows: 2e8, size: '~30 GB + thumbs in the object store' }),
    T('activity', 'activity', ['owner_id BIGINT pk', 'ts TIMESTAMPTZ pk', 'actor_id BIGINT', 'file_id UUID', 'kind TEXT'], { key: 'PK (owner_id, ts DESC)', rows: 1e9, size: '~80 GB' }),
    T('outbox', 'outbox', OUTBOX, { key: 'PK id · written in the commit txn', rows: 1e6, size: '~1 GB (drained)' }),
  ];
  DB.s2 = {
    glance: '4 stores · 14 tables/keys/topics · listings on replicas',
    stores: [
      { id: 'pg', name: 'Postgres primary + 2 read replicas', kind: 'sql', sub: 'writes → primary · listings → replicas (lag budget 2 s)', tables: S2SQL },
      { id: 'redis', name: 'Redis', kind: 'kv', sub: 'upload sessions · hot metadata · rate limits (rebuildable)', tables: [UPL, METAC, RL] },
      { id: 'blob', name: 'Object store', kind: 'obj', sub: 'whole objects + thumbnails', tables: [T('objs', 's3://drive-blobs/{file_id}/{version}', ['object_key PATH pk', 'bytes BLOB'], { kind: 'obj', key: 'one object per version', rows: 1.2e8, size: '~150 TB' })] },
      KAFKA(3e6, '+4 GB/day'),
    ],
    queries: [
      { t: 'Listing (read replica, read-your-writes token)', sql: 'SELECT id, name, is_folder, size_bytes, updated_at FROM files\nWHERE owner_id=$1 AND parent_id=$2 AND trashed_at IS NULL\nORDER BY name LIMIT 100;   -- replica ≥ min_change_id', touches: 'files' },
      { t: 'Chunk bitmap for a resumable upload (Redis)', sql: 'SADD upl:{u1} 17         -- chunk 17 received\nSCARD upl:{u1}           -- progress\nEXPIRE upl:{u1} 86400', touches: 'upl' },
      { t: 'Commit + outbox (still one txn)', sql: "BEGIN; INSERT file_versions …; UPDATE files SET head_version …;\nINSERT INTO changes …; INSERT INTO outbox (aggregate_id,type,payload) VALUES ($f,'file.committed',$json); COMMIT;\n-- relay publishes outbox → Kafka file-changes", touches: 'file_versions,files,changes,outbox' },
    ],
    pain: 'One Postgres primary: 100 M-row files table, folder-tree queries, 1 B-row changes. And the same bytes are uploaded and stored again and again — no dedup.',
  };
  const MAN = ['manifest_id BIGINT pk', 'file_id UUID', 'version INT', 'chunk_count INT', 'bytes BIGINT'];
  const MANC = ['manifest_id BIGINT pk sk', 'idx INT pk', 'chunk_id BYTEA'];
  const VERS3 = VERS1.filter((x) => !x.startsWith('sha256') && !x.startsWith('object_key')).concat(['manifest_id BIGINT fk']);
  const CIDX3 = ['chunk_id BYTEA rk', 'refcount INT', 'bytes INT', 'storage_class TEXT', 'location SET<node>', 'created_at TIMESTAMP', 'last_seen TIMESTAMP'];
  const TUP = ['namespace TEXT pk', 'object_id TEXT pk', 'relation TEXT pk', 'subject TEXT pk'];
  const ES = ['file_id KEYWORD', 'name TEXT', 'content_text TEXT', 'mime KEYWORD', 'acl_principals KEYWORD[]', 'owner KEYWORD', 'modified_at DATE'];
  const sqlShard = (n, sz) => [
    T('files', 'files', FILES1, { key: 'PK id · SHARD KEY owner_id', rows: n, size: sz.files, note: 'folder tree within the owner shard' }),
    T('file_versions', 'file_versions', VERS3, { from: 'file_versions', key: 'PK (file_id, version) · shard owner_id', rows: n * 1.15, size: sz.vers, chg: 'sha256/object_key → manifest_id' }),
    T('manifests', 'manifests', MAN, { key: 'PK manifest_id · shard owner_id', rows: n * 1.15, size: sz.man, note: 'manifest = ordered list of chunk ids = file content' }),
    T('manifest_chunks', 'manifest_chunks', MANC, { key: 'PK (manifest_id, idx) — range scan = file body', rows: n * 1.4, size: sz.mc }),
    T('upload_sessions', 'upload_sessions', SESS, { key: 'PK id · shard owner_id', rows: n / 100, size: sz.us }),
    T('changes', 'changes', CHG, { key: 'PK (owner_id, change_id) · shard owner_id', rows: n * 8, size: sz.chg }),
    T('file_dir', 'file_dir', ['file_id UUID pk', 'owner_id BIGINT', 'shard INT'], { key: 'PK file_id → shard (directory service)', rows: n, size: sz.dir, note: 'shared-item lookups: which shard owns this file?' }),
    T('outbox', 'outbox', OUTBOX, { key: 'PK id · written in the commit txn', rows: 2e6, size: '~2 GB (drained)' }),
  ];
  DB.s3 = {
    glance: '8 stores · 22 tables/indexes/topics · 4 PB unique chunks (3× ⇒ ~12 PB raw)',
    stores: [
      { id: 'sql', name: 'Sharded SQL ×64 (Vitess/Citus)', kind: 'sql', sub: 'shard key owner_id · ~78 M files / shard', tables: [T('users', 'users', USERS0, { key: 'PK id · own unsharded keyspace', rows: 2e7, size: '~3 GB' })].concat(sqlShard(5e9, { files: '~1.5 TB', vers: '~0.6 TB', man: '~0.45 TB', mc: '~0.5 TB', us: '~15 GB', chg: '~4 TB (30 d)', dir: '~0.3 TB' })) },
      { id: 'shr', name: 'shares_by_principal keyspace', kind: 'sql', sub: 'sharded by principal_id · fed async', tables: [T('shares_by_principal', 'shares_by_principal', ['principal_id TEXT pk sk', 'file_id UUID pk', 'role TEXT', 'shared_at TIMESTAMPTZ'], { key: 'PK (principal_id, file_id) · SHARD KEY principal_id', rows: 1e8, size: '~12 GB', note: '"Shared with me" = one shard' })] },
      { id: 'cidx', name: 'Chunk index (Bigtable / Cassandra)', kind: 'wide', sub: 'row key = chunk_id (sha256)', tables: [T('chunk_index', 'chunk_index', CIDX3, { key: 'ROW KEY {chunk_id} → refcount, bytes, storage_class, location', rows: 4.5e9, size: '~450 GB', note: 'dedup check = MultiGet; GC reads refcount' })] },
      { id: 'blob', name: 'Chunk store (content-addressed)', kind: 'obj', sub: 'gs://chunks/ab/cdef… · 3× replicated across zones', tables: [T('chunk_blobs', 'chunks/ab/cdef…', ['object_key PATH pk', 'bytes ≈4 MiB BLOB'], { kind: 'obj', from: 'objs', key: 'key = sha256(content) · immutable · dedup across users & versions', rows: 4.5e9, size: '~4 PB (≈ 12 PB raw 3×)' })] },
      { id: 'zan', name: 'Zanzibar-style authz', kind: 'authz', sub: 'relation tuples + check cache · zookies', tables: [T('tuples', 'relation_tuples', TUP, { from: 'file_acl', key: "('file','f1','viewer','user:42') · ('file','f1','parent','folder:f0')", rows: 3e10, size: '~3 TB', note: 'replaces file_acl; inheritance via parent tuples' })] },
      KAFKA(1.5e8, '+60 GB/day'),
      { id: 'es', name: 'Elasticsearch', kind: 'search', sub: 'async · ~30 s behind', tables: [T('es_files', 'index files', ES, { kind: 'idx', key: '_id = file_id', rows: 5e9, size: '~10 TB' })] },
      { id: 'redis', name: 'Redis', kind: 'kv', sub: 'upload sessions · hot metadata · rate limits', tables: [UPL, METAC, RL].map((t) => Object.assign({}, t, { rows: t.rows * 10 })) },
    ],
    queries: [
      { t: 'Dedup check (one batched call per file)', sql: "MultiGet chunk_index ['h1','h2','h3']\n→ h2: refcount 41, location {z1:n4, z2:n9, z3:n2}   -- present\n→ h1, h3: not found  ⇒ upload only these", touches: 'chunk_index' },
      { t: 'Commit (single owner shard)', sql: "BEGIN;\nINSERT INTO manifests (manifest_id, file_id, version, chunk_count, bytes) VALUES ($m,$f,$v,3,12582912);\nINSERT INTO manifest_chunks (manifest_id, idx, chunk_id) VALUES ($m,0,h1),($m,1,h2),($m,2,h3);\nINSERT INTO file_versions (file_id, version, size_bytes, manifest_id, created_by) VALUES (…);\nUPDATE files SET head_version=$v …; INSERT INTO changes …; INSERT INTO outbox …;\nCOMMIT;\n-- then refcount += 1 per chunk (idempotent by manifest_id)", touches: 'manifests,manifest_chunks,file_versions,files,changes,outbox' },
      { t: 'Read a file body', sql: 'SELECT chunk_id FROM manifest_chunks WHERE manifest_id=$m ORDER BY idx;   -- one shard\nGET gs://chunks/{hex(chunk_id)}   -- parallel, Range-aware', touches: 'manifest_chunks,chunk_blobs' },
      { t: 'Shared with me (one shard)', sql: 'SELECT file_id, role FROM shares_by_principal WHERE principal_id=$me\nORDER BY shared_at DESC LIMIT 50;', touches: 'shares_by_principal' },
    ],
    pain: '3× replication for 4 PB = 12 PB raw is the bill. A huge shared drive is one hot shard. Refcounts can drift, so GC is the riskiest job in the system.',
  };
  const CIDX4 = CIDX3.concat(['ec_scheme TEXT', 'stripe_id BIGINT idx', 'shard_locations LIST<node>']);
  const s4t = (k, o) => Object.assign({}, DB.s3.stores.map((s) => s.tables).reduce((a, b) => a.concat(b)).find((t) => t.k === k), o || {});
  const sqlS4 = [T('users', 'users', USERS0, { key: 'PK id · own keyspace', rows: 2e8, size: '~30 GB' })].concat(sqlShard(8e10, { files: '~24 TB', vers: '~10 TB', man: '~7 TB', mc: '~8 TB', us: '~200 GB', chg: '~60 TB (30 d)', dir: '~5 TB' }));
  DB.s4 = {
    glance: '10 stores · 29 tables/indexes/topics · 64 PB unique ⇒ ~100 PB raw (vs 192 PB at 3×)',
    stores: [
      { id: 'sql', name: 'Sharded SQL ×N (Vitess/Citus)', kind: 'sql', sub: 'shard key owner_id · resharded online', tables: sqlS4.concat([T('quotas', 'quotas', ['principal TEXT pk', 'used BIGINT', 'limit BIGINT'], { key: 'PK principal · updated in the commit txn', rows: 2.5e8, size: '~30 GB', note: 'users + shared drives + orgs' })]) },
      Object.assign({}, DB.s3.stores[1], { tables: [s4t('shares_by_principal', { rows: 2e9, size: '~250 GB' })] }),
      { id: 'cidx', name: 'Chunk index (Bigtable / Cassandra)', kind: 'wide', sub: 'row key = chunk_id', tables: [
        T('chunk_index', 'chunk_index', CIDX4, { key: 'ROW KEY {chunk_id} · gains tier + stripe', rows: 6e10, size: '~6 TB', note: 'storage_class hot|warm|cold, ec_scheme 3x|rs10_4' }),
        T('stripes', 'stripes', ['stripe_id BIGINT rk', 'scheme TEXT', 'shards LIST<node>[14]', 'state TEXT'], { key: 'ROW KEY stripe_id', rows: 3e9, size: '~1.2 TB', note: 'HEALTHY | DEGRADED | REPAIRING' }),
        T('gc_candidates', 'gc_candidates', ['chunk_id BYTEA rk', 'first_zero_ref_at TIMESTAMP'], { key: 'ROW KEY chunk_id · grace 7 days', rows: 2e9, size: '~120 GB' }),
      ] },
      { id: 'blob', name: 'Blob store tiers', kind: 'obj', sub: 'hot 3× SSD · warm RS(10,4) HDD · cold RS(14,4)/archive', tables: [
        T('tier_hot', 'hot: replicated 3×', ['chunk_id PATH pk', 'bytes ≈4 MiB BLOB'], { kind: 'obj', from: 'chunk_blobs', key: 'SSD · < 30 days / read often · 3× across zones', rows: 6e9, size: '~6.4 PB unique (×3 = ~19 PB)' }),
        T('tier_warm', 'warm: RS(10,4)', ['stripe_id/shard# PATH pk', 'shard bytes'], { kind: 'obj', key: 'HDD · 14 shards over ≥ 4 zones · 1.4×', rows: 6e10, size: '~15 PB (×1.4 = ~21 PB)' }),
        T('tier_cold', 'cold: RS(14,4)', ['stripe_id/shard# PATH pk', 'shard bytes'], { kind: 'obj', key: 'archive · 1.29× · restore ~1.5 s', rows: 2e11, size: '~43 PB (×1.29 = ~56 PB)' }),
      ] },
      Object.assign({}, DB.s3.stores[4], { tables: [s4t('tuples', { rows: 5e11, size: '~50 TB' })] }),
      { id: 'pres', name: 'Presence store (sync fleet)', kind: 'kv', sub: 'device → gateway · rebuildable', tables: [T('sync_sessions', 'sync_sessions', ['device_id KEY pk', 'gateway TEXT', 'last_cursor BIGINT', 'TTL 90s'], { kind: 'kv', key: 'refreshed on heartbeat; routing for cursor hints', rows: 1e8, size: '~20 GB' })] },
      KAFKA(1.5e9, '+0.6 TB/day'),
      { id: 'es', name: 'Elasticsearch', kind: 'search', sub: 'async · ACL-aware', tables: [s4t('es_files', { rows: 8e10, size: '~160 TB' })] },
      { id: 'redis', name: 'Redis & caches', kind: 'kv', sub: 'all rebuildable', tables: [UPL, METAC, RL].map((t) => Object.assign({}, t, { rows: t.rows * 100 })) },
    ],
    queries: [
      { t: 'Tiering job (warm → EC)', sql: "SELECT chunk_id FROM chunk_index WHERE storage_class='hot' AND last_seen < now()-'30d'  -- scan/stream\nencode RS(10,4) → 14 shards → write stripe 77\nUPDATE chunk_index SET storage_class='warm', ec_scheme='rs10_4', stripe_id=77 WHERE chunk_id=$c;\nthen delete the 3 hot copies", touches: 'chunk_index,stripes,tier_hot,tier_warm' },
      { t: 'Degraded read / repair priority', sql: "SELECT stripe_id, shards FROM stripes WHERE state='DEGRADED'\nORDER BY (14 - healthy_shards) DESC;   -- repair the most at-risk first\nUPDATE stripes SET shards[6]='n99', state='HEALTHY' WHERE stripe_id=77;", touches: 'stripes,tier_warm' },
      { t: 'GC: mark and sweep with grace', sql: "-- candidates: refcount hit 0 more than 7 days ago\nSELECT chunk_id FROM gc_candidates WHERE first_zero_ref_at < now()-'7d';\n-- re-verify against manifest_chunks (snapshot) and last_seen, then delete blob + index row", touches: 'gc_candidates,chunk_index,manifest_chunks' },
      { t: 'Quota in the commit txn', sql: 'UPDATE quotas SET used = used + $bytes WHERE principal=$o AND used + $bytes <= limit;   -- 0 rows ⇒ 413 quota exceeded', touches: 'quotas' },
    ],
    pain: 'The storage cost problem is solved (~100 PB raw); now the region is the blast radius and cross-continent users pay 150 ms. A bad GC or tiering bug can destroy data at PB scale.',
  };
  DB.hld = DB.s4;
  const IL = 'INTERLEAVE IN PARENT files';
  const sp = (t, o) => Object.assign({}, t, o);
  DB.s5 = {
    glance: '7 stores · Spanner global + per-region chunk index & blobs · 1 EB+ logical',
    stores: [
      { id: 'span', name: 'Spanner (global, external consistency)', kind: 'span', sub: 'metadata · ACL tuples · placement · shares', tables: [
        sp(DB.s4.stores[0].tables[0], { rows: 1e9, size: '~150 GB', key: 'PK id' }),
        T('files', 'files', FILES1.concat(['home_region STRING', 'cell_id STRING']), { key: 'PK (owner_id, id) · home_region constrained by org policy', rows: 5e11, size: '~150 TB', note: 'EU orgs: home_region ∈ EU' }),
        sp(DB.s4.stores[0].tables[2], { rows: 6e11, size: '~60 TB', key: 'PK (owner_id, file_id, version) · ' + IL, chg: IL }),
        sp(DB.s4.stores[0].tables[3], { rows: 6e11, size: '~45 TB', key: 'PK (owner_id, file_id, manifest_id) · ' + IL, chg: IL }),
        sp(DB.s4.stores[0].tables[4], { rows: 7e11, size: '~50 TB', key: 'PK (…, manifest_id, idx) · INTERLEAVE IN PARENT manifests', chg: 'INTERLEAVE IN PARENT manifests' }),
        sp(DB.s4.stores[0].tables[6], { rows: 4e12, size: '~400 TB', key: 'PK (owner_id, change_id) · INTERLEAVE IN PARENT users', chg: 'INTERLEAVE IN PARENT users' }),
        T('placement', 'placement', ['owner_id BIGINT pk', 'home_region STRING', 'cell_id STRING', 'epoch INT64', 'replica_region STRING'], { from: 'file_dir', key: 'PK owner_id · failover = txn that bumps epoch', rows: 1.3e9, size: '~120 GB', note: 'replaces file_dir: one global namespace' }),
        sp(DB.s4.stores[0].tables[9], { rows: 1e9, size: '~60 GB', key: 'PK principal' }),
        sp(DB.s4.stores[4].tables[0], { rows: 5e12, size: '~500 TB', key: 'Zanzibar runs on Spanner · zookie = commit timestamp' }),
        sp(DB.s3.stores[1].tables[0], { rows: 2e10, size: '~2.5 TB' }),
      ] },
      { id: 'cidx', name: 'Chunk index (per region)', kind: 'wide', sub: 'Bigtable · row key = chunk_id', tables: [
        T('chunk_index', 'chunk_index', CIDX4.concat(['replica_region TEXT']), { key: 'ROW KEY {chunk_id} · replica_region = geo-replica pointer', rows: 4e11, size: '~40 TB', chg: 'replica_region' }),
        T('stripes', 'stripes', ['stripe_id BIGINT rk', 'scheme TEXT', 'zones LIST', 'shards LIST<node>[14]', 'state TEXT'], { key: 'ROW KEY stripe_id · shards over ≥ 4 zones', rows: 2e10, size: '~10 TB' }),
        sp(DB.s4.stores[2].tables[2], { rows: 1e10, size: '~0.6 TB' }),
      ] },
      { id: 'blob', name: 'Regional blob store (EC across zones)', kind: 'obj', sub: 'home copy in-region + geo-replica in the paired region', tables: [
        sp(DB.s4.stores[3].tables[0], { rows: 5e10, size: '~100 PB hot (×3)' }),
        sp(DB.s4.stores[3].tables[1], { rows: 5e11, size: '~120 PB warm (RS(10,4))' }),
        sp(DB.s4.stores[3].tables[2], { rows: 2e12, size: '~700 PB cold (RS(14,4))', chg: 'geo-replica of every stripe' }),
      ] },
      Object.assign(KAFKA(1e10, '+4 TB/day'), { name: 'Kafka (per region)', sub: 'change streams · residency-aware' }),
      { id: 'es', name: 'Search (per region)', kind: 'search', sub: 'index stays in the data\'s region', tables: [sp(DB.s4.stores[7].tables[0], { rows: 5e11, size: '~1 PB' })] },
      { id: 'pres', name: 'Presence & caches (per cell)', kind: 'kv', sub: 'rebuildable', tables: [sp(DB.s4.stores[5].tables[0], { rows: 2.5e8, size: '~50 GB' }), UPL, METAC] },
    ],
    queries: [
      { t: 'Where does this user live?', sql: 'SELECT home_region, cell_id, epoch, replica_region FROM placement WHERE owner_id=@o;\n-- stale read (≤ 10 s) from the nearest replica is fine for routing', touches: 'placement' },
      { t: 'Region failover for one owner (one Spanner txn)', sql: "UPDATE placement SET home_region='us-central', cell_id='us-c1', epoch=epoch+1 WHERE owner_id=@o;\nUPDATE files SET home_region='us-central' WHERE owner_id=@o;   -- or by Spanner placement policy", touches: 'placement,files' },
      { t: 'Open a file with interleaved children (one split)', sql: 'SELECT f.name, v.version, m.manifest_id, mc.chunk_id FROM files f\n  JOIN file_versions v ON …  JOIN manifests m ON …  JOIN manifest_chunks mc ON …\nWHERE f.owner_id=@o AND f.id=@f ORDER BY mc.idx;', touches: 'files,file_versions,manifests,manifest_chunks' },
    ],
    pain: 'RPO ≈ replication lag for blobs after a region loss; placement and residency rules are the riskiest code; moving a hot shared drive between regions must be an epoch-fenced handoff.',
  };
  const DBV = {
    dup: { base: 's4', only: ['users', 'quotas', 'upl', 'upload_sessions', 'chunk_index', 'tier_hot', 'manifests', 'manifest_chunks', 'file_versions', 'files', 'changes', 'outbox', 'gc_candidates'], queries: [
      { t: '① dedup: which chunks are missing?', sql: "MultiGet chunk_index ['h1','h2','h3']   -- missing = [h1, h3]", touches: 'chunk_index' },
      { t: '② commit = the commit point (one shard txn)', sql: "BEGIN;\nINSERT INTO manifests …; INSERT INTO manifest_chunks (3 rows) …;\nINSERT INTO file_versions …; UPDATE files SET head_version=$v …;\nINSERT INTO changes …; INSERT INTO outbox …; UPDATE quotas …;\nCOMMIT;", touches: 'manifests,manifest_chunks,file_versions,files,changes,outbox,quotas' },
      { t: '③ refcount after commit (idempotent)', sql: "Increment chunk_index[h1].refcount  IF manifest 981 not yet counted\n-- crash here ⇒ refcount low ⇒ GC re-verifies from manifests before deleting", touches: 'chunk_index' }] },
    ddown: { base: 's4', only: ['tuples', 'metac', 'files', 'file_versions', 'manifest_chunks', 'chunk_index', 'stripes', 'tier_hot', 'tier_warm', 'tier_cold'] },
    dsync: { base: 's4', only: ['changes', 'file_versions', 'files', 'outbox', 'file-changes', 'notifications', 'sync_sessions', 'shares_by_principal'], queries: [
      { t: 'Pull changes since cursor', sql: 'SELECT change_id, file_id, kind FROM changes\nWHERE owner_id=$o AND change_id > $cursor ORDER BY change_id LIMIT 500;', touches: 'changes' },
      { t: 'Presence heartbeat (ephemeral)', sql: 'HSET sync:d7 gateway gw-114 last_cursor 90112\nEXPIRE sync:d7 90', touches: 'sync_sessions' },
      { t: 'Sharee fan-out targets', sql: "SELECT principal_id FROM shares_by_principal WHERE file_id=$f   -- reverse index, or Zanzibar Expand\n→ one hint per sharee device via sync_sessions", touches: 'shares_by_principal,sync_sessions' }] },
    dec: { base: 's4', only: ['chunk_index', 'stripes', 'tier_hot', 'tier_warm', 'tier_cold', 'gc_candidates'] },
    dregion: { base: 's5', only: ['files', 'placement', 'file_versions', 'chunk_index', 'stripes', 'tier_hot', 'tier_warm', 'tier_cold'] },
  };

  /* ------------------------------------------------------------------ */
  /* SVG engine                */
  /* ------------------------------------------------------------------ */
  const KC = { client: '#cbd5e1', edge: '#a78bfa', proxy: '#a78bfa', svc: '#60a5fa', data: '#f97316', store: '#fb923c', cache: '#f43f5e', queue: '#eab308', stream: '#22d3ee', analytics: '#10b981', ext: '#94a3b8', cell: '#60a5fa' };
  const KLBL = { client: 'Client', edge: 'Edge / LB / gateway', proxy: 'Proxy / pooler', svc: 'Service / server', data: 'Database (source of truth)', store: 'Object storage', cache: 'In-memory store / cache', queue: 'Log / queue', stream: 'Realtime / sockets', analytics: 'Analytics', ext: 'External vendor', cell: 'Cell (= an S4 stack)' };
  const EC = { sync: '#94a3b8', async: '#eab308', stream: '#22d3ee', repl: '#f97316' };
  const EDASH = { sync: '', async: '7 5', stream: '', repl: '2 4' };
  const EW = { sync: 1.6, async: 1.6, stream: 2.6, repl: 1.8 };
  const ELBL = { sync: 'sync request (RPC / HTTP / SQL)', async: 'async (via log / queue)', stream: 'stream / long-lived socket', repl: 'replication' };
  const xe = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const f1 = (v) => Math.round(v * 10) / 10;
  let UID = 0;

  function nmap(d) { if (!d._nm) { d._nm = {}; d.nodes.forEach((n) => { d._nm[n.id] = n; }); } return d._nm; }
  function hit(n, tx, ty) {
    const dx = tx - n.x, dy = ty - n.y;
    if (!dx && !dy) return [n.x, n.y];
    const hw = n.w / 2 + 4, hh = n.h / 2 + 4;
    const s = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
    return [n.x + dx * s, n.y + dy * s];
  }
  function geom(a, b, bend) {
    if (bend) {
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1;
      const cx = mx + (-dy / L) * bend, cy = my + (dx / L) * bend;
      const p = hit(a, cx, cy), q = hit(b, cx, cy);
      const pt = (t) => { const u = 1 - t; return [u * u * p[0] + 2 * u * t * cx + t * t * q[0], u * u * p[1] + 2 * u * t * cy + t * t * q[1]]; };
      return { p, q, pt, d: `M${f1(p[0])},${f1(p[1])} Q${f1(cx)},${f1(cy)} ${f1(q[0])},${f1(q[1])}` };
    }
    const p = hit(a, b.x, b.y), q = hit(b, a.x, a.y);
    const pt = (t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
    return { p, q, pt, d: `M${f1(p[0])},${f1(p[1])} L${f1(q[0])},${f1(q[1])}` };
  }
  function geo(d) {
    if (!d._geo) { const m = nmap(d); d._geo = d.edges.map((e) => (m[e.f] && m[e.t] ? geom(m[e.f], m[e.t], e.bend) : null)); }
    return d._geo;
  }
  // Find the edge a flow step travels on (either direction). Returns {i, rev} or null.
  function findEdge(d, f, t) {
    for (let i = 0; i < d.edges.length; i++) { const e = d.edges[i]; if (e.f === f && e.t === t) return { i, rev: false }; }
    for (let i = 0; i < d.edges.length; i++) { const e = d.edges[i]; if (e.f === t && e.t === f) return { i, rev: true }; }
    return null;
  }
  function stepPath(d, f, t) {
    const fe = findEdge(d, f, t);
    if (fe) { const g = geo(d)[fe.i]; return { i: fe.i, pt: fe.rev ? (x) => g.pt(1 - x) : g.pt }; }
    const m = nmap(d); if (!m[f] || !m[t]) return null;
    const g = geom(m[f], m[t], 0); return { i: -1, pt: g.pt, d: g.d };
  }

  // Diff vs previous stage: {nodes:{id:'new'|'chg'}, edges:{idx:true}, added[], removed[], changed[]}
  function diffOf(d) {
    const out = { nodes: {}, edges: {}, added: [], removed: [], changed: [], edgesAdded: 0 };
    const p = d.prev && D[d.prev];
    if (!p || d.zoomOut) return out;
    const pm = nmap(p), m = nmap(d);
    d.nodes.forEach((n) => {
      const o = pm[n.id];
      if (!o) { out.nodes[n.id] = 'new'; out.added.push(n); }
      else if (o.label !== n.label) { out.nodes[n.id] = 'chg'; out.changed.push([o, n]); }
    });
    p.nodes.forEach((o) => { if (!m[o.id]) out.removed.push(o); });
    const pk = {}; p.edges.forEach((e) => { pk[e.f + '>' + e.t] = 1; pk[e.t + '>' + e.f] = 1; });
    d.edges.forEach((e, i) => { if (!pk[e.f + '>' + e.t]) { out.edges[i] = true; out.edgesAdded++; } });
    return out;
  }

  function lblLayout(e, g) {
    const c = g.pt(e.lt || 0.5), Wd = (x) => x.length * 5.7 + 10;
    let lines = [e.label];
    if (!e.bend) {
      const dx = Math.abs(g.q[0] - g.p[0]), dy = Math.abs(g.q[1] - g.p[1]);
      if (dx > dy && Wd(e.label) > Math.hypot(dx, dy) - 6 && e.label.indexOf(' ') > 0) {
        let best = -1;
        for (let i = 0; i < e.label.length; i++) if (e.label[i] === ' ' && (best < 0 || Math.abs(i - e.label.length / 2) < Math.abs(best - e.label.length / 2))) best = i;
        lines = [e.label.slice(0, best), e.label.slice(best + 1)];
      }
    }
    const w = Math.max.apply(null, lines.map(Wd)), h = lines.length * 13 + 3;
    return { c, lines, w, h, r: [c[0] - w / 2, c[1] - h / 2, c[0] + w / 2, c[1] + h / 2] };
  }
  function fitText(text, maxW, base, k) { const need = String(text).length * base * k; return need > maxW ? Math.max(8, f1(base * maxW / need)) : base; }
  function pill(x, y, text, bg, fg, anchor) {
    const w = String(text).length * 6.1 + 14, x0 = anchor === 'end' ? x - w : x;
    return `<rect x="${f1(x0)}" y="${f1(y - 9)}" width="${f1(w)}" height="17" rx="8.5" fill="${bg}"/><text x="${f1(x0 + w / 2)}" y="${f1(y + 3.5)}" text-anchor="middle" font-size="10" font-weight="700" fill="${fg}">${xe(text)}</text>`;
  }

  // Place NEW/CHANGED and 🔥 pills on the node corner/side that collides with the fewest edges, labels, nodes and pills.
  function pillLayout(d, df, labels) {
    const ck = (df.nodes ? Object.keys(df.nodes).join(',') : '') + '|' + labels;
    if (d._pl && d._pl.k === ck) return d._pl.v;
    const G = geo(d), pts = [], lrs = [], out = [];
    d.edges.forEach((e, i) => { const g = G[i]; if (!g) return; for (let t = 0.02; t <= 0.98; t += 0.01) pts.push(g.pt(t)); if (labels && e.label) lrs.push(lblLayout(e, g).r); });
    const nrs = d.nodes.map((n) => [n.x - n.w / 2, n.y - n.h / 2, n.x + n.w / 2, n.y + n.h / 2]);
    const ov = (a, b) => a[0] < b[2] + 1 && b[0] < a[2] + 1 && a[1] < b[3] + 1 && b[1] < a[3] + 1;
    const cost = (r, id) => {
      let c = 0;
      if (r[0] < 2 || r[1] < 2 || r[2] > d.W - 2 || r[3] > d.H - 2) c += 100;
      pts.forEach((p) => { if (p[0] > r[0] - 2 && p[0] < r[2] + 2 && p[1] > r[1] - 2 && p[1] < r[3] + 2) c += 1; });
      lrs.forEach((l) => { if (ov(r, l)) c += 30; });
      d.nodes.forEach((n, j) => { if (n.id !== id && ov(r, nrs[j])) c += 100; });
      out.forEach((q) => { if (ov(r, q.r)) c += 100; });
      return c;
    };
    const place = (n, t, bg, pref) => {
      const w = String(t).length * 6.1 + 14, x0 = n.x - n.w / 2, y0 = n.y - n.h / 2;
      const C = { tl: [x0 - 4, y0 - 11], tr: [x0 + n.w + 4 - w, y0 - 11], bl: [x0 - 4, y0 + n.h - 6], br: [x0 + n.w + 4 - w, y0 + n.h - 6], tc: [n.x - w / 2, y0 - 11], bc: [n.x - w / 2, y0 + n.h - 6] };
      let best = null;
      pref.forEach((k, i) => { const r = [C[k][0], C[k][1], C[k][0] + w, C[k][1] + 17], v = cost(r, n.id) + i * 0.01; if (!best || v < best.v) best = { v, r }; });
      out.push({ id: n.id, t, bg, r: best.r, cost: Math.floor(best.v) });
    };
    d.nodes.forEach((n) => { const st = df.nodes && df.nodes[n.id]; if (st) place(n, st === 'new' ? 'NEW' : 'CHANGED', st === 'new' ? '#16a34a' : '#ca8a04', ['tl', 'bl', 'tr', 'br', 'tc', 'bc']); });
    d.nodes.forEach((n) => { if (d.hot && d.hot[n.id]) place(n, '🔥 ' + d.hot[n.id], '#b91c1c', ['tr', 'br', 'tc', 'bc', 'bl', 'tl']); });
    d._pl = { k: ck, v: out };
    return out;
  }

  /*
   * o: { diff, labels, revealed:Set|null, current:id, sel:id, active:edgeIdx, ghost:{d}, recall:{num:{id:n}, filled:{id:label}, checked, pick}, thumb }
   */
  function renderSVG(d, o) {
    o = o || {};
    const u = 'h' + (++UID), m = nmap(d), G = geo(d), df = o.diff ? diffOf(d) : { nodes: {}, edges: {} };
    const shown = (id) => !o.revealed || o.revealed.has(id);
    let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${d.W} ${d.H}" width="100%" font-family="Inter, system-ui, -apple-system, Segoe UI, sans-serif" class="hsvg">`;
    s += '<defs>';
    Object.keys(EC).concat(['hl']).forEach((k) => {
      s += `<marker id="${u}-${k}" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="${k === 'stream' ? 12 : 10}" markerHeight="${k === 'stream' ? 12 : 10}" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${k === 'hl' ? '#ffffff' : EC[k]}"/></marker>`;
    });
    s += '</defs>';
    s += `<rect width="${d.W}" height="${d.H}" fill="#0b1020"/>`;
    (d.groups || []).forEach((g) => {
      s += `<rect x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" rx="14" fill="${g.color}" fill-opacity=".05" stroke="${g.color}" stroke-opacity=".55" stroke-dasharray="6 5"/>`;
      if (!o.thumb) s += `<text x="${g.x + 12}" y="${g.y + 18}" font-size="12" font-weight="700" fill="${g.color}">${xe(g.label)}</text>`;
    });
    // edges
    d.edges.forEach((e, i) => {
      const g = G[i]; if (!g || !shown(e.f) || !shown(e.t)) return;
      const act = o.active === i, col = act ? '#ffffff' : EC[e.kind], w = act ? 3.4 : EW[e.kind];
      const mk = `url(#${u}-${act ? 'hl' : e.kind})`;
      s += `<g class="he" data-i="${i}">`;
      if (df.edges[i]) s += `<path d="${g.d}" fill="none" stroke="#22c55e" stroke-opacity=".35" stroke-width="9" stroke-linecap="round"/>`;
      s += `<path d="${g.d}" fill="none" stroke="${col}" stroke-width="${w}"${EDASH[e.kind] && !act ? ` stroke-dasharray="${EDASH[e.kind]}"` : ''} marker-end="${mk}"${e.bi ? ` marker-start="${mk}"` : ''}${act ? '' : ' stroke-opacity=".9"'}/>`;
      if (o.labels && e.label && !o.thumb) {
        const L = lblLayout(e, g);
        s += `<rect x="${f1(L.r[0])}" y="${f1(L.r[1])}" width="${f1(L.w)}" height="${L.h}" rx="4" fill="#0b1020" fill-opacity=".92" stroke="${col}" stroke-opacity=".35"/>`;
        L.lines.forEach((ln, j) => { s += `<text x="${f1(L.c[0])}" y="${f1(L.r[1] + 12 + j * 13)}" text-anchor="middle" font-size="10.5" fill="${act ? '#fff' : '#cbd5e1'}">${xe(ln)}</text>`; });
      }
      s += '</g>';
    });
    if (o.ghost) s += `<path d="${o.ghost}" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-dasharray="4 4" marker-end="url(#${u}-hl)"/>`;
    // nodes
    d.nodes.forEach((n) => {
      if (!shown(n.id)) return;
      const col = KC[n.kind] || '#60a5fa', x0 = n.x - n.w / 2, y0 = n.y - n.h / 2;
      const rc = o.recall, num = rc && rc.num[n.id];
      const isCur = o.current === n.id, isSel = o.sel === n.id;
      s += `<g class="hn" data-id="${n.id}" style="cursor:pointer">`;
      if (isCur) s += `<rect x="${x0 - 6}" y="${y0 - 6}" width="${n.w + 12}" height="${n.h + 12}" rx="12" fill="none" stroke="${col}" stroke-opacity=".45" stroke-width="6"/>`;
      if (rc) {
        const fill = rc.filled[n.id];
        let st = '#475569';
        if (rc.checked && fill) st = fill === n.label ? '#22c55e' : '#ef4444';
        else if (rc.checked) st = '#ef4444';
        if (rc.pick === n.id) st = '#ffffff';
        s += `<rect x="${x0}" y="${y0}" width="${n.w}" height="${n.h}" rx="9" fill="#111a2e" stroke="${st}" stroke-width="${rc.pick === n.id ? 3 : 2}" stroke-dasharray="${fill ? '' : '5 4'}"/>`;
        s += `<circle cx="${x0 + 14}" cy="${y0 + 14}" r="10" fill="#22304d"/><text x="${x0 + 14}" y="${y0 + 18}" text-anchor="middle" font-size="11" font-weight="700" fill="#e2e8f0">${num}</text>`;
        if (fill) s += `<text x="${n.x + 8}" y="${n.y + 5}" text-anchor="middle" font-size="${fitText(fill, n.w - 36, 12.5, 0.56)}" font-weight="700" fill="#e2e8f0">${xe(fill)}</text>`;
        if (rc.checked && fill !== n.label) s += `<text x="${n.x}" y="${y0 + n.h + 14}" text-anchor="middle" font-size="10" fill="#22c55e">${xe(n.label)}</text>`;
        s += '</g>';
        return;
      }
      s += `<rect x="${x0}" y="${y0}" width="${n.w}" height="${n.h}" rx="9" fill="${col}" fill-opacity=".13" stroke="${isSel ? '#ffffff' : col}" stroke-width="${isSel ? 2.6 : 1.6}"${n.kind === 'ext' ? ' stroke-dasharray="5 4"' : ''}/>`;
      if (n.kind === 'cell') s += `<rect x="${x0 + 4}" y="${y0 + 4}" width="${n.w - 8}" height="${n.h - 8}" rx="6" fill="none" stroke="${col}" stroke-opacity=".4"/>`;
      if (n.kind === 'data' || n.kind === 'store') s += `<path d="M${x0 + 8},${y0 + 7} q${n.w / 2 - 8},8 ${n.w - 16},0" fill="none" stroke="${col}" stroke-opacity=".5"/>`;
      const ly = n.sub && !o.thumb ? n.y - 3 : n.y + 5;
      s += `<text x="${n.x}" y="${ly}" text-anchor="middle" font-size="${fitText(n.label, n.w - 14, 13, 0.58)}" font-weight="700" fill="#f1f5f9">${xe(n.label)}</text>`;
      if (n.sub && !o.thumb) s += `<text x="${n.x}" y="${n.y + 14}" text-anchor="middle" font-size="${fitText(n.sub, n.w - 12, 10.5, 0.55)}" fill="#94a3b8">${xe(n.sub)}</text>`;
      s += '</g>';
    });
    if (!o.thumb && !o.recall) pillLayout(d, df, !!o.labels).forEach((p) => { if (shown(p.id)) s += pill(p.r[0], p.r[1] + 9, p.t, p.bg, '#fff'); });
    s += `<circle class="hdot" r="7" cx="-20" cy="-20" fill="#ffffff" stroke="#60a5fa" stroke-width="3"/>`;
    s += '</svg>';
    return s;
  }

  function legendHTML() {
    const ks = ['client', 'edge', 'svc', 'data', 'store', 'cache', 'queue', 'stream', 'analytics', 'ext', 'cell'];
    let h = '<div class="hl-legend">';
    ks.forEach((k) => { h += `<span><i style="border-color:${KC[k]};background:${KC[k]}22${k === 'ext' ? ';border-style:dashed' : ''}"></i>${KLBL[k]}</span>`; });
    Object.keys(EC).forEach((k) => {
      h += `<span><svg width="34" height="10"><line x1="1" y1="5" x2="33" y2="5" stroke="${EC[k]}" stroke-width="${EW[k]}"${EDASH[k] ? ` stroke-dasharray="${EDASH[k]}"` : ''}/></svg>${ELBL[k]}</span>`;
    });
    h += '<span><b class="hl-b" style="background:#16a34a">NEW</b> added at this stage</span><span><b class="hl-b" style="background:#ca8a04">CHANGED</b> same box, new role</span><span><b class="hl-b" style="background:#b91c1c">🔥</b> what breaks next</span>';
    return h + '</div>';
  }

  /* ------------------------------------------------------------------ */
  /* Page sections                                                       */
  /* ---------------- 🗄️ DB panel: diff + renderer ---------------- */
  const FLAG = { pk: ['🔑', 'primary key'], rk: ['🔑', 'row key'], sk: ['🧩', 'shard key'], fk: ['↗', 'foreign key'], idx: ['⚡', 'indexed'], uq: ['◆', 'unique'], part: ['▦', 'partition key'] };
  const colName = (s) => s.split(' ')[0];
  function colParts(s) {
    const p = s.split(' '), flags = [], type = [];
    p.slice(1).forEach((x) => { if (FLAG[x]) flags.push(x); else type.push(x); });
    return { name: p[0], type: type.join(' '), flags };
  }
  function fmtN(n) {
    if (n == null) return '';
    const u = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (const [v, s] of u) if (n >= v) { const x = n / v; return (x >= 10 ? Math.round(x) : Math.round(x * 10) / 10) + ' ' + s; }
    return String(n);
  }
  function dbTables(db) { const out = []; db.stores.forEach((st) => st.tables.forEach((t) => out.push({ t, st }))); return out; }
  function dbView(key) {
    const v = DBV[key];
    if (!v) return { db: DB[key], diff: dbDiff(key), deep: false };
    const base = DB[v.base], only = new Set(v.only);
    const stores = base.stores.map((st) => Object.assign({}, st, { tables: st.tables.filter((t) => only.has(t.k)) })).filter((st) => st.tables.length);
    const queries = v.queries || base.queries.filter((q) => q.touches.split(',').some((k) => only.has(k)));
    return { db: { stores, queries, glance: `subset of ${D[v.base].short.split(' ·')[0]} — the tables this deep dive touches`, pain: '' }, diff: null, deep: true };
  }
  // Diff of tables vs the previous stage: {k: {st, add[], rem[], from, why}}, dropped[]
  function dbDiff(key) {
    const d = D[key], pk = d && d.prev;
    if (!pk || !DB[pk] || !DB[key]) return null;
    const prev = {}, out = { t: {}, dropped: [] }, claimed = {};
    dbTables(DB[pk]).forEach((x) => { prev[x.t.k] = x; });
    dbTables(DB[key]).forEach(({ t, st }) => {
      const o = prev[t.k] || (t.from && prev[t.from]);
      if (!o) { out.t[t.k] = { st: 'new' }; return; }
      claimed[o.t.k] = 1;
      const pc = o.t.cols.map(colName), cc = t.cols.map(colName), remodel = o.st.kind !== st.kind || t.kind === 'kv';
      const add = remodel ? [] : cc.filter((x) => pc.indexOf(x) < 0), rem = remodel ? [] : o.t.cols.filter((x) => cc.indexOf(colName(x)) < 0);
      const renamed = o.t.k !== t.k, moved = o.st.id !== st.id;
      let s = '';
      if (moved || renamed) s = 'moved'; else if (add.length || rem.length || (t.chg && t.chg !== o.t.chg)) s = 'chg';
      const why = [o.st.kind !== st.kind ? `remodelled: ${SK[o.st.kind][1]} → ${SK[st.kind][1]}` : '', t.chg && t.chg !== o.t.chg ? t.chg : ''].filter(Boolean).join(' · ');
      out.t[t.k] = { st: s, add, rem, from: renamed ? o.t.name : '', fromStore: moved ? o.st.name : '', why };
    });
    Object.keys(prev).forEach((k) => {
      if (claimed[k] || out.t[k]) return;
      const by = dbTables(DB[key]).find((x) => x.t.from === k);
      out.dropped.push({ name: prev[k].t.name, store: prev[k].st.name, by: by ? by.t.name : '' });
    });
    return out;
  }
  const DBST = { new: ['NEW', '#16a34a'], moved: ['MOVED', '#2563eb'], chg: ['CHANGED', '#ca8a04'] };
  function cardHTML(t, st, df, hl) {
    const s = df && df.st, kc = SK[st.kind] ? SK[st.kind][0] : '#38bdf8';
    let h = `<div class="db-card${s ? ' db-' + s : ''}${hl && hl.has(t.k) ? ' hot' : ''}" data-t="${xe(t.k)}" style="--kc:${kc}">`;
    h += `<div class="db-ch"><b>${xe(t.name)}</b>${s ? `<span class="db-st" style="background:${DBST[s][1]}">${DBST[s][0]}</span>` : ''}</div>`;
    if (t.key) h += `<div class="db-key">${xe(t.key)}</div>`;
    h += '<ul class="db-cols">';
    t.cols.forEach((cs) => {
      const p = colParts(cs), added = df && df.st && df.st !== 'new' && df.add.indexOf(p.name) >= 0;
      h += `<li class="${added ? 'add' : ''}${p.flags.some((f) => f === 'pk' || f === 'rk') ? ' key' : ''}"><span class="db-fl">${p.flags.map((f) => `<i title="${FLAG[f][1]}">${FLAG[f][0]}</i>`).join('')}</span><span class="db-cn">${added ? '+ ' : ''}${xe(p.name)}</span><span class="db-ct">${xe(p.type)}</span></li>`;
    });
    if (df && df.rem) df.rem.forEach((cs) => { h += `<li class="rem"><span class="db-fl"></span><span class="db-cn">− ${xe(colName(cs))}</span><span class="db-ct">${xe(colParts(cs).type)}</span></li>`; });
    h += '</ul>';
    if (df && (df.from || df.fromStore || df.why)) h += `<div class="db-why">${df.from ? `was <b>${xe(df.from)}</b>` : ''}${df.from && df.fromStore ? ' · ' : ''}${df.fromStore ? `moved from <b>${xe(df.fromStore)}</b>` : ''}${df.why ? `${df.from || df.fromStore ? ' · ' : ''}${xe(df.why)}` : ''}</div>`;
    if (t.rows != null) {
      const pct = Math.max(4, Math.min(100, Math.log10(Math.max(1, t.rows)) / 12 * 100));
      h += `<div class="db-sz"><div class="db-bar"><i style="width:${f1(pct)}%"></i></div><span>~${fmtN(t.rows)} rows${t.per || ''}</span><span>${xe(t.size || '')}</span></div>`;
    }
    if (t.note) h += `<div class="db-note">${xe(t.note)}</div>`;
    return h + '</div>';
  }
  function dbHTML(key, hl) {
    const v = dbView(key), db = v.db, df = v.diff;
    if (!db) return '';
    const nT = dbTables(db).length;
    let h = `<div class="db-head"><b>🗄️ Database at this stage</b><span class="db-gl">${xe(db.glance || '')}</span><span class="db-cnt">${db.stores.length} stores · ${nT} tables</span></div>`;
    h += '<div class="db-leg"><span>🔑 primary / row key</span><span>🧩 shard key</span><span>↗ foreign key</span><span>⚡ index</span><span>◆ unique</span><span>▦ partition</span>' + (df ? '<span><b class="hl-b" style="background:#16a34a">NEW</b> table</span><span><b class="hl-b" style="background:#2563eb">MOVED</b> new store / renamed</span><span><b class="hl-b" style="background:#ca8a04">CHANGED</b> columns / policy</span><span class="add">+ column added</span><span class="rem">− column removed</span>' : '') + '<span>bar = rows (log scale)</span></div>';
    h += '<div class="db-stores">';
    db.stores.forEach((st) => {
      const kc = SK[st.kind] || SK.sql;
      h += `<section class="db-store" style="--kc:${kc[0]}"><header><span class="db-kind">${kc[1]}</span><b>${xe(st.name)}</b><small>${xe(st.sub || '')}</small></header><div class="db-cards">`;
      st.tables.forEach((t) => { h += cardHTML(t, st, df && df.t[t.k], hl); });
      h += '</div></section>';
    });
    h += '</div>';
    if (df && df.dropped.length) h += `<div class="db-drop"><b>Dropped / replaced vs previous stage:</b> ${df.dropped.map((x) => `<span class="rem">${xe(x.name)}</span> <small>(${xe(x.store)}${x.by ? ' → ' + xe(x.by) : ''})</small>`).join(' · ')}</div>`;
    h += `<div class="db-qs"><b>Key queries</b>${db.queries.map((q) => `<div class="db-q${hl && q.touches.split(',').some((k) => hl.has(k)) ? ' hot' : ''}" data-touch="${xe(q.touches)}"><div>${xe(q.t)}</div><pre>${xe(q.sql)}</pre></div>`).join('')}</div>`;
    if (db.pain) h += `<div class="db-pain">🔥 <b>Where the data layer hurts next:</b> ${xe(db.pain)}</div>`;
    return h;
  }
  const STYLE = `<style>
  .m-hld-whiteboard .hsvg{display:block;border-radius:10px}
  .m-hld-whiteboard .hw-pick{display:flex;flex-wrap:wrap;gap:14px;margin:6px 0 10px}
  .m-hld-whiteboard .hw-grp{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
  .m-hld-whiteboard .hw-grp>span{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-right:2px}
  .m-hld-whiteboard .hw-b{background:#111a2e;border:1px solid var(--border);color:var(--text);border-radius:8px;padding:5px 10px;font-size:12.5px;cursor:pointer}
  .m-hld-whiteboard .hw-b:hover{border-color:var(--accent)}
  .m-hld-whiteboard .hw-b.on{background:var(--accent);color:#0b1020;border-color:var(--accent);font-weight:700}
  .m-hld-whiteboard .hw-bar{display:flex;flex-wrap:wrap;gap:14px;align-items:center;font-size:13px;color:var(--muted);margin-bottom:8px}
  .m-hld-whiteboard .hw-main{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:12px;align-items:start}
  @media (max-width:1100px){.m-hld-whiteboard .hw-main{grid-template-columns:1fr}}
  .m-hld-whiteboard .hw-title{font-weight:700;margin:0 0 6px;font-size:15px}
  .m-hld-whiteboard .hw-title small{color:var(--muted);font-weight:400;margin-left:8px}
  .m-hld-whiteboard .hw-side{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px 14px;font-size:13px;max-height:760px;overflow:auto}
  .m-hld-whiteboard .hw-side h4{margin:10px 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--accent)}
  .m-hld-whiteboard .hw-side h4:first-child{margin-top:0}
  .m-hld-whiteboard .hw-side ul{margin:0;padding-left:18px}
  .m-hld-whiteboard .hw-side li{margin:3px 0}
  .m-hld-whiteboard .hw-side .say{border-left:3px solid var(--good);padding:6px 10px;background:#22c55e14;border-radius:4px;font-style:italic}
  .m-hld-whiteboard .hw-modes{margin-top:12px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px}
  .m-hld-whiteboard .hw-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
  .m-hld-whiteboard .hw-narr{margin:10px 0 0;padding-left:22px;font-size:13px}
  .m-hld-whiteboard .hw-narr li{margin:3px 0;color:var(--muted)}
  .m-hld-whiteboard .hw-narr li.cur{color:var(--text);font-weight:600}
  .m-hld-whiteboard .hw-narr li.done{color:#cbd5e1}
  .m-hld-whiteboard .hw-narr li b{color:var(--accent)}
  .m-hld-whiteboard .hw-drawsay{margin-top:10px;font-size:14px;min-height:44px}
  .m-hld-whiteboard .hw-diff{margin-top:12px;font-size:13px}
  .m-hld-whiteboard .hw-diff .add{color:var(--good)} .m-hld-whiteboard .hw-diff .rem{color:var(--bad);text-decoration:line-through} .m-hld-whiteboard .hw-diff .chg{color:var(--warn)}
  .m-hld-whiteboard .hl-legend{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:11.5px;color:var(--muted);margin-top:8px}
  .m-hld-whiteboard .hl-legend span{display:inline-flex;align-items:center;gap:6px}
  .m-hld-whiteboard .hl-legend i{display:inline-block;width:16px;height:11px;border:1.6px solid;border-radius:3px}
  .m-hld-whiteboard .hl-b{color:#fff;border-radius:8px;padding:0 6px;font-size:10px}
  .m-hld-whiteboard .hw-thumbs{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px}
  .m-hld-whiteboard .hw-thumb{background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:8px;cursor:pointer}
  .m-hld-whiteboard .hw-thumb:hover{border-color:var(--accent)}
  .m-hld-whiteboard .hw-thumb div{font-size:12.5px;font-weight:700;margin-bottom:6px}
  .m-hld-whiteboard .hw-thumb small{display:block;color:var(--muted);font-weight:400;margin-top:6px;font-size:11.5px;line-height:1.35}
  .m-hld-whiteboard .hwr-chips{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0}
  .m-hld-whiteboard .hwr-chip{background:#111a2e;border:1px dashed #475569;color:var(--text);border-radius:14px;padding:4px 10px;font-size:12.5px;cursor:pointer}
  .m-hld-whiteboard .hwr-chip.used{opacity:.35}
  .m-hld-whiteboard .hwr-chip.sel{border-style:solid;border-color:var(--accent);background:#60a5fa22}
  .m-hld-whiteboard .hwr-score{font-weight:700;margin-left:8px}
  .m-hld-whiteboard kbd{background:#1e293b;border:1px solid var(--border);border-radius:4px;padding:0 5px;font-size:11px}
  .m-hld-whiteboard .hw-dbwrap{margin-top:12px;background:var(--panel);border:1px solid var(--border);border-radius:10px;padding:12px 14px}
  .m-hld-whiteboard .db-head{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:baseline;font-size:15px}
  .m-hld-whiteboard .db-gl{color:var(--muted);font-size:13px}
  .m-hld-whiteboard .db-cnt{margin-left:auto;font-size:12px;background:#1e293b;border-radius:10px;padding:2px 9px}
  .m-hld-whiteboard .db-leg{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:11px;color:var(--muted);margin:6px 0 10px}
  .m-hld-whiteboard .db-leg .add,.m-hld-whiteboard .db-cols .add{color:#4ade80}
  .m-hld-whiteboard .db-leg .rem,.m-hld-whiteboard .db-drop .rem{color:#f87171;text-decoration:line-through}
  .m-hld-whiteboard .db-stores{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-start}
  .m-hld-whiteboard .db-store{border:1.5px solid var(--kc);border-radius:10px;background:color-mix(in srgb,var(--kc) 6%,transparent);padding:8px;flex:1 1 260px;max-width:100%}
  .m-hld-whiteboard .db-store>header{display:flex;flex-wrap:wrap;gap:2px 8px;align-items:baseline;margin-bottom:6px;font-size:13px}
  .m-hld-whiteboard .db-store>header small{color:var(--muted);font-size:11px;width:100%}
  .m-hld-whiteboard .db-kind{background:var(--kc);color:#0b1020;font-size:10px;font-weight:700;border-radius:6px;padding:1px 6px;text-transform:uppercase;letter-spacing:.04em}
  .m-hld-whiteboard .db-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(205px,1fr));gap:8px}
  .m-hld-whiteboard .db-card{background:#0b1020;border:1px solid #334155;border-top:3px solid var(--kc);border-radius:7px;padding:6px 8px;font-size:11.5px;transition:box-shadow .2s,transform .2s}
  .m-hld-whiteboard .db-card.db-new{border-color:#16a34a;border-top-color:#16a34a;box-shadow:inset 0 0 0 1px #16a34a55}
  .m-hld-whiteboard .db-card.db-moved{border-color:#2563eb;border-top-color:#2563eb}
  .m-hld-whiteboard .db-card.db-chg{border-color:#ca8a04;border-top-color:#ca8a04}
  .m-hld-whiteboard .db-card.hot,.m-hld-whiteboard .db-q.hot{box-shadow:0 0 0 2px #fff,0 0 16px #60a5fa;transform:translateY(-1px)}
  .m-hld-whiteboard .db-ch{display:flex;justify-content:space-between;gap:6px;align-items:center;font-family:var(--mono,ui-monospace,monospace);font-size:12px}
  .m-hld-whiteboard .db-st{color:#fff;border-radius:7px;padding:0 6px;font-size:9.5px;font-weight:700;font-family:Inter,system-ui,sans-serif}
  .m-hld-whiteboard .db-key{color:#fbbf24;font-size:10.5px;margin:3px 0;font-family:var(--mono,ui-monospace,monospace);word-break:break-word}
  .m-hld-whiteboard .db-cols{list-style:none;margin:2px 0;padding:0}
  .m-hld-whiteboard .db-cols li{display:grid;grid-template-columns:30px minmax(0,1fr) auto;gap:4px;padding:1px 0;border-bottom:1px dashed #1e293b;font-family:var(--mono,ui-monospace,monospace);font-size:11px}
  .m-hld-whiteboard .db-cols li.key .db-cn{font-weight:700;color:#f1f5f9}
  .m-hld-whiteboard .db-cols li.rem{color:#f87171;text-decoration:line-through;opacity:.8}
  .m-hld-whiteboard .db-fl i{font-style:normal;font-size:10px}
  .m-hld-whiteboard .db-cn{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .m-hld-whiteboard .db-ct{color:var(--muted);font-size:10px;white-space:nowrap}
  .m-hld-whiteboard .db-why{margin-top:4px;color:#93c5fd;font-size:10.5px}
  .m-hld-whiteboard .db-sz{display:grid;grid-template-columns:1fr auto;gap:2px 8px;margin-top:5px;font-size:10.5px;color:#cbd5e1}
  .m-hld-whiteboard .db-bar{grid-column:1/-1;height:5px;background:#1e293b;border-radius:3px;overflow:hidden}
  .m-hld-whiteboard .db-bar i{display:block;height:100%;background:linear-gradient(90deg,var(--kc),#f43f5e)}
  .m-hld-whiteboard .db-note{margin-top:3px;color:var(--muted);font-style:italic;font-size:10.5px}
  .m-hld-whiteboard .db-drop{margin-top:10px;font-size:12.5px}
  .m-hld-whiteboard .db-qs{margin-top:10px;display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:8px;font-size:12px}
  .m-hld-whiteboard .db-qs>b{grid-column:1/-1}
  .m-hld-whiteboard .db-q{background:#0b1020;border:1px solid var(--border);border-radius:7px;padding:6px 8px}
  .m-hld-whiteboard .db-q>div{font-weight:700;margin-bottom:3px}
  .m-hld-whiteboard .db-q pre{margin:0;white-space:pre-wrap;font-size:11px;color:#a5f3fc;background:none;padding:0;border:0}
  .m-hld-whiteboard .db-pain{margin-top:10px;font-size:12.5px;border-left:3px solid var(--bad);padding:6px 10px;background:#ef444414;border-radius:4px}
  .m-hld-whiteboard .hw-thumb .db-mini{display:flex;flex-wrap:wrap;gap:3px;margin-top:6px}
  .m-hld-whiteboard .hw-thumb .db-mini i{font-style:normal;font-size:10px;border:1px solid var(--kc);color:#e2e8f0;border-radius:4px;padding:0 4px}
  .m-hld-whiteboard .hw-thumb .db-mini i.n{background:#16a34a33}
  </style>`;

  /* ------------------------------------------------------------------ */
  /* Page sections                                                       */
  /* ------------------------------------------------------------------ */
  function sIntro() {
    return `
    <h2>Why the diagram is half of the interview</h2>
    <p>In a “design Google Drive” round the board is the shared artefact, and the interviewer grades what is <i>on</i> it. Do <b>bytes and metadata</b> take visibly different paths? Is the <b>metadata commit</b> clearly the commit point, with chunks written <i>before</i> it? Do the arrows show which hops are <b>sync</b>, which go through a log (<b>async</b>) and which are long-lived <b>connections</b>? Can you point at the box that breaks at 10× — and say <b>what is in the database and the blob store</b> at that stage? Most candidates skip that last question.</p>
    <p>This module gives you one visual language for <b>every scaling stage</b> (${L('scaling-journey', 'S0 → S5')}), the <b>⭐ final interview HLD</b> and five <b>deep-dive boards</b>: the upload path (chunking + dedup + commit), the download/CDN path, the sync/change-feed path, erasure-coded storage &amp; repair, and multi-region / home-region failover. Boxes keep their grid positions from stage to stage, so the diff between two stages is literally what you add to the board. Under every diagram, <b>🗄️ Database &amp; storage at this stage</b> shows tables, the chunk index and blob-store tiers, their keys, sizes and key queries — diff-highlighted against the previous stage. Background: ${L('requirements-estimation', 'requirements')}, ${L('api-data-model', 'API & data model')}, ${L('high-level-architecture', 'architecture')}; next: ${L('scaling-journey', 'the scaling journey')} and ${L('database-at-every-stage', 'database at every stage')}.</p>
    ${c.callout('key', 'How to use this module', 'Open the explorer, pick a stage and turn on <b>Highlight what changed</b>. Play the <b>upload</b> flow and watch which DB cards light up. Then press <b>✏️ Draw it</b> and say each line out loud. When you can draw the ⭐ HLD and its database panel from memory in under 10 minutes, do the blank-whiteboard drill.')}
    <h2>The drawing protocol (what to draw, in what order)</h2>
    ${c.steps([
      { title: '1 · Frame (30 s)', html: 'Write the numbers in a corner: <b>250 M DAU</b>, <b>150 K uploads/s</b> and <b>1.5 M downloads/s</b> at peak, <b>8 M metadata ops/s</b>, <b>1 EB+</b>, average file <b>1.5 MB</b>, 5 TB max. Add the targets: <b>11 nines</b> durability, sync p50 &lt; 3 s. Every later box is justified by one of these.' },
      { title: '2 · Clients and the two planes (1 min)', html: 'Draw web, desktop sync and mobile on the left. Say <b>“control plane vs data plane”</b>: a small stateless API for metadata, and a separate byte path (CDN + signed URLs → blob store). The API never carries file bytes.' },
      { title: '3 · The upload path (3 min)', html: 'Client chunks (content-defined, ~4 MiB) and hashes → <code>chunks:missing</code> → PUT only the missing chunks → <b>commit = one metadata transaction</b> → outbox. State the order: <b>chunks durable first, commit last, refcount after</b>; chunk PUT and commit are idempotent.' },
      { title: '4 · Storage split by shape (2 min)', html: '<b>Metadata</b> (sharded SQL → Spanner), <b>chunk index</b> (wide-column keyed by sha256), <b>blob store</b> (CAS, tiers: hot 3× / warm RS(10,4) / cold), <b>ACL</b> (Zanzibar tuples), <b>search</b> (async).' },
      { title: '5 · Sync + the async spine (1 min)', html: '<b>Change log</b> (per-owner, monotonic <code>change_id</code>) written in the commit txn; outbox → Kafka (dashed) → gateways push a cursor <i>hint</i>; workers do previews, scan, index. None of this is on the upload ack path.' },
      { title: '6 · Durability + the database, then the next bottleneck (1 min)', html: 'Scrubber/repair/GC box, EC across zones, geo-replica. Under the diagram list the stores with keys and one query each; circle the hot spot (hot shard, repair storm, region loss) and say “this is where I would deep-dive.”' },
    ])}
    <h2>Stage-by-stage cheat sheet</h2>
    <p>This table is generated from the same diagrams and database panels as the explorer below.</p>
    ${c.table(['Stage', 'Traffic', 'Boxes you add', '🗄️ Database & storage', 'What breaks next'], STAGES.map((k) => {
      const d = D[k], df = diffOf(d), db = DB[k], dd = dbDiff(k);
      const adds = d.zoomOut ? 'Zoom out: edge worldwide, home regions × cells, placement + metadata in Spanner, cross-region replication' : (df.added.length ? df.added.map((n) => n.label).join(', ') : '—');
      const newT = dd ? Object.keys(dd.t).filter((x) => dd.t[x].st === 'new').map((x) => dbTables(db).find((y) => y.t.k === x).t.name) : dbTables(db).map((x) => x.t.name);
      return [`<b>${xe(d.title)}</b>`, xe(d.notes.traffic), xe(adds), `<b>${db.stores.length} stores · ${dbTables(db).length} tables</b><br><small>${xe(db.glance)}</small>${newT.length ? `<br><small>new: ${xe(newT.join(', '))}</small>` : ''}`, d.notes.breaks];
    }))}`;
  }

  function sExplorer() {
    const btn = (k) => `<button class="hw-b" data-d="${k}">${xe(D[k].short)}</button>`;
    return c.lab('Diagram explorer: every stage, the final HLD and the deep dives',
      'Pick a diagram and <b>click any box</b> to see what it does, its numbers, how it fails and the one sentence to say about it. Play a request flow to watch it travel the arrows; the <b>🗄️ database cards</b> it touches light up below. Or press <b>✏️ Draw it</b> to rehearse the drawing order.',
      `<div class="hw">
        <div class="hw-pick">
          <div class="hw-grp"><span>Interview</span>${btn('hld')}</div>
          <div class="hw-grp"><span>Scaling stages</span>${STAGES.map(btn).join('')}</div>
          <div class="hw-grp"><span>Deep dives</span>${DEEP.map(btn).join('')}</div>
        </div>
        <div class="hw-bar">
          <label><input type="checkbox" id="hw-diff" checked> Highlight what changed vs. previous stage</label>
          <label><input type="checkbox" id="hw-lbl" checked> Arrow labels</label>
          <button class="btn btn-xs btn-ghost" id="hw-dl">⬇ Download SVG</button>
          <span>Keys: <kbd>←</kbd>/<kbd>→</kbd> previous / next diagram</span>
        </div>
        <div class="hw-modes">
          <div class="hw-row">
            <b>▶ Request flow</b>
            <select id="hw-flow"></select>
            <button class="btn btn-sm" id="hw-play">▶ Play</button>
            <button class="btn btn-sm btn-ghost" id="hw-step">Step ⏭</button>
            <button class="btn btn-sm btn-ghost" id="hw-reset">Reset</button>
            <label>Speed <input type="range" id="hw-speed" min="0.4" max="3" step="0.2" value="1"></label>
            <span style="flex:1"></span>
            <b>✏️ Draw it</b>
            <button class="btn btn-sm" id="hw-dstart">Start</button>
            <button class="btn btn-sm btn-ghost" id="hw-dprev">◀ Prev</button>
            <button class="btn btn-sm btn-ghost" id="hw-dnext">Next ▶</button>
            <button class="btn btn-sm btn-ghost" id="hw-dall">Show all</button>
          </div>
        </div>
        <div class="hw-main" style="margin-top:10px">
          <div><div class="hw-title" id="hw-title"></div><div id="hw-svg"></div>${legendHTML()}</div>
          <aside class="hw-side" id="hw-side"></aside>
        </div>
        <div class="hw-modes">
          <div class="hw-drawsay" id="hw-dsay"></div>
          <ol class="hw-narr" id="hw-narr"></ol>
        </div>
        <div class="hw-dbwrap" id="hw-db"></div>
        <div class="hw-diff" id="hw-diffl"></div>
      </div>`);
  }

  function sThumbs() {
    const mini = (k) => {
      const dd = dbDiff(k);
      return `<p class="db-mini">${dbTables(DB[k]).map(({ t, st }) => `<i style="--kc:${(SK[st.kind] || SK.sql)[0]}" class="${dd && dd.t[t.k] && dd.t[t.k].st === 'new' ? 'n' : ''}">${xe(t.name.length > 18 ? t.name.slice(0, 17) + '…' : t.name)}</i>`).join('')}</p>`;
    };
    return `<h2>All stages side by side</h2>
    <p>The evolution at a glance, with each stage's database underneath (green = new table). Click a card to load it into the explorer above.</p>
    <div class="hw-thumbs">${STAGES.concat(['hld']).map((k) => `<div class="hw-thumb" data-d="${k}"><div>${xe(D[k].title)}</div>${renderSVG(D[k], { thumb: true })}<small>${xe(D[k].notes.traffic)}</small><small>🗄️ ${DB[k].stores.length} stores · ${dbTables(DB[k]).length} tables — ${xe(DB[k].glance)}</small>${mini(k)}</div>`).join('')}</div>`;
  }


  const CODE = {
    sql: `-- S3 commit: ONE transaction on the owner's shard. Chunks are already durable.
BEGIN;
INSERT INTO manifests (manifest_id, file_id, version, chunk_count, bytes)
VALUES ($m, $f, $v, 3, 12582912);
INSERT INTO manifest_chunks (manifest_id, idx, chunk_id)
VALUES ($m, 0, $h1), ($m, 1, $h2), ($m, 2, $h3);
INSERT INTO file_versions (file_id, version, size_bytes, manifest_id, created_by)
VALUES ($f, $v, 12582912, $m, $user);
UPDATE files SET head_version = $v, size_bytes = 12582912, updated_at = now()
 WHERE id = $f AND head_version = $v - 1;            -- 0 rows => concurrent commit, retry/conflict
INSERT INTO changes (owner_id, file_id, kind) VALUES ($o, $f, 'update');
UPDATE quotas SET used = used + 12582912
 WHERE principal = $o AND used + 12582912 <= "limit"; -- 0 rows => 413 quota exceeded, ROLLBACK
INSERT INTO outbox (aggregate_id, type, payload) VALUES ($f, 'file.committed', $json);
UPDATE upload_sessions SET state = 'committed' WHERE id = $upload_id AND state = 'open';
COMMIT;   -- the file is visible NOW; refcount increments follow (idempotent by manifest_id)`,
    go: `// Chunk service: which of these hashes do we NOT have? (batched, one call per file)
func (s *Server) Missing(ctx context.Context, req *MissingReq) (*MissingResp, error) {
    if err := s.authz.Check(ctx, req.User, "editor", req.Folder); err != nil { return nil, err }
    rows, err := s.idx.MultiGet(ctx, req.Hashes) // Bigtable: row key = chunk_id
    if err != nil { return nil, err }
    var missing []string
    for _, h := range req.Hashes {
        r, ok := rows[h]
        // Privacy: only skip the upload if the client PROVED it holds the bytes
        // (HMAC(nonce, chunk) from the client), otherwise "exists" leaks that someone has this file.
        if !ok || !s.verifyPossession(req.Proofs[h], h, req.Nonce) {
            missing = append(missing, h)
            continue
        }
        _ = r // present: nothing to upload, refcount is bumped AFTER the metadata commit
    }
    return &MissingResp{Missing: missing, UploadURLs: s.sign(missing)}, nil
}`,
    js: `// Client: content-defined chunking with a rolling hash (min 1 MiB, avg 4 MiB, max 16 MiB)
function* chunks(bytes, { min = 1 << 20, avg = 1 << 22, max = 1 << 24 } = {}) {
  const mask = avg - 1;                 // avg 4 MiB => 22 low bits must be zero to cut
  let start = 0, h = 0;
  for (let i = 0; i < bytes.length; i++) {
    h = ((h << 1) + GEAR[bytes[i]]) | 0; // gear rolling hash: O(1) per byte, shift-invariant
    const len = i - start + 1;
    if ((len >= min && (h & mask) === 0) || len >= max) {
      yield bytes.subarray(start, i + 1); start = i + 1; h = 0;
    }
  }
  if (start < bytes.length) yield bytes.subarray(start);
}
// An insert at byte 100 moves only the chunk it lands in; later cut points re-synchronise,
// so one edit re-uploads ~1 chunk instead of the whole 2 GB file.`,
    python: `# GC: mark-and-sweep with a grace period. Refcounts are ADVISORY; manifests are the truth.
def gc_pass(now):
    for c in index.scan(refcount=0, zero_since_before=now - 7*DAY):      # candidates
        if index.get(c.id).last_seen > c.zero_since:                      # revived by a concurrent dedup
            continue
        if manifests.snapshot_references(c.id):                           # mark: scan manifest_chunks @T
            index.set_refcount(c.id, manifests.count(c.id)); continue     # drift repaired, keep the chunk
        blobstore.delete(c.id)                                            # sweep object / stripe
        index.delete(c.id)                                                # index row last`,
  };
  function sCode() {
    return `<h2>The arrows interviewers poke at</h2>
    <p>Each tab shows the code behind one arrow. The commit transaction is <code>API → Metadata shard</code>; the dedup check is <code>Chunk service → Chunk index</code>; chunking runs in the client; GC is <code>Scrub/repair/GC → Chunk index + Blob store</code>.</p>
    ${c.tabs([
      { label: 'SQL · commit txn', html: c.code(CODE.sql, { lang: 'sql', title: 'The commit point (S3)' }) },
      { label: 'Go · chunks:missing', html: c.code(CODE.go, { lang: 'go', title: 'Dedup check with proof of possession' }) },
      { label: 'JS · CDC chunker', html: c.code(CODE.js, { lang: 'js', title: 'Content-defined chunking' }) },
      { label: 'Python · GC', html: c.code(CODE.python, { lang: 'python', title: 'Mark & sweep with grace' }) },
    ])}
    ${c.callout('warn', 'The one line people get wrong', 'Writing the metadata commit <i>before</i> the chunks are durable. If the commit lands first and an upload then fails, a visible file points at missing bytes — a durability violation, not a bug you can retry away. Order: <b>chunks → commit → refcount</b>.')}`;
  }

  function sDialogue() {
    return `<h2>Interview transcript: “Design Google Drive” — the first 10 minutes</h2>
    ${c.dialogue([
      { who: 'i', text: 'Design Google Drive. You have the whiteboard.' },
      { who: 'c', text: 'Numbers first. ~250 M DAU, average file 1.5 MB, 30 % of bytes are duplicates. Peak is ~150 K uploads/s and ~1.5 M downloads/s, ~8 M metadata ops/s, ~1 EB of logical data, and the target is 11 nines durability. Two different workloads: <b>small transactional metadata</b> and <b>huge immutable bytes</b>.' },
      { who: 'good', text: 'The candidate turns numbers into a design insight: split the system into a control plane (metadata) and a data plane (bytes). That choice drives every box that follows.' },
      { who: 'c', text: '<i>(draws clients, LB → API, CDN)</i> The API is stateless and authorises; it never carries bytes. Uploads and downloads go client ⇄ CDN/edge ⇄ blob store through short-lived signed URLs.' },
      { who: 'c', text: '<i>(draws chunk service, chunk index, blob store)</i> The client splits a file into content-defined chunks of ~4 MiB, hashes each with SHA-256 and asks <code>chunks:missing</code>. We upload only what is missing, then do one metadata transaction that writes the manifest, the version and a change row. That commit is the visibility point.' },
      { who: 'bad', text: '“The client uploads the file to our server, we save it to S3 and insert a row in the database.” — Bytes through the API, no resumability for 5 TB files, no dedup, and no ordering story if the insert fails after the upload.' },
      { who: 'i', text: 'What if the client dies after uploading chunks but before the commit?' },
      { who: 'c', text: 'Nothing visible changed: the chunks have refcount 0. The upload session lets the client resume; if it never returns, GC removes the orphan chunks after a grace period. Commit is idempotent by <code>upload_id</code>, so a retry after a timeout returns the same version.' },
      { who: 'c', text: '<i>(draws shards, Zanzibar, Kafka, gateways)</i> Metadata is sharded by owner with a directory for shared items; ACLs are relation tuples; the commit also writes a per-owner <code>change_id</code> row, and an outbox feeds Kafka. Sync gateways push a tiny cursor hint and devices pull <code>/changes?cursor</code>.' },
      { who: 'i', text: 'You have 80 PB. 3× replication is a lot of disks.' },
      { who: 'c', text: '<i>(draws tiers + EC box)</i> 90 % of bytes are cold. Hot data stays 3× on SSD; warm/cold chunks are erasure-coded RS(10,4) (1.4×) across at least four zones, so even a zone loss costs at most four shards. That is ~100 PB raw instead of 192. A scrubber and repair service rebuild lost shards continuously.' },
      { who: 'good', text: 'It quantifies the saving, states the placement constraint (≤ parity-count shards per zone), and names the operational cost (repair traffic) before being asked.' },
      { who: 'note', text: 'Total: ~9 minutes, ~19 boxes, every arrow sync/async/stream, the 🗄️ stores listed with keys, and a circled hot spot.' },
    ], '“Design Google Drive” — the first 10 minutes')}`;
  }

  function sMistakes() {
    return `<h2>Common drawing mistakes</h2>
    ${c.table(['Mistake', 'Why it hurts', 'Do this instead'], [
      ['File bytes flowing through the API tier', 'API becomes the bandwidth bottleneck and cannot resume 5 TB uploads.', 'Signed URLs: client ⇄ CDN/blob store; API only coordinates.'],
      ['Commit written before the chunks are durable', 'A visible file points at missing bytes.', 'Order: chunks → metadata commit → refcount; commit is the single visibility point.'],
      ['Dedup without saying “hash first”', 'You upload the bytes just to discover they are duplicates.', 'Client sends hashes; <code>chunks:missing</code> returns only what to upload — and prove possession.'],
      ['Only a refcount for deletion', 'A crash between commit and increment ⇒ GC deletes live data.', 'Refcount is advisory; mark-and-sweep from manifests with a 7-day grace period.'],
      ['3× replication for everything at 80 PB', 'Doubles the storage bill.', 'Tiering: hot 3×, warm/cold erasure-coded RS(10,4) / RS(14,4).'],
      ['Sync by polling the whole tree', 'O(files) per poll and unbounded load.', 'Per-owner change log + cursor; gateways push hints.'],
      ['Active-active writes for one user’s metadata', 'Two leaders ⇒ forked folder trees.', 'One home region per user/drive; failover = placement change + epoch bump.'],
    ])}`;
  }

  function sScenarios() {
    return `<h2>Diagram failure scenarios</h2>
    ${c.scenario({
      title: 'GC deletes a live chunk (refcount drift)',
      severity: 'critical',
      context: 'Your S3/S4 diagram shows “refcount in the chunk index” and a GC box. The interviewer asks: a client crashes after the commit but before the refcount increment — what does GC do?',
      symptoms: ['A file opens fine, then a week later one chunk 404s', 'Chunk index says refcount 0 for a chunk that three manifests reference', 'Several users with the same (deduped) photo lose it at once'],
      rootCause: 'Refcount was treated as the truth. Increment-after-commit is not atomic with the commit, so crashes and retries make it drift.',
      impact: 'Permanent data loss across <i>every</i> user that deduped onto that chunk — the worst possible durability bug.',
      solutions: [
        { name: 'Refcount advisory + mark-and-sweep with a grace period', how: 'Candidates are chunks with refcount 0 for > 7 days. Before deleting, re-verify against a snapshot of <code>manifest_chunks</code> and the chunk\'s <code>last_seen</code>. Fix the refcount if it was wrong.', code: { code: CODE.python, lang: 'python', title: 'GC pass' }, pros: ['Self-healing', 'Concurrent dedup revival is detected'], cons: ['Full manifest scan is expensive (do it incrementally)', 'Storage is retained ≥ 7 days'], when: 'Always at PB scale.' },
        { name: 'Increment refcount before the commit', how: 'Reserve (+1) when the chunk is first referenced by an upload session; a session expiry releases it.', pros: ['Window of drift shrinks'], cons: ['Leaks when sessions die; still needs reconciliation'], when: 'As a complement, not a replacement.' },
      ],
      takeaway: 'Draw GC as a mark-and-sweep reading manifests, with a grace period and a re-check; never delete on refcount alone.',
    })}
    ${c.scenario({
      title: 'Erasure coding across three zones loses a stripe',
      severity: 'high',
      context: 'Your EC box says “RS(10,4) across 3 zones”. The interviewer asks what a full zone outage does.',
      symptoms: ['Zone B goes dark', 'Stripes with 5 shards in B are below the 10 needed', 'Reads of those chunks fail even though “we tolerate 4 failures”'],
      rootCause: '14 shards on 3 zones means 5/5/4: a zone loss removes 5 shards, one more than the 4 parity shards tolerate.',
      impact: 'Reads fail for a slice of cold data and the stripes are unrecoverable without the geo-replica.',
      solutions: [
        { name: 'Place ≤ m shards per zone (≥ 4 zones for RS(10,4))', how: 'Spread 14 shards as 4/4/3/3 over four zones (or use more zones with RS(14,4)); the placement service enforces the constraint and rack anti-affinity.', pros: ['Survives a whole zone loss'], cons: ['Requires ≥ 4 zones per region'], when: 'Standard for regional EC.' },
        { name: 'Local-reconstruction codes (LRC)', how: 'Add local parity groups so single-shard repairs read ~5–6 shards instead of 10; keep global parity for multi-failures.', pros: ['Repair traffic roughly halves'], cons: ['Slightly more storage (~1.5×)', 'Complex'], when: 'When repair bandwidth is the bottleneck.' },
      ],
      takeaway: 'Say the placement rule out loud: shards per zone ≤ parity shards.',
    })}
    ${c.scenario({
      title: 'A huge shared drive becomes one hot shard',
      severity: 'high',
      context: 'Your metadata is “sharded by owner_id”. The interviewer: a 50 K-person company drive generates 200 K metadata ops/s on a single owner.',
      symptoms: ['One shard at 100 % CPU, the other 63 idle', 'Listing a 5 M-item drive times out', 'Commits to that drive queue up; sync latency for the org spikes'],
      rootCause: 'The shard key is the owner, and a shared drive is one owner for everybody.',
      impact: 'Latency for the whole company; potential cascade onto neighbours on that shard.',
      solutions: [
        { name: 'Shard shared drives by drive_id, then by subtree', how: 'Shared drives are first-class owners with their own placement; very large ones split by top-level folder (materialized-path prefix) with a directory for lookups.', pros: ['Spreads load', 'Moves stay inside a subtree'], cons: ['Cross-subtree moves need a saga or 2PC'], when: 'Drives past ~100 K ops/s or 1 M items.' },
        { name: 'Cache + replica reads + batch change feed', how: 'Serve listings from replicas/caches, coalesce change-feed writes and cursors per drive.', pros: ['Cheap first step'], cons: ['Does not scale writes'], when: 'Before resharding.' },
      ],
      takeaway: 'Pre-mark the hot shard on the diagram — it invites the deep dive you are ready for.',
    })}
    ${c.scenario({
      title: 'Diagram shows bytes through the API tier',
      severity: 'medium',
      context: 'You drew “Clients → API → Storage” with an arrow labelled “upload”. The interviewer asks how 150 K uploads/s × 1.5 MB reach storage.',
      symptoms: ['225 GB/s through API nodes', 'Request timeouts on large files', 'No resume'],
      rootCause: 'Control plane and data plane were merged.',
      impact: 'The API tier needs 10–100× more nodes just for bandwidth and cannot support multi-GB uploads.',
      solutions: [
        { name: 'Signed URLs + resumable chunks', how: 'API creates the session and signs chunk URLs; clients PUT straight to the edge/blob store; commit is a tiny metadata call.', pros: ['API size independent of bytes', 'Resumable'], cons: ['Signed-URL TTL / replay design'], when: 'Always.' },
      ],
      takeaway: 'Draw two planes and say “the API never touches bytes”.',
    })}`;
  }

  function sFollowups() {
    return `<h2>Hard follow-ups with model answers</h2>
    ${c.details('“Where exactly is the commit point?”', '<p>The metadata transaction on the owner shard (S3) / Spanner transaction (S5). Chunks may already be stored, but nothing references them until that transaction commits; it also assigns the next <code>change_id</code>. “Acked” means that commit succeeded, so every chunk it references is already durable (written before, 3× or EC).</p>')}
    ${c.details('“Dedup across users leaks information. How do you handle it?”', '<p>If the server says “I already have this hash, skip the upload”, an attacker can test whether someone stored a specific file. Mitigations: require proof of possession (an HMAC/challenge over the content with a server nonce), dedup only within an org/tenant for sensitive tenants, and rate-limit hash probes. Cost of per-tenant dedup: a lower saving than the global 30 %.</p>')}
    ${c.details('“Why a per-owner change log and not a global one?”', '<p>Per-owner ordering is all sync needs, and it lives on the same shard as the commit (one transaction, no gaps). A global log would be a single hot sequencer. For shared items, the change is written to the owner\'s log and fanned out through the notifier to sharees, who pull from their own cursor on the owner log or through a per-principal feed.</p>')}
    ${c.details('“RS(10,4) vs 3× replication — when would you not erasure-code?”', '<p>Small, hot chunks: EC read amplification and tail latency (waiting on 10 shards) hurt; 3× gives parallel full-copy reads. Hence tiers: hot 3× on SSD for recent/small chunks, warm/cold EC. Also note repair cost: rebuilding one RS(10,4) shard reads 10 shards (LRC reduces this).</p>')}
    ${c.details('“A region goes down. What do you lose?”', '<p>Metadata committed in Spanner is replicated synchronously, so RPO ≈ 0; failover is a placement txn (epoch+1) re-homing users to the paired region. Blobs replicate asynchronously, so chunks inside the lag window (minutes) may be missing — those files are shown as unavailable until the client re-uploads (it still has them) or the region returns. 11 nines needs the geo-replica.</p>')}
    ${c.details('“How do you keep sync fast for 100 M connections?”', '<p>Gateways hold connections; the notifier sends a ~100 B cursor hint routed by a presence store; devices pull <code>/changes?cursor</code>. Hints are coalesced per gateway and rate-limited per owner (shared drives). A periodic poll is the safety net, so a lost hint only delays sync.</p>')}`;
  }

  function sQuiz() {
    return `<h2>Quiz</h2>
    ${c.quiz([
      { q: 'What is the commit point of an upload?', options: ['The last chunk PUT returns 200', 'The metadata transaction that writes the manifest, version and change row', 'The refcount increment', 'The CDN cache fill'], answer: 1, explain: 'Chunks can exist without being visible; the metadata txn makes the file visible and assigns change_id.' },
      { q: 'S0 → S1: what is the key change in storage?', options: ['Add read replicas', 'Bytes move to an object store; uploads become chunked and resumable; versions/changes tables appear', 'Shard by owner', 'Add a CDN'], answer: 1, explain: 'S1 introduces the object store, upload sessions, file_versions and the changes feed.' },
      { q: 'Why does S3 add a chunk index keyed by sha256?', options: ['To encrypt chunks', 'To answer “do we already have this chunk?” and track refcount/location for dedup and GC', 'To shard users', 'To store ACLs'], answer: 1, explain: 'Hash first, upload only missing chunks; refcount/location support dedup and GC.' },
      { q: 'RS(10,4) over three zones with 5/5/4 shards: what happens on a zone loss?', options: ['Nothing, 4 failures are tolerated', 'Stripes with 5 shards in that zone become unreadable', 'It becomes 3× replication', 'Reads get faster'], answer: 1, explain: 'A zone with 5 shards removes more than the 4 parity shards tolerate; place ≤ 4 per zone (≥ 4 zones).' },
      { q: 'Why is GC mark-and-sweep with a grace period instead of delete-at-refcount-zero?', options: ['It is faster', 'Refcounts drift on crashes/races; manifests are the truth and concurrent dedup may revive a chunk', 'Storage is cheap', 'S3 requires it'], answer: 1, explain: 'Deleting on refcount alone can destroy live, deduplicated data.' },
      { q: 'What does a sync gateway push to a device?', options: ['The changed file bytes', 'A tiny cursor hint; the device pulls /changes?cursor', 'The whole folder tree', 'A full snapshot'], answer: 1, explain: 'Hints are lossy; correctness comes from the cursor and periodic poll.' },
      { q: 'S5: Tokyo uploads to a US-East-homed drive. Where is the metadata committed?', options: ['In Tokyo, then merged', 'In the home region (Spanner leader), then replicated; chunks are EC-striped in the home region and geo-copied async', 'In both regions simultaneously', 'At the CDN'], answer: 1, explain: 'One home region per owner avoids forked metadata; parallel chunks hide the RTT.' },
      { q: 'Why is shares_by_principal sharded by principal_id?', options: ['It is smaller', '“Shared with me” is queried by recipient and must be a single-shard read', 'To avoid ACLs', 'To save storage'], answer: 1, explain: 'Files are sharded by owner; the reverse index is keyed by the recipient.' },
    ])}`;
  }

  function sTakeaways() {
    return `<h2>Key takeaways</h2>
    ${c.takeaways([
      'Two planes: a stateless API for metadata, and a byte path (CDN + signed URLs → blob store). The API never carries bytes.',
      'Upload order: chunks durable → metadata commit (the commit point, one transaction) → refcount. Chunk PUT, commit and refcount are idempotent.',
      'Each stage adds boxes for one reason: S1 object store + resumable, S2 CDN/replicas/workers, S3 shards + dedup, S4 tiers/EC/gateways, S5 regions/Spanner.',
      'Storage is split by shape: metadata (sharded SQL → Spanner), chunk index (wide-column by sha256), blob tiers (3× hot, RS(10,4) warm, RS(14,4) cold), Zanzibar tuples, async search.',
      'Sync = per-owner change log written in the commit txn + cursor; gateways push hints, devices pull.',
      'Durability is a process: scrub, repair, mark-and-sweep GC with a grace period, ≤ m shards per zone, geo-replica.',
      'Always point at the 🗄️ panel — tables, keys, sizes, the diff vs the previous stage — and circle what breaks next.',
    ])}`;
  }


  function sRecall() {
    return c.lab('Blank-whiteboard recall drill',
      'The boxes and arrows are drawn but the labels are gone. Click a numbered box, then the label that belongs there (or pick the label first, then the box). <b>Check</b> grades you. Aim for 100% on the ⭐ HLD and on S3, the stage where storage splits, before your interview. Then cover the explorer\'s DB panel and say each table\'s key out loud.',
      `<div class="hw-row">
        <label>Diagram <select id="hwr-pick">${ALL.map((k) => `<option value="${k}">${xe(D[k].short)}</option>`).join('')}</select></label>
        <button class="btn btn-sm" id="hwr-check">Check</button>
        <button class="btn btn-sm btn-ghost" id="hwr-reveal">Reveal</button>
        <button class="btn btn-sm btn-ghost" id="hwr-new">Shuffle / restart</button>
        <span class="hwr-score" id="hwr-score"></span>
      </div>
      <div class="hwr-chips" id="hwr-chips"></div>
      <div id="hwr-svg"></div>`);
  }

  function infoFor(d, id) {
    const n = nmap(d)[id], i = Object.assign({}, INFO[id] || {}, n.i || {});
    return { n, what: i.what || n.sub, why: i.why, num: i.num, fail: i.fail, say: i.say || i.what || n.sub };
  }

  function wireExplorer(root, ctx) {
    const $ = (s) => root.querySelector(s);
    const st = { k: 'hld', sel: null, active: null, ghost: null, reveal: null, cur: null, di: -1, si: -1, playing: false, t: 0, last: 0, pt: null };
    const opts = () => ({ diff: $('#hw-diff').checked, labels: $('#hw-lbl').checked, revealed: st.reveal, current: st.cur, sel: st.sel, active: st.active, ghost: st.ghost });
    const draw = () => { $('#hw-svg').innerHTML = renderSVG(D[st.k], opts()); placeDot(); };
    const flow = () => { const d = D[st.k]; return d.flows[+$('#hw-flow').value || 0] || d.flows[0]; };
    let lastHl = null;
    function dbPaint() {
      const f = flow(), s = st.si >= 0 && f && f.steps[st.si], hl = new Set(s && s[3] ? s[3].split(',') : []), key = Array.from(hl).sort().join(',');
      if ($('#hw-db').dataset.k === st.k) {
        if (key === lastHl) return;
        lastHl = key;
        root.querySelectorAll('#hw-db .db-card').forEach((el) => el.classList.toggle('hot', hl.has(el.dataset.t)));
        root.querySelectorAll('#hw-db .db-q').forEach((el) => el.classList.toggle('hot', el.dataset.touch.split(',').some((x) => hl.has(x))));
        return;
      }
      $('#hw-db').dataset.k = st.k; lastHl = key;
      $('#hw-db').innerHTML = dbHTML(st.k, hl);
    }

    function side() {
      const d = D[st.k], el = $('#hw-side');
      if (st.sel && nmap(d)[st.sel]) {
        const x = infoFor(d, st.sel);
        el.innerHTML = `<h4>${xe(x.n.label)}</h4><p style="margin:0;color:var(--muted)">${xe(x.n.sub)}</p>
          <h4>What it is</h4><p>${x.what || ''}</p>${x.why ? `<h4>Why it's here</h4><p>${x.why}</p>` : ''}${x.num ? `<h4>Numbers</h4><p>${x.num}</p>` : ''}${x.fail ? `<h4>How it fails</h4><p>${x.fail}</p>` : ''}
          ${x.say ? `<h4>Say it in one line</h4><div class="say">“${x.say}”</div>` : ''}${d.hot && d.hot[st.sel] ? `<h4>🔥 Hot spot</h4><p>${xe(d.hot[st.sel])}</p>` : ''}
          <p><button class="btn btn-xs btn-ghost" id="hw-back">← stage notes</button></p>`;
        return;
      }
      const nt = d.notes;
      el.innerHTML = `<h4>Traffic</h4><p>${xe(nt.traffic)}</p><h4>Say while drawing</h4><ul>${nt.say.map((x) => `<li>${x}</li>`).join('')}</ul>
        <h4>Numbers to write on the board</h4><ul>${nt.numbers.map((x) => `<li>${x}</li>`).join('')}</ul>
        <h4>${d.group === 'deep' ? 'Gotchas' : 'What breaks next'}</h4><p>${nt.breaks}</p>${nt.cost ? `<h4>Cost</h4><p>${xe(nt.cost)}</p>` : ''}
        <p style="color:var(--muted);font-size:12px">Tip: click any box for details; the 🗄️ panel below shows this stage's tables.</p>`;
    }

    function diffList() {
      const d = D[st.k], el = $('#hw-diffl');
      if (d.group === 'hld') { el.innerHTML = c.callout('tip', 'This is the board you leave behind', 'This is the S4 grid with logical names. Draw it in the order <b>✏️ Draw it</b> gives you (8–10 minutes), write the 🗄️ stores underneath, then go deeper with the deep-dive boards in the picker.'); return; }
      if (d.group === 'deep') { el.innerHTML = c.callout('info', 'Deep-dive board', 'When the interviewer zooms in, erase a corner and draw this board. Lead with the invariant, then walk the flow, then the failure case (use the flow selector). The 🗄️ panel shows only the tables this path touches.'); return; }
      if (d.zoomOut) { el.innerHTML = c.callout('info', 'What changed from S4', 'This view is zoomed out, and every <b>cell</b> is a full S4 stack. What\'s new: edge/CDN in every region forwarding to each owner\'s <b>home region</b>, placement and metadata in <b>Spanner</b>, blobs <b>EC-striped across ≥ 4 zones</b> with an async <b>geo-replica</b> in the paired region, and data residency (EU orgs stay in the EU). In the 🗄️ panel, the SQL tables moved into Spanner (children interleaved under their parent) and the chunk index became per-region with a <code>replica_region</code> pointer.'); return; }
      const df = diffOf(d);
      if (!d.prev) { el.innerHTML = c.callout('info', 'Starting point', 'Everything runs on one machine: the app, Postgres and the bytes on the local disk. Each later stage adds a few boxes for one reason.'); return; }
      const parts = [];
      if (df.added.length) parts.push(`<div class="add">+ Added: ${df.added.map((n) => xe(n.label)).join(' · ')}</div>`);
      if (df.changed.length) parts.push(`<div class="chg">~ Changed: ${df.changed.map((p) => `${xe(p[0].label)} → <b>${xe(p[1].label)}</b> <span style="color:var(--muted)">(${xe(p[1].sub)})</span>`).join(' · ')}</div>`);
      if (df.removed.length) parts.push(`<div>− Removed: <span class="rem">${df.removed.map((n) => xe(n.label)).join('</span> · <span class="rem">')}</span></div>`);
      parts.push(`<div style="color:var(--muted)">+ ${df.edgesAdded} new arrows (green halo)</div>`);
      el.innerHTML = `<b>What changed from ${xe(D[d.prev].title)}:</b>${parts.join('')}`;
    }

    function narr() {
      const d = D[st.k], m = nmap(d), f = flow();
      $('#hw-narr').innerHTML = (f ? f.steps : []).map((s, i) => `<li class="${i === st.si ? 'cur' : i < st.si ? 'done' : ''}"><b>${xe((m[s[0]] || {}).label || s[0])} → ${xe((m[s[1]] || {}).label || s[1])}</b>: ${xe(s[2])}${s[3] ? ` <span style="color:#fbbf24">🗄️ ${xe(s[3].split(',').join(', '))}</span>` : ''}</li>`).join('');
      dbPaint();
    }
    function placeDot() {
      const dot = $('#hw-svg .hdot'); if (!dot) return;
      if (!st.pt) { dot.setAttribute('cx', -20); dot.setAttribute('cy', -20); return; }
      const p = st.pt(Math.min(1, st.t)); dot.setAttribute('cx', f1(p[0])); dot.setAttribute('cy', f1(p[1]));
    }
    function stepTo(i) {
      const f = flow(); if (!f || i < 0 || i >= f.steps.length) return false;
      const p = stepPath(D[st.k], f.steps[i][0], f.steps[i][1]);
      st.si = i; st.t = 0;
      st.active = p && p.i >= 0 ? p.i : null; st.ghost = p && p.i < 0 ? p.d : null; st.pt = p ? p.pt : null;
      st.reveal = null; st.cur = null;
      draw(); narr();
      return true;
    }
    function resetFlow() { st.playing = false; st.si = -1; st.active = null; st.ghost = null; st.pt = null; $('#hw-play').textContent = '▶ Play'; draw(); narr(); }

    function load(k) {
      if (!D[k]) return;
      st.k = k; st.sel = null; st.reveal = null; st.cur = null; st.di = -1;
      root.querySelectorAll('.hw-b').forEach((b) => b.classList.toggle('on', b.dataset.d === k));
      const d = D[k];
      $('#hw-title').innerHTML = `${xe(d.title)}<small>${xe(d.notes.traffic)}</small>`;
      $('#hw-flow').innerHTML = d.flows.map((f, i) => `<option value="${i}">${xe(f.name)}</option>`).join('');
      $('#hw-dsay').innerHTML = '';
      resetFlow(); side(); diffList();
    }

    root.querySelectorAll('.hw-b').forEach((b) => b.addEventListener('click', () => load(b.dataset.d)));
    root.querySelectorAll('.hw-thumb').forEach((t) => t.addEventListener('click', () => {
      load(t.dataset.d);
      const ex = $('.hw'); if (ex && ex.scrollIntoView) ex.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }));
    $('#hw-diff').addEventListener('change', draw);
    $('#hw-lbl').addEventListener('change', draw);
    $('#hw-svg').addEventListener('click', (ev) => {
      const g = ev.target.closest && ev.target.closest('.hn');
      st.sel = g ? g.getAttribute('data-id') : null; side(); draw();
    });
    $('#hw-side').addEventListener('click', (ev) => { if (ev.target.id === 'hw-back') { st.sel = null; side(); draw(); } });
    $('#hw-flow').addEventListener('change', resetFlow);
    $('#hw-play').addEventListener('click', () => {
      if (st.playing === true) { st.playing = false; $('#hw-play').textContent = '▶ Play'; return; }
      const f = flow(); if (!f) return;
      if (st.si < 0 || (st.si >= f.steps.length - 1 && st.t >= 1)) stepTo(0);
      st.playing = true; $('#hw-play').textContent = '⏸ Pause';
    });
    $('#hw-step').addEventListener('click', () => {
      const f = flow(); if (!f) return;
      if (!stepTo(st.si + 1 < f.steps.length ? st.si + 1 : 0)) return;
      st.playing = 'once'; $('#hw-play').textContent = '▶ Play';
    });
    $('#hw-reset').addEventListener('click', resetFlow);

    const order = () => { const d = D[st.k]; return d.order.filter((id) => nmap(d)[id]); };
    function drawSay() {
      const d = D[st.k], o = order();
      if (st.di < 0) { $('#hw-dsay').innerHTML = ''; return; }
      const x = infoFor(d, o[st.di]);
      $('#hw-dsay').innerHTML = `<b>${st.di + 1}/${o.length} · ${xe(x.n.label)}</b> — <span style="color:var(--muted)">${xe(x.n.sub)}</span><br>🗣️ “${x.say || ''}”${st.di === o.length - 1 ? '<br><b style="color:var(--good)">Done. Now label the arrows, write the 🗄️ tables underneath and circle what breaks next.</b>' : ''}`;
    }
    function drawGo(i) {
      const o = order(); i = Math.max(-1, Math.min(o.length - 1, i));
      st.playing = false; st.si = -1; st.active = null; st.ghost = null; st.pt = null; narr();
      st.di = i; st.reveal = new Set(o.slice(0, i + 1)); st.cur = i >= 0 ? o[i] : null; st.sel = st.cur;
      side(); draw(); drawSay();
    }
    $('#hw-dstart').addEventListener('click', () => drawGo(0));
    $('#hw-dnext').addEventListener('click', () => drawGo(st.reveal ? st.di + 1 : 0));
    $('#hw-dprev').addEventListener('click', () => { if (st.reveal) drawGo(st.di - 1); });
    $('#hw-dall').addEventListener('click', () => { st.reveal = null; st.cur = null; st.di = -1; st.sel = null; $('#hw-dsay').innerHTML = ''; side(); draw(); });

    $('#hw-dl').addEventListener('click', () => {
      const svg = renderSVG(D[st.k], { diff: $('#hw-diff').checked, labels: $('#hw-lbl').checked });
      if (typeof Blob === 'undefined' || !window.URL || !URL.createObjectURL) return;
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      const a = document.createElement('a'); a.href = url; a.download = `gdrive-${st.k}.svg`; document.body.appendChild(a); a.click(); a.remove();
      ctx.timeout(() => URL.revokeObjectURL(url), 2000);
    });

    const keys = (ev) => {
      if (document.body.classList.contains('tour-on')) return;
      const tg = ev.target && ev.target.tagName, ty = ev.target && ev.target.type;
      if ((tg === 'INPUT' && ty !== 'checkbox') || tg === 'SELECT' || tg === 'TEXTAREA' || (ev.target && ev.target.isContentEditable)) return;
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      const i = ALL.indexOf(st.k), j = (i + (ev.key === 'ArrowRight' ? 1 : -1) + ALL.length) % ALL.length;
      load(ALL[j]);
    };
    document.addEventListener('keydown', keys);
    ctx.onCleanup(() => document.removeEventListener('keydown', keys));

    ctx.raf((ts) => {
      const dt = st.last ? Math.min(100, ts - st.last) : 16; st.last = ts;
      if (!st.playing || !st.pt) return;
      const speed = +$('#hw-speed').value || 1;
      st.t += dt * speed / 1300;
      placeDot();
      if (st.playing === 'once') { if (st.t >= 1) st.playing = false; return; }
      if (st.t >= 1.5) {
        if (!stepTo(st.si + 1)) { st.playing = false; $('#hw-play').textContent = '↻ Replay'; }
      }
    });

    load('hld');
  }

  function wireRecall(root) {
    const $ = (s) => root.querySelector(s);
    const rs = { k: 'hld', assign: {}, chips: [], chip: null, pick: null, checked: false, num: {} };
    function fresh() {
      const d = D[rs.k];
      rs.assign = {}; rs.chip = null; rs.pick = null; rs.checked = false; rs.num = {};
      d.nodes.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y)).forEach((n, i) => { rs.num[n.id] = i + 1; });
      rs.chips = d.nodes.map((n) => n.label);
      for (let i = rs.chips.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = rs.chips[i]; rs.chips[i] = rs.chips[j]; rs.chips[j] = t; }
      paint();
    }
    function paint() {
      const d = D[rs.k], filled = {}, used = {};
      Object.keys(rs.assign).forEach((id) => { filled[id] = rs.chips[rs.assign[id]]; used[rs.assign[id]] = 1; });
      $('#hwr-svg').innerHTML = renderSVG(d, { labels: false, recall: { num: rs.num, filled, checked: rs.checked, pick: rs.pick } });
      $('#hwr-chips').innerHTML = rs.chips.map((l, i) => `<button class="hwr-chip${used[i] ? ' used' : ''}${rs.chip === i ? ' sel' : ''}" data-ci="${i}">${xe(l)}</button>`).join('');
      if (rs.checked) {
        const ok = d.nodes.filter((n) => filled[n.id] === n.label).length;
        $('#hwr-score').innerHTML = `${ok} / ${d.nodes.length} correct ${ok === d.nodes.length ? '🎉' : ''}`;
        $('#hwr-score').style.color = ok === d.nodes.length ? 'var(--good)' : 'var(--warn)';
      } else $('#hwr-score').textContent = `${Object.keys(rs.assign).length} / ${d.nodes.length} placed`;
    }
    function place(id, ci) {
      Object.keys(rs.assign).forEach((k) => { if (rs.assign[k] === ci) delete rs.assign[k]; });
      rs.assign[id] = ci; rs.chip = null; rs.pick = null; rs.checked = false;
    }
    $('#hwr-svg').addEventListener('click', (ev) => {
      const g = ev.target.closest && ev.target.closest('.hn'); if (!g) return;
      const id = g.getAttribute('data-id');
      if (rs.chip != null) place(id, rs.chip);
      else if (rs.assign[id] != null && rs.pick !== id) { delete rs.assign[id]; rs.pick = id; rs.checked = false; }
      else rs.pick = rs.pick === id ? null : id;
      paint();
    });
    $('#hwr-chips').addEventListener('click', (ev) => {
      const b = ev.target.closest && ev.target.closest('.hwr-chip'); if (!b) return;
      const ci = +b.dataset.ci;
      if (rs.pick) place(rs.pick, ci); else rs.chip = rs.chip === ci ? null : ci;
      paint();
    });
    $('#hwr-check').addEventListener('click', () => { rs.checked = true; rs.pick = null; rs.chip = null; paint(); });
    $('#hwr-reveal').addEventListener('click', () => {
      const d = D[rs.k], usedIdx = {};
      rs.assign = {};
      d.nodes.forEach((n) => { const ci = rs.chips.findIndex((l, i) => l === n.label && !usedIdx[i]); usedIdx[ci] = 1; rs.assign[n.id] = ci; });
      rs.checked = true; rs.pick = null; rs.chip = null; paint();
    });
    $('#hwr-new').addEventListener('click', fresh);
    $('#hwr-pick').addEventListener('change', () => { rs.k = $('#hwr-pick').value; fresh(); });
    fresh();
  }


  CA.register({
    id: 'hld-whiteboard',
    section: 'framing',
    order: 40,
    title: 'Whiteboard HLD: Every Stage + Its Database',
    level: 'Expert',
    minutes: 50,
    labs: 2,
    tags: ['high level design', 'architecture diagram', 'whiteboard', 'interview', 'scaling stages', 'database schema', 'chunking', 'dedup', 'erasure coding', 'sync', 'multi-region'],
    summary: 'Interactive Google Drive architecture diagrams for S0–S5, the final interview HLD and five deep-dive boards (upload, download, sync, erasure coding, regions), each with a "Database & storage at this stage" panel showing tables, chunk index, blob tiers, keys, sizes and queries. Includes what-changed highlighting, animated flows, a drawing coach and a blank-whiteboard recall drill.',
    render(root, ctx) {
      root.innerHTML = STYLE + sIntro() + sExplorer() + sThumbs() + sCode() + sDialogue() + sMistakes() + sRecall() + sScenarios() + sFollowups() + sQuiz() + sTakeaways();
      wireExplorer(root, ctx);
      wireRecall(root);
    },
  });
})();
