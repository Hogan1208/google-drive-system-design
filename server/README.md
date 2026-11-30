# mini-Drive — a runnable Google-Drive-style backend (zero npm dependencies)

One Node process (≥ 22.5, uses `node:sqlite`) that implements the Stage 1–4 slice of the course design:
resumable chunked uploads, content-addressed dedup, 3× replication (hot) and EC 4+1 (warm) over six "storage nodes"
(directories), versions/trash/sharing, a per-owner change feed (long-poll + SSE), and mark-and-sweep GC.

## Run

```bash
node server/index.js --reset     # wipe + seed server/data/, listen on http://localhost:7272
```

Flags: `--port`, `--nodes 6`, `--gc-grace <ms>` (60000), `--repair-after <ms>` (15000), `--cold-after <ms>` (300000), `--session-ttl <ms>`.

| URL | What |
|---|---|
| `/` and `/#/live-system-lab` | the course, with the live lab connected |
| `/server/app.html` | Drive app: browser chunking + SHA-256, per-chunk grid, resume, versions, two-device sync, conflict demo |
| `/server/dashboard.html` | nodes, placement matrix, chaos, background jobs, GC race demo, read-only SQL |

Tests and load: `node --test server/test/` (19 tests) · `node server/loadgen.js --clients 8 --files 6`.

## Guided experiments

1. App → **Generate 6 MiB random file**: chunk grid fills, one atomic commit.
2. **Generate duplicate of last**: all chunks purple (dedup hits), refcount 2.
3. Set "drop after 3 chunk PUTs" → **Arm failure** → upload → **Resume** (server keeps a received bitmap).
4. Dashboard: kill the node holding a chunk, download in the app, press **hash** — degraded read, hash still matches.
5. Kill a second node holding shards of a warm photo → 503 `chunk_unavailable` (EC 4+1 tolerates one loss).
6. **Corrupt a chunk**, run the scrubber → found 1 / repaired 1.
7. App → **Run offline-conflict demo** → "(conflict copy Device B)".
8. Dashboard: GC grace 0 → **dedup/GC race demo** → `chunks_missing`; grace 60 s → committed.

Invariant queries (must return 0 rows): orphan check and refcount drift (dashboard SQL presets).

## Real vs simulated (stages S1–S5)

| Here | Production |
|---|---|
| 6 directories, rendezvous placement | blob fleet with racks/zones (S3–S4) |
| EC k=4 + 1 XOR parity (1.25×) | Reed–Solomon / LRC, e.g. RS(10,4) = 1.4× (S4) |
| one SQLite file (WAL, one writer) | Postgres → Vitess/Citus shards (S3) → Spanner (S5) |
| upload session rows + received bitmap | Redis/DB sessions, chunks straight to the blob tier |
| per-owner `change_id` feed, long-poll + SSE | sharded journal + notification fleet (S4) |
| GC with grace + optional session pinning | same, batched and throttled across a fleet |
| repair waits 15 s | rate-limited minutes |

## API (JSON unless noted; `?user=alice|bob`, header `X-User`, `X-Device`)

- `GET /api/status` · `GET/POST /api/config` · `GET /api/log` · `POST /api/sql` (read-only)
- Uploads: `POST /api/uploads`, `GET /api/uploads/:id`, `PUT /api/uploads/:id/chunks/:hash[?class=warm]` (raw bytes), `POST /api/uploads/:id/commit`, `POST /api/chunks/missing`
- Files: `GET /api/files`, `GET /api/files/:id[/content|/versions|/manifest|/placement]` (content supports `Range`), `POST …/restore`, `…/share`, `…/unshare`, move/rename, trash/untrash/purge, `GET /api/trash`, `POST /api/trash/empty`, `GET /api/shared`
- Sync: `GET /api/changes?cursor=&wait=` (long-poll), `GET /api/devices`, `GET /api/notify` (SSE)
- Jobs/GC: `POST /api/jobs/:expire|gc|scrubber|repair|tiering/run`, `POST /api/gc`, `POST /api/gc/race-demo`
- Chaos: `POST /api/chaos/{kill,revive,slow,corrupt,fail-uploads,fail-commit,pause,reset}`, `GET /api/chaos/state`
