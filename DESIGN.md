# Canonical design reference (single source of truth for all modules)

Every module, lab, diagram, tour and the mini server MUST use the stages, numbers, terminology and schemas below so the
course tells **one consistent story**. Numbers are interview-grade estimates; show derivations where a module uses them.

## Product scope
Google-Drive-like cloud file storage & sync: upload/download files of any size (up to 5 TB), folders, move/rename, desktop
+ mobile sync clients (offline, conflict handling), sharing (user/group/domain/link; viewer/commenter/editor; shared drives),
versions, trash, search (name + content), previews/thumbnails, activity & notifications, quotas.
Out of scope: Docs/Sheets editing internals (see the Docs course), payments.

Non-functional targets
| Target | Value |
|---|---|
| Durability | 11 nines (≥ 99.999999999 %/yr) — an acknowledged upload is never lost |
| Availability | 99.99 % reads/writes; degrade to read-only rather than fail |
| Upload ack | file visible in listing ≤ 1 s after last byte (p99 ≤ 3 s); metadata commit is the commit point |
| Download TTFB | p50 < 150 ms, p99 < 600 ms (cold blob < 1.5 s) |
| Sync latency | change on device A visible on device B: p50 < 3 s, p99 < 15 s |
| Listing a folder | p99 < 300 ms for 10 K children |
| Limits | 5 TB / file; chunk ≈ 4 MiB (client-side content-defined chunking avg 4 MiB, min 1, max 16); 5 M items / shared drive |

Unit facts: average file ≈ **1.5 MB** (heavy tail: median 200 KB, p99 200 MB); 100 files/user avg → 15 GB uncapped but **average
stored per active user ≈ 6 GB**; 30 % of bytes dedupe (identical content across users/versions) ; dedup+delta cuts version
overhead to ~15 %; read:write ≈ 10:1 by requests, ≈ 3:1 by bytes; 70 % of reads hit blobs < 30 days old (hot), 90 % of
bytes are cold (> 90 days untouched) → tiering.

## The six stages (use these exact names/numbers)

| Stage | Name | Users (MAU/DAU) | Uploads/s (peak) | Downloads/s (peak) | Metadata ops/s (peak) | Files | Logical bytes |
|---|---|---|---|---|---|---|---|
| S0 | One server, local disk | 100 / 50 | 0.1 | 1 | 5 | 10 K | 15 GB |
| S1 | App + DB + object store, chunked resumable uploads | 10 K / 3 K | 3 | 30 | 150 | 1 M | 1.5 TB |
| S2 | Stateless API tier + CDN + replicas, async workers | 1 M / 200 K | 150 | 1.5 K | 8 K | 100 M | 150 TB |
| S3 | Sharded metadata + content-addressed blob store (dedup) | 20 M / 5 M | 3 K | 30 K | 150 K | 5 B | 5 PB |
| S4 | Storage tiers, erasure coding, sync/notification fleet | 200 M / 50 M | 30 K | 300 K | 1.5 M | 80 B | 80 PB |
| S5 | Global: regions/cells, Spanner metadata, geo-replicated EC | 1 B / 250 M | 150 K | 1.5 M | 8 M | 500 B+ | 1 EB+ |

### What each stage adds / what breaks next
- **S0** — 1 VM: web app writes uploads to **local disk**, paths in a `files` table. Breaks: disk fills / loses data (no
  redundancy), a 2 GB upload times out and restarts from zero, single box SPOF, no sync.
- **S1** — **object store (S3/GCS-like) for bytes, Postgres for metadata**; **chunked, resumable uploads** (session id, 4 MiB
  chunks, `Content-Range`, idempotent chunk PUT, commit = one metadata transaction); signed URLs for direct-to-storage
  transfer; basic sync = polling `GET /changes?cursor`. Breaks: Postgres CPU on listings, API serving bytes, big folders,
  duplicate uploads waste space.
- **S2** — L7 LB, stateless API tier, **CDN for downloads**, Postgres primary + replicas, Redis (hot metadata, upload
  sessions, rate limits), **async workers** (Kafka/queue): thumbnails, virus scan, search index, activity. Long-poll/WebSocket
  notification service for sync. Breaks: single Postgres primary (writes, 100 M files, folder tree queries), duplicate bytes.
