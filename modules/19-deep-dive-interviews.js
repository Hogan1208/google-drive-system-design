(function () {
  const { c, sim } = CA;
  const I = (t) => ({ who: 'i', text: t });
  const C = (t) => ({ who: 'c', text: t });
  const B = (t) => ({ who: 'bad', text: t });
  const G = (t) => ({ who: 'good', text: t });
  const N = (t) => ({ who: 'note', text: t });
  const L = (id, label) => `<a href="#/${id}">${label || id}</a>`;

  const SIGNALS = [
    ['scope', 'Scoping'],
    ['quant', 'Quantification'],
    ['trade', 'Trade-offs'],
    ['depth', 'Technical depth'],
    ['fail', 'Failure modes'],
    ['comm', 'Driving & communication'],
  ];
  const SIG_NAME = Object.fromEntries(SIGNALS);

  const DIAG_HLD = `
 Desktop / mobile / web client
   │  CDC chunker (~4 MiB) · local state DB · change cursor
   │  1) POST /uploads  2) POST /chunks:missing  3) PUT chunk → signed URL  4) POST :commit
   ▼
 Edge / API gateway ── authn, quota, rate-limit ──► Metadata service (control plane)
   │                                                  │  sharded SQL → Spanner (files, versions, manifests, changes)
   │ bytes (data plane)                               │  Zanzibar authz · file_dir · shares_by_principal
   ▼                                                  ▼
 Storage front-ends ──► Chunk store (sha256-addressed)     Change feed ─► notification gateways (50 M sockets)
   verify hash · write       │ chunk index (Bigtable: refcount, class, stripe)      └► workers: scan · thumbs · index
   hot 3× SSD / RS(10,4) HDD │ geo-replica in paired region · scrubber · repair · GC (mark+sweep, 7 d grace)`;

  const DIAG_DEDUP = `
 file ──CDC (Gear rolling hash, mask 2^22, min 1 / max 16 MiB)──► c1 c2 c3 … c250
                                   │
                    sha256 each ──► POST /chunks:missing {ids}  ──► [c3, c4]  (only these are uploaded)
                                   │
 commit txn:  manifest(m42) = [c1..c250] · refs++ · head_version++ · change_id++
                                   ▼
 chunk index row  c3 → {refcount 2, bytes 4.1M, class hot, stripe s9, last_seen}
 GC: refcount 0 for 7 d AND absent from live set AND not on hold → delete`;

  const DIAG_SHARD = `
 api ─► router ─► shard = f(owner_id) ──► SHARD 17: files · versions · manifests · changes (owner-local txn)
            │
            ├─► file_dir(file_id → owner_id, shard)         ← Bob opens Alice's file
            └─► shares_by_principal(principal_id → file_id)  ← "Shared with me" (sharded by principal)
 hot org drive → virtual shards: hash(folder_id) spreads children, a folder's children stay together`;

  const DIAG_SYNC = `
 Local FS ──watcher──► [local tree]  ┐
                       [base tree]  ─┼─ 3-way diff ─► ops queue (durable) ─► upload / apply
 Remote ──/changes?cursor──► [remote]┘
 push: change committed ─► feed ─► gateway nudge "cursor ≥ N" ─► client pulls ─► cursor persisted AFTER apply`;

  const DIAG_EC = `
 chunk container (128 MiB) ─► RS(10,4): d1..d10 + p1..p4  → 14 shards on 14 racks / 3 zones (≤ 2 per rack)
 read: any 10 shards decode · single-shard repair reads 10 (×10 amplification) · LRC cuts it to ~6
 scrubber: read all, verify CRC32C + sha256 monthly; mismatch → rebuild from stripe
 geo: async copy to paired region; manifest is "geo-safe" when all its chunks are replicated`;

  /* ================================================================== */
  /* PART 1 — three full transcripts                                     */
  /* ================================================================== */
  const TRANSCRIPTS = [
    {
      key: 'a',
      title: 'A · The full arc (60 min, staff)',
      len: 60,
      who: 'A calm, senior interviewer who lets you drive and probes the classic deep dives: chunking and dedup, metadata sharding, durability.',
      outcome: 'Strong hire at staff: drove the time plan, used numbers to decide, volunteered the dedup side channel and the GC race, and gave a crisp S0→S5 database evolution.',
      phases: [
        {
          t0: 0, t1: 5, label: 'Scope & non-functionals', sig: ['scope', 'comm'],
          goal: 'Bounded scope, explicit out-of-scope, per-path targets, a time plan.',
          scribble: 'Scoped in 4 min. Asked about sync clients and 5 TB files — both change the design. Out-of-scope list ✔ (Docs editing).',
          lines: [
            I(`Let's design Google Drive.`),
            C(`Quick scope, please correct me. <b>Core</b>: upload/download files up to 5 TB, folders, move/rename, desktop and mobile <b>sync</b> with offline, sharing (user/group/link, viewer/commenter/editor), versions and trash, search and previews. <b>Out</b>: Docs/Sheets editing internals, billing. Two questions that fork the design: is the sync client in scope, and is cross-user dedup allowed?`),
            I(`Sync is in. Dedup is allowed, but think about privacy. Non-functionals?`),
            C(`<b>Durability</b>: an acknowledged upload is never lost — 11 nines. <b>Availability</b> 99.99 %, degrading to read-only. <b>Upload</b>: visible in the listing ≤ 1 s after the last byte. <b>Sync</b>: p50 3 s, p99 15 s. <b>Listing</b> 10 K children p99 300 ms. I'll treat durability as non-negotiable and freshness of search and previews as relaxed.`),
            G(`Ranks the requirements and says what she will relax. Limits (5 TB, 5 M items) are used as levers later.`),
            B(`"It should be fast, scalable and reliable." No ranking, no numbers, nothing to design against.`),
          ],
        },
        {
          t0: 5, t1: 12, label: 'Estimation → decisions', sig: ['quant', 'trade'],
          goal: 'Numbers that change the architecture, not arithmetic for its own sake.',
          scribble: 'Said "225 GB/s can\'t go through API servers → signed URLs" before I asked. Separated bytes from metadata. Good.',
          lines: [
            I(`Give me the scale.`),
            C(`1 B MAU, 250 M DAU, ~6 GB average stored per active user → about <b>1 EB logical</b>; 500 B files. Peak <b>150 K uploads/s × 1.5 MB ≈ 225 GB/s</b> ingest, 1.5 M downloads/s, <b>8 M metadata ops/s</b>.`),
            I(`And what do those numbers tell you?`),
            C(`Three things. (1) 225 GB/s can't flow through the API tier → <b>signed URLs, direct-to-storage</b>. (2) Bytes and metadata scale differently: blobs are 1 EB of cold, throughput-bound data; metadata is ~0.5 PB but 8 M ops/s of transactions → two systems. (3) 90 % of bytes are cold and EC at 1.4× vs 3× saves 1.6 EB of raw disk — the largest cost lever.`),
            G(`Each number ends in a decision.`),
            B(`"So we need a lot of servers and a lot of storage." Arithmetic with no consequence.`),
          ],
        },
        {
          t0: 12, t1: 22, label: 'High-level design', sig: ['scope', 'depth', 'comm'],
          goal: 'Control plane vs data plane; life of an upload; the commit point.',
          scribble: 'Named the commit point and the idempotency key. Drew control/data planes. Asked which box to zoom into — drives well.',
          diagram: DIAG_HLD,
          lines: [
            I(`Walk me through uploading a 2 GB file.`),
            C(`Client chunks it with <b>content-defined chunking</b>, ~4 MiB average, hashes each with SHA-256. <code>POST /uploads</code> creates a session. <code>POST /chunks:missing</code> sends the ids and gets back only the chunks we don't have. The client PUTs those to <b>signed URLs</b> in parallel; the storage front-end verifies the hash. Then <code>:commit</code> is <b>one metadata transaction</b>: manifest, version row, head pointer, refcounts, change_id and quota.`),
            I(`When is it visible?`),
            C(`Exactly at that commit — the single visibility point. Before it, orphan chunks are invisible; they're garbage after a grace period. A retry with the same upload_id replays the same result. Everything slow — thumbnails, scanning, indexing — hangs off an outbox and runs after the commit.`),
            I(`Where would you like to dig in?`),
            C(`Chunking and dedup first, because that is where this system differs from a plain object store, then metadata sharding, then durability. I'd leave sync for minute 45 if time allows.`),
            G(`Proposes the deep dives and the order. Interviewer can relax.`),
          ],
        },
        {
          t0: 22, t1: 32, label: 'Deep dive: chunking & dedup', sig: ['depth', 'trade', 'fail'],
          goal: 'CDC, content addressing, refcounts, the privacy side channel, the GC race.',
          scribble: 'Volunteered the dedup side channel and the GC race. Gave proof-of-possession as the mitigation. Staff-level depth.',
          diagram: DIAG_DEDUP,
          lines: [
            I(`Why not fixed-size chunks?`),
            C(`One inserted byte shifts every later boundary, so a 1 GB file re-uploads in full. With a rolling hash the boundary is where <code>hash &amp; (2²²−1) == 0</code> — it follows the content, so only one or two chunks change. I bound it with min 1 MiB and max 16 MiB.`),
            I(`Cross-user dedup — what's the risk?`),
            C(`A side channel: if "chunk exists" returns instantly, an attacker confirms someone stores a specific file. Mitigations: dedup only within an org by default, <b>proof of possession</b> for cross-user hits (server asks for random byte ranges), uniform response timing, and post-ingest dedup the client can't observe.`),
            I(`How do you delete a chunk safely?`),
            C(`Refcount alone isn't safe: GC can see zero while a new upload dedups against that chunk. So: zero refs for <b>7 days</b>, then a conditional delete, plus a weekly <b>mark-and-sweep</b> over manifests to correct drift. And a kill switch if chunk 404s rise.`),
            G(`Names the race before being asked and gives a layered defence.`),
            B(`"We hash the file and check if we have it." Whole-file hash only, no chunking, no privacy, no GC.`),
          ],
        },
        {
          t0: 32, t1: 40, label: 'Deep dive: metadata sharding & DB at each stage', sig: ['depth', 'trade'],
          goal: 'Shard key, the second access pattern, the database at every stage.',
          scribble: 'Shard key chosen with the cross-shard query named. Evolution S0→S5 clean, each with the number that breaks it.',
          diagram: DIAG_SHARD,
          lines: [
            I(`How does the metadata database evolve?`),
            C(`<b>S0</b> one Postgres, bytes on local disk. <b>S1</b> object store for bytes; versions, upload_sessions, changes, ACL in Postgres. <b>S2</b> replicas, Redis, workers via an outbox. <b>S3</b> at ~150 K ops/s one primary dies → shard by <code>owner_id</code> into 64 shards. <b>S4/S5</b> Spanner with files/versions/manifests interleaved, home region per owner.`),
            I(`Why owner_id? What about shared folders?`),
            C(`List, upload and move are single-owner → one-shard transactions. The cost: Bob opening Alice's file. A <code>file_dir(file_id → shard)</code> directory answers that, and "Shared with me" is a separate index sharded by <b>principal</b>. Group shares are stored once and merged on read; I never expand a group at share time.`),
            I(`An org drive with 5 M items and 100 K users?`),
            C(`That would be one hot shard. Virtual shards: <code>hash(folder_id)</code> spreads the folders while a folder's children stay together, caches serve listings keyed by <code>list_revision</code>, and the 5 M item cap bounds the problem.`),
            G(`Admits what the shard key costs and has the escape hatches ready.`),
          ],
        },
        {
          t0: 40, t1: 48, label: 'Sync engine', sig: ['depth', 'fail'],
          goal: 'Change feed + cursors, three-way diff, conflicts, notification path.',
          scribble: 'Conflict copies, not locks. Cursor persisted after apply. Mentioned delete-safety thresholds.',
          diagram: DIAG_SYNC,
          lines: [
            I(`Two devices edit the same file offline.`),
            C(`Each upload carries its base version. The first commit wins; the second gets <b>412</b>. The client keeps its edit as a <b>conflict copy</b> and syncs both. No locks: offline devices can't hold them, and silent overwrite is worse than a duplicate.`),
            I(`How do 50 M devices learn about changes in 3 seconds?`),
            C(`Long-lived connections to edge gateways. The push carries no data, only "cursor ≥ N". The client pulls <code>/changes</code> and persists the cursor <i>after</i> applying. A missed push is repaired by the next poll, so the path is lossless by design.`),
            I(`What stops it deleting everything if a drive is unmounted?`),
            C(`A delete-safety threshold: if the diff says 50 %+ of files vanished, the client pauses and asks. The server also rate-limits deletes, and everything goes to trash for 30 days first.`),
            G(`Thinks about the worst-case user disaster, not just the happy path.`),
          ],
        },
        {
          t0: 48, t1: 56, label: 'Durability & multi-region', sig: ['fail', 'quant', 'trade'],
          goal: '11 nines with numbers, EC vs replication, region outage RPO/RTO.',
          scribble: 'Durability answer included correlated failures and scrubbing; did not just quote independent-disk maths. RPO honest.',
          diagram: DIAG_EC,
          lines: [
            I(`How do you get to 11 nines?`),
            C(`RS(10,4) across racks and zones tolerates any four shard losses; with a 6-hour repair window the independent-failure maths is absurdly small. What really limits durability is <b>correlated</b> events: a bad firmware batch, rack power, a buggy GC. So: ≤ 2 shards per rack, checksums on every shard, a monthly scrubber, prioritised repair, delayed deletes, and a geo-replica in a paired region.`),
            I(`Region goes down. RPO?`),
            C(`Metadata on Spanner with a home region and a quorum across zones: committed data survives. Blobs geo-replicate asynchronously, so the newest minutes may exist only in the lost region. I track replication lag per chunk — a version is "geo-safe" when all its chunks are replicated — and surface "recent changes may be unavailable" instead of pretending RPO is zero.`),
            G(`Honest RPO, a mechanism to measure it, and a user-visible behaviour.`),
            B(`"We replicate everything three times in three regions, so there is no data loss." Cost-blind and no replication lag.`),
          ],
        },
        {
          t0: 56, t1: 60, label: 'Wrap-up', sig: ['comm', 'trade'],
          goal: 'Summarise, risks, what you would build first.',
          scribble: 'Top three risks with mitigations, named the first quarter plan. Closed on time.',
          lines: [
            I(`We're nearly out of time. Summary?`),
            C(`Two planes: a metadata plane (owner-sharded, Spanner at S5, a single commit transaction) and a data plane (content-defined chunks, sha256-addressed, refcounted, EC across zones). Top risks: GC deleting live data (grace, two-source confirmation, kill switch), hot shared drives (virtual shards, caches, item cap), and the dedup side channel (proof of possession). First quarter: S1–S2 with the chunk abstraction in place so S3 needs no API change.`),
            N(`Ending with risks, mitigations and a build order is the clearest staff-vs-senior marker in the last 4 minutes.`),
          ],
        },
      ],
    },
    {
      key: 'b',
      title: 'B · The pushy storage interviewer (45 min, borderline → hire)',
      len: 45,
      who: 'A storage engineer who interrupts, challenges every assumption and asks "what happens when it fails?" after each answer.',
      outcome: 'Hire at senior, borderline staff: strong mechanisms, but needed prompting on the GC race and on EC repair amplification. Recovered well after pushback.',
      phases: [
        {
          t0: 0, t1: 6, label: 'Scope & numbers', sig: ['scope', 'quant'],
          goal: 'Fast scope under interruption.',
          scribble: 'Good numbers but did not rank NFRs until I asked. Recovered.',
          lines: [
            I(`Design Drive. You have 45 minutes, so be quick.`),
            C(`Upload, download, sync, sharing, versions. 1 B users, ~1 EB. Durability first, then availability, then latency.`),
            I(`How many chunks is that?`),
            C(`1 EB / 4 MiB ≈ 2.5×10¹¹ if every file were large. Small files make it more, so I'd pack small chunks into 128 MiB containers — a tiny object count is better for the index and for EC.`),
            G(`Answers the number and immediately states the design consequence.`),
          ],
        },
        {
          t0: 6, t1: 16, label: 'Upload path & commit', sig: ['depth', 'fail'],
          goal: 'The commit point and what happens on a crash at each step.',
          scribble: 'Idempotency by upload_id; did not mention quota reservation until prompted.',
          diagram: DIAG_HLD,
          lines: [
            I(`The server dies after the last chunk but before commit. Where's the file?`),
            C(`Chunks exist, no manifest points at them: invisible orphans. The client retries <code>:commit</code> with the same upload_id on another server; the session state is in SQL, so it just completes. If the client is gone, the session expires at 24 h and the chunks are collected after the 7-day grace.`),
            I(`And if commit succeeds but the response is lost?`),
            C(`Retry hits an already-committed session and the server replays the original version number.`),
            I(`Quota?`),
            B(`"We check quota at commit." Then 100 parallel uploads can each pass the check and overshoot.`),
            C(`Correction: reserve quota at session creation and convert to used at commit. Abort or expiry releases the reservation.`),
          ],
        },
        {
          t0: 16, t1: 28, label: 'Dedup & GC pushback', sig: ['depth', 'trade', 'fail'],
          goal: 'Pushback on refcounts and the privacy side channel.',
          scribble: 'Needed a hint on the GC race; then built the full layered defence. Privacy answer was good.',
          diagram: DIAG_DEDUP,
          lines: [
            I(`Refcount hits zero. Delete?`),
            B(`"Yes, decrement and delete when zero." Race with a concurrent dedup hit, drift after crashes — no grace period.`),
            I(`A dedup hit and your delete race. Walk it through.`),
            C(`Upload sees chunk X exists, skips uploading. GC sees refcount 0 and deletes X. Commit then points to a missing chunk — data loss. Defence: a 7-day grace, conditional delete on <code>refcount=0 AND last_seen &lt; now−7d</code>, the dedup path touches last_seen, and the commit verifies chunk existence. Plus a weekly mark-and-sweep.`),
            I(`And if your sweeper has a bug and deletes live chunks?`),
            C(`Two-stage deletion: mark pending-delete (still readable), wait, delete only if no reads and no new refs. Rate-limit to 0.1 % of keyspace a day, geo-replica applies deletes later, and alert on chunk 404 rate with an automatic halt.`),
            G(`When pushed twice the answer got better, not defensive.`),
          ],
        },
        {
          t0: 28, t1: 38, label: 'EC & repair', sig: ['depth', 'quant', 'trade'],
          goal: 'RS(10,4), repair amplification, tiering.',
          scribble: 'Initially said EC everywhere; after prompting separated hot (3×) from warm/cold. Repair ×10 mentioned late.',
          diagram: DIAG_EC,
          lines: [
            I(`Why not RS(10,4) for everything?`),
            C(`Small hot objects: reads need decoding and a repair reads 10× the lost shard. Hot data stays 3× replicated on SSD; warm RS(10,4); cold RS(14,4) or LRC. Containers, not tiny chunks, are what gets EC'd.`),
            I(`A rack dies. What do you do?`),
            C(`Placement ensures ≤ 2 shards per rack, so every stripe keeps ≥ 12 of 14: readable. Repair prioritises stripes with the least margin, reads 10 shards, writes to another failure domain, rate-limited so foreground reads don't suffer.`),
            N(`Hit all the mechanisms, but the amplification and priority ordering came after two prompts. That is the difference between "knows" and "has operated".`),
          ],
        },
        {
          t0: 38, t1: 45, label: 'Curveball & close', sig: ['comm', 'fail'],
          goal: 'Adapt to a new constraint at the end.',
          scribble: 'Handled "GDPR delete of deduplicated data" well. Closed without a risk summary.',
          lines: [
            I(`Curveball: a GDPR deletion request for a user whose chunks are deduplicated with others.`),
            C(`Delete the user's references now: manifests, versions, metadata, search entries, previews, caches. A chunk another user still references stays — it's no longer this user's personal data. Last reference → GC after grace. Backups and logs expire within a published window, and per-user envelope keys give crypto-shredding.`),
            I(`Time's up.`),
            N(`No closing summary — a missed chance to show judgement. Otherwise a solid senior/staff-borderline loop.`),
          ],
        },
      ],
    },
    {
      key: 'c',
      title: 'C · Sync-and-global focus (60 min, staff)',
      len: 60,
      who: 'A product-minded interviewer who cares about what users see: sync freshness, conflicts, global teams and outages.',
      outcome: 'Strong hire at staff: user-visible behaviour in every answer; honest about regional trade-offs; handled the 5 TB and 10 M-member curveballs.',
      phases: [
        {
          t0: 0, t1: 8, label: 'Scope, users & targets', sig: ['scope', 'quant', 'comm'],
          goal: 'Understand what users care about.',
          scribble: 'Led with user-visible targets (sync 3 s, no data loss). Asked about enterprise vs consumer.',
          lines: [
            I(`Design Drive for a global company of 200 K employees plus consumers.`),
            C(`That adds two things: <b>shared drives</b> with up to 5 M items and 100 K members, and <b>data residency</b>. I'll treat durability, sync freshness (p50 3 s) and "never silently lose a file" as the top three, and consumer and enterprise share one data plane with different policies.`),
            G(`Reframes the prompt into design-relevant constraints, in under two minutes.`),
          ],
        },
        {
          t0: 8, t1: 24, label: 'Sync engine deep dive', sig: ['depth', 'fail', 'trade'],
          goal: 'Change feed, local state, conflicts, notification fleet.',
          scribble: 'Excellent: three trees, cursor after apply, echo suppression, huge-folder notifications through a per-drive log.',
          diagram: DIAG_SYNC,
          lines: [
            I(`Walk me through what a desktop client actually stores.`),
            C(`A local SQLite: per path <code>(file_id, base_hash, local_mtime, size, remote_rev, state)</code> and a durable op queue. Three trees: local, <b>base</b> (last synced) and remote. Local-vs-base is local change, feed-vs-base is remote change, both = conflict. Without base you can't tell a local delete from a file never downloaded.`),
            I(`A shared drive with 100 K members changes. Does each of them get a feed entry?`),
            C(`No — that's a 100 K-row write per change. The drive has <b>one log</b>; members hold a cursor per subscribed log. A change sends one nudge to the online subset, batched. Offline members catch up on connect. The cost is a cursor per subscribed drive, so clients poll multiple logs in a single request.`),
            I(`Echo: the upload comes back as a remote change.`),
            C(`On commit the client records the new base version in its DB; when the feed delivers that version it equals base — no-op. I never rely on timestamps; I compare (size, hash).`),
            G(`Each answer states a mechanism, the cost of the mechanism, and the failure it prevents.`),
          ],
        },
        {
          t0: 24, t1: 38, label: 'Multi-region & residency', sig: ['trade', 'fail', 'depth'],
          goal: 'Home regions, failover, residency, cross-region sharing.',
          scribble: 'Enumerated every copy for residency (index, thumbnails, logs, backups) — rare. Failover with RPO per layer.',
          diagram: DIAG_EC,
          lines: [
            I(`EU employees must have all data in the EU.`),
            C(`Residency policy on the org binds the home region and the geo-replica to EU regions. Then I enumerate copies: metadata, blobs, <b>search index, thumbnails, activity logs, ML features, backups, caches</b>. The CDN may only hold short-TTL data in permitted jurisdictions. Cross-border admin access needs audited approval.`),
            I(`A Frankfurt user travels to Tokyo and edits.`),
            C(`Reads are local through the edge and replicas. Writes go to the Frankfurt home leader: ~250 ms RTT per commit. For chunk uploads that's invisible (parallel, async); for metadata-heavy ops like moving a folder it is noticeable. Re-homing a user is a copy-fence-flip migration, not worth it for a trip.`),
            I(`Frankfurt region fails.`),
            C(`Spanner's quorum keeps committed metadata. Blob replicas in the paired EU region are minutes behind, so the newest uploads may be missing: read-only mode first, serve what's geo-safe, and tell users which recent changes are unavailable. Uploads queue on the client.`),
            G(`Describes what users see during the failure.`),
          ],
        },
        {
          t0: 38, t1: 52, label: 'Curveballs', sig: ['comm', 'trade', 'fail'],
          goal: 'Adaptability: new constraints mid-design.',
          scribble: 'Curveball 1 (5 TB upload) and 2 (10 M-member folder) both handled with the existing primitives — no redesign.',
          lines: [
            I(`Someone uploads a 5 TB file over hotel Wi-Fi.`),
            C(`1.3 M chunks. The manifest is ~50 MB so I append it in pages as chunks complete and the final commit just seals the count and root hash. The session lasts days: expiry extends with progress, state lives in SQL not only Redis. Quota is reserved up front. Everything resumes from the server's received set.`),
            I(`A folder shared with 10 M members. They all get a notification.`),
            C(`One log for the folder; push a coalesced nudge to the ~5 % online, stagger email through a rate-limited notification service, and cap per-recipient notification rate. I'd also question the product: sharing with 10 M individuals is really "domain-wide", an ACL tuple on a group, not 10 M rows.`),
            G(`Reuses primitives, and pushes back on the product framing with a better model.`),
          ],
        },
        {
          t0: 52, t1: 60, label: 'Operating & wrap-up', sig: ['fail', 'comm'],
          goal: 'SLOs, rollout, risk.',
          scribble: 'Burn-rate alerts, canary uploads, cell rollout. Closed on risks.',
          lines: [
            I(`How do you know it's healthy?`),
            C(`End-to-end canaries: upload → listing time, sync latency across two devices, download TTFB. Durability leading indicators — scrub errors, repair backlog age, unreplicated-chunk count — page before users notice. Multi-window burn-rate alerts. Rollouts go one cell at a time.`),
            N(`Great closing: durability indicators over CPU graphs.`),
          ],
        },
      ],
    },
  ];

  /* ================================================================== */
  /* PART 2 — deep dives                                                 */
  /* ================================================================== */
  const DEEP = [
    {
      label: 'Chunking & dedup',
      title: 'Deep dive: chunking, content addressing and dedup',
      context: 'The question that separates a Drive design from "S3 plus a database". The interviewer wants the chunking algorithm, the dedup protocol, the refcount/GC story and the privacy risk.',
      lines: [
        I(`Design the chunking.`),
        C(`Content-defined: a Gear rolling hash over the stream; cut when <code>h &amp; (2²²−1) == 0</code>, so the average is 4 MiB; enforce min 1 MiB and max 16 MiB. Each chunk id is its SHA-256. A file is a <b>manifest</b>: ordered chunk ids and sizes.`),
        I(`CPU cost on a phone?`),
        C(`Gear hashing is one shift, add and table lookup per byte, ~1 GB/s on a laptop core and a few hundred MB/s on a phone. SHA-256 with hardware extensions is similar. For a 4 GB video that is seconds, and it's done once, in the background, with per-region cached results.`),
        I(`What does the server do on "chunks missing?"`),
        C(`Batch lookup (up to 1000 ids) in the chunk index — Bigtable keyed by chunk_id, uniformly distributed so no hotspots — behind a Bloom filter for "definitely absent". Returns only the missing ids.`),
        I(`Someone abuses that to probe for a leaked document.`),
        C(`Right, that's the side channel. For cross-user hits I require <b>proof of possession</b>: the server picks 3 random 4 KiB ranges, the client returns them or a salted hash. It also stops attackers who only know the hash. I rate-limit probes per account and keep default dedup within an org.`),
        I(`Isn't that costly? The client needs the bytes anyway.`),
        C(`Yes — it reads local bytes, not network. Upload bandwidth is saved (30 % of chunks), reads are cheap. And the alternative, uploading everything and deduplicating after ingest, hides the signal but costs the bandwidth.`),
        I(`Refcount drift?`),
        C(`Inevitable after crashes and retries, so refcounts are an optimisation. The truth is the manifests; a weekly mark-and-sweep recomputes live sets and fixes counts. Deletion needs three conditions: refcount 0, aged 7 days, not in the live set.`),
      ],
      diagram: DIAG_DEDUP,
      caption: 'Chunk → address → missing? → commit → refcounts → GC.',
      rubric: [
        ['Mechanism', 'CDC with a window, mask, min/max; sha256 ids; manifest = ordered ids'],
        ['Cost awareness', 'CPU per byte, bandwidth savings (≈30 %), index size (~10¹² rows)'],
        ['Adversarial thinking', 'Side channel, poisoning (verify hash server-side), proof of possession'],
        ['Failure modes', 'GC race, refcount drift, orphan chunks, small-file packing'],
      ],
      weak: '"Hash the whole file and skip the upload if we have it." Fixed 4 MiB blocks. Delete at refcount 0.',
      strong: 'Content-defined chunks → sha256 → <code>:missing</code> → manifest commit → refcounts + grace + mark-and-sweep. Names the side channel and poisoning attack and states the mitigation.',
      redFlags: ['"SHA-256 is secure so dedup is safe"', 'No chunk-size bounds', 'Deleting on refcount 0', 'Trusting the client-supplied hash'],
      twoMore: ['Small-file packing into 128 MiB containers', 'Convergent encryption vs per-user keys', 'Chunk-level compression before encryption', 'Dedup ratio measurement (shadow run before launch)'],
      links: ['chunking-dedup-blobstore', 'versioning-trash-gc'],
    },
    {
      label: 'Metadata sharding',
      title: 'Deep dive: sharding the metadata and the folder tree',
      context: 'Interviewers want a shard key, its cost, how shared items work, hot shared drives and how moves behave.',
      lines: [
        I(`Postgres is at 85 % CPU. What now?`),
        C(`Measure first: pg_stat_statements usually shows listings, change polling and ACL joins. Covering indexes and keyset pagination, replicas with read-your-writes tokens, Redis for hot metadata, move activity to an outbox pipeline. Only when the write primary saturates do I shard — it is a one-way door.`),
        I(`Shard key?`),
        C(`<code>owner_id</code>: list, upload, move and quota are single-owner, so they're one-shard transactions. Sharing breaks locality; I add <code>file_dir(file_id → shard)</code> and <code>shares_by_principal</code>.`),
        I(`Moving a folder from Alice's tree into a shared drive homed on another shard?`),
        C(`On sharded SQL: a saga — create the link in the destination, flip the parent pointer under an optimistic version, tombstone the source — with idempotent steps and a recovery job. On Spanner it's one transaction. In both cases I check for cycles by walking the target's ancestors inside the transaction.`),
        I(`One org-owned shared drive gets 200 K ops/s. That's one shard.`),
        C(`Virtual shards: 4096 vnodes mapped to physical shards, with <code>hash(folder_id)</code> choosing the vnode inside a drive. A folder's children stay together so listings remain a range scan. Caches keyed by <code>(folder_id, list_revision)</code> take the read load; no synchronous counters on the root.`),
        I(`Adjacency list or closure table?`),
        C(`Adjacency list. Moves are O(1), listing is an index range, and permission checks walk ≤ ~20 ancestors with caching. A closure table makes moving a 1 M-file folder millions of writes.`),
      ],
      diagram: DIAG_SHARD,
      caption: 'Every shard key is wrong for some query: file_dir and shares_by_principal are the escape hatches.',
      rubric: [
        ['Sequencing', 'Index → cache → offload → partition → shard; shard as a last resort'],
        ['Key reasoning', 'Names the dominant access pattern and the one it breaks'],
        ['Hot spots', 'Virtual shards, caches, no root counters'],
        ['Migration', 'Online: CDC, shadow reads, per-owner flip, rollback'],
      ],
      weak: '"Shard by file_id hash." Then folder listing scatters across all shards; or "just add read replicas".',
      strong: 'Owner-sharded with directory and principal index; cross-shard move as a saga (or Spanner txn); virtual shards for hot orgs; online migration plan.',
      redFlags: ['No second access pattern considered', 'Closure table for a move-heavy system', 'Global auto-increment change id', 'Offset pagination'],
      twoMore: ['Per-owner change_id in the same transaction', 'Folder aggregates (size, count) asynchronously', 'Partial unique index for names / duplicate-name policy', 'Resharding by vnode remap'],
      links: ['database-at-every-stage', 'metadata-folder-tree-scaling'],
    },
    {
      label: 'Sync engine',
      title: 'Deep dive: the sync engine',
      context: 'The most product-visible deep dive: local state, conflicts, renames, notification fleet, safety.',
      lines: [
        I(`How does a client know what changed?`),
        C(`Server side: a per-owner append-only <code>changes</code> log with a monotonic <code>change_id</code>. Client: <code>GET /changes?cursor=N</code> returns changes plus the next cursor. The cursor is persisted <b>after</b> the changes are applied, so a crash replays idempotent work instead of skipping it.`),
        I(`Why not modified-since?`),
        C(`Clock skew and ties lose events; deletes vanish; the log needs tombstones anyway. If the cursor is older than retention I return 410 and the client re-lists.`),
        I(`The user renames a 50 GB folder.`),
        C(`Files have ids. The watcher reports a rename; the client sends one <code>PATCH</code> on the folder (adjacency list: one row). If the OS doesn't give stable ids, delete+create pairs with the same chunk list are paired as moves — and even a miss costs nothing because every chunk dedups.`),
        I(`Conflict?`),
        C(`<code>If-Match: base_version</code>; 412 on mismatch; the loser becomes a conflict copy. No locks, no silent overwrite. Delete vs edit: edit wins (resurrect).`),
        I(`What about a bug that makes the client think everything was deleted?`),
        C(`Layers: client delete-safety threshold, server-side delete rate-limit, trash for 30 days, version-gated kill switch for a bad client release, and the local DB is rebuildable from server truth.`),
      ],
      diagram: DIAG_SYNC,
      caption: 'Three trees, a durable queue, and a cursor persisted after apply.',
      rubric: [
        ['State model', 'Base/local/remote trees, ids not paths, durable queue'],
        ['Correctness', 'Cursor after apply, idempotency, echo suppression'],
        ['User safety', 'Conflict copies, delete thresholds, trash'],
        ['Scale', 'Pushed nudges not data, per-drive logs, jittered reconnect'],
      ],
      weak: '"Poll every second for files modified after the last sync time; last write wins."',
      strong: 'Cursor log + three-way diff + conflict copies; notifications are data-free nudges; huge shares use per-drive logs; mass-delete protections.',
      redFlags: ['Timestamps as the source of truth', 'File locks for offline devices', 'Pushing file bytes over the notification socket', 'Advancing the cursor before applying'],
      twoMore: ['Debounce editors\' temp-file save patterns', 'FS-watcher overflow → full scan fallback', 'Selective sync / on-demand placeholders', 'Bandwidth throttling and battery'],
      links: ['sync-engine', 'notifications-activity-feed'],
    },
    {
      label: 'Durability & EC',
      title: 'Deep dive: durability and erasure coding',
      context: 'The promise of the product is "your files are never lost". Show maths, but also what actually dominates.',
      lines: [
        I(`Replication or erasure coding?`),
        C(`Both, by tier. Hot (30 days, small, read-heavy): 3× replicas on SSD. Warm: RS(10,4) on HDD, 1.4×. Cold: RS(14,4) or LRC. At 1 EB, EC saves ~1.6 EB of raw disk versus 3×.`),
        I(`What does EC cost?`),
        C(`Repair read amplification: rebuilding one shard reads 10. Degraded reads decode. Small objects don't stripe well — so chunks are packed into 128 MiB containers first. LRC adds local parities so most repairs read ~6.`),
        I(`Show me 11 nines.`),
        C(`Per-disk AFR 2 %, repair 6 h → p = 1.4×10⁻⁵ per shard per window. RS(10,4) loses data when 5 of 14 are gone in one window: C(14,5)·p⁵ ≈ 10⁻²¹. Independent maths is irrelevant; the real risks are <b>correlated</b>: bad firmware, a rack, a buggy deletion. So failure-domain placement, scrubbing, delayed deletes, and a geo-copy.`),
        I(`How do you know bits didn't rot?`),
        C(`CRC32C on every shard, sha256 = chunk_id end to end. The scrubber reads everything monthly (≈ 390 GB/s fleet-wide for 1 EB, ~1 % of disk IO) and rebuilds on mismatch. Corruption rate per hardware batch is a metric.`),
        I(`A zone is lost.`),
        C(`To survive a zone loss a zone may hold at most m=4 of the 14 shards, which needs ≥ 4 zones. With only 3 zones I'd either use RS(6,3) at 1.5× (3 per zone) or add geo-parity across regions. Hmm — I said ≤ 2 per rack earlier, but zones are the bigger failure domain, so the constraint is per domain at every level. That's the real EC-vs-zone trade-off.`),
        G(`Self-corrects on the placement arithmetic out loud — interviewers value that over a flawless-sounding wrong answer.`),
      ],
      diagram: DIAG_EC,
      caption: 'Placement is as important as the code: shards per failure domain ≤ m.',
      rubric: [
        ['Cost maths', '1.4× vs 3×, tiers, repair amplification'],
        ['Reliability maths', 'Binomial window, but names correlated failure as dominant'],
        ['Detection', 'Checksums, scrubber, repair priority, canaries'],
        ['Placement', 'Shards per rack/zone ≤ parity; zone-loss arithmetic'],
      ],
      weak: '"We store three copies so we get eleven nines."',
      strong: 'Tiered 3×/RS(10,4)/LRC; window maths; correlated-failure defences; scrubber + repair priority; zone arithmetic; geo-replica.',
      redFlags: ['EC for small hot objects', 'No placement constraint', 'Ignoring repair bandwidth', 'Equating replicas with durability'],
      twoMore: ['Container compaction cost', 'Disk generation mixing (SMR)', 'Delayed deletes and soft-delete windows', 'Restore drills'],
      links: ['multi-region-durability', 'reliability-security-observability'],
    },
    {
      label: 'Multi-region',
      title: 'Deep dive: multi-region, residency and failover',
      context: 'S5: home regions, Spanner, geo-replicated blobs, cells, data residency and honest RPO.',
      lines: [
        I(`How are users placed in regions?`),
        C(`Each owner and shared drive has a <code>home_region</code> holding the metadata leader and primary blobs; chosen at signup and constrained by residency policy. Reads are served from replicas and edge caches; writes go home.`),
        I(`RPO?`),
        C(`Layered. Metadata on Spanner across zones plus a witness: RPO ≈ 0 for committed data. Blobs replicate asynchronously to a paired region: minutes. So a commit is acked after in-region durability; the manifest is flagged geo-safe when its chunks are replicated. On a region loss the not-yet-safe versions may be unavailable, and I say so rather than claim zero.`),
        I(`Why not synchronous cross-region writes?`),
        C(`Adds 60–150 ms to every upload commit and couples availability of two regions. For chunk bytes I prefer async + a visible "at risk" window; for metadata commits Spanner already pays a quorum.`),
        I(`Blast radius?`),
        C(`Cells: self-contained API + metadata + workers slices, users mapped by a router. Config rollout goes one cell at a time. A poison account hurts 1/N of users. The cost is less statistical multiplexing and a directory for cross-cell shares.`),
        I(`Region outage: sequence of actions.`),
        C(`Detect (SLO burn + probes) → stop sending writes to the region → global LB drains → promote leaders → read-only for affected users while checking replica completeness → re-enable writes → client upload sessions resume → postmortem. Rehearsed quarterly.`),
      ],
      diagram: DIAG_EC,
      caption: 'Metadata: quorum. Blobs: async geo-replica with per-chunk lag tracking.',
      rubric: [
        ['Honesty', 'RPO per layer, no "zero data loss" claims'],
        ['Placement', 'Home region, residency, cross-region sharing path'],
        ['Blast radius', 'Cells, staged rollout, static stability'],
        ['Operations', 'Drain/promote runbook, drills, user-visible degradation'],
      ],
      weak: '"Active-active everywhere with eventual consistency; conflicts resolved by last write wins."',
      strong: 'Home region + Spanner + async geo blobs with measured lag; cells; residency as policy applied to every copy; rehearsed failover with read-only degrade.',
      redFlags: ['Zero RPO claims with async copies', 'Multi-leader file tree with LWW', 'Residency only for the primary DB', 'Global shared control plane'],
      twoMore: ['Edge cache residency', 'Cross-region share latency (200–400 ms cold)', 'Re-homing as copy-fence-flip', 'Cost of geo-replication (+1.4×)'],
      links: ['multi-region-durability', 'real-world-architectures'],
    },
  ];

  /* ================================================================== */
  /* PART 3 — branching "choose your answer" scenarios                    */
  /* ================================================================== */
  const LVL_PTS = { staff: 3, senior: 2, junior: 1, wrong: 0 };
  const BRANCH = [
    {
      id: 'dedup', title: 'Chunking & dedup', intro: 'Minute 22. The interviewer: "Let\'s talk about how you avoid storing duplicate bytes."', start: 'd1',
      nodes: {
        d1: { q: 'A user edits one paragraph in a 1 GB document and saves. How much do you upload?', sig: ['depth', 'quant'], next: 'd2', opts: [
          { lvl: 'staff', t: 'Only the changed chunks. Content-defined chunking (rolling hash, ~4 MiB avg) keeps boundaries stable around the edit, so 1–2 chunks differ. The client sends all chunk hashes, the server returns the missing ones, and we upload ~8 MB then commit a new manifest.', r: 'Good. And with fixed-size blocks?', w: 'Mechanism, outcome and the contrast.' },
          { lvl: 'senior', t: 'Just the changed blocks — we split files into blocks and only upload the ones that differ.', r: 'What if the edit inserted a few bytes at the start?', w: 'Correct idea, but fixed blocks all shift on an insert.', next: 'd1p' },
          { lvl: 'junior', t: 'The whole file; we replace the old version with the new one.', r: 'That is 1 GB for a typo.', w: 'No delta at all.', next: 'd1p' },
          { lvl: 'wrong', t: 'Upload a diff and keep it forever; the server applies diffs to rebuild the file.', r: 'Then every download replays a chain of diffs?', w: 'Diff chains are fragile and slow to read.', next: 'd1p' },
        ] },
        d1p: { q: '(Recovery) Insert 3 bytes at offset 0 of a file chunked into fixed 4 MiB blocks. What changes? What would you use instead?', sig: ['depth'], next: 'd2', opts: [
          { lvl: 'staff', t: 'Every block shifts by 3 bytes so every chunk hash changes — a full re-upload. Content-defined chunking cuts where a rolling hash matches a mask, so boundaries move with the content and only the first chunk or two change.', r: 'Right.', w: 'Spotted the failure mode and the fix.' },
          { lvl: 'senior', t: 'All blocks change; use smaller blocks.', r: 'Smaller blocks still all shift, just with more metadata.', w: 'Smaller blocks don\'t fix the shift problem.' },
          { lvl: 'junior', t: 'Only the first block changes.', r: 'The second block now starts 3 bytes earlier in the content…', w: 'Missed the shift.' },
          { lvl: 'wrong', t: 'Nothing, hashes are of the whole file.', r: 'Then why chunk at all?', w: 'Misses the premise.' },
        ] },
        d2: { q: 'The client sends chunk hashes first and the server says which exist. What is the security problem?', sig: ['fail', 'trade'], next: 'd3', opts: [
          { lvl: 'staff', t: 'It\'s an existence oracle: an attacker can confirm that someone stores a specific file, via the response or its timing. I\'d dedup within an org by default, require proof of possession for cross-user hits (random byte ranges), keep timing uniform, and rate-limit probes.', r: 'What does proof of possession not stop?', w: 'Named the attack and layered defences.' },
          { lvl: 'senior', t: 'Privacy: other users might learn which files exist. We could turn off cross-user dedup.', r: 'That costs ~20 % of savings. Alternatives?', w: 'Correct but gives up the benefit without options.', next: 'd2p' },
          { lvl: 'junior', t: 'Hash collisions could mix up two files.', r: 'SHA-256 collisions are not realistic. Think about who can see the response.', w: 'Wrong threat.', next: 'd2p' },
          { lvl: 'wrong', t: 'There is no problem; the hash reveals nothing about the content.', r: 'The hash is the key to a lookup the attacker controls.', w: 'Misses the oracle.', next: 'd2p' },
        ] },
        d2p: { q: '(Recovery) An attacker knows the SHA-256 of a leaked document. How do they test whether it is on Drive, and how do you stop them?', sig: ['fail'], next: 'd3', opts: [
          { lvl: 'staff', t: 'They submit that chunk id; a fast "exists" proves it. Require proof of possession so a bare hash isn\'t enough, plus per-account rate limits and uniform responses.', r: 'Good.', w: 'Closes the loop.' },
          { lvl: 'senior', t: 'Block users who check many hashes.', r: 'A single check is enough for the attack.', w: 'Rate limiting alone doesn\'t stop a targeted probe.' },
          { lvl: 'junior', t: 'Encrypt the hash in transit.', r: 'The attacker is a legitimate client.', w: 'TLS isn\'t the issue.' },
          { lvl: 'wrong', t: 'Use MD5 instead.', r: '…', w: 'No.' },
        ] },
        d3: { q: 'GC sees refcount 0 on chunk X while a new upload dedups against X. What goes wrong and how do you prevent it?', sig: ['fail', 'depth'], next: 'd4', opts: [
          { lvl: 'staff', t: 'The commit can point to a deleted chunk. Defences: zero refs for 7 days before candidacy, a conditional delete (refcount 0 AND last_seen older than grace), dedup touches last_seen, commit verifies existence, plus a weekly mark-and-sweep to repair drift and a kill switch on chunk 404 spikes.', r: 'Why 7 days?', w: 'Layered defence and a kill switch.' },
          { lvl: 'senior', t: 'Take a lock on the chunk while checking refcount.', r: 'Across a distributed index with crashing clients?', w: 'Locks leak and add latency; grace + conditional delete is simpler.', next: 'd3p' },
          { lvl: 'junior', t: 'Delete immediately at zero to save space.', r: 'And the race?', w: 'No awareness of the race.', next: 'd3p' },
          { lvl: 'wrong', t: 'Never delete anything.', r: 'At 1 EB growth? Budget?', w: 'Avoids the problem, ignores the cost.', next: 'd3p' },
        ] },
        d3p: { q: '(Recovery) A race exists between dedup and deletion. Name a mechanism that makes deletion safe without a distributed lock.', sig: ['depth'], next: 'd4', opts: [
          { lvl: 'staff', t: 'Time-based grace plus a conditional delete on (refcount, last_seen), with the dedup path refreshing last_seen — the delete can only win if nobody touched the chunk for a week.', r: 'Right.', w: 'No lock needed.' },
          { lvl: 'senior', t: 'Retry the commit if the chunk is missing.', r: 'The client already skipped the upload…', w: 'The client may not have the bytes any more.' },
          { lvl: 'junior', t: 'Run GC only at night.', r: 'Uploads happen at night too.', w: 'Doesn\'t remove the race.' },
          { lvl: 'wrong', t: 'Replicate the chunk.', r: 'Replicas get deleted too.', w: 'Unrelated.' },
        ] },
        d4: { q: 'Someone requests GDPR deletion. Their chunks are shared with other users through dedup. What do you do?', sig: ['trade', 'comm'], opts: [
          { lvl: 'staff', t: 'Delete every reference of theirs right away — metadata, versions, manifests, search entries, previews, caches. Chunks still referenced by others are no longer their data; the last reference triggers GC after grace. Backups and logs age out in a published window; per-user envelope keys allow crypto-shredding. Legal holds override and are logged.', r: 'Thank you — that completes the dedup deep dive.', w: 'Lists every copy and handles the exception.' },
          { lvl: 'senior', t: 'Remove the files and decrement refcounts.', r: 'What about the thumbnails, the search index and backups?', w: 'Misses derived copies.' },
          { lvl: 'junior', t: 'Mark the account deleted and hide the files.', r: 'That\'s hiding, not deleting.', w: 'Soft delete only.' },
          { lvl: 'wrong', t: 'We can\'t delete deduplicated data.', r: 'Regulators disagree.', w: 'Refusal is not an answer.' },
        ] },
      },
    },
    {
      id: 'shard', title: 'Metadata sharding', intro: 'Minute 32. The interviewer: "Your Postgres primary is saturated. Take it from here."', start: 's1',
      nodes: {
        s1: { q: 'The metadata primary is at 85 % CPU with 100 M files. What do you do first?', sig: ['trade', 'depth'], next: 's2', opts: [
          { lvl: 'staff', t: 'Measure: pg_stat_statements. Fix the top queries with covering indexes and keyset pagination, add replicas with read-your-writes tokens, cache hot metadata in Redis, move derived writes to an outbox pipeline. Shard only when write IOPS or the working set demand it.', r: 'And how do you know it\'s write-bound?', w: 'Sequenced options and knows sharding is a one-way door.' },
          { lvl: 'senior', t: 'Add read replicas and a cache.', r: 'And if the writes are the problem?', w: 'Reasonable but no measurement and no write story.', next: 's1p' },
          { lvl: 'junior', t: 'Shard immediately into 1000 shards.', r: 'What does that cost you?', w: 'Premature, irreversible.', next: 's1p' },
          { lvl: 'wrong', t: 'Switch to a NoSQL database.', r: 'Then folder moves and ACL transactions?', w: 'Gives up transactions blindly.', next: 's1p' },
        ] },
        s1p: { q: '(Recovery) Which signal tells you replicas will not help?', sig: ['depth'], next: 's2', opts: [
          { lvl: 'staff', t: 'Write saturation: WAL rate, checkpoint pressure and lock waits on the primary. Replicas only offload reads.', r: 'Right.', w: 'Correct signal.' },
          { lvl: 'senior', t: 'High CPU.', r: 'CPU from reads or writes?', w: 'Not specific.' },
          { lvl: 'junior', t: 'Disk space.', r: 'Unrelated to throughput.', w: 'Wrong metric.' },
          { lvl: 'wrong', t: 'Replica lag.', r: 'Lag is a result, not the cause.', w: 'Confuses symptom and cause.' },
        ] },
        s2: { q: 'You decide to shard. Pick the shard key.', sig: ['trade', 'depth'], next: 's3', opts: [
          { lvl: 'staff', t: 'owner_id: list, upload, move and quota are single-owner so they stay single-shard transactions. The second access pattern is sharing, so I add file_dir(file_id → shard) and shares_by_principal sharded by principal.', r: 'What about a company-wide shared drive?', w: 'Names the key, its cost and the escape hatches.' },
          { lvl: 'senior', t: 'file_id hash for even distribution.', r: 'Listing a folder then?', w: 'Even distribution but a folder\'s children scatter.', next: 's2p' },
          { lvl: 'junior', t: 'created_at, to keep recent data together.', r: 'All writes go to the newest shard.', w: 'Creates a write hotspot.', next: 's2p' },
          { lvl: 'wrong', t: 'Random shard per request.', r: 'Then you can\'t find anything.', w: 'No lookup path.', next: 's2p' },
        ] },
        s2p: { q: '(Recovery) With file_id-hash sharding, how many shards does "list folder F" touch?', sig: ['depth'], next: 's3', opts: [
          { lvl: 'staff', t: 'Potentially all of them — scatter-gather, with tail latency of the slowest. Owner-sharding makes it one shard.', r: 'Right.', w: 'Quantified the penalty.' },
          { lvl: 'senior', t: 'A few of them.', r: 'Children hash independently.', w: 'Underestimates.' },
          { lvl: 'junior', t: 'One.', r: 'Only if children share the shard key.', w: 'Wrong.' },
          { lvl: 'wrong', t: 'Zero, it\'s cached.', r: 'On a miss?', w: 'Dodges.' },
        ] },
        s3: { q: 'An organisation\'s shared drive (5 M items, 100 K active users) is on one shard and is hot. What now?', sig: ['fail', 'trade'], next: 's4', opts: [
          { lvl: 'staff', t: 'Virtual shards (e.g. 4096) mapped to physical; hash(folder_id) spreads folders while a folder\'s children stay together; cache listings keyed by (folder_id, list_revision); no synchronous counters on the root; keep the 5 M item cap.', r: 'And moving between virtual shards?', w: 'Multiple levers with the reason for each.' },
          { lvl: 'senior', t: 'Put a cache in front.', r: 'Writes?', w: 'Helps reads only.', next: 's3p' },
          { lvl: 'junior', t: 'Give it its own bigger server.', r: 'And when it outgrows that?', w: 'Vertical scaling dead-end.', next: 's3p' },
          { lvl: 'wrong', t: 'Tell the customer to split the drive.', r: 'That\'s a product decision, not an architecture.', w: 'Pushes the problem to the user.', next: 's3p' },
        ] },
        s3p: { q: '(Recovery) What write contention does a huge folder have, beyond the shard itself?', sig: ['depth'], next: 's4', opts: [
          { lvl: 'staff', t: 'Per-folder counters (child count, size) and the folder\'s list_revision row. Make aggregates async and let readers tolerate staleness.', r: 'Right.', w: 'Hot-row contention.' },
          { lvl: 'senior', t: 'Disk IO.', r: 'Be more specific.', w: 'Vague.' },
          { lvl: 'junior', t: 'Network.', r: '…', w: 'Unlikely.' },
          { lvl: 'wrong', t: 'None.', r: 'Every child insert updates the parent.', w: 'Missed.' },
        ] },
        s4: { q: 'Move folder A (1 M files) into folder B owned by another shard. Design it.', sig: ['depth', 'fail'], opts: [
          { lvl: 'staff', t: 'A saga with idempotent steps and a recovery job: write a link in the destination, flip the parent pointer under an optimistic version, tombstone the source, emit changes. Cycle check by walking B\'s ancestors in the transaction. With an adjacency list nothing per-child is rewritten; on Spanner it is one transaction.', r: 'Thank you.', w: 'Atomicity story, cycle check, O(1) cost.' },
          { lvl: 'senior', t: 'Copy the files to the other shard and delete the originals.', r: 'One million files?', w: 'Correct result, but O(n) and risky.' },
          { lvl: 'junior', t: 'Disallow cross-owner moves.', r: 'The product requires it.', w: 'Avoids the problem.' },
          { lvl: 'wrong', t: 'Update the path string on each file.', r: '1 M writes, non-atomic.', w: 'Materialised paths with rewrite.' },
        ] },
      },
    },
    {
      id: 'durable', title: 'Durability & multi-region', intro: 'Minute 48. The interviewer: "Durability is the promise. Convince me."', start: 'u1',
      nodes: {
        u1: { q: 'How do you reach 11 nines of durability?', sig: ['depth', 'quant'], next: 'u2', opts: [
          { lvl: 'staff', t: 'Erasure coding RS(10,4) spread across racks/zones with ≤ 4 shards per failure domain, fast prioritised repair, CRC and sha256 checks with a monthly scrubber, delayed deletes, and a geo-replica. The independent maths is astronomically good; the real limit is correlated failures and our own bugs.', r: 'What about EC for hot data?', w: 'Process, placement and honesty about correlated risk.' },
          { lvl: 'senior', t: 'Replicate three times across zones.', r: 'What does that cost at 1 EB, and what about silent corruption?', w: 'Works but costly and no detection story.', next: 'u1p' },
          { lvl: 'junior', t: 'RAID on every server.', r: 'RAID protects one machine, not a rack or a zone.', w: 'Wrong failure domain.', next: 'u1p' },
          { lvl: 'wrong', t: 'Daily backups to tape.', r: 'RPO of a day isn\'t "never lost".', w: 'Backups ≠ durable acks.', next: 'u1p' },
        ] },
        u1p: { q: '(Recovery) 3× replication at 1 EB logical vs RS(10,4). What\'s the raw capacity difference?', sig: ['quant'], next: 'u2', opts: [
          { lvl: 'staff', t: '3 EB versus 1.4 EB — EC saves 1.6 EB of raw disk, at the price of 10× repair reads and decode on degraded reads.', r: 'Right.', w: 'Number and trade-off.' },
          { lvl: 'senior', t: '3 versus 2.', r: 'RS(10,4) is 14/10.', w: 'Wrong ratio.' },
          { lvl: 'junior', t: 'No difference.', r: 'Check the parity maths.', w: 'Wrong.' },
          { lvl: 'wrong', t: 'EC uses more space.', r: 'Opposite.', w: 'Wrong.' },
        ] },
        u2: { q: 'A rack with 2 shards of many stripes dies. What happens next?', sig: ['fail', 'depth'], next: 'u3', opts: [
          { lvl: 'staff', t: 'Placement caps shards per rack at 2, so every stripe still has ≥ 12 of 14 → fully readable. The repair service prioritises stripes with the least margin, reads 10 shards, rebuilds elsewhere in a different failure domain, throttled so foreground reads aren\'t hurt.', r: 'And if two racks die?', w: 'Placement constraint plus prioritised repair.' },
          { lvl: 'senior', t: 'We rebuild the data from parity.', r: 'In what order, and how fast?', w: 'No prioritisation.', next: 'u2p' },
          { lvl: 'junior', t: 'Wait for the rack to come back.', r: 'If it doesn\'t?', w: 'Reduces margin for hours.', next: 'u2p' },
          { lvl: 'wrong', t: 'Nothing; the data is replicated.', r: 'On what?', w: 'Hand-wave.', next: 'u2p' },
        ] },
        u2p: { q: '(Recovery) Which stripes do you repair first?', sig: ['depth'], next: 'u3', opts: [
          { lvl: 'staff', t: 'Those that lost the most shards (smallest remaining margin) — a stripe at 11 of 14 before one at 13 of 14.', r: 'Right.', w: 'Risk-ordered.' },
          { lvl: 'senior', t: 'Oldest first.', r: 'Age isn\'t risk.', w: 'Wrong order.' },
          { lvl: 'junior', t: 'Random.', r: 'Margin matters.', w: 'No order.' },
          { lvl: 'wrong', t: 'The biggest files.', r: '…', w: 'No.' },
        ] },
        u3: { q: 'The newest region loses its building. What\'s your RPO and what do users see?', sig: ['fail', 'trade', 'comm'], next: 'u4', opts: [
          { lvl: 'staff', t: 'Metadata (Spanner quorum across zones plus witness) keeps committed data. Blobs replicate asynchronously, so the newest minutes may be missing: I track per-chunk replication lag, flag versions as geo-safe, go read-only for affected users, and show which recent changes are unavailable. Client upload queues resume.', r: 'Would you make it synchronous?', w: 'Honest RPO per layer and user-visible behaviour.' },
          { lvl: 'senior', t: 'RPO is zero because we replicate to another region.', r: 'Synchronously or asynchronously?', w: 'Overclaims.', next: 'u3p' },
          { lvl: 'junior', t: 'We restore from backup.', r: 'RTO?', w: 'Slow and lossy.', next: 'u3p' },
          { lvl: 'wrong', t: 'Users retry later.', r: 'Their data?', w: 'Ignores loss.', next: 'u3p' },
        ] },
        u3p: { q: '(Recovery) What does synchronous cross-region blob replication cost?', sig: ['trade'], next: 'u4', opts: [
          { lvl: 'staff', t: 'Every upload commit waits for the remote copy (+60–150 ms), and the availability of a commit depends on two regions. I prefer async plus a measured at-risk window, with sync as an opt-in for premium tiers.', r: 'Right.', w: 'Latency and availability coupling.' },
          { lvl: 'senior', t: 'More bandwidth.', r: 'And latency?', w: 'Incomplete.' },
          { lvl: 'junior', t: 'Nothing.', r: 'Speed of light?', w: 'Wrong.' },
          { lvl: 'wrong', t: 'It removes the need for backups.', r: 'Deletes replicate too.', w: 'Wrong.' },
        ] },
        u4: { q: 'EU customer demands residency. What exactly do you constrain?', sig: ['scope', 'fail'], opts: [
          { lvl: 'staff', t: 'A policy on the org: home region and geo-replica in EU regions, and every derived copy — search index, thumbnails, activity logs, caches, backups, exports. Short-TTL edge caching only where permitted; audited cross-border admin access; cross-region sharing may be blocked or gated by policy.', r: 'Thank you.', w: 'Enumerated every copy.' },
          { lvl: 'senior', t: 'Pin the database and bucket to the EU.', r: 'And the search index and backups?', w: 'Misses derived data.' },
          { lvl: 'junior', t: 'Use an EU CDN.', r: 'The origin?', w: 'Partial.' },
          { lvl: 'wrong', t: 'Encrypt everything; then location doesn\'t matter.', r: 'Not legally.', w: 'Misreads the requirement.' },
        ] },
      },
    },
  ];

  const MOMENTS = [
    ['Estimation', '"A lot of servers"', '225 GB/s ingest → signed URLs; bytes (1 EB) vs metadata (0.5 PB, 8 M ops/s) are different systems'],
    ['Chunking', 'Fixed 4 MiB blocks', 'CDC with mask, min/max; explains the insert-shift problem'],
    ['Dedup', 'Whole-file hash', 'Chunk-level, missing-chunks protocol, privacy side channel, proof of possession'],
    ['GC', 'Delete at refcount 0', 'Grace period, conditional delete, mark-and-sweep reconciliation, kill switch'],
    ['Shard key', '"Hash of file_id"', 'owner_id with file_dir and shares_by_principal; names the broken query'],
    ['Folder tree', 'Closure table for speed', 'Adjacency list; moves are O(1); caches for ancestors'],
    ['Sync', 'Poll modified-since', 'Cursor log, three-way diff, conflict copies, data-free nudges'],
    ['Durability', '"3 copies = 11 nines"', 'Window maths + correlated failures + scrubber + repair priority + geo'],
    ['Region loss', '"No data loss"', 'RPO per layer; read-only degrade; geo-safe flag per version'],
    ['Close', 'Stops talking when time runs out', 'Summary, top three risks with mitigations, first-quarter plan'],
  ];

  /* ================================================================== */
  /* Render helpers                                                      */
  /* ================================================================== */
  const mm = (m) => String(Math.floor(m)).padStart(2, '0') + ':' + String(Math.round((m % 1) * 60)).padStart(2, '0');
  const SEG_COL = ['#3b82f6', '#06b6d4', '#8b5cf6', '#a855f7', '#f97316', '#ef4444', '#eab308', '#22c55e', '#64748b'];
  const SIGS_LIST = SIGNALS;

  function renderTranscript(t) {
    const tl = t.phases.map((p, i) => `<button class="dd-tlseg" data-jump="dd-ph-${t.key}-${i}" style="flex:${p.t1 - p.t0};background:${SEG_COL[i % SEG_COL.length]}33;border-color:${SEG_COL[i % SEG_COL.length]}" title="${p.label}"><span class="mono">${mm(p.t0)}</span> ${p.label}</button>`).join('');
    return `${c.callout('info', 'Interviewer style', `${t.who}<br><b>Outcome:</b> ${t.outcome}`)}
      <div class="small muted">Phase timeline — click a phase to jump to it (${t.len} minutes):</div>
      <div class="dd-tl">${tl}</div>
      ${t.phases.map((p, i) => `<div class="dd-phase" id="dd-ph-${t.key}-${i}">
        <div class="dd-ts">⏱ ${mm(p.t0)} – ${mm(p.t1)} · scores: ${p.sig.map((s) => SIG_NAME[s]).join(', ')}</div>
        <h3>${p.label}</h3>
        <p class="small muted"><b>Goal:</b> ${p.goal}</p>
        ${c.dialogue(p.lines)}
        ${p.diagram ? c.diagram(p.diagram, 'Drawn on the whiteboard during this phase.') : ''}
        <div class="dd-scribble">🗒️ <b>Interviewer's private note:</b> ${p.scribble}</div>
      </div>`).join('')}`;
  }

  function renderDeep(d) {
    return `<h3>${d.title}</h3>
      <p class="muted">${d.context}</p>
      ${c.dialogue(d.lines, 'Pushback chain — ' + d.label)}
      ${c.diagram(d.diagram, d.caption)}
      ${c.callout('key', 'Hidden rubric for this deep dive', c.table(['Signal', 'What a staff answer shows'], d.rubric.map((r) => ['<b>' + r[0] + '</b>', r[1]])))}
      ${c.table(['', 'Answer'], [['<span class="bad">Weak</span>', d.weak], ['<span class="good">Strong</span>', d.strong]])}
      <div class="grid-2">
        ${c.callout('danger', 'Red flags', '<ul>' + d.redFlags.map((x) => '<li>' + x + '</li>').join('') + '</ul>')}
        ${c.callout('tip', 'Two more minutes? Mention…', '<ul>' + d.twoMore.map((x) => '<li>' + x + '</li>').join('') + '</ul>')}
      </div>
      <p class="small muted">Go deeper: ${d.links.map((l) => L(l)).join(' · ')}</p>`;
  }

  const RUBRIC_ROWS = [
    ['Scoping', 'Lists features; asks many questions', 'Proposes scope, out-of-scope and per-path NFRs in &lt; 5 min; asks the 2–3 questions that fork the design (sync? 5 TB? cross-user dedup?)', 'Also frames what <i>not</i> to build for the business and why'],
    ['Quantification', 'Computes QPS and storage', 'Turns numbers into decisions (225 GB/s → signed URLs; 1.4× vs 3× → EC; 8 M ops/s → shard)', 'Cost per user / per region; capacity headroom and failover doubling'],
    ['Trade-offs', 'Lists pros/cons', 'Picks, gives the flip condition (CDC vs fixed, replication vs EC, async vs sync geo-copy)', 'Sequences decisions over quarters; reversibility and one-way doors'],
    ['Technical depth', 'Knows the names (CDC, Bigtable, RS)', 'Walks a rolling-hash cut, a commit transaction, a refcount race, an EC repair — precisely', 'Spots second-order effects (orphan chunks, container compaction, hot shared drives)'],
    ['Failure modes', 'Answers when asked', 'Raises GC races, lost commit acks, region loss and correlated failures <i>before</i> being asked, with RPO/RTO', 'Drills, invariant monitoring, blast radius (cells), delayed deletes'],
    ['Driving & communication', 'Follows the interviewer', 'Time plan, signposts, proposes deep dives, checks in, closes with risks', 'Handles adversarial pushback calmly; disagrees with evidence'],
  ];

  CA.register({
    id: 'deep-dive-interviews',
    section: 'interview',
    order: 190,
    title: 'Deep-Dive Interviews: Design Google Drive',
    level: 'Expert',
    minutes: 90,
    labs: 4,
    tags: ['interview', 'staff', 'mock', 'deep dive', 'chunking', 'dedup', 'sharding', 'sync', 'durability', 'erasure coding', 'multi-region'],
    summary: 'Three full staff-level mock "Design Google Drive" interviews with phase timelines, five pushback deep dives (chunking/dedup, metadata sharding, sync, durability/EC, multi-region), the hidden rubric, weak-vs-strong answers, and a branching choose-your-answer lab with scoring.',
    render(root, ctx) {
      root.innerHTML = `
<style>
.m-deep-dive-interviews .dd-tl { display: flex; gap: 3px; margin: 6px 0 14px; }
.m-deep-dive-interviews .dd-tlseg { border: 1px solid var(--border); border-radius: 6px; color: var(--text); font: inherit; font-size: 0.72em; padding: 6px 4px; cursor: pointer; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; }
.m-deep-dive-interviews .dd-tlseg:hover { filter: brightness(1.4); }
.m-deep-dive-interviews .dd-phase { border-left: 3px solid var(--accent2); padding-left: 12px; margin: 18px 0; scroll-margin-top: 70px; }
.m-deep-dive-interviews .dd-phase.dd-flash { animation: ddflash 1.4s ease-out; }
@keyframes ddflash { 0% { background: #a78bfa33; } 100% { background: transparent; } }
.m-deep-dive-interviews .dd-ts { font-family: var(--mono); color: var(--accent); font-size: 0.82em; }
.m-deep-dive-interviews .dd-scribble { margin: 8px 0; padding: 8px 12px; border: 1px dashed #eab30888; border-radius: 8px; background: #1f1a08; font-size: 0.9em; }
.m-deep-dive-interviews .dd-pl { display: grid; grid-template-columns: 1.5fr 1fr; gap: 14px; }
@media (max-width: 960px) { .m-deep-dive-interviews .dd-pl { grid-template-columns: 1fr; } }
.m-deep-dive-interviews .dd-box { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; background: var(--bg2); }
.m-deep-dive-interviews .dd-feed { max-height: 380px; min-height: 220px; overflow-y: auto; }
.m-deep-dive-interviews .dd-ptl { position: relative; display: flex; gap: 2px; height: 30px; margin: 8px 0 4px; }
.m-deep-dive-interviews .dd-ptl button { border: 1px solid var(--border); border-radius: 5px; color: var(--text); font: inherit; font-size: 0.68em; cursor: pointer; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; padding: 0 3px; }
.m-deep-dive-interviews .dd-ptl button.cur { outline: 2px solid var(--warn); }
.m-deep-dive-interviews .dd-head { position: absolute; top: -4px; bottom: -4px; width: 2px; background: var(--warn); pointer-events: none; transition: left 0.3s; }
.m-deep-dive-interviews .dd-clock { font-family: var(--mono); font-size: 1.6em; font-weight: 800; }
.m-deep-dive-interviews .dd-sigrow { display: grid; grid-template-columns: 150px 1fr 40px; gap: 8px; align-items: center; margin: 4px 0; font-size: 0.85em; }
.m-deep-dive-interviews .dd-bar { height: 10px; background: #1e293b; border-radius: 6px; overflow: hidden; }
.m-deep-dive-interviews .dd-bar > div { height: 100%; background: linear-gradient(90deg, #6366f1, #22c55e); transition: width 0.4s; }
.m-deep-dive-interviews .dd-notes { max-height: 200px; overflow-y: auto; font-size: 0.85em; }
.m-deep-dive-interviews .dd-notes div { border-bottom: 1px dashed var(--border); padding: 4px 0; }
.m-deep-dive-interviews .dd-yourturn { border: 1px dashed var(--accent); border-radius: 8px; padding: 8px 10px; margin: 6px 0; color: var(--accent); }
.m-deep-dive-interviews .dd-opts { display: grid; gap: 8px; margin: 10px 0; }
.m-deep-dive-interviews .dd-opt { text-align: left; background: var(--bg2); border: 1px solid var(--border); color: var(--text); border-radius: 8px; padding: 9px 12px; cursor: pointer; font: inherit; font-size: 0.9em; }
.m-deep-dive-interviews .dd-opt:hover { border-color: var(--accent); }
.m-deep-dive-interviews .dd-trans { max-height: 420px; overflow-y: auto; }
.m-deep-dive-interviews .lvl-staff { color: var(--good); } .m-deep-dive-interviews .lvl-senior { color: var(--accent); }
.m-deep-dive-interviews .lvl-junior { color: var(--warn); } .m-deep-dive-interviews .lvl-wrong { color: var(--bad); }
.m-deep-dive-interviews .ck-row { display: grid; grid-template-columns: 110px 1fr; gap: 8px; align-items: center; margin: 4px 0; font-size: 0.8em; }
.m-deep-dive-interviews .ck-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 900px) { .m-deep-dive-interviews .ck-grid { grid-template-columns: 1fr; } }
.m-deep-dive-interviews .ec-stripe { display: flex; gap: 4px; flex-wrap: wrap; margin: 8px 0; }
.m-deep-dive-interviews .ec-sh { width: 44px; height: 44px; border-radius: 8px; border: 2px solid var(--border); background: var(--panel2); color: var(--text); font: inherit; font-size: 0.72em; cursor: pointer; display: flex; flex-direction: column; align-items: center; justify-content: center; }
.m-deep-dive-interviews .ec-sh.par { border-style: dashed; }
.m-deep-dive-interviews .ec-sh.dead { background: #2a0d0d; border-color: var(--bad); text-decoration: line-through; opacity: 0.7; }
.m-deep-dive-interviews .ec-sh.rebuilt { border-color: var(--good); }
</style>
<p class="lead">"Design Google Drive" is decided in the deep dives. This page gives you three complete mock interviews with a phase timeline and the interviewer's private notes, five pushback chains (chunking and dedup, metadata sharding, the sync engine, durability and erasure coding, multi-region), the hidden rubric, weak-vs-strong answers, and four labs: a transcript player, a chunking simulator with a real rolling hash, a durability calculator, and a branching choose-your-answer interview with scoring.</p>

<h2>How to use this module</h2>
${c.steps([
  { title: 'Watch the shape', html: 'Read <b>Transcript A</b> once. Notice: scope → numbers → high-level design in 22 minutes, then deep dives where the level is decided.' },
  { title: 'Practise out loud', html: 'Open <b>Lab 1</b> in practice mode. Candidate answers stay hidden until you have said yours aloud.' },
  { title: 'Break things', html: 'Use <b>Lab 2</b> to feel why content-defined chunking beats fixed blocks, and <b>Lab 3</b> to see what really drives durability.' },
  { title: 'Get scored', html: 'Run all three scenarios in <b>Lab 4</b>. Re-read the deep dive for your weakest signal.' },
])}
${c.table(['Time (60 min)', 'Phase', 'What you must produce'], TRANSCRIPTS[0].phases.map((p) => [`<span class="mono">${mm(p.t0)}–${mm(p.t1)}</span>`, `<b>${p.label}</b>`, p.goal]))}
${c.callout('key', 'What actually decides the level', `<ul>
<li><b>Senior</b>: a correct, complete design; handles follow-ups when asked.</li>
<li><b>Staff</b>: drives; quantifies before choosing; picks trade-offs and states when they flip; finds failure modes <i>before</i> being asked; talks about migration and operations.</li>
<li><b>Senior staff</b>: all that, plus cost, team boundaries, sequencing over quarters and what not to build.</li></ul>`)}

<h2>The hidden rubric</h2>
<p>Interviewers fill in a form with roughly these six signals. They write evidence (quotes), not impressions. Give them quotable sentences.</p>
${c.table(['Signal', 'Senior looks like', 'Staff looks like', 'Senior staff adds'], RUBRIC_ROWS.map((r) => ['<b>' + r[0] + '</b>', r[1], r[2], r[3]]))}
${c.callout('tip', 'Quotable sentences the interviewer writes down', `<ul>
<li>"225 GB/s can't go through the API tier, so uploads go direct to storage on signed URLs."</li>
<li>"The commit is the only visibility point; chunks without a manifest are orphans for the GC."</li>
<li>"Refcount zero isn't a delete: seven days of grace, a conditional delete and a mark-and-sweep."</li>
<li>"Every shard key is wrong for some query — owner_id breaks sharing, so I add file_dir and shares_by_principal."</li>
<li>"Independent-disk maths gives absurd nines; correlated failures are the real risk."</li></ul>`)}

<h2>Three full mock interviews</h2>
<p>Same question, three interviewers. <b>A</b> lets you drive, <b>B</b> is a pushy storage engineer, <b>C</b> is product-minded and throws curveballs. Each phase ends with the interviewer's private note — the hidden rubric in action.</p>
${c.tabs(TRANSCRIPTS.map((t) => ({ label: t.title, html: renderTranscript(t) })))}

<h2>Live Lab 1 — Transcript player &amp; practice mode</h2>
${c.lab('Replay an interview on a clock', 'Pick a transcript and press <b>Play</b>, or step line by line. Click a phase on the timeline to jump. In <b>practice mode</b> every candidate answer is hidden: say yours out loud, then press <b>Reveal</b>. Watch the interviewer\'s notebook and the six signal bars fill as phases complete.', `
  <div class="controls">
    ${TRANSCRIPTS.map((t, i) => `<button class="btn btn-sm${i === 0 ? ' btn-primary' : ''}" id="dd-tr-${t.key}" data-tr="${i}">${t.title.split(' (')[0]}</button>`).join('')}
    <label><input type="checkbox" id="dd-practice"> Practice mode</label>
    <label>Speed <select id="dd-speed"><option value="2600">slow</option><option value="1300" selected>normal</option><option value="450">fast</option></select></label>
  </div>
  <div class="controls">
    <button class="btn btn-primary" id="dd-play">▶ Play</button>
    <button class="btn" id="dd-step">Step ⏭</button>
    <button class="btn btn-good" id="dd-reveal" disabled>Reveal answer</button>
    <button class="btn btn-sm btn-ghost" id="dd-restart">↺ Restart</button>
    <span class="dd-clock" id="dd-clock">00:00</span><span class="small muted" id="dd-phname"></span>
  </div>
  <div class="dd-ptl" id="dd-ptl"></div>
  <div class="dd-pl">
    <div class="dd-box"><div class="dialogue dd-feed" id="dd-feed"></div></div>
    <div>
      <div class="dd-box"><b>Signals the interviewer has evidence for</b><div id="dd-sigs"></div></div>
      <div class="dd-box" style="margin-top:10px"><b>🗒️ Interviewer's notebook</b><div class="dd-notes" id="dd-notes"><div class="muted">Notes appear as phases complete.</div></div></div>
    </div>
  </div>`)}

<h2>Five deep dives</h2>
<p>Each tab is a pushback chain the interviewer runs at minute 25+, with the rubric they use, the weak vs strong answer, red flags and what to add with two spare minutes.</p>
${c.tabs(DEEP.map((d) => ({ label: d.label, html: renderDeep(d) })))}

<h2>Live Lab 2 — Chunking simulator: fixed vs content-defined</h2>
${c.lab('Edit a file, count the bytes you must re-upload', 'A 1 MiB pseudo-random file is chunked two ways at demo scale (average ≈ 8–11 KiB with the min/max bounds; production is 4 MiB). Insert, delete or overwrite bytes somewhere and see how many chunks change. <b>Fixed</b> blocks shift after an insert; <b>content-defined</b> (Gear rolling hash) boundaries follow the content. Chunk identity is a real content hash, so the numbers are not faked.', `
  <div class="controls">
    <label>Edit <select id="ck-kind"><option value="ins">Insert bytes</option><option value="del">Delete bytes</option><option value="ovr">Overwrite bytes</option><option value="app">Append bytes</option></select></label>
    <label>Position <input type="range" id="ck-pos" min="0" max="100" value="10"> <span class="control-val" id="ck-pos-v">10 %</span></label>
    <label>Size <input type="range" id="ck-n" min="1" max="4096" value="3"> <span class="control-val" id="ck-n-v">3 B</span></label>
    <button class="btn btn-sm btn-primary" id="ck-reroll">New random file</button>
    <label><input type="checkbox" id="ck-bounds" checked> min/max chunk bounds</label>
  </div>
  ${c.stats([{ label: 'Fixed: chunks changed', value: '—', id: 'ck-f-ch', tone: 'bad' }, { label: 'Fixed: re-upload', value: '—', id: 'ck-f-b', tone: 'bad' }, { label: 'CDC: chunks changed', value: '—', id: 'ck-c-ch', tone: 'good' }, { label: 'CDC: re-upload', value: '—', id: 'ck-c-b', tone: 'good' }, { label: 'CDC avg chunk', value: '—', id: 'ck-avg' }, { label: 'Savings vs fixed', value: '—', id: 'ck-save', tone: 'good' }])}
  <canvas id="ck-cv" style="height:260px"></canvas>
  <p class="small muted">Rows: before/after for each scheme. <span style="color:#22c55e">Green</span> = chunk already stored (dedup hit), <span style="color:#ef4444">red</span> = must upload. Try: insert 3 bytes at 10 % → fixed re-uploads ~90 % of the file, CDC about one chunk.</p>
  <div id="ck-note"></div>`)}

<h2>Live Lab 3 — Durability calculator &amp; stripe breaker</h2>
${c.lab('What really drives 11 nines?', 'Pick a scheme, disk failure rate and repair time. The calculator uses the binomial window model: a stripe is lost only if more than <i>m</i> shards fail within one repair window. Then add a <b>correlated failure domain</b> (rack/zone/firmware batch) and see the independent maths become irrelevant. Below, click shards to kill them and watch readability and repair cost.', `
  <div class="controls">
    <label>Scheme <select id="ec-scheme"><option value="1,2">3× replication</option><option value="6,3">RS(6,3) 1.5×</option><option value="10,4" selected>RS(10,4) 1.4×</option><option value="14,4">RS(14,4) 1.29×</option></select></label>
    <label>Disk AFR <input type="range" id="ec-afr" min="0.5" max="10" step="0.5" value="2"> <span class="control-val" id="ec-afr-v">2 %</span></label>
    <label>Repair window <input type="range" id="ec-rep" min="1" max="96" value="6"> <span class="control-val" id="ec-rep-v">6 h</span></label>
    <label>Shards per failure domain <input type="range" id="ec-dom" min="1" max="8" value="2"> <span class="control-val" id="ec-dom-v">2</span></label>
    <label>Domain event / yr <input type="range" id="ec-q" min="0" max="20" step="1" value="2"> <span class="control-val" id="ec-q-v">2 %</span></label>
  </div>
  ${c.stats([{ label: 'Storage overhead', value: '—', id: 'ec-ov' }, { label: 'Raw for 1 EB logical', value: '—', id: 'ec-raw' }, { label: 'Repair read amplification', value: '—', id: 'ec-amp' }, { label: 'Independent-failure nines', value: '—', id: 'ec-n1', tone: 'good' }, { label: 'Zone/rack event risk', value: '—', id: 'ec-n2' }, { label: 'Verdict', value: '—', id: 'ec-v' }])}
  <canvas id="ec-cv" style="height:200px"></canvas>
  <div class="small muted" id="ec-why"></div>
  <h4>Stripe breaker — click shards to fail them</h4>
  <div class="ec-stripe" id="ec-stripe"></div>
  <div class="controls"><button class="btn btn-sm btn-primary" id="ec-repair">Run repair</button><button class="btn btn-sm" id="ec-reset">Reset stripe</button></div>
  <div id="ec-state" class="small"></div>`)}

<h2>Live Lab 4 — Choose-your-answer interview</h2>
${c.lab('Branching interview with scoring', 'Pick a scenario. At each step choose the answer you would give (options are shuffled). Weak answers trigger pushback and a recovery question; strong answers trigger escalation. At the end you get a radar across the six signals and a level calibration.', `
  <div class="controls">
    <span>Scenario:</span>
    ${BRANCH.map((s, i) => `<button class="btn btn-sm${i === 0 ? ' btn-primary' : ''}" id="dd-br-${i}" data-scn="${i}">${s.title}</button>`).join('')}
    <label><input type="checkbox" id="dd-br-lvl"> show answer level immediately</label>
    <button class="btn btn-sm btn-ghost" id="dd-br-restart">↺ Restart</button>
  </div>
  <div class="small muted" id="dd-br-prog"></div>
  <div class="dialogue dd-trans" id="dd-br-trans"></div>
  <div id="dd-br-ask"></div>
  <div id="dd-br-res"></div>`)}

<h2>Weak vs strong: ten moments</h2>
${c.table(['Moment', 'Weak answer', 'Strong answer'], MOMENTS.map((m) => ['<b>' + m[0] + '</b>', '<span class="bad">' + m[1] + '</span>', '<span class="good">' + m[2] + '</span>']))}

<h2>How interviews go wrong (and how to recover)</h2>
${c.scenario({
  title: 'Spending 25 minutes on requirements and API',
  severity: 'high',
  context: 'The candidate lists every endpoint and a perfect ER diagram, and at minute 28 has no architecture.',
  symptoms: ['No deep dive started', 'Interviewer keeps nudging "let\'s move on"', 'Estimation arrives at minute 24'],
  rootCause: 'No time plan; treating breadth as the goal. Staff candidates decide where the signal is and go there.',
  impact: 'Not enough evidence at depth → capped at senior.',
  solutions: [
    { name: 'Say the time plan', how: '"5 min scope, 5 min numbers, 10 min HLD, then ~30 min on 2–3 deep dives, 5 min wrap-up." Then keep checkpoints.', pros: ['Interviewer can redirect early'], cons: [], when: 'In the first minute.' },
    { name: 'Recover mid-way', how: 'Stop, say "I\'m behind; I\'ll skip the remaining endpoints and draw the data path", and move on.', pros: ['Shows self-awareness'], cons: [], when: 'The moment you notice.' },
  ],
  takeaway: 'The clock is part of the problem. Own it out loud.',
})}
${c.scenario({
  title: 'Defending a wrong dedup answer under pushback',
  severity: 'high',
  context: 'Interviewer: "Refcount zero and a concurrent dedup hit — what happens?" Candidate insists the refcount is atomic so there is no problem.',
  symptoms: ['Repeats the same claim louder', 'Does not consider crashes or retries', 'Interviewer ends the topic'],
  rootCause: 'Treating pushback as an attack. It is usually a hint that a failure mode is hiding.',
  impact: '"Defensive, doesn\'t incorporate feedback" — worse than the technical gap.',
  solutions: [
    { name: 'Concede and rebuild', how: '"You\'re right, an atomic count isn\'t enough because the delete and the commit are different transactions. Let me add a grace period and a conditional delete."', pros: ['Positive signal: coachable and fast'], cons: [], when: 'When the pushback exposes a real gap.' },
    { name: 'Disagree with a case', how: 'If you are right, walk a concrete interleaving that shows why.', pros: ['Evidence-based'], cons: ['Must be correct'], when: 'When you have checked.' },
  ],
  takeaway: 'Pushback is information. Update visibly.',
})}
${c.scenario({
  title: 'Curveball derails the design',
  severity: 'medium',
  context: 'At minute 40: "A user uploads a 5 TB file." The candidate starts redesigning the whole upload path.',
  symptoms: ['Throws away the chunked protocol', 'Spends 10 minutes, loses the earlier structure', 'Contradicts earlier decisions'],
  rootCause: 'Not checking which existing primitives already cover it.',
  impact: 'Looks brittle; wastes the remaining time.',
  solutions: [
    { name: 'What still works / what breaks / what changes', how: 'Chunked sessions still work; the manifest and session lifetime break; fix with paged manifests, extended expiry and SQL-backed state.', pros: ['Calm, structured'], cons: [], when: 'Any curveball.' },
  ],
  takeaway: 'A good architecture absorbs curveballs with small changes — show that it does.',
})}

<h2>Hard follow-ups about interviews</h2>
${c.details('How much should I draw vs talk?', '<p>Draw the three-box skeleton in the first 10 minutes (clients, control plane, data plane), then annotate during deep dives: the manifest, the chunk index row, the stripe. A whiteboard with 8 well-named boxes beats one with 30. Talk through failure modes; draw the data structures.</p>')}
${c.details('The interviewer asked about something I don\'t know (e.g. LRC codes). What do I do?', '<p>Say what you do know, derive it, and label the part you are inferring: "I haven\'t built local reconstruction codes, but the point is to add local parities so a single-shard repair reads fewer shards — roughly half of RS(10,4)\'s ten." Honest reasoning scores better than bluffing.</p>')}
${c.details('How do I show senior-staff signal in a 45-minute loop?', '<p>Spend the last five minutes on sequencing and risk: what you build first, what you deliberately defer (dedup, EC, multi-region), the one-way doors (shard key, id format, commit semantics) and how you would migrate. Mention cost per logical GB and who else is affected (security, legal, SRE).</p>')}

<h2>Check yourself</h2>
${c.quiz([
  { q: 'After the last chunk is uploaded, what makes the file visible?', options: ['The CDN purge', 'One metadata transaction that commits the manifest as the file head', 'The thumbnail job', 'The last PUT returning 200'], answer: 1, explain: 'The metadata commit is the single visibility point; before it the chunks are orphans.' },
  { q: 'Insert 3 bytes at the start of a 1 GB file. Which scheme re-uploads almost nothing?', options: ['Fixed 4 MiB blocks', 'Content-defined chunking', 'Whole-file hashing', 'Smaller fixed blocks'], answer: 1, explain: 'Rolling-hash boundaries follow the content; fixed blocks all shift.' },
  { q: 'Which is the weakest answer to "how do you get 11 nines"?', options: ['RS(10,4) spread across racks with a scrubber and repair priorities', 'Three replicas, so no data loss', 'Window maths plus correlated failure defences', 'Geo-replica plus delayed deletes'], answer: 1, explain: 'Replica count alone ignores repair time, placement, silent corruption and correlated failures.' },
  { q: 'A strong answer to "shard key?" always includes…', options: ['A hash function name', 'The access pattern the key breaks and the escape hatch for it', 'A claim it is perfectly balanced', 'The number of shards only'], answer: 1, explain: 'Every key is wrong for some query; naming it and its index/directory is the staff signal.' },
  { q: 'How should a candidate respond to interviewer pushback that exposes a gap?', options: ['Repeat the claim', 'Concede, update the design and say what changed', 'Change the subject', 'Ask to skip'], answer: 1, explain: 'Visible updating is a strong signal.' },
  { q: 'The honest RPO for region loss with async blob geo-replication is…', options: ['Zero', 'The replication lag of the newest chunks, which you measure per chunk', 'One day', 'Unknown'], answer: 1, explain: 'Metadata on a quorum can be ~0, blobs trail by minutes; track and surface it.' },
  { q: 'In the sync deep dive, when is the cursor persisted?', options: ['Before applying changes', 'After the changes are applied', 'Never', 'Only on shutdown'], answer: 1, explain: 'Persisting after apply means a crash replays idempotent work rather than skipping changes.' },
])}

${c.takeaways([
  'Say the time plan; reach the deep dives by minute 20–25 — that is where the level is decided.',
  'Every number should end in a decision: signed URLs, two planes, EC, sharding.',
  'Know five deep dives cold: chunking/dedup, metadata sharding, sync, durability/EC, multi-region.',
  'Volunteer failure modes (GC race, lost acks, correlated failures) before being asked.',
  'Treat pushback as information; update visibly. Close with risks and a build order.',
])}
`;

      const $ = (s) => root.querySelector(s);
      const setStat = (id, v) => { const el = root.querySelector('#' + id + ' .stat-value'); if (el) el.textContent = v; };
      const WHO = { i: ['🧑‍💼', 'Interviewer', 'dlg-i'], c: ['👩‍💻', 'Candidate (staff)', 'dlg-c'], bad: ['🚫', 'Weak answer', 'dlg-bad'], good: ['✅', 'Why this lands', 'dlg-good'], note: ['📝', 'Coach note', 'dlg-note'] };
      const lineHtml = (l) => { const m = WHO[l.who]; return `<div class="dlg-line ${m[2]}"><div class="dlg-who">${m[0]} ${m[1]}</div><div class="dlg-text">${l.text}</div></div>`; };

      root.querySelectorAll('[data-jump]').forEach((b) => b.addEventListener('click', () => {
        const el = root.querySelector('#' + b.dataset.jump);
        if (!el) return;
        if (el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.classList.remove('dd-flash'); void el.offsetWidth; el.classList.add('dd-flash');
      }));

      /* ================= Lab 1: transcript player ================= */
      const P = { tr: 0, flat: [], cur: 0, playing: false, waiting: false, acc: 0 };
      function build(i) {
        P.tr = i; P.flat = []; P.cur = 0; P.waiting = false;
        TRANSCRIPTS[i].phases.forEach((ph, pi) => ph.lines.forEach((l, k) => P.flat.push({ pi, l, t: ph.t0 + ((k + 0.5) / ph.lines.length) * (ph.t1 - ph.t0) })));
        root.querySelectorAll('[data-tr]').forEach((b) => b.classList.toggle('btn-primary', Number(b.dataset.tr) === i));
        const t = TRANSCRIPTS[i];
        $('#dd-ptl').innerHTML = t.phases.map((p, pi) => `<button data-seg="${pi}" style="flex:${p.t1 - p.t0};background:${SEG_COL[pi % SEG_COL.length]}33;border-color:${SEG_COL[pi % SEG_COL.length]}" title="${p.label}">${p.label}</button>`).join('') + '<div class="dd-head" id="dd-head"></div>';
        $('#dd-ptl').querySelectorAll('[data-seg]').forEach((b) => b.addEventListener('click', () => jump(Number(b.dataset.seg))));
        pdraw();
      }
      function phaseDone(pi) { const last = P.flat.map((x, j) => (x.pi === pi ? j : -1)).filter((j) => j >= 0).pop(); return P.cur > last; }
      function jump(pi) {
        P.cur = P.flat.findIndex((x) => x.pi === pi);
        P.waiting = false;
        pdraw();
      }
      function stepOnce() {
        if (P.cur >= P.flat.length) { P.playing = false; $('#dd-play').textContent = '▶ Play'; return; }
        const nx = P.flat[P.cur];
        if ($('#dd-practice').checked && nx.l.who === 'c' && !P.waiting) { P.waiting = true; pdraw(); return; }
        if (P.waiting) return;
        P.cur++;
        pdraw();
      }
      function pdraw() {
        const t = TRANSCRIPTS[P.tr];
        const curPi = P.cur < P.flat.length ? P.flat[P.cur].pi : t.phases.length - 1;
        const time = P.cur === 0 ? 0 : P.cur >= P.flat.length ? t.len : P.flat[P.cur - 1].t;
        $('#dd-clock').textContent = mm(time);
        $('#dd-phname').textContent = ' / ' + mm(t.len) + ' · ' + t.phases[curPi].label;
        const head = $('#dd-head'); if (head) head.style.left = (time / t.len) * 100 + '%';
        $('#dd-ptl').querySelectorAll('[data-seg]').forEach((b) => b.classList.toggle('cur', Number(b.dataset.seg) === curPi));
        const shown = P.flat.slice(0, P.cur).filter((x) => x.pi === curPi);
        let html = `<div class="dlg-title">⏱ ${mm(t.phases[curPi].t0)} · ${t.phases[curPi].label}</div>` + shown.map((x) => lineHtml(x.l)).join('');
        if (P.waiting) html += `<div class="dd-yourturn">🤔 <b>Your turn.</b> The interviewer is waiting. Answer out loud (30–60 s), then press <b>Reveal answer</b>.</div>`;
        if (P.cur >= P.flat.length) html += `<div class="dd-yourturn">🏁 End of transcript. ${t.outcome}</div>`;
        const feed = $('#dd-feed'); feed.innerHTML = html; feed.scrollTop = feed.scrollHeight;
        $('#dd-reveal').disabled = !P.waiting;
        const earned = {}, max = {};
        SIGNALS.forEach(([k]) => { earned[k] = 0; max[k] = 0; });
        const notes = [];
        t.phases.forEach((ph, pi) => { ph.sig.forEach((s) => { max[s]++; if (phaseDone(pi)) earned[s]++; }); if (phaseDone(pi)) notes.push(`<div><span class="mono small">${mm(ph.t1)}</span> ${ph.scribble}</div>`); });
        $('#dd-sigs').innerHTML = SIGNALS.map(([k, n]) => `<div class="dd-sigrow"><span>${n}</span><div class="dd-bar"><div style="width:${max[k] ? (earned[k] / max[k]) * 100 : 0}%"></div></div><span class="mono">${earned[k]}/${max[k]}</span></div>`).join('');
        $('#dd-notes').innerHTML = notes.length ? notes.reverse().join('') : '<div class="muted">Notes appear as phases complete.</div>';
      }
      root.querySelectorAll('[data-tr]').forEach((b) => b.addEventListener('click', () => { build(Number(b.dataset.tr)); }));
      $('#dd-play').addEventListener('click', () => { P.playing = !P.playing; $('#dd-play').textContent = P.playing ? '⏸ Pause' : '▶ Play'; if (P.playing) stepOnce(); });
      $('#dd-step').addEventListener('click', () => { if (P.waiting) return; stepOnce(); });
      $('#dd-reveal').addEventListener('click', () => { if (!P.waiting) return; P.waiting = false; P.cur++; pdraw(); });
      $('#dd-restart').addEventListener('click', () => build(P.tr));
      $('#dd-practice').addEventListener('change', () => { if (!$('#dd-practice').checked && P.waiting) { P.waiting = false; pdraw(); } });
      ctx.interval(() => {
        if (!P.playing) return;
        P.acc += 100;
        if (P.acc >= +$('#dd-speed').value) { P.acc = 0; stepOnce(); }
      }, 100);
      build(0);


      /* ================= Lab 2: chunking simulator ================= */
      const CK = { size: 1 << 20, data: null, seed: 7 };
      const GEAR = (() => { const r = sim.rng(12345); const t = new Uint32Array(256); for (let i = 0; i < 256; i++) t[i] = (r() * 4294967296) >>> 0; return t; })();
      function ckGen(seed) {
        const r = sim.rng(seed); const d = new Uint8Array(CK.size);
        for (let i = 0; i < d.length; i++) d[i] = (r() * 256) | 0;
        return d;
      }
      function chunksFixed(d, bs) { const out = []; for (let i = 0; i < d.length; i += bs) out.push([i, Math.min(d.length, i + bs)]); return out; }
      function chunksCdc(d, bits, bounded) {
        const mask = (1 << bits) - 1, avg = 1 << bits, mn = bounded ? avg >> 2 : 1, mx = bounded ? avg * 4 : 1 << 30;
        const out = []; let s = 0, h = 0;
        for (let i = 0; i < d.length; i++) {
          h = ((h << 1) + GEAR[d[i]]) >>> 0;
          const len = i - s + 1;
          if ((len >= mn && ((h >>> 12) & mask) === 0) || len >= mx) { out.push([s, i + 1]); s = i + 1; h = 0; }
        }
        if (s < d.length) out.push([s, d.length]);
        return out;
      }
      function cid(d, a, b) {
        let h1 = 0x811c9dc5, h2 = 0x1b873593;
        for (let i = a; i < b; i++) { h1 = Math.imul(h1 ^ d[i], 16777619) >>> 0; h2 = Math.imul(h2 + d[i], 2246822519) >>> 0; h2 ^= h2 >>> 13; }
        return h1.toString(16) + ':' + h2.toString(16) + ':' + (b - a);
      }
      function ckEdit(d, kind, pos, n) {
        const p = Math.min(d.length - 1, Math.floor((pos / 100) * d.length));
        if (kind === 'ins') { const out = new Uint8Array(d.length + n); out.set(d.subarray(0, p)); const r = sim.rng(p + n); for (let i = 0; i < n; i++) out[p + i] = (r() * 256) | 0; out.set(d.subarray(p), p + n); return out; }
        if (kind === 'del') { const m = Math.min(n, d.length - p); const out = new Uint8Array(d.length - m); out.set(d.subarray(0, p)); out.set(d.subarray(p + m), p); return out; }
        if (kind === 'ovr') { const out = d.slice(); const r = sim.rng(p + n + 1); for (let i = 0; i < n && p + i < out.length; i++) out[p + i] = (r() * 256) | 0; return out; }
        const out = new Uint8Array(d.length + n); out.set(d); const r = sim.rng(n + 99); for (let i = 0; i < n; i++) out[d.length + i] = (r() * 256) | 0; return out;
      }
      function ckAnalyse(a, b, ch1, ch2) {
        const have = new Set(ch1.map(([s, e]) => cid(a, s, e)));
        let changed = 0, bytes = 0;
        const flags = ch2.map(([s, e]) => { const hit = have.has(cid(b, s, e)); if (!hit) { changed++; bytes += e - s; } return hit; });
        return { changed, bytes, flags };
      }
      function ckRow(g, y, w, h, chunks, total, flags, label) {
        g.fillStyle = '#94a3b8'; g.font = '11px sans-serif'; g.textAlign = 'left'; g.fillText(label, 4, y + h / 2 + 4);
        const x0 = 150, W = w - x0 - 8;
        chunks.forEach(([s, e], i) => {
          g.fillStyle = flags ? (flags[i] ? '#22c55e55' : '#ef4444cc') : '#3b82f644';
          g.fillRect(x0 + (s / total) * W, y, Math.max(1, ((e - s) / total) * W), h);
          g.strokeStyle = '#0b1220'; g.beginPath(); g.moveTo(x0 + (s / total) * W, y); g.lineTo(x0 + (s / total) * W, y + h); g.stroke();
        });
      }
      function ckRun() {
        const kind = $('#ck-kind').value, pos = +$('#ck-pos').value, n = +$('#ck-n').value;
        $('#ck-pos-v').textContent = pos + ' %'; $('#ck-n-v').textContent = n + ' B';
        const a = CK.data, b = ckEdit(a, kind, pos, n), bounded = $('#ck-bounds').checked;
        const f1 = chunksFixed(a, 8192), f2 = chunksFixed(b, 8192);
        const c1 = chunksCdc(a, 13, bounded), c2 = chunksCdc(b, 13, bounded);
        const rf = ckAnalyse(a, b, f1, f2), rc = ckAnalyse(a, b, c1, c2);
        setStat('ck-f-ch', rf.changed + ' / ' + f2.length); setStat('ck-f-b', sim.fmtBytes(rf.bytes));
        setStat('ck-c-ch', rc.changed + ' / ' + c2.length); setStat('ck-c-b', sim.fmtBytes(rc.bytes));
        setStat('ck-avg', sim.fmtBytes(Math.round(b.length / c2.length)));
        setStat('ck-save', rf.bytes ? Math.max(0, Math.round((1 - rc.bytes / rf.bytes) * 100)) + ' %' : '—');
        const p = sim.prepCanvas($('#ck-cv'));
        if (p) {
          const { ctx: g, w, h } = p; g.clearRect(0, 0, w, h);
          const rowH = 36, tot = Math.max(a.length, b.length);
          ckRow(g, 8, w, rowH, f1, tot, null, 'Fixed · before');
          ckRow(g, 52, w, rowH, f2, tot, rf.flags, 'Fixed · after');
          ckRow(g, 112, w, rowH, c1, tot, null, 'CDC · before');
          ckRow(g, 156, w, rowH, c2, tot, rc.flags, 'CDC · after');
          const px = 150 + (pos / 100) * (w - 158);
          g.strokeStyle = '#eab308'; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(px, 0); g.lineTo(px, h - 30); g.stroke(); g.setLineDash([]);
          g.fillStyle = '#eab308'; g.textAlign = 'center'; g.fillText('edit', Math.min(w - 20, Math.max(170, px)), h - 14);
        }
        $('#ck-note').innerHTML = kind === 'ins' || kind === 'del'
          ? `<div class="callout ${rf.changed > rc.changed * 3 ? 'key' : 'info'}" style="padding:8px 12px"><b>Shift effect.</b> ${kind === 'ins' ? 'Inserting' : 'Deleting'} ${n} byte(s) moves everything after the edit. Fixed blocks all change (${rf.changed}); CDC re-synchronises within ~1 chunk (${rc.changed} changed).</div>`
          : `<div class="callout info" style="padding:8px 12px"><b>No shift.</b> An in-place ${kind === 'ovr' ? 'overwrite' : 'append'} touches only the chunks it overlaps — fixed blocks do fine here. That is why fixed chunking is acceptable for immutable media and a trap for documents.</div>`;
      }
      CK.data = ckGen(CK.seed);
      ['ck-kind', 'ck-pos', 'ck-n', 'ck-bounds'].forEach((k) => $('#' + k).addEventListener('input', ckRun));
      $('#ck-kind').addEventListener('change', ckRun);
      $('#ck-reroll').addEventListener('click', () => { CK.seed = CK.seed * 31 + 11; CK.data = ckGen(CK.seed); ckRun(); });
      ckRun();

      /* ================= Lab 3: durability calculator ================= */
      const binom = (n, k) => { let r = 1; for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i; return r; };
      function lossProb(n, m, p) { let s = 0; for (let j = m + 1; j <= n; j++) s += binom(n, j) * Math.pow(p, j) * Math.pow(1 - p, n - j); return s; }
      const nines = (pLoss) => (pLoss <= 1e-30 ? 30 : Math.max(0, -Math.log10(pLoss)));
      const EC = { alive: [], k: 10, m: 4 };
      function ecSchemeKM() { const [k, m] = $('#ec-scheme').value.split(',').map(Number); return { k, m, n: k + m }; }
      function ecCalc() {
        const { k, m, n } = ecSchemeKM();
        const afr = +$('#ec-afr').value / 100, hrs = +$('#ec-rep').value, dom = +$('#ec-dom').value, q = +$('#ec-q').value / 100;
        $('#ec-afr-v').textContent = (afr * 100).toFixed(1) + ' %'; $('#ec-rep-v').textContent = hrs + ' h'; $('#ec-dom-v').textContent = dom; $('#ec-q-v').textContent = (q * 100) + ' %';
        const p = afr * hrs / 8760;
        const perWindow = lossProb(n, m, p);
        const annualIndep = Math.min(1, perWindow * (8760 / hrs));
        const corr = dom > m ? q : q * 1e-6;
        const total = annualIndep + corr;
        const ov = n / k;
        setStat('ec-ov', ov.toFixed(2) + '×'); setStat('ec-raw', (ov).toFixed(2) + ' EB');
        setStat('ec-amp', (k === 1 ? 1 : k) + '× per shard'); setStat('ec-n1', nines(annualIndep).toFixed(0) + ' nines');
        setStat('ec-n2', dom > m ? 'LOSS RISK ≈ ' + (q * 100) + ' %/yr' : 'survives (≤ ' + dom + ' ≤ m)');
        setStat('ec-v', nines(total) >= 11 ? '≥ 11 nines ✅' : nines(total).toFixed(1) + ' nines ❌');
        const labels = ['3×', 'RS(6,3)', 'RS(10,4)', 'RS(14,4)'], ks = [[1, 2], [6, 3], [10, 4], [14, 4]];
        const vals = ks.map(([kk, mm2]) => Math.min(20, nines(Math.min(1, lossProb(kk + mm2, mm2, p) * (8760 / hrs)) + (dom > mm2 ? q : q * 1e-6))));
        sim.barChart($('#ec-cv'), { labels, values: vals, colors: vals.map((v) => (v >= 11 ? '#22c55e' : '#ef4444')), yMax: 20, fmt: (v) => v.toFixed(1) + ' nines' });
        $('#ec-why').innerHTML = `p(shard fails in window) = ${afr * 100}% × ${hrs}/8760 = <b>${p.toExponential(1)}</b>. P(&gt; ${m} of ${n} in one window) = <b>${perWindow.toExponential(1)}</b>. ` + (dom > m ? `<span class="bad">A single domain holds ${dom} shards &gt; m=${m}: one rack/zone event destroys the stripe, so durability ≈ the event rate, not the disk maths.</span>` : `<span class="good">Placement keeps ${dom} ≤ m=${m} shards per domain, so a domain event is survivable and independent-failure maths applies — plus correlated bugs you can't model.</span>`);
      }
      ['ec-scheme', 'ec-afr', 'ec-rep', 'ec-dom', 'ec-q'].forEach((k) => $('#' + k).addEventListener('input', ecCalc));
      $('#ec-scheme').addEventListener('change', () => { ecCalc(); ecReset(); });
      function ecReset() { const { n, k, m } = ecSchemeKM(); EC.k = k; EC.m = m; EC.alive = new Array(n).fill(1); ecDraw(); }
      function ecDraw() {
        const { k, m } = EC, n = EC.alive.length, up = EC.alive.filter((x) => x === 1).length, dead = n - up;
        $('#ec-stripe').innerHTML = EC.alive.map((a, i) => `<button class="ec-sh ${i >= k ? 'par' : ''} ${a === 0 ? 'dead' : ''} ${a === 2 ? 'rebuilt' : ''}" data-sh="${i}">${i < k ? 'D' + (i + 1) : 'P' + (i - k + 1)}<span style="font-size:0.8em">${a === 0 ? 'lost' : a === 2 ? 'new' : 'ok'}</span></button>`).join('');
        $('#ec-stripe').querySelectorAll('[data-sh]').forEach((b) => b.addEventListener('click', () => { const i = +b.dataset.sh; EC.alive[i] = EC.alive[i] === 0 ? 1 : 0; ecDraw(); }));
        const margin = up - k;
        $('#ec-state').innerHTML = up < k
          ? `<span class="bad"><b>DATA LOST</b> — ${dead} shards gone, ${up} alive &lt; k=${k}. Nothing can reconstruct it.</span>`
          : `<span class="${margin === 0 ? 'warn' : 'good'}">Readable · ${up}/${n} alive · margin ${margin} more failure(s) tolerated${dead ? ` · repairing needs <b>${k} shard reads</b> (${k}× amplification) to rebuild ${dead}` : ''}.</span>${margin === 0 ? ' <b>Priority repair!</b>' : ''}`;
      }
      $('#ec-repair').addEventListener('click', () => { const up = EC.alive.filter((x) => x === 1 || x === 2).length; if (up < EC.k) return; EC.alive = EC.alive.map((a) => (a === 0 ? 2 : a)); ecDraw(); });
      $('#ec-reset').addEventListener('click', ecReset);
      ecCalc(); ecReset();

      /* ================= Lab 4: branching interview ================= */
      const trEl = $('#dd-br-trans'), askEl = $('#dd-br-ask'), resEl = $('#dd-br-res'), progEl = $('#dd-br-prog');
      const LVL = { staff: 'Staff', senior: 'Senior', junior: 'Junior', wrong: 'Wrong' };
      let st = null;
      function bline(cls, who, html) {
        trEl.insertAdjacentHTML('beforeend', `<div class="dlg-line ${cls}"><div class="dlg-who">${who}</div><div class="dlg-text">${html}</div></div>`);
        trEl.scrollTop = trEl.scrollHeight;
      }
      function startScn(i) {
        const s = BRANCH[i];
        st = { s, i, node: s.start, pts: {}, max: {}, hist: [], rand: sim.rng((Date.now() & 0xffff) + i * 7919) };
        SIGNALS.forEach(([k]) => { st.pts[k] = 0; st.max[k] = 0; });
        trEl.innerHTML = ''; resEl.innerHTML = '';
        root.querySelectorAll('[data-scn]').forEach((b) => b.classList.toggle('btn-primary', Number(b.dataset.scn) === i));
        bline('dlg-note', '📝 Setup', s.intro);
        ask();
      }
      function ask() {
        const n = st.s.nodes[st.node];
        bline('dlg-i', '🧑‍💼 Interviewer', n.q);
        const order = n.opts.map((_, j) => j);
        for (let k = order.length - 1; k > 0; k--) { const r = Math.floor(st.rand() * (k + 1)); [order[k], order[r]] = [order[r], order[k]]; }
        progEl.textContent = `Decision ${st.hist.length + 1} · ${st.s.title} · tests: ${n.sig.map((k) => SIG_NAME[k]).join(', ')}`;
        askEl.innerHTML = `<div class="dd-opts">${order.map((j, pos) => `<button class="dd-opt" data-opt="${j}" data-lvl="${n.opts[j].lvl}">${String.fromCharCode(65 + pos)}. ${n.opts[j].t}</button>`).join('')}</div>`;
        askEl.querySelectorAll('[data-opt]').forEach((b) => b.addEventListener('click', () => choose(Number(b.dataset.opt))));
      }
      function choose(j) {
        const n = st.s.nodes[st.node], o = n.opts[j];
        const sigs = n.sig.includes('comm') ? n.sig : n.sig.concat('comm');
        sigs.forEach((k) => { const w = k === 'comm' && !n.sig.includes('comm') ? 0.5 : 1; st.pts[k] += LVL_PTS[o.lvl] * w; st.max[k] += 3 * w; });
        st.hist.push({ q: n.q, lvl: o.lvl, w: o.w });
        bline('dlg-c', '🙋 You' + ($('#dd-br-lvl').checked ? ` <span class="lvl-${o.lvl}">(${LVL[o.lvl]})</span>` : ''), o.t);
        bline(o.lvl === 'staff' ? 'dlg-good' : o.lvl === 'senior' ? 'dlg-note' : 'dlg-bad', o.lvl === 'staff' ? '✅ Coach' : '📝 Coach', `<span class="lvl-${o.lvl}"><b>${LVL[o.lvl]}-level answer.</b></span> ${o.w}`);
        bline('dlg-i', '🧑‍💼 Interviewer', o.r);
        const next = o.next !== undefined ? o.next : n.next;
        if (next && st.s.nodes[next]) { st.node = next; ask(); } else finish();
      }
      function finish() {
        askEl.innerHTML = '';
        progEl.textContent = `Finished · ${st.hist.length} decisions`;
        const pct = {};
        SIGNALS.forEach(([k]) => (pct[k] = st.max[k] ? st.pts[k] / st.max[k] : null));
        const vals = SIGNALS.map(([k]) => pct[k]).filter((v) => v != null);
        const avg = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
        const counts = { staff: 0, senior: 0, junior: 0, wrong: 0 };
        st.hist.forEach((h) => counts[h.lvl]++);
        const verdict = avg >= 0.85 ? ['Strong staff signal', 'good'] : avg >= 0.7 ? ['Staff-leaning / strong senior', 'good'] : avg >= 0.5 ? ['Senior signal', 'warn'] : ['Below the senior bar — re-read the deep dive', 'bad'];
        resEl.innerHTML = `<h3>Your signal profile</h3><div class="grid-2"><div><canvas id="dd-br-radar" style="height:280px"></canvas></div><div>
          ${SIGNALS.map(([k, nme]) => `<div class="dd-sigrow"><span>${nme}</span><div class="dd-bar"><div style="width:${pct[k] == null ? 0 : pct[k] * 100}%"></div></div><span class="mono">${pct[k] == null ? '—' : Math.round(pct[k] * 100) + '%'}</span></div>`).join('')}
          <p class="${verdict[1]}"><b>${verdict[0]}</b> · overall ${Math.round(avg * 100)}%</p>
          <p class="small">Answers: <span class="lvl-staff">${counts.staff} staff</span> · <span class="lvl-senior">${counts.senior} senior</span> · <span class="lvl-junior">${counts.junior} junior</span> · <span class="lvl-wrong">${counts.wrong} wrong</span></p>
          <p class="small muted">Weak spots: ${st.hist.filter((h) => h.lvl !== 'staff').map((h) => h.w).join(' · ') || 'none — try another scenario.'}</p></div></div>`;
        drawRadar($('#dd-br-radar'), SIGNALS.map(([k]) => pct[k] || 0));
      }
      function drawRadar(cv, vals) {
        const p = sim.prepCanvas(cv);
        if (!p) return;
        const { ctx: g, w, h } = p;
        const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 34, n = vals.length;
        g.clearRect(0, 0, w, h);
        g.strokeStyle = '#22304d'; g.fillStyle = '#94a3b8'; g.font = '11px sans-serif'; g.textAlign = 'center';
        for (let ring = 1; ring <= 4; ring++) {
          g.beginPath();
          for (let k = 0; k <= n; k++) { const a = -Math.PI / 2 + (k * 2 * Math.PI) / n; const x = cx + Math.cos(a) * (R * ring) / 4, y = cy + Math.sin(a) * (R * ring) / 4; k ? g.lineTo(x, y) : g.moveTo(x, y); }
          g.stroke();
        }
        SIGNALS.forEach(([, nme], k) => { const a = -Math.PI / 2 + (k * 2 * Math.PI) / n; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); g.stroke(); g.fillText(nme, cx + Math.cos(a) * (R + 18), cy + Math.sin(a) * (R + 14) + 4); });
        g.beginPath();
        vals.forEach((v, k) => { const a = -Math.PI / 2 + (k * 2 * Math.PI) / n; const x = cx + Math.cos(a) * R * v, y = cy + Math.sin(a) * R * v; k ? g.lineTo(x, y) : g.moveTo(x, y); });
        g.closePath(); g.fillStyle = '#22c55e44'; g.fill(); g.strokeStyle = '#22c55e'; g.lineWidth = 2; g.stroke(); g.lineWidth = 1;
      }
      root.querySelectorAll('[data-scn]').forEach((b) => b.addEventListener('click', () => startScn(Number(b.dataset.scn))));
      $('#dd-br-restart').addEventListener('click', () => startScn(st ? st.i : 0));
      startScn(0);
    },
  });
})();