- **S3** — **metadata sharded** (Vitess/Citus, 64 shards by `owner_id`… plus `file_id`→shard directory; shared items via
  `shares` index sharded by `principal_id`); **content-addressed chunk store**: `chunk_id = sha256(content)`, refcounted,
  cross-user **dedup**; chunk index in a wide-column store; Zanzibar-style authz service; change feed (per-user monotonically
  increasing `change_id` log). Breaks: 3× replication cost at PB scale, hot shards (huge shared drives), GC complexity.
- **S4** — **tiering** (hot SSD/standard → warm → cold/archive), **erasure coding** (e.g. RS(10,4): 1.4× vs 3×) for warm/cold
  data (small/hot data 3× replicated), a **sync fleet** (millions of long-lived connections on edge gateways), batching,
  repair/scrubbing/rebalancing services, quotas, abuse/malware pipeline, **GC with mark-and-sweep + grace period**.
  Breaks: region outage, cross-continent latency, cost.
- **S5** — multi-region: each user/shared drive has a **home region** (metadata leader); **Spanner** for globally consistent
  metadata + ACL tuples; blobs EC-striped **across zones in-region + a geo-replica in a paired region** (RPO ≈ minutes for
  region loss; 11-nines needs geo-redundancy); **cells** to bound blast radius; edge/CDN caching worldwide; data residency.

## Terminology (use exactly)
file (item) vs folder, `file_id`, `parent_id`, **revision/version**, **chunk** (content-defined, ~4 MiB), `chunk_id` =
SHA-256 hex, **manifest** (ordered list of chunk ids = file content), **blob store / chunk store**, refcount, dedup, **upload
session** (`upload_id`), resumable upload, **commit**, change feed / `change_id` / **cursor**, sync client (device), **tombstone**
(deleted marker), trash, GC (mark-and-sweep + grace), **erasure coding** RS(k,m) (also "RS(10,4)"), replication factor, scrubber,
repair, home region, cell, outbox, signed URL, shared drive, ACL / relation tuple, quota.

## Database & storage layout at every stage (canonical)

### S0 — Postgres + local disk
```sql
CREATE TABLE users (id BIGSERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, quota_bytes BIGINT NOT NULL DEFAULT 16106127360, used_bytes BIGINT NOT NULL DEFAULT 0);
CREATE TABLE files (
  id          BIGSERIAL PRIMARY KEY,
  owner_id    BIGINT NOT NULL REFERENCES users(id),
  parent_id   BIGINT REFERENCES files(id),      -- NULL = root; folders are rows with is_folder
  name        TEXT NOT NULL,
  is_folder   BOOLEAN NOT NULL DEFAULT false,
  size_bytes  BIGINT, mime TEXT,
  disk_path   TEXT,                              -- /data/uploads/ab/cd/<uuid>  (bytes live on the VM's disk)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX files_parent ON files (owner_id, parent_id, name);
```
### S1 — chunked uploads, object store, versions, ACL
```sql
CREATE TABLE files (
  id UUID PRIMARY KEY, owner_id BIGINT NOT NULL, parent_id UUID, name TEXT NOT NULL, is_folder BOOLEAN NOT NULL DEFAULT false,
  head_version INT NOT NULL DEFAULT 0, size_bytes BIGINT, mime TEXT, trashed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, parent_id, name) WHERE trashed_at IS NULL);       -- partial unique (name uniqueness per folder)
CREATE TABLE file_versions (
  file_id UUID NOT NULL, version INT NOT NULL, size_bytes BIGINT NOT NULL, sha256 BYTEA NOT NULL,
  object_key TEXT NOT NULL,                     -- s3://drive-blobs/{file_id}/{version}   (whole object, S1 has no chunk store yet)
  created_by BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (file_id, version));
CREATE TABLE upload_sessions (
  id UUID PRIMARY KEY, file_id UUID, owner_id BIGINT NOT NULL, total_bytes BIGINT NOT NULL, chunk_size INT NOT NULL,
  received_bitmap BYTEA, state TEXT NOT NULL CHECK (state IN ('open','committed','aborted','expired')),
  expires_at TIMESTAMPTZ NOT NULL);              -- multipart upload id lives in object store; this row tracks progress
CREATE TABLE file_acl (file_id UUID, principal_type TEXT, principal_id TEXT, role TEXT, PRIMARY KEY (file_id, principal_type, principal_id));
CREATE TABLE changes (                            -- per-owner change feed (sync cursor)
  owner_id BIGINT NOT NULL, change_id BIGSERIAL, file_id UUID NOT NULL, kind TEXT NOT NULL, -- create|update|move|trash|delete|share
  created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (owner_id, change_id));
-- commit upload: one txn → INSERT file_versions, UPDATE files SET head_version, size, INSERT changes, UPDATE users.used_bytes
```
### S2 — + Redis, replicas, workers, derived data
`ALTER TABLE files ADD COLUMN thumb_state TEXT, ADD COLUMN scan_state TEXT;` `previews(file_id, version, kind, object_key, state)`,
`activity(owner_id, ts, actor_id, file_id, kind)`; Redis: `upl:{upload_id}` (received chunk set, TTL 24 h), `meta:{file_id}` (hot
metadata, TTL 5 min), `rl:{user}` rate limit; Kafka topics `file-changes` (key file_id), `scan-requests`, `preview-requests`,
`index-requests`, `notifications`; outbox table in Postgres. Replicas serve listings (lag budget 2 s; read-your-writes via
`min_change_id` token).
### S3 — sharded metadata + content-addressed chunk store
- **Sharded SQL (64 shards, key `owner_id`)**: `files`, `file_versions` (now holds `manifest_id`), `manifests(manifest_id PK, file_id, version,
  chunk_count, bytes)`, `manifest_chunks(manifest_id, idx, chunk_id, PRIMARY KEY (manifest_id, idx))`, `upload_sessions`, `changes`.
  `file_dir(file_id PK → owner_id, shard)` directory service for shared-item lookups; **`shares_by_principal(principal_id, file_id, role)`**
  sharded by principal ("Shared with me").
- **Chunk store**: object storage keyed by `chunk_id` (`gs://chunks/ab/cdef…`), plus **chunk index** in Bigtable/Cassandra:
  row key `{chunk_id}` → `refcount, bytes, storage_class, location(set of nodes/zone), created_at, last_seen`.
  Dedup check = `HEAD chunk_id` / index lookup before upload (client sends chunk hashes first: `POST /chunks:missing`).
- **Zanzibar tuples**: `('file','f1','viewer','user:42')`, `('file','f1','parent','folder:f0')`, `('folder','f0','editor','group:eng#member')`.
- Elasticsearch `files`: `file_id, name, content_text, mime, acl_principals[], owner, modified_at`. Change feed becomes Kafka + per-user log.
### S4 — tiering, EC, sync fleet
Chunk index gains `storage_class (hot|warm|cold)`, `ec_scheme ('3x'|'rs10_4')`, `stripe_id`, `shard_locations[]`;
`stripes(stripe_id, scheme, shards[14], state)`; `gc_candidates(chunk_id, first_zero_ref_at)` (grace 7 days);
`quotas(principal, used, limit)`; `sync_sessions` in a presence store (device → gateway, last_cursor). Hot tier = replicated 3×
SSD (chunks < 4 MiB read often); warm = RS(10,4) HDD; cold = RS(14,4)/archive.
### S5 — global
Spanner: `files`, `file_versions`, `manifests` INTERLEAVE IN PARENT `files`; `home_region`, `cell_id`; relation tuples on Spanner;
chunk index per region + geo-replica pointer (`replica_region`); stripes EC across 3+ zones; data residency policy per org.

## Mini-Drive server (practical lab)
`node server/index.js` → **http://localhost:7272** (also serves the course). Node ≥ 22 only (`node:sqlite`, `node:crypto`).
Content-defined/fixed chunking (client JS in the browser UI + `server/loadgen.js`), SHA-256 content addressing, SQLite metadata
(`files`, `file_versions`, `manifests`, `manifest_chunks`, `chunks` index with refcounts, `changes`, `upload_sessions`, `file_acl`),
N simulated storage nodes (directories) with replication or RS-style erasure (XOR parity k+1 is acceptable for the demo),
resumable uploads, dedup, sync cursor API, chaos (kill node, corrupt chunk, slow disk), scrubber/repair, GC.
