(function () {
  const { c, sim } = CA;
  /* Q(area, difficulty, question, mustHit[], modelAnswerHtml, traps[], followUpChain[[q, a]], links[]) */
  const QS = [];
  const Q = (a, d, q, m, ans, t, f, l) => QS.push({ a, d, q, m, ans, t, f, l });
  const AREAS = [
    ['req', 'Requirements & estimation'],
    ['api', 'API & upload protocol'],
    ['chunk', 'Chunking, dedup & blob store'],
    ['xfer', 'Upload / download pipeline'],
    ['sync', 'Sync engine'],
    ['meta', 'Metadata & folder tree'],
    ['db', 'Database at every stage'],
    ['acl', 'Permissions & sharing'],
    ['ver', 'Versions, trash & GC'],
    ['plat', 'Search, previews & notifications'],
    ['dur', 'Durability & erasure coding'],
    ['region', 'Multi-region'],
    ['rel', 'Reliability, security & operations'],
    ['org', 'Cost, rollout & judgement'],
  ];

  /* ---------------- Requirements & estimation ---------------- */
  Q('req', 'Hard', `Estimate storage for 1 B users and what it implies for the metadata database versus the blob store.`,
    [`Average stored ≈ 6 GB per active user, not the 15 GB cap`, `Logical ≈ 1 EB+; 30 % dedup and ~15 % version overhead shape physical bytes`, `EC at 1.4× instead of 3× is the biggest cost lever`, `Metadata is tiny per byte: 500 B files × ~1 KB ≈ 0.5 PB, but with a very high op rate`, `Two systems: bytes (cheap, cold, throughput) vs metadata (small, hot, transactional)`],
    `<p>Logical: 250 M DAU out of 1 B MAU, ~6 GB avg stored per active user → ≈ <b>1 EB</b>. Dedup removes ~30 %, versions add ~15 % → ≈ 0.8 EB unique. Replicated 3× that is 2.4 EB; RS(10,4) at 1.4× is ~1.1 EB. <b>EC alone saves more than any other lever.</b></p>
    <p>Metadata: 500 B files × ~1 KB (file row, version, manifest header, ACL tuples) ≈ <b>0.5 PB</b> — three orders of magnitude smaller than the blobs, but it takes 8 M ops/s. So the blob store is a capacity/throughput problem and the metadata DB is a QPS/consistency problem; they scale with different mechanisms.</p>`,
    [`Multiplying users × 15 GB quota`, `Ignoring replication overhead in the cost`],
    [[`Why is manifest data bigger than file rows?`, `A 1 GB file has ~250 chunks × ~40 B per manifest row = 10 KB. Manifests, not file rows, dominate metadata bytes — worth packing them as one blob per version.`], [`Where does 1.4× come from?`, `RS(10,4) stores 14 shards for 10 data shards = 1.4×. It survives any 4 lost shards.`]],
    ['requirements-estimation', 'multi-region-durability']);
  Q('req', 'Staff', `Peak uploads are 150 K/s at S5. What bandwidth does that mean, and where does the bandwidth physically land?`,
    [`150 K/s × 1.5 MB ≈ 225 GB/s ingest peak`, `Uploads bypass the API tier via signed URLs to storage front-ends`, `Downloads 1.5 M/s are 3:1 by bytes → ~700 GB/s, mostly served from edge/CDN`, `Per-region split and headroom for failover (2×)`, `API tier handles only metadata ≈ 8 M ops/s`],
    `<p>150 K × 1.5 MB ≈ <b>225 GB/s</b> ≈ 1.8 Tb/s ingest at peak, spread over ~20 regions ≈ 90 Gb/s each average, double for failover. That can't flow through API servers, so the API issues <b>signed URLs</b> and clients PUT chunks straight to storage front-ends. The API sees only small JSON: session create, chunk-missing query, commit.</p>
    <p>Downloads: 3:1 by bytes → ~0.7 TB/s peak, but 70 % of reads hit blobs younger than 30 days, so edge caches absorb a big share and the origin sees a fraction.</p>`,
    [`Sending bytes through the API tier`, `Forgetting that failover doubles regional load`],
    [[`How many API servers for 8 M metadata ops/s?`, `At ~5 K ops/s per core-bound pod (auth + routing + one DB call) ≈ 1,600 cores plus 2× headroom → a few hundred 16-core pods across regions.`], [`Why do dedup and chunk-missing queries matter for bandwidth?`, `If 30 % of chunks already exist, the client never uploads them, cutting ingest bandwidth toward ~150 GB/s effective.`]],
    ['requirements-estimation', 'upload-download-pipeline']);
  Q('req', 'Hard', `Which non-functional requirements are in tension, and which do you prioritise for Drive?`,
    [`Durability and consistency of the commit over latency`, `Metadata strong consistency per user/folder vs availability across regions`, `Degrade to read-only rather than lose acknowledged data`, `Sync freshness (3 s p50) is a soft target, durability is a hard one`, `State what you'd relax: global listing consistency, search freshness, preview latency`],
    `<p>Rank them: (1) <b>never lose an acknowledged upload</b>, (2) metadata correctness (no lost updates, no orphan manifests), (3) availability, (4) latency, (5) freshness of derived data (search, thumbnails). This ordering lets you say yes to eventual-consistent search and previews while holding the commit path to strong consistency.</p>
    <p>During a region problem prefer <b>read-only</b> in the affected cell: downloads continue, uploads queue on the client, nothing acknowledged is lost.</p>`,
    [`Saying "all of them" without ranking`, `Applying one consistency level to everything`],
    [[`What exactly is the commit point?`, `One metadata transaction that inserts the version/manifest, updates the file head and appends a change. Before it the upload is invisible; after it the bytes must already be durable.`]],
    ['requirements-estimation', 'reliability-security-observability']);
  Q('req', 'Staff', `Clarifying questions: name the five you'd ask in the first 3 minutes of "Design Google Drive" and what each changes.`,
    [`Max file size (5 TB) → resumable multi-part, huge-file design`, `Sync clients or web only → whole sync engine`, `Sharing/collaboration scope → ACL model, Zanzibar or simple`, `Scale and geography → S3 vs S5`, `Durability / dedup / privacy needs → CAS, encryption, side channels`],
    `<p>Good questions each <b>fork the design</b>: file-size limit chooses between single PUT and chunked resumable; sync clients add the entire change-feed/notification fleet; sharing semantics decide whether you need a graph-based authz service; scale/geography selects the stage; and dedup/encryption requirements decide whether cross-user content addressing is allowed at all (convergent encryption trade-offs).</p>`,
    [`Questions that don't change the design`, `Not asking about client sync`],
    [[`What if the interviewer says "just web"?`, `Drop the sync fleet and local state DB; still need resumable upload, listing and sharing. Mention you'd design the change feed anyway because it also drives notifications and search.`]],
    ['requirements-estimation', 'high-level-architecture']);
  Q('req', 'Staff', `Why is metadata op rate (8 M/s) harder than byte throughput (225 GB/s)?`,
    [`Bytes parallelise trivially by content hash; metadata ops need transactions`, `Listing, permission checks and moves touch multiple rows/keys`, `Hot spots: huge shared folders, popular roots, change-feed tails`, `Read amplification: every open triggers ACL + path + version lookups`, `Caching and denormalisation are the main levers`],
    `<p>Each chunk write is independent and idempotent by content hash — it fans out over thousands of disks. A metadata op like "move folder" or "check read access through 6 parents" touches several related rows and needs a consistent view. And the hot keys are real: a company-wide shared folder is hit by 100 K people.</p>
    <p>Levers: shard by owner, cache ACL decisions with a zookie/revision, denormalise child counts, and keep the commit transaction down to one shard.</p>`,
    [`Treating metadata as "just a database, add replicas"`],
    [[`Which op is worst?`, `Moving a large folder across owners/shards, and permission changes on folders with millions of descendants — both are fan-out writes, so make them lazy or inheritance-based.`]],
    ['metadata-folder-tree-scaling', 'permissions-sharing']);
  Q('req', 'Hard', `Derive the read:write ratio and say how it should drive caching and tiering.`,
    [`≈ 10:1 by requests, ≈ 3:1 by bytes`, `70 % of reads hit blobs < 30 days old`, `90 % of bytes cold (> 90 days)`, `Hot tier small and fast, cold tier large and cheap`, `Metadata is read-heavy → replicas, caches, change feed instead of polling`],
    `<p>Reads dominate requests (listing, metadata, thumbnails) at ~10:1, but by bytes only 3:1 because uploads are large and many reads are previews. Access is heavily recency-skewed: 70 % of reads hit blobs younger than 30 days while 90 % of stored bytes are older than 90 days. So: <b>3× replicated SSD for the hot 10 %</b>, RS(10,4) HDD for warm, archive-class for cold — with automatic demotion by last-access and promotion on read.</p>`,
    [`One storage class for all data`],
    [[`What breaks if you demote too aggressively?`, `Cold reads take >1.5 s and archive retrieval fees explode on "old but suddenly popular" files. Use a minimum residency and promote on the second read.`]],
    ['requirements-estimation', 'multi-region-durability']);

  /* ---------------- API & protocol ---------------- */
  Q('api', 'Hard', `Design the resumable upload protocol. What are the endpoints, and how does a client resume after a crash?`,
    [`POST create session → upload_id, chunk size, expiry`, `Idempotent PUT per chunk with Content-Range / chunk index`, `GET session status returns received bitmap/ranges`, `Commit with manifest and expected file version`, `Server is the source of truth for progress; client never trusts local state alone`],
    `<p><code>POST /uploads</code> {name, parent, size, mime} → <code>upload_id</code>, <code>chunk_size</code>, expiry. Client PUTs chunks to signed URLs: <code>PUT /uploads/{id}/chunks/{idx}</code> (idempotent — same bytes, same result). To resume: <code>GET /uploads/{id}</code> returns the received set; the client uploads only the gaps. Finally <code>POST /uploads/{id}:commit</code> with the ordered chunk ids and <code>If-Match</code> on the file version.</p>
    <p>Idempotency keys, a 24 h expiry and a bitmap in Redis (durable copy in SQL) make crashes on either side harmless.</p>`,
    [`Restarting the file from zero`, `Trusting the client's local progress file`],
    [[`How do you verify chunk integrity?`, `Each chunk carries its SHA-256; the storage front-end verifies on write and refuses mismatches. The commit re-verifies that every chunk id in the manifest exists.`], [`Why a commit step at all?`, `It gives one atomic visibility point. Without it, a partially uploaded file would appear in listings.`]],
    ['api-data-model', 'upload-download-pipeline']);
  Q('api', 'Staff', `Design the sync/changes API. Why a cursor and not "modified since timestamp"?`,
    [`Per-user monotonically increasing change_id`, `GET /changes?cursor=… returns changes + next cursor + has_more`, `Timestamps break with clock skew and same-millisecond writes`, `Cursor is opaque so the backend can change shape`, `Tombstones so deletes are visible; compaction needs a "cursor too old → full resync"`],
    `<p>A change feed is an append-only per-user log keyed by <code>(owner_id, change_id)</code>. The client stores the last applied cursor and asks for everything after it. <b>change_id is gap-free per feed</b> (or at least monotonic), so "after N" is exact. Timestamps lose events when clocks skew or two commits share a millisecond.</p>
    <p>Retention is bounded (say 30 days); an older cursor returns <code>410 cursor_expired</code> and the client does a full tree re-listing.</p>`,
    [`"modified_at > last_sync" queries`, `Forgetting deletes`],
    [[`How do shared-with-me changes reach a user?`, `Fan-out on write to each recipient's feed for small shares; for huge groups, fan-in on read from the share's own log merged client-side.`]],
    ['api-data-model', 'sync-engine']);
  Q('api', 'Hard', `How do you make the commit endpoint idempotent and safe under client retries and concurrent edits?`,
    [`Idempotency-Key or upload_id as the dedup token`, `Commit is a single transaction; replay returns the same version`, `If-Match on head_version → 412 on conflict`, `Conflict policy decided by client (conflict copy) not server overwrite`, `Return 409 vs 412 vs 200-replay consistently`],
    `<p>The commit row is keyed by <code>upload_id</code>; a retry finds the committed session and returns the original result (200, same <code>version</code>). Concurrent edits are detected with optimistic concurrency: the commit says <code>If-Match: head_version=7</code>; if head is 8, the server replies <b>412 Precondition Failed</b> and the sync client creates a conflict copy (see sync engine).</p>`,
    [`Last-writer-wins silently`, `Retries creating a second version`],
    [[`What if the commit transaction succeeds but the response is lost?`, `Client retries with the same upload_id; server sees state=committed and replays the response. No double version.`]],
    ['api-data-model']);
  Q('api', 'Staff', `Pagination of a folder with 5 million children: design the list API.`,
    [`Keyset pagination on (name, file_id) not OFFSET`, `Opaque page token includes sort key and a snapshot revision`, `Page size capped (e.g. 1000)`, `Covering index (parent_id, name, file_id)`, `Consistency: stable under concurrent inserts/deletes`],
    `<p>OFFSET 4,000,000 reads and discards 4 M rows. Use keyset: <code>WHERE parent_id=? AND (name,id) > (?,?) ORDER BY name,id LIMIT 1000</code> with the last key in an opaque token. A covering index makes it an index range scan. For consistency, include the folder's <code>list_revision</code> in the token so a client can detect changes mid-scan and continue from the key (new inserts before the cursor are missed but will arrive via the change feed).</p>`,
    [`OFFSET/LIMIT`, `Returning the whole folder`],
    [[`Sort by modified time?`, `Add an index (parent_id, modified_at, id); the token carries both. Sort options multiply indexes — limit to name, modified, size.`]],
    ['api-data-model', 'metadata-folder-tree-scaling']);
  Q('api', 'Hard', `Which error codes and retry rules should a sync client follow?`,
    [`429/503 with Retry-After → backoff with jitter`, `401 → refresh token; 403 → stop, permission changed`, `404 on a chunk → re-upload; 412 → conflict flow; 410 → resync`, `Idempotent verbs can be retried; commit only with the same key`, `Budget retries to avoid thundering herds`],
    `<p>Classify errors: <b>transient</b> (429, 503, timeouts) → exponential backoff with full jitter capped at ~60 s and honouring <code>Retry-After</code>; <b>auth</b> (401) → refresh once; <b>semantic</b> (403, 404, 412, 410) → change behaviour rather than retry. A global per-device retry budget prevents a million clients from hammering a recovering service.</p>`,
    [`Fixed-interval retries`, `Retrying 403`],
    [[`Why full jitter?`, `After an outage all clients restart together; jitter spreads them uniformly instead of in waves.`]],
    ['api-data-model', 'reliability-security-observability']);
  Q('api', 'Staff', `How does the API version file content differently from file metadata, and why does that matter to ETags?`,
    [`Content version = manifest id/hash; metadata (name, parent, perms) changes don't create content versions`, `ETag for content = manifest hash; metadata revision separate`, `Rename/move are metadata-only: no bytes touched`, `Conditional requests per concern`, `Clients cache blobs by chunk_id forever (immutable)`],
    `<p>Chunks are immutable and content-addressed, so they cache forever. A file's content version is just a pointer to a manifest. Renames and moves bump a <code>meta_revision</code> but not <code>head_version</code>. That means a rename doesn't invalidate cached bytes or re-trigger thumbnailing/search content extraction, and ETags for downloads can be the manifest hash.</p>`,
    [`One revision counter for everything`],
    [[`What triggers a new version?`, `A successful commit with a different manifest. An upload of identical content is a no-op (same manifest hash) and can skip creating a version.`]],
    ['api-data-model', 'versioning-trash-gc']);

  /* ---------------- Chunking, dedup & blob store ---------------- */
  Q('chunk', 'Hard', `Fixed-size vs content-defined chunking: which, and what do you give up?`,
    [`Fixed-size: one inserted byte shifts every later chunk boundary → no dedup/delta`, `CDC: rolling hash (Rabin/Gear) cuts where hash & mask == 0`, `Average 4 MiB with min 1 / max 16 to bound variance`, `CDC costs client CPU (~GB/s with Gear) and more metadata variance`, `Choose CDC on clients for sync/versions; fixed for ingest-only paths`],
    `<p>Insert one byte at the start of a 1 GB file: with <b>fixed 4 MiB chunks</b> every chunk changes — you re-upload 1 GB. With <b>content-defined chunking</b> a rolling hash (Gear/Rabin over a ~48 B window) declares a boundary when <code>hash &amp; (2^22−1) == 0</code>, so boundaries follow the content and only 1–2 chunks around the edit change.</p>
    <p>Costs: CPU on the client (Gear hash ≈ 1–2 GB/s per core is fine), min/max bounds (1 MiB / 16 MiB) to avoid pathological tiny or huge chunks, and slightly more complex manifests.</p>`,
    [`Fixed chunks for everything`, `Forgetting min/max bounds`],
    [[`What is the expected chunk size with a 22-bit mask?`, `Geometric distribution with mean 2^22 = 4 MiB; min/max truncate the tails.`], [`Where would fixed chunking still win?`, `Immutable media uploads (video) where edits never happen, and server-side ingest paths where CPU matters more than dedup.`]],
    ['chunking-dedup-blobstore']);
  Q('chunk', 'Staff', `Cross-user dedup leaks information. Explain the side channel and how you'd mitigate it.`,
    [`"Does chunk exist?" response reveals someone else has this file`, `Timing: skipped upload = fast ack`, `Mitigations: only dedup within account/org by default; or require proof of possession`, `Always make the client upload-time look the same (dummy/delayed)`, `Convergent encryption trade-offs: dedup vs per-user keys`],
    `<p>If the client sends chunk hashes first and the server answers "already have it", an attacker can confirm that <i>someone</i> stores a specific file (a leaked document, a known illegal file). The upload being fast is itself a signal.</p>
    <p>Mitigations in order of strength: dedup <b>only within a user/org</b> (lose cross-user savings, ~30 % → ~10 %); <b>proof of possession</b> — server asks for a few random byte ranges or a salted hash before granting a reference; make responses uniform (always accept, throttle uniformly); or use server-side dedup <i>after</i> ingest so clients can't observe it. Per-user client-side encryption disables cross-user dedup entirely.</p>`,
    [`Ignoring the privacy implications`, `Saying "hash is secure" as the mitigation`],
    [[`Does proof-of-possession fully fix it?`, `It stops "I only know the hash" attacks but not an attacker who owns the file. Combine with per-account rate limits and post-ingest dedup.`]],
    ['chunking-dedup-blobstore', 'reliability-security-observability']);
  Q('chunk', 'Hard', `How do refcounts work for chunks, and what are the races?`,
    [`Refcount incremented per manifest reference at commit, decremented at version deletion`, `Zero refcount ≠ delete immediately: grace period`, `Race: dedup hit increments just as GC deletes`, `Make the increment part of the commit transaction and GC re-check`, `Periodic mark-and-sweep reconciles drift`],
    `<p>Refcount = number of manifests referencing a chunk. The dangerous race: GC sees refcount 0, concurrently a new upload dedups against that chunk and commits. If GC deletes after the commit, you have a manifest pointing to nothing — silent data loss.</p>
    <p>Defences: (1) <b>grace period</b> — a chunk becomes a delete candidate only after refcount stays 0 for 7 days; (2) the dedup path <code>touch</code>es <code>last_seen</code> and re-opens candidates; (3) GC deletes with a <b>conditional</b> check <code>refcount=0 AND last_seen &lt; now−grace</code>; (4) periodic mark-and-sweep recomputes true counts from manifests and repairs drift.</p>`,
    [`Delete at refcount 0`, `Treating refcounts as exact forever`],
    [[`Why are refcounts drift-prone?`, `Crashes between manifest write and increment, retries, failed deletes. Hence the reconciliation sweep.`]],
    ['chunking-dedup-blobstore', 'versioning-trash-gc']);
  Q('chunk', 'Staff', `Design the chunk index. What's the key, what's in the row, and how does it scale?`,
    [`Row key = chunk_id (SHA-256), uniformly distributed → no hot spots`, `Columns: refcount, bytes, storage_class, locations/stripe_id, created_at, last_seen`, `Bigtable/Cassandra, tens of billions → ~ trillions of rows`, `Lookup is a point read; batch API for 100s of ids`, `Bloom filters / in-memory prefix cache`],
    `<p>At S5 there are on the order of 10<sup>12</sup> chunks (1 EB / 4 MiB ≈ 2.5×10<sup>11</sup> unique, more with small files). Row ≈ 100 B → ~25–100 TB index. SHA-256 keys are uniformly random, so range-sharding is balanced for free. Reads are point lookups batched per upload (<code>POST /chunks:missing</code> with up to 1000 ids). Put Bloom filters in front to answer "definitely absent" without a disk read; absent chunks are the common case for new data.</p>`,
    [`Using SQL for the chunk index`, `Prefix-sharding by user`],
    [[`How do you update refcount atomically?`, `Single-row atomic increment (Bigtable ReadModifyWrite / Cassandra LWT or counter-free design: write reference rows and aggregate). Prefer reference-row design to avoid counter drift.`]],
    ['chunking-dedup-blobstore', 'database-at-every-stage']);
  Q('chunk', 'Hard', `Millions of tiny files (1–50 KB): what does chunking do to them and what do you change?`,
    [`One object per tiny file = enormous object count and per-object overhead`, `Pack small chunks into large append-only containers (e.g. 64–256 MiB)`, `Index maps chunk_id → (container, offset, length)`, `Compaction rewrites containers when garbage > threshold`, `Dropbox Magic Pocket-style design (say inferred/public)`],
    `<p>Median file is 200 KB, many are tiny. Storing each as a blob means billions of objects, high per-object metadata cost and poor EC efficiency (can't RS-stripe a 5 KB object). Instead append chunks into <b>containers/extents of ~128 MiB</b>, record <code>(container_id, offset, len)</code> in the chunk index and EC the container as a unit. Deletes mark garbage; <b>compaction</b> rewrites mostly-dead containers.</p>`,
    [`One S3 object per tiny chunk`],
    [[`What's the cost of compaction?`, `Write amplification and repair bandwidth; schedule at low priority and only when live ratio < ~50 %.`]],
    ['chunking-dedup-blobstore']);
  Q('chunk', 'Staff', `GDPR "delete my data" for chunks that other users also reference. What do you actually do?`,
    [`Delete user's references (manifests, versions, metadata) immediately`, `Chunk bytes persist while other refs exist — they are not "the user's data"`, `If last ref: GC after grace; define the SLA (e.g. 30 days incl. backups)`, `Backups/logs/indexes/derived data also within the SLA`, `Crypto-shredding for per-user keys where used`],
    `<p>Deduplicated bytes referenced by another user are no longer that user's personal data once the references are gone; they remain under the other owner's references. Legal view: erase the <b>link and metadata</b> now (hard delete from DB, search index, previews, caches), and the chunk once the refcount reaches zero after grace. Publish a retention window (e.g. 30–180 days for backups). If using <b>per-user envelope keys</b>, destroying the key makes remaining ciphertext unreadable (crypto-shredding).</p>`,
    [`"We soft-delete and keep forever"`, `Forgetting search index, thumbnails and backups`],
    [[`What if a legal hold exists?`, `Hold overrides deletion for scoped items; the deletion request is queued and logged; derived copies are also held.`]],
    ['chunking-dedup-blobstore', 'versioning-trash-gc']);
  Q('chunk', 'Hard', `Where do you compute hashes, and how do you trust a client-supplied chunk_id?`,
    [`Client hashes for dedup; server re-hashes on write`, `Never trust chunk_id without verifying bytes`, `Verification at the storage front-end during streaming`, `Manifest commit verifies all chunks exist and match size`, `Prevents poisoning: attacker claims chunk_id X but uploads other bytes`],
    `<p>If the server trusted claimed ids, an attacker could upload garbage under the hash of a victim's chunk and corrupt every file that dedups to it. So the front-end computes SHA-256 while streaming and rejects mismatches. The "chunk exists" shortcut at commit is only allowed because the chunk was verified at its <i>original</i> write.</p>`,
    [`Trusting hash from the client`],
    [[`Hash collision risk?`, `SHA-256 collisions are computationally infeasible; the realistic risk is bit rot, which scrubbing handles.`]],
    ['chunking-dedup-blobstore', 'reliability-security-observability']);

  /* ---------------- Upload / download pipeline ---------------- */
  Q('xfer', 'Hard', `A user uploads a 5 TB file over a flaky link. Walk through the design end to end.`,
    [`5 TB / 4 MiB ≈ 1.3 M chunks; manifest ≈ 50 MB — batch the manifest`, `Parallel chunk upload (8–16 streams), adaptive`, `Resumable via server bitmap; session lifetime extended with heartbeats`, `Commit sends manifest in pages (manifest_chunks), then a tiny final commit`, `Quota reservation up front; abort cleans up`],
    `<p>1.3 M chunks → a single commit body would be ~50–100 MB, so <b>append manifest pages</b> as chunks complete (<code>POST /uploads/{id}/manifest?page=n</code>) and make the final commit just "seal with count and root hash". Throughput: 8–16 parallel streams; at 100 Mb/s the transfer is ~110 h, so the session must survive days — renew expiry on progress, keep state in SQL not only Redis. Reserve quota at session start and release on abort. Chunks already known (dedup) are skipped.</p>`,
    [`One 5 TB PUT`, `24 h session expiry`],
    [[`Why not a Merkle tree for the manifest?`, `For 5 TB it's attractive: root hash + tree pages enables verification and partial reads. We use a flat paged manifest plus a root hash; a tree is an optimisation for random-access reads.`]],
    ['upload-download-pipeline', 'api-data-model']);
  Q('xfer', 'Staff', `Why direct-to-storage signed URLs, and what are the security and operational risks?`,
    [`Keeps bytes off API servers: bandwidth and CPU`, `URL scoped to one chunk key, short TTL (minutes), content-length and checksum pinned`, `Quota and ACL checked when minting, not at PUT time`, `Storage front-end verifies hash; commit verifies existence`, `Risks: URL leakage, replay, abuse without quota; mitigate with per-session limits`],
    `<p>The API mints a signed URL per chunk bound to <code>upload_id, chunk_idx, expected_sha256, max_len, exp=5 min</code>. Authorisation happened at mint time; the storage edge only validates the signature. Risks: a leaked URL allows writing <i>that chunk</i> only; abuse is bounded by the session's reserved quota and per-user rate limit minted URLs. Revocation is by expiry — keep TTL short and re-mint on retry.</p>`,
    [`Long-lived URLs`, `Skipping hash binding`],
    [[`Download URLs?`, `Same idea but the ACL check happens at mint; for sharing links, mint through an auth proxy so revocation is immediate (short TTL, 60 s).`]],
    ['upload-download-pipeline', 'reliability-security-observability']);
  Q('xfer', 'Hard', `How do range downloads and parallel download work with chunked storage?`,
    [`Range → byte offsets → manifest prefix sums → chunk indices`, `Fetch only the needed chunks, each cacheable by chunk_id`, `Stream through an assembler at the edge or let the client fetch chunks`, `ETag = manifest hash; If-Range`, `Prefetch next chunks for sequential reads`],
    `<p>The manifest holds chunk sizes; a prefix-sum (or per-page offset index) maps byte range <code>[a,b]</code> → chunk indices. The edge assembles the response from chunk reads (<code>GET /chunks/{id}</code>, immutable, perfect CDN keys). Seeking in a 4 GB video touches 1–2 chunks. Parallel download: the client asks for ranges concurrently, each independently verified.</p>`,
    [`Serving whole-file objects only`],
    [[`CDN cache key?`, `chunk_id plus an auth token validated at the edge, not in the cache key (so shared chunks cache once).`]],
    ['upload-download-pipeline']);
  Q('xfer', 'Staff', `Upload is complete but the file isn't visible in the folder listing for 20 s. Diagnose.`,
    [`Commit succeeded but replica lag / cache not invalidated`, `Listing served from replica or Redis stale entry`, `Outbox to change feed/search delayed`, `Read-your-writes: min_change_id token`, `Metrics: commit→listing visible delay p99`],
    `<p>Walk the path: commit tx → outbox → change feed → listing cache. Likely causes: listing read from a lagging replica (lag budget 2 s), a cached folder listing with TTL, or a Kafka consumer backlog updating the denormalised folder index. Fix: return the commit's <code>change_id</code> to the client; the next list carries <code>min_change_id</code> and replicas/caches below it are bypassed (read-your-writes).</p>`,
    [`Blaming the network`, `Setting all reads to primary`],
    [[`How do you alert on it?`, `A synthetic canary uploads a file every minute and measures time-to-listing; page if p99 > 3 s.`]],
    ['upload-download-pipeline', 'reliability-security-observability']);
  Q('xfer', 'Hard', `Thundering herd: a viral file (10 M downloads in 10 minutes). What protects the origin?`,
    [`CDN edge caching by chunk_id`, `Request coalescing at the edge (single origin fetch)`, `Tier-2 regional cache`, `Hot chunk replication in the blob store`, `Link-sharing rate limits, bandwidth quotas/abuse controls`],
    `<p>First request misses; <b>coalescing</b> makes the other 100 K concurrent requests wait on one origin fetch. Immutable chunk ids mean no invalidation problem. Origin sees ~#edges requests, not 10 M. For the blob store, promote the chunk to the hot tier with extra replicas. Abuse side: public-link download quotas (Drive's "download quota exceeded") protect cost.</p>`,
    [`Scaling the origin instead`],
    [[`And if the file is private and ACL checks are per request?`, `Auth at the edge via signed token (short TTL); the bytes are cached by chunk_id, ACL by token — don't put ACL in the cache key.`]],
    ['upload-download-pipeline']);
  Q('xfer', 'Staff', `Where is the exact commit point of an upload and what must be true before it?`,
    [`Single metadata transaction: version + manifest + head + change + quota`, `All chunks durable (acked by storage with the durability policy)`, `Never commit before chunk durability`, `Chunks without commit are orphans → GC`, `Commit idempotent by upload_id`],
    `<p>The commit is the one place where metadata makes bytes reachable. Preconditions: every chunk in the manifest has been <b>durably acked</b> (e.g. 2-of-3 zones for hot, or written to a container with parity). Then one SQL/Spanner transaction inserts <code>file_versions</code> + <code>manifest</code> rows, updates <code>files.head_version/size</code>, increments chunk refs, appends a <code>changes</code> row, and updates <code>used_bytes</code>. Crash before = invisible orphans collected later. Crash after = durable and visible.</p>`,
    [`Acking the client before chunks are durable`],
    [[`Can it span shards?`, `Keep it single-shard (owner-sharded). Refcount increments go to the chunk index asynchronously/idempotently; reconcile with sweeps.`]],
    ['upload-download-pipeline', 'database-at-every-stage']);

  /* ---------------- Sync engine ---------------- */
  Q('sync', 'Hard', `Design the desktop sync client's local state. Why does it need a local database?`,
    [`Three trees: local FS, last-synced (base), remote`, `Local DB records per-path: file id, base manifest hash, mtime, size, state`, `Needed to tell "deleted locally" vs "never seen", and for 3-way diff`, `Journal of pending ops survives crash`, `File-system watcher + periodic scan fallback`],
    `<p>Without a record of what was last synced you can't tell whether a missing file was deleted locally or never downloaded. The client keeps <b>base/local/remote</b> state per item (SQLite): <code>(path, file_id, base_hash, local_mtime, local_size, remote_rev, state)</code>. Diff local vs base = local changes; remote change feed vs base = remote changes; both changed = conflict. A durable op queue lets the client resume after a crash. FS watchers (inotify/FSEvents/USN journal) trigger scans, with a periodic full scan for missed events.</p>`,
    [`Stateless "compare both sides" sync`],
    [[`How do you detect a changed file cheaply?`, `Compare (mtime, size, inode); only hash when those differ. Hash in the background; chunk with CDC and compare chunk lists to upload only deltas.`]],
    ['sync-engine']);
  Q('sync', 'Staff', `Two devices edit the same file offline. Describe conflict detection and resolution.`,
    [`Each upload carries base version; server rejects if head != base (412)`, `Loser becomes a conflict copy: "name (conflicted copy – device – date)"`, `No data is overwritten silently`, `Directories: merge by id; name collisions auto-suffix`, `Mergeable types (Docs) use OT/CRDT instead`],
    `<p>Device A and B both start from version 7. A commits → 8. B commits with <code>If-Match: 7</code> → <b>412</b>. B's client downloads 8 and saves its own content as a conflict copy (<code>report (B's conflicted copy 2026-11-30).docx</code>), syncing both. It's deliberately dumb: for opaque binaries there is no safe merge. Rename/delete conflicts follow rules: edit beats delete (resurrect), rename+rename picks the later server order and records the loser's name in activity.</p>`,
    [`Last write wins`, `Locking files`],
    [[`Why not file locks?`, `Offline devices can't hold locks and lock leaks are painful. Drive offers optional locks only for specific flows (e.g. co-editing a binary via integrations).`]],
    ['sync-engine']);
  Q('sync', 'Hard', `How do you detect a rename or move without re-uploading the file?`,
    [`Server identifies files by file_id, not path`, `Local watcher events (rename) or match by inode/content hash`, `If hash matches a deleted + created pair within a window → move`, `Move is a metadata op: parent_id/name update`, `Folder move is O(1) with adjacency, no per-child writes`],
    `<p>The client records <code>file_id</code> in its local DB (and the OS file ID/inode). A rename shows up as same inode, different path → send <code>PATCH /files/{id} {parent, name}</code>. If the OS lacks stable IDs, pair a delete and a create whose size+hash (chunk list) match within a short window. Since chunks are content-addressed, even a missed detection costs almost nothing — the "new" upload dedups to zero bytes.</p>`,
    [`Delete + re-upload`],
    [[`Moving a folder with 1 M files?`, `One row update with adjacency list. With materialized paths you'd rewrite 1 M rows — see metadata module.`]],
    ['sync-engine', 'metadata-folder-tree-scaling']);
  Q('sync', 'Staff', `How do you notify 50 M online devices of changes within 3 s without polling?`,
    [`Persistent connections (WebSocket/gRPC stream) to edge gateways`, `Notify only "cursor advanced" — tiny; client pulls /changes`, `Subscription by user_id → gateway map in a presence store`, `Fan-out via pub/sub, coalescing multiple changes`, `Fallback long-poll; jittered reconnect after gateway loss`],
    `<p>The notification carries <b>no data</b>, only "user U has changes beyond cursor N", ~50 bytes. Commit appends to the change feed → publishes to a topic keyed by user → the gateway holding that user's sockets pushes. 50 M sockets at ~1 M per gateway = 50+ gateways. Coalesce bursts (a 1000-file upload triggers one nudge per second, not 1000). Pull-after-notify keeps the push path stateless and lossless: a missed push is repaired by the next poll/heartbeat.</p>`,
    [`Pushing file contents or diffs through the socket`, `Polling every second`],
    [[`Gateway dies?`, `Clients reconnect with jitter; on reconnect they send last cursor and get a catch-up. No state is lost because the feed is the source of truth.`]],
    ['sync-engine', 'notifications-activity-feed']);
  Q('sync', 'Hard', `Prevent sync loops/echoes: A's upload comes back down to A as a "remote change". How?`,
    [`Change records include origin device id / client_op_id`, `Client ignores changes it caused or compares remote manifest to local hash`, `Local DB updated at commit time with new base`, `Debounce partial writes (temp files, editors' save patterns)`, `Ignore patterns and atomic-rename detection`],
    `<p>On commit the client writes the new <code>base_hash/version</code> into its local DB. When the change feed returns version 8, the client sees <code>remote_rev == base_rev</code> (or hash matches local) → no-op. Also tag changes with <code>origin_device</code> for logging/optimisation but never rely on it alone. Editors that save by write-temp + rename generate noisy event bursts; settle for ~1–2 s and then hash.</p>`,
    [`Relying on timestamps`],
    [[`What if the filesystem touches mtime after download?`, `Record the mtime you set; treat equal (size, hash) as unchanged regardless of mtime.`]],
    ['sync-engine']);
  Q('sync', 'Staff', `Delta sync: a 2 GB VM image changes by 40 MB. What's transferred and how do you make it cheap?`,
    [`CDC → only changed chunks (≈ 40 MB + boundary chunks)`, `Client sends chunk hashes, server returns missing`, `Download side: only chunks not already local`, `Manifest diff is metadata-size`, `rsync-style rolling checksum optional for in-chunk deltas`],
    `<p>With 4 MiB CDC, a 40 MB in-place change touches ~10–12 chunks (≤ 50 MB), not 2 GB. The client hashes, sends 500 ids, the server says 12 missing, those are uploaded, then a new manifest is committed. On other devices the download is the same diff against locally cached chunks. For smaller edits inside a chunk you could go finer (sub-chunk deltas) at the price of complexity; usually not worth it.</p>`,
    [`Whole-file upload on any change`],
    [[`CPU cost on the client of re-hashing 2 GB?`, `~1–2 s at ~1 GB/s; cache per-chunk hashes keyed by (offset, mtime) to skip unchanged regions.`]],
    ['sync-engine', 'chunking-dedup-blobstore']);
  Q('sync', 'Hard', `A client comes back after 6 months offline. What happens?`,
    [`Cursor too old → 410 → full resync`, `Tree listing by paginated BFS, compare with local base`, `Rate-limit and prioritise (recent files first)`, `Local deletions: be careful — don't propagate "missing" as delete without evidence`, `Server protects with delete-safety thresholds`],
    `<p>The feed retains ~30 days, so the cursor is gone. The client lists the tree, computes a three-way diff against its local DB and queues work. Safety rules prevent disasters: if the diff says 80 % of files were deleted locally (e.g. a drive was unmounted), pause and ask. Server-side, resyncs are rate-limited and cached so a post-holiday resync wave doesn't overload listing.</p>`,
    [`Treating missing local files as deletes`],
    [[`How to limit resync load?`, `Snapshot tokens (consistent listing revision), per-device token bucket, prioritise active folders first.`]],
    ['sync-engine']);

  /* ---------------- Metadata & folder tree ---------------- */
  Q('meta', 'Hard', `Adjacency list vs closure table vs materialized path: choose for Drive and justify.`,
    [`Adjacency (parent_id): O(1) move, listing by index; ancestor queries need recursion`, `Closure table: O(depth) per node on insert, O(subtree) on move`, `Materialized path: cheap subtree prefix queries, move rewrites subtree`, `Drive-like: adjacency list + cached ancestors where needed`, `Depth is small (mean ~5) so ancestor walks are fine with caching`],
    `<p>Drive's dominant ops are "list children", "rename/move" and "check permission through ancestors". <b>Adjacency list</b> makes list and move trivial and O(1). Ancestor lookups (permissions, breadcrumbs) walk depth ≤ ~20 and cache hot ancestors. Closure tables speed up subtree queries but a move of a 1 M-file folder becomes millions of row writes; materialized paths have the same problem. Choose adjacency; add targeted denormalisation (path cache, effective-ACL cache) rather than storing the tree redundantly.</p>`,
    [`Closure table "because queries are faster"`],
    [[`Subtree size queries (folder size)?`, `Maintain async aggregates (counts, bytes) per folder via an event pipeline; never compute on demand.`]],
    ['metadata-folder-tree-scaling']);
  Q('meta', 'Staff', `A shared drive has 5 M items under one root and 100 K active users. Which problems appear and how do you fix them?`,
    [`Hot shard: all rows sharded by owner/drive → one shard takes the traffic`, `Shard by drive_id then by directory subtree/hash of folder id for huge drives`, `Cache listings and ACLs; per-folder read replicas`, `Limits (5 M items) as a product decision`, `Contention on parent folder's counters`],
    `<p>If the shard key is the owner, one organisation-owned shared drive becomes a single hot shard. Options: (1) enforce the <b>5 M item limit</b> so one drive fits a bounded shard; (2) <b>split by sub-key</b>: hash(folder_id) spreads children of different folders while keeping a folder's children together; (3) serve listings from caches/read replicas with version tokens; (4) remove write contention — no synchronous counters on the root, use async aggregates.</p>`,
    [`Assuming users are uniformly distributed`],
    [[`How do you move a folder between shards?`, `Cross-shard move is a saga: copy-link in destination, flip parent pointer, tombstone source; with Spanner it's a single transaction.`]],
    ['metadata-folder-tree-scaling']);
  Q('meta', 'Hard', `How do you keep file names unique per folder yet allow concurrent creates?`,
    [`Unique index (parent_id, name) WHERE trashed_at IS NULL`, `Auto-rename on conflict ("name (1)")`, `Case-insensitivity/Unicode normalisation (NFC) rules`, `Drive actually allows duplicate names — decide and say so`, `Idempotent create by client-supplied id`],
    `<p>Product choice: classic file systems forbid duplicates; Google Drive permits identical names in one folder. If you forbid, use the partial unique index and return <b>409</b>; sync clients then auto-suffix. Normalise names (NFC, case-fold for the index) to avoid <code>é</code> vs <code>é</code> duplicates. Concurrent creates race on the index — exactly one wins, the other retries with a suffix.</p>`,
    [`Application-level "check then insert"`],
    [[`What breaks if you allow duplicates?`, `Path-based APIs and FS sync are ambiguous; sync clients must rename locally. Say so as a trade-off.`]],
    ['metadata-folder-tree-scaling', 'api-data-model']);
  Q('meta', 'Staff', `Strongly consistent folder moves: prevent cycles and orphaning under concurrency.`,
    [`Cycle: moving A under its own descendant`, `Check ancestors of target within the same transaction`, `Cross-shard: transactional (Spanner) or lock-order saga`, `Optimistic version on the moved node and target`, `Move does not change file_id, preserving ACL tuples and links`],
    `<p>Moving A into B where B is under A creates a cycle. Within the transaction: <code>SELECT</code> B's ancestor chain (≤ 20 reads, cached but verified) and abort if A appears. Concurrent moves A→B and B→A are caught by taking row locks / optimistic-version checks on both nodes in id order. On a sharded SQL, restrict single-transaction moves to one shard and use a two-phase saga across shards; on Spanner it's one distributed transaction (cost: cross-region commit latency if the drives live in different regions).</p>`,
    [`Ignoring cycles`],
    [[`How do you test it?`, `Property-based concurrent move test with random trees; assert no cycles and no orphans after every interleaving.`]],
    ['metadata-folder-tree-scaling']);
  Q('meta', 'Hard', `Folder listings: p99 < 300 ms for 10 K children. What's the design?`,
    [`Covering index on (parent_id, name, id, mime, size, modified_at)`, `Keyset pagination of 100–1000`, `Replica reads with min_change_id`, `Redis cache for hot folders keyed by folder + list_revision`, `Avoid per-child ACL calls: filter by folder-level effective ACL or batch check`],
    `<p>10 K rows × ~200 B = 2 MB if returned in one go — don't. Paginate (first page ~100 items, 10–20 ms from a covering index). Permission filtering is the hidden cost: a naive per-child check is 10 K authz calls. Fix: children inherit the folder ACL; only items with <b>explicit overrides</b> need a check, found via an <code>has_acl_override</code> flag or a per-folder override list, and the check is batched.</p>`,
    [`N+1 permission checks`],
    [[`Cache invalidation?`, `Key by (folder_id, list_revision); revision bumps on any child change, so stale entries are never read.`]],
    ['metadata-folder-tree-scaling', 'permissions-sharing']);
  Q('meta', 'Hard', `Why do you need a file_id → shard directory, and how do you avoid it becoming the bottleneck?`,
    [`Sharding by owner means a shared file ID doesn't tell you the shard`, `Option: embed shard in file_id (prefix bits)`, `Directory is a tiny read-mostly key-value (Bigtable/Redis-cached)`, `Resharding changes the mapping → directory indirection allows moves`, `Cache with TTL; stale answers redirected by the shard`],
    `<p>Sharing a file to another user means that user's request arrives with a bare <code>file_id</code>. Either encode the shard into the id (fast, but resharding needs id rewrites) or look it up in <code>file_dir(file_id → owner_id, shard)</code>. It's ~40 B × 500 B rows = 20 TB, point reads only, heavily cached; a wrong cached shard replies with a redirect. Indirection also lets you rebalance owners between shards without changing ids.</p>`,
    [`Scatter-gather to all shards`],
    [[`Why not encode shard in id always?`, `You lose the ability to rebalance. Hybrid: id embeds a virtual-shard (e.g. 4096 vnodes) mapped to physical shards in a small table.`]],
    ['metadata-folder-tree-scaling', 'database-at-every-stage']);

  /* ---------------- Database at every stage ---------------- */
  Q('db', 'Hard', `Postgres is at 85 % CPU at S2 (100 M files). Name the sequence of fixes before sharding.`,
    [`Find the top queries (pg_stat_statements): listings, ACL, changes`, `Covering/partial indexes, keyset pagination`, `Read replicas + Redis for hot metadata`, `Move derived data (activity, previews) out; outbox → Kafka`, `Partition large tables by time/owner hash; only then shard`],
    `<p>Order of operations: measure → index → cache → offload → partition → shard. The listing query with <code>ORDER BY name</code> on a non-covering index, the <code>changes</code> table polling, and the ACL joins are the usual top three. Replicas absorb read traffic (lag budget 2 s with read-your-writes tokens). Moving activity writes to an async pipeline cuts write load by ~30 %. Only when the primary's write IOPS or the 100 M+ row working set exceed memory do you shard — it's a one-way door.</p>`,
    [`Jumping to sharding first`],
    [[`How do you know it's write-bound?`, `WAL generation rate, checkpoint pressure, lock waits; replicas can't help writes.`]],
    ['database-at-every-stage', 'scaling-journey']);
  Q('db', 'Staff', `Pick the shard key for S3 metadata and defend it against "shared folders".`,
    [`owner_id keeps a user's tree and transactions local`, `Shared items need file_id→shard directory and shares_by_principal index sharded by principal`, `Fan-out reads for "shared with me" hit one shard (principal)`, `Hot owners (orgs) need virtual shards/splits`, `Alternative: shard by file_id and lose local tree queries`],
    `<p>Key operations: list a folder, upload, move — all within one owner's tree → <b>owner_id</b> makes them single-shard. Sharing breaks locality: B can open A's file, so lookup goes <code>file_id → shard</code> via the directory, and B's "Shared with me" list is a separate index <code>shares_by_principal</code> sharded by <code>principal_id</code> (written asynchronously with the share). Hot owners (a 100 K-user org drive) get split by folder hash using virtual shards so rebalancing is metadata-only.</p>`,
    [`file_id hash for everything`],
    [[`Consistency between share tuple and shares_by_principal?`, `Outbox-driven eventual consistency (~seconds) is acceptable for the list; the authz check uses the authoritative tuple store.`]],
    ['database-at-every-stage', 'permissions-sharing']);
  Q('db', 'Hard', `How do you do an online migration from unsharded Postgres to 64 shards with no downtime?`,
    [`Dual-write or CDC (Debezium/Vitess VReplication) to new shards`, `Backfill historical data with throttled copy`, `Verify with checksums/shadow reads`, `Cut reads then writes behind a flag, per tenant`, `Keep rollback path until stable`],
    `<p>Steps: (1) deploy shard router; (2) stand up 64 shards and run CDC from the primary keyed by <code>owner_id</code>; (3) backfill in batches (rate-limited to protect prod); (4) shadow-read compare 1 % and fix drift; (5) flip <b>reads</b> per cohort; (6) flip <b>writes</b> with a short per-owner write fence (ms); (7) keep reverse replication for rollback for a week; (8) drop old tables. Per-owner migration means blast radius is a handful of users at a time.</p>`,
    [`Weekend-long maintenance window`],
    [[`What breaks cross-shard?`, `Anything joining across owners: admin reports, shared lists. Those move to the directory/index tables or an analytics copy before the cut.`]],
    ['database-at-every-stage']);
  Q('db', 'Staff', `Why Spanner for S5 metadata, and what do you pay?`,
    [`Externally consistent distributed transactions across regions (TrueTime)`, `Interleaved tables co-locate files/versions/manifests`, `Automatic resharding and multi-region replication`, `Cost: commit latency ≥ cross-region quorum (tens of ms), money`, `Keep writes in the home region to keep latency low`],
    `<p>Moves across shards, ACL tuple + file updates, and shares across regions need real transactions; Spanner gives them with automatic splits. <code>INTERLEAVE IN PARENT files</code> places <code>file_versions</code> and <code>manifests</code> physically with the file row so the commit is mostly local. Cost: a write commits via Paxos across a quorum — pick the leader region = <b>home region</b> of the owner so most commits are single-region (~10 ms), and use stale/bounded-stale reads (≈ 10 s) for listings that can tolerate it.</p>`,
    [`"Spanner is infinitely scalable"`],
    [[`Hotspot risks?`, `Monotonic keys. Use hashed/uuid prefixes; avoid sequential change_id as a primary key at the top-level of a table without owner prefix.`]],
    ['database-at-every-stage', 'multi-region-durability']);
  Q('db', 'Hard', `Design the changes table so it never becomes a hotspot or unbounded.`,
    [`Primary key (owner_id, change_id): per-owner log, no global sequence`, `change_id allocation per owner: sequence in the owner's shard, or HLC timestamp`, `Retention + compaction by TTL, keep latest per file`, `Hot owner (a bot writing 10 K/s) rate-limit/batch`, `Partition by time for cheap drops`],
    `<p>A global auto-increment is a single-writer bottleneck. A per-owner sequence lives with the owner's shard, written in the same transaction as the commit, so ordering is exact and cheap. Retain 30 days; compact older records to "latest state per file" to support catch-up. Protect against a hot owner (an integration creating 10 K files/s) with write coalescing: the feed batches "n changes".</p>`,
    [`Global BIGSERIAL`, `Never deleting old changes`],
    [[`How do you do shared folder changes?`, `A share has its own log (change feed per shared drive); members merge their personal and shared feeds client-side by cursor pair.`]],
    ['database-at-every-stage', 'sync-engine']);
  Q('db', 'Hard', `What does the database/storage look like at S0, S1 and S2? Describe the critical differences.`,
    [`S0: one Postgres + local disk, paths in files table`, `S1: object store for bytes, versions table, upload_sessions, changes, ACL`, `S2: replicas, Redis, workers, derived tables, outbox`, `The key transition: bytes leave the DB host; then reads leave the primary`, `What breaks at each`],
    `<p><b>S0</b>: <code>users, files(disk_path)</code>; 15 GB, one box, disk is the durability story (poor). <b>S1</b>: bytes → object store (<code>object_key = {file_id}/{version}</code>); <code>file_versions, upload_sessions(received_bitmap), file_acl, changes</code>; commit is one txn. <b>S2</b>: Postgres replicas for listings, Redis (<code>upl:{id}</code>, <code>meta:{file_id}</code>, <code>rl:{user}</code>), Kafka workers for thumbnails/scan/index fed by an <b>outbox</b>. Next break: single write primary and byte duplication.</p>`,
    [`Skipping the "why" per stage`],
    [[`Why an outbox rather than publishing to Kafka in the request?`, `Dual-write inconsistency: the DB commit succeeds but Kafka publish fails (or vice versa). Outbox commits atomically with the data; a relay publishes.`]],
    ['database-at-every-stage', 'scaling-journey']);
  Q('db', 'Staff', `Where do manifests live? Compare a rows-per-chunk table with a blob-per-manifest.`,
    [`manifest_chunks(manifest_id, idx, chunk_id): queryable, but 1.3 M rows for a 5 TB file`, `Blob per manifest (protobuf, compressed): one read, immutable`, `Reverse lookup chunk → manifests needed for GC/repair: separate index or sweep`, `Hybrid: header row + manifest blob in object store`, `Chunk reference counting design`],
    `<p>Row-per-chunk is simple and queryable but heavy (a 1 GB file = 250 rows; billions of files → trillions of rows). An immutable <b>manifest blob</b> (ordered ids + sizes, ~40 B/chunk, zstd) stored beside/inside the metadata row cuts it to one read and one write. You lose SQL "who references chunk X?" — which GC needs — so maintain it asynchronously: refcounts in the chunk index and a periodic mark-and-sweep over manifest blobs.</p>`,
    [`Joining manifest_chunks on every download`],
    [[`How do you page a huge manifest?`, `Fixed-size manifest pages (e.g. 10 K chunks, ~400 KB) addressed by (manifest_id, page).`]],
    ['database-at-every-stage', 'chunking-dedup-blobstore']);

  /* ---------------- Permissions & sharing ---------------- */
  Q('acl', 'Hard', `Model sharing: user, group, domain, link; viewer/commenter/editor; inheritance. What's the data model?`,
    [`Relation tuples (object, relation, subject) à la Zanzibar`, `Parent relation for folder inheritance`, `Group membership as nested usersets`, `Link sharing = a special principal (anyone / anyone-with-link + key)`, `Role hierarchy: editor ⊃ commenter ⊃ viewer`],
    `<p>Tuples: <code>file:f1#viewer@user:42</code>, <code>file:f1#parent@folder:f0</code>, <code>folder:f0#editor@group:eng#member</code>. A check <code>can(user, view, f1)</code> walks: direct viewer → inherits from parent folder's viewer/editor → group membership usersets. Roles imply lower roles in the schema (editor includes viewer). Link sharing is a tuple with subject <code>link:{token}</code>, so revocation is just deleting the tuple.</p>`,
    [`Per-file ACL rows copied down on every share`],
    [[`Why not copy ACLs to children?`, `Sharing a folder with 1 M descendants would write 1 M rows; revoke the same. Inheritance by reference makes both O(1).`]],
    ['permissions-sharing']);
  Q('acl', 'Staff', `A check must go through 12 levels of folders and nested groups in < 10 ms. How?`,
    [`Cache check results by (object, user, revision) with zookie`, `Precompute "effective ACL" per folder (flattened) with async maintenance`, `Leopard-style group-membership index (sets)`, `Parallel evaluation of branches with early exit`, `Bound recursion depth; protect with timeouts`],
    `<p>Naively 12 parent hops × group expansions = dozens of reads. Zanzibar answers with <b>caching + a flattened group index (Leopard)</b> so "is user in group G (any depth)?" is a set lookup. Also memoise per-folder effective permissions and store them with a <code>zookie</code> (snapshot timestamp) so a check at least as fresh as the user's last write is guaranteed (new-enemy problem).</p>`,
    [`Recursive SQL for every request`],
    [[`New enemy problem?`, `Alice removes Bob then adds a secret file; a stale check must not let Bob read it. The zookie ties the check's snapshot to the content change.`]],
    ['permissions-sharing']);
  Q('acl', 'Hard', `Revocation: user is removed from a group. When does access end, and how do you make it prompt?`,
    [`Tuple delete is authoritative; caches invalidated or short TTL`, `Signed URLs/links outlive ACL — keep TTL short`, `Open streams: re-check at renewal`, `Sync clients: local copies stay; remote wipe is a separate feature`, `Audit trail`],
    `<p>Revoke by deleting the membership tuple; authz caches are keyed by revision so new checks see it immediately when the caller passes a fresh zookie. Bearer artefacts need care: download URLs (60 s), upload session tokens, and WebSocket subscriptions (re-validated on a timer and by a "permission changed" event). Bytes already synced to a device can't be recalled — say so, and mention enterprise remote wipe.</p>`,
    [`Assuming revoke = bytes gone from the client`],
    [[`Eventual consistency window?`, `Target seconds; for critical cases (e.g. firing an employee) an admin action also invalidates tokens/sessions.`]],
    ['permissions-sharing']);
  Q('acl', 'Staff', `"Shared with me" for a user with 2 M items shared via groups: how do you build it?`,
    [`Reverse index shares_by_principal(principal, file_id, role)`, `Group-granted items: index by group, merge at read`, `Pagination with merged streams`, `Update on share/unshare through outbox`, `Avoid expanding group → members at share time`],
    `<p>Query direction is "by user", the opposite of the check. Maintain <code>shares_by_principal</code> sharded by principal. For group shares write one row for the <b>group</b>, and at read time merge the user's own shares with rows of each group they belong to (K-way merge by modified time). Never fan out to every member at share time: an org-wide share would write 100 K rows.</p>`,
    [`Expanding groups into members on share`],
    [[`A user is in 5,000 groups?`, `Cap merge width; use a precomputed per-user list of "relevant principals" and a bloom/prefilter; or a periodic materialisation for heavy users.`]],
    ['permissions-sharing']);
  Q('acl', 'Hard', `Make a folder with 10 M descendants shared/unshared without writing 10 M rows. What are the pitfalls?`,
    [`Inheritance by parent pointer`, `Explicit overrides on children (broken inheritance) must be tracked`, `Moves change effective permissions instantly`, `Effective-ACL caches invalidated by subtree revision`, `Audit/notifications are async`],
    `<p>One tuple on the folder is all a share needs. The pitfalls: children with explicit overrides (restrictions) — the check merges parent + direct tuples, restrictions are rare and indexed; <b>moving</b> a file into another folder changes who can see it atomically (good, by design, but surprising to users: say so); and any cache of effective permissions must be invalidated by revision counters on the subtree root instead of per-file purges.</p>`,
    [`Propagating ACLs by background job only`],
    [[`How do search results get filtered?`, `Index stores acl_principals for explicit shares; inherited access is resolved by a post-filter check on the top-K results (over-fetch).`]],
    ['permissions-sharing', 'search-previews']);
  Q('acl', 'Staff', `Link sharing security: "anyone with the link". What are the threats?`,
    [`Unguessable token ≥ 128 bits`, `Revocation, expiry, passwords, domain restrictions`, `Rate limits and abuse (hot-linking, malware hosting)`, `Referrer leakage: no tokens in URLs to third parties; use resource keys`, `Audit and anomaly detection`],
    `<p>The link is a bearer credential: 128-bit random token mapped to <code>(file, role)</code>. Threats: leakage through referrers/chat/history (use <code>Referrer-Policy: no-referrer</code>), brute-forcing (128 bits is safe; add rate limits per IP), and abuse as free CDN — enforce download quotas, scan for malware, and throttle. Admin policies can disable external link sharing per domain.</p>`,
    [`Sequential or short ids`],
    [[`Can you revoke one link without revoking another?`, `Yes: tokens are separate tuples; rotating generates a new token and deletes the old.`]],
    ['permissions-sharing', 'reliability-security-observability']);

  /* ---------------- Versions, trash & GC ---------------- */
  Q('ver', 'Hard', `How do versions work with a chunk store without doubling storage?`,
    [`Version = new manifest pointing mostly to existing chunks`, `CDC makes small edits share most chunks`, `Version overhead ~15 % not 100 %`, `Retention policy: keep N / 30 days / forever for pinned`, `Restore = new head version pointing to old manifest (metadata-only)`],
    `<p>Each commit creates a <code>file_versions</code> row pointing to a new manifest. Because chunks are shared, only the changed chunks cost storage. Restoring version 3 is just a <b>new version whose manifest = v3's manifest</b> — zero bytes copied. Retention (e.g. 100 versions or 30 days for regular files; forever for marked "keep") bounds growth, and older versions' unique chunks are released through refcounts.</p>`,
    [`Storing full copies per version`],
    [[`Version explosion from a log file appended every second?`, `Collapse: coalesce versions within a window (e.g. keep one per hour after the first day).`]],
    ['versioning-trash-gc']);
  Q('ver', 'Staff', `Design GC for a 1 EB chunk store: mark-and-sweep vs refcounting. Which and why?`,
    [`Refcounts for fast incremental deletes, mark-and-sweep to correct drift`, `Sweep scans manifests (500 B files) — massive but sharded/batched`, `Grace period (7 d) protects uploads in flight`, `Never delete based on one data source: confirm in two`, `Rate-limited so it never hurts serving`],
    `<p>Pure refcounting is fast but drifts after crashes. Pure mark-and-sweep is accurate but touches every manifest. Hybrid: refcounts drive the candidate list (<code>gc_candidates(chunk_id, first_zero_ref_at)</code>); a <b>weekly mark pass</b> reads manifests in parallel (MapReduce/Dataflow), builds the live set (Bloom filter per range), and reconciles refcounts. Deletion requires: refcount = 0, age &gt; 7 days, absent from the live set, and not under legal hold. Throttle deletes and keep a dry-run mode.</p>`,
    [`Delete immediately at refcount 0`],
    [[`Why 7 days?`, `Max time an upload session or a replica lag could still reference a chunk, plus human time to notice a bug and stop the sweeper before data is gone.`]],
    ['versioning-trash-gc', 'chunking-dedup-blobstore']);
  Q('ver', 'Hard', `Trash and retention: semantics, storage, and quotas.`,
    [`Trash = soft delete flag + tombstone, 30 days`, `Quota still counted while in trash (Drive does)`, `Permanent delete releases refs → GC`, `Legal hold/retention policies override`, `Children of trashed folders and restore ordering`],
    `<p>Delete sets <code>trashed_at</code> on the item (and implicitly its subtree via an ancestor check — don't rewrite descendants). The change feed emits a tombstone so devices remove local copies. A purge job permanently deletes after 30 days: removes versions/manifests, decrements refs, drops index entries. Quota: trashed bytes still count to avoid "free hoarding"; users can empty trash to free them. Holds (Vault) block purge.</p>`,
    [`Hard delete on user delete`],
    [[`Restoring a file whose parent was permanently deleted?`, `Restore into root (or "Restored items") with a note.`]],
    ['versioning-trash-gc']);
  Q('ver', 'Staff', `A bug deletes a sweeper's wrong set — 0.1 % of chunks removed. How do you design so this isn't catastrophic?`,
    [`Delayed physical deletion: first soft-mark, delete later`, `Two-key confirmation / independent verification of live set`, `Canary deletions and rate limits`, `Backup/replica in other region with delayed deletes`, `Detect via read failures → auto-halt`],
    `<p>Defence in depth: the sweeper first <b>marks</b> chunks "pending delete" (still readable), waits 7 days, and the second stage deletes only if no reads and no new refs appeared. The geo-replica applies deletes with extra delay, so you can resurrect. A kill switch halts GC if chunk-read 404 rate rises. Run canaries on 0.001 % of the keyspace first.</p>`,
    [`Single-step delete with no guardrails`],
    [[`What's the blast radius if wrong?`, `Bounded by the rate limit: e.g. 0.1 %/day max, giving you days to notice.`]],
    ['versioning-trash-gc', 'reliability-security-observability']);
  Q('ver', 'Hard', `Quota accounting at scale: how do you count bytes with dedup and versions?`,
    [`Charge logical bytes of the user's heads (+ versions policy), not physical`, `Atomic update in commit transaction on owner shard`, `Shared drives charge the org`, `Reconciliation job recomputes`, `Soft/hard limits; uploads reserve quota`],
    `<p>Charging physical bytes after dedup would let one user's usage change due to others' actions — confusing. Charge <b>logical</b> bytes of the owner's file versions retained. Reserve at session creation (<code>reserved_bytes</code>) so parallel uploads can't exceed the limit, convert to used at commit, release on abort. Recompute nightly from the source of truth and alert on drift.</p>`,
    [`Counting after upload completes`],
    [[`Hot counters on shared drives?`, `Shard the counter (N sub-counters) or use async aggregation with a reserved budget per upload.`]],
    ['versioning-trash-gc']);

  /* ---------------- Search, previews, notifications ---------------- */
  Q('plat', 'Hard', `Design content search with ACLs for 500 B files. What's indexed and how are results filtered?`,
    [`Pipeline: change feed → extract (OCR, PDF text) → analyse → index`, `Index per user/shard; document carries acl_principals + owner`, `Filter by principals at query time + post-check for inherited access`, `Index freshness SLO (minutes)`, `Cost: index only what's worth it; text size limits`],
    `<p>Indexing the full text of every file is expensive; index text for supported types up to a size cap, plus filename and metadata for all. Documents carry <code>acl_principals[]</code> (explicit shares + owner); the query adds <code>filter: principals ∈ {user, user's groups}</code>. Inherited folder access can't be fully denormalised cheaply, so over-fetch 3× and <b>verify with authz</b> on the top results.</p>`,
    [`Searching the SQL database`, `Ignoring permission filtering`],
    [[`How is a share change reflected in the index?`, `Async reindex of the document's ACL field; for a folder share, update an "ancestor_ids" filter instead of rewriting descendants.`]],
    ['search-previews']);
  Q('plat', 'Staff', `Thumbnail/preview generation pipeline: handle a 1 M-file bulk upload and a poison file that crashes workers.`,
    [`Queue per priority (interactive vs bulk)`, `Idempotent jobs keyed by (chunk/manifest hash, kind)`, `Sandboxed workers, CPU/time/memory limits`, `Poison file: retry budget → DLQ, mark failed`, `Dedup by content hash: same bytes, same preview`],
    `<p>Previews are derived and <i>content-addressed</i>: <code>(manifest_hash, kind)</code> → preview, so duplicate files render once. Priority: user-visible/recent files first; bulk backfill in a low-priority queue with autoscaling. Poison files (decompression bombs, malformed PDFs) must be <b>sandboxed</b> (gVisor/Firecracker, seccomp), time-boxed, retried ≤ 3 times, then sent to a DLQ and marked <code>preview_state=failed</code> so the UI shows a generic icon.</p>`,
    [`Unbounded retries`, `Running converters in the API process`],
    [[`How do you avoid head-of-line blocking?`, `Separate queues per class and per-tenant fairness; a single huge job can't starve others.`]],
    ['search-previews']);
  Q('plat', 'Hard', `How do you notify users of shares/comments without spamming or overload?`,
    [`Events → notification service with dedupe/batching`, `Per-user preferences and digest`, `Rate limit per recipient`, `Idempotent delivery IDs`, `Priority: direct mention > bulk activity`],
    `<p>Producers emit events (share, comment, mention) to a topic. The notification service aggregates per recipient inside a window (<i>"5 people edited Q4 plan"</i>), applies preferences and quiet hours, assigns an idempotency key, and fans out via push/email. An org-wide share must not generate 100 K emails instantly — stagger and batch.</p>`,
    [`One email per event`],
    [[`How to avoid duplicates after a retry?`, `(recipient, event_id) dedupe key with a TTL store.`]],
    ['notifications-activity-feed']);
  Q('plat', 'Staff', `A folder with 10 M members/viewers gets a change. How does fan-out work?`,
    [`Don't write 10 M feed entries; write one entry on the share's log`, `Clients subscribed to the shared drive pull its log`, `Notification coalescing and sampling for presence`, `Push only to online devices`, `Hot partition handling`],
    `<p>Fan-out-on-write for 10 M members is a 10 M-row write per change. Instead keep <b>one log per shared drive</b>; each client tracks a cursor per subscribed log. A change publishes one message to the drive's topic; gateways deliver "nudges" to the online subset (say 5 %, 500 K sockets) with batching. Offline users catch up by pulling the log when they connect.</p>`,
    [`Fan-out on write to all members`],
    [[`What's the per-user cost?`, `One extra cursor per subscribed shared drive; a user in 200 drives polls 200 logs → batch cursors in a single multi-log request.`]],
    ['notifications-activity-feed', 'sync-engine']);
  Q('plat', 'Hard', `Malware scanning: when and how, without blocking uploads?`,
    [`Async scan after commit; quarantine on positive`, `Block downloads of unscanned executables? Policy choice`, `Hash reputation first (known good/bad cache by chunk/manifest hash)`, `Size limits, encrypted archives`, `Rescan on signature updates`],
    `<p>Upload ack isn't delayed. Commit enqueues a scan; the first step is a hash-reputation lookup (dedup makes this cheap — the same file is scanned once). Positives set <code>scan_state=infected</code>, blocking downloads/sharing and notifying the owner. Files too big or encrypted get a "can't scan" label. New signatures trigger rescans of recently active content.</p>`,
    [`Synchronous scanning on the upload path`],
    [[`False positives?`, `Appeal flow, per-hash override and staged signature rollouts.`]],
    ['search-previews', 'reliability-security-observability']);

  /* ---------------- Durability & erasure coding ---------------- */
  Q('dur', 'Hard', `Show how you get 11 nines of durability. What's the maths and what actually dominates?`,
    [`Per-drive annual failure ~1–2 %, replica repair time matters`, `RS(10,4) tolerates any 4 losses; probability of 5 concurrent losses within repair window is tiny`, `Dominant risks: correlated failures, software bugs, operator error — not independent disks`, `Spread across racks/zones; scrubbing; fast repair`, `Geo-replica for region disasters`],
    `<p>With RS(10,4) and AFR 2 %, repair window of 6 h: P(a given shard fails in window) ≈ 0.02 × 6/8760 ≈ 1.4×10<sup>−5</sup>. Probability that ≥ 5 of the 14 fail ≈ C(14,5)·p⁵ ≈ 2000 × 5×10<sup>−25</sup> ≈ 10<sup>−21</sup> per stripe-window — astronomically small on paper. In reality durability is limited by <b>correlated</b> events (a bad firmware, rack power, a buggy GC), so the engineering effort goes to failure-domain spreading, checksums, scrubbing and defence against logical deletion — and a geo-copy.</p>`,
    [`Quoting the independent-disk number as the answer`],
    [[`What's the repair window dependent on?`, `Rebuild bandwidth per disk, queue priority, and stripe width — wide stripes read more data per repair.`]],
    ['multi-region-durability']);
  Q('dur', 'Staff', `Replication 3× vs RS(10,4) vs LRC: compare cost, repair traffic, latency and when to use each.`,
    [`3×: 3.0× storage, repair reads 1× data, best read latency`, `RS(10,4): 1.4×, repair reads 10× the lost shard`, `LRC (e.g. 12,2,2): local parity reduces repair reads to ~6`, `Small objects/hot data → replication; large/cold → EC`, `Degraded reads need decode CPU`],
    `<p>Replication is simple and fast but triples cost. RS(10,4) gives 1.4× and survives 4 losses but a single shard repair reads 10 shards (10× amplification) and a degraded read must decode. <b>LRC</b> adds local parities so most single failures need ~6 reads. Policy: hot SSD = 3× replicas; warm HDD = RS(10,4); cold = wider RS(14,4) or LRC with archive class. Small objects are packed into containers before EC.</p>`,
    [`EC everywhere`],
    [[`Cost at 1 EB?`, `3× = 3 EB raw, RS(10,4) = 1.4 EB: saves 1.6 EB — tens of $M/yr in disks and power.`]],
    ['multi-region-durability']);
  Q('dur', 'Hard', `A disk fails. Walk through detection and repair for an EC stripe.`,
    [`Detection: health checks, SMART, read errors`, `Mark shards missing in stripes table`, `Prioritise stripes with the fewest remaining redundancy`, `Rebuild: read k shards, decode, write to a new node in a different failure domain`, `Rate-limit to protect foreground traffic`],
    `<p>Repair service enumerates stripes with shard on the failed disk (<code>stripes(stripe_id, shards[14], state)</code>), orders by remaining margin (stripes that already lost 3 are urgent), reads any 10 surviving shards, recomputes the missing shard and writes it to a healthy disk in a distinct rack/zone, then updates the stripe record. A 16 TB disk = 4 M stripes of ~4 MB shards: repair bandwidth is the constraint, hence limits and priorities.</p>`,
    [`Rebuilding the whole disk synchronously`],
    [[`What about a rack failure?`, `Stripe placement ensures ≤ 2 shards per rack, so a rack loss leaves ≥ 12 shards: readable, repair at high priority.`]],
    ['multi-region-durability']);
  Q('dur', 'Staff', `Silent corruption: how do you detect and fix bit rot?`,
    [`Checksums per chunk and per shard, verified on read and write`, `Background scrubber reads all data every ~30 days`, `Repair from parity/other replica`, `End-to-end hash = chunk_id lets clients verify`, `Metrics: corruption rate per disk model/batch`],
    `<p>Each shard stores a CRC32C; each chunk is addressed by SHA-256. The <b>scrubber</b> continuously reads data, validates the checksum, and on mismatch rebuilds from the stripe. End-to-end: the client or edge verifies <code>sha256(bytes) == chunk_id</code>, so corruption in transit or cache is caught. Track corruption per hardware batch to catch bad firmware.</p>`,
    [`Trusting disk ECC`],
    [[`Scrub bandwidth cost?`, `1 EB over 30 days ≈ 390 GB/s sustained across the fleet — spread over millions of disks it's ~1 % of IO budget.`]],
    ['multi-region-durability', 'reliability-security-observability']);
  Q('dur', 'Hard', `Tiering policy: when to move data between hot, warm and cold and how do you avoid thrash?`,
    [`Last-access age thresholds (30 / 90 d)`, `Size-aware (small hot, large cold)`, `Min residency and hysteresis`, `Rewrite cost: EC encode, metadata update`, `Promote-on-read with admission control`],
    `<p>A background tiering service scans the chunk index by <code>last_seen</code>. Chunks untouched for 30 d move hot→warm (3× → RS(10,4)); after 90 d → cold. Hysteresis (don't demote what was promoted within 14 d) prevents ping-pong. Transitions are metadata-light: the chunk id and manifests don't change, only <code>storage_class/location</code> in the index.</p>`,
    [`Per-file tiering that changes manifests`],
    [[`What about files that are cold but shared widely?`, `Access counts matter more than owner activity; promote on sustained reads.`]],
    ['multi-region-durability']);

  /* ---------------- Multi-region ---------------- */
  Q('region', 'Staff', `Region outage: what's the RPO/RTO for metadata and blobs, and how do you fail over?`,
    [`Metadata: Spanner multi-region quorum → RPO ≈ 0 for committed data; Postgres async → RPO seconds–minutes`, `Blobs: geo-replica async → minutes RPO for the newest chunks`, `Failover = reroute traffic + promote leaders; RTO minutes`, `Uploads in flight resume`, `Degrade to read-only first`],
    `<p>With home-region metadata on Spanner (3 replicas across zones plus a witness region) a region loss keeps committed commits. Blob geo-replication is async, so the newest minutes of chunks may exist only in the dead region → the commit must wait for <b>enough durability</b> (2 zones in-region) and the cross-region copy trails; files whose chunks aren't yet replicated are flagged "at risk" until copied. Failover: global LB removes the region, leaders re-elected, clients retry with their upload sessions; read-only mode for affected users while confirming the replica's completeness.</p>`,
    [`Claiming "zero RPO everywhere"`],
    [[`How do you handle a commit whose chunks aren't geo-replicated?`, `Track replication lag per chunk; a manifest is "geo-safe" only when all its chunks are replicated. On failover, non-safe versions may be missing: surface "recent changes may be unavailable" and retain pointers for recovery when the region returns.`]],
    ['multi-region-durability']);
  Q('region', 'Hard', `Home region design: how do you assign users/shared drives and what about users who travel or orgs spanning continents?`,
    [`Home region by org/user at signup, with residency constraints`, `Reads served nearby (edge, replicas, stale reads)`, `Writes go to home leader: cross-ocean latency for travellers`, `Shared drives have their own home`, `Moving home regions is a migration with a write fence`],
    `<p>Each user and shared drive has a <code>home_region</code> that holds the metadata leader and primary blobs. A traveller in Tokyo with a Frankfurt home pays ~250 ms RTT on writes but gets local reads from the CDN/replicas. For a global org, shared drives can be homed near the majority of active members. Re-homing = copy, fence, flip, with change-feed continuity.</p>`,
    [`One global primary`],
    [[`Can you make writes local everywhere?`, `Only with multi-leader conflict resolution (not wanted for file trees) or by Spanner's per-split leaders; cost is cross-region commit latency anyway.`]],
    ['multi-region-durability']);
  Q('region', 'Staff', `GDPR data residency: an EU org must keep all data in the EU. What do you change?`,
    [`Residency policy per org binds home region and replica regions to EU`, `Geo-replica in a paired EU region, not US`, `Search index, thumbnails, logs, backups, caches all in region`, `Control-plane metadata minimisation`, `Support access controls and audit`],
    `<p>The policy attaches to the org: allowed regions = {eu-west, eu-north}. The placement engine uses it for metadata leader, blob primary and the paired geo-replica. Derived data counts: search shards, preview caches, activity logs, ML features, backups. Edge caches may cache encrypted/short-TTL data only in allowed jurisdictions. Cross-border admin access needs audited approval.</p>`,
    [`Pinning only the primary database`],
    [[`What about a global share between EU and US orgs?`, `The resource lives in its owner's region; remote members read via signed short-lived access, with the policy possibly blocking external sharing.`]],
    ['multi-region-durability']);
  Q('region', 'Hard', `What is a cell and how does it bound blast radius?`,
    [`Self-contained slice of the stack serving a subset of users`, `Users mapped to cells by a routing layer`, `Bad deploy or poison user only hurts one cell`, `Cells have size limits (predictable load testing)`, `Shared services must not couple cells`],
    `<p>A cell contains its own API tier, metadata shards, caches and workers; a router maps <code>user → cell</code>. A bad config rollout goes to <b>one cell first</b> (canary) then the next. A "poison" account (an infinite loop in sync) cannot take down more than 1/N of users. The chunk store is shared across cells via interfaces with strict quotas; the global router and control plane are tiny, heavily tested, and statically stable.</p>`,
    [`One giant shared pool`],
    [[`Cost of cells?`, `Less statistical multiplexing (higher headroom), cross-cell features (share between users in different cells) need a directory and extra hops.`]],
    ['multi-region-durability', 'reliability-security-observability']);
  Q('region', 'Staff', `Cross-region sharing: Alice (EU cell) shares with Bob (US cell). What path does Bob's read take?`,
    [`Authz tuple lives with the resource (Alice's region), replicated read-only for checks`, `Directory resolves file_id → home region`, `Metadata read from a nearby follower with bounded staleness or from home`, `Bytes served by closest replica/CDN`, `Residency policy may block`],
    `<p>Bob's request → global frontend → file directory → file's home region. A check hits the Zanzibar replica local to Bob (tuples are globally replicated for reads) with Alice's zookie. The manifest is fetched (stale-ok) and chunks come from the nearest edge or the geo-replica. Writes by Bob (editor) route to Alice's home leader.</p>`,
    [`Copying the file into Bob's region`],
    [[`Latency for the first byte?`, `~1 RTT to the directory/home + edge fetch: typically 200–400 ms cold; subsequent opens cached.`]],
    ['multi-region-durability', 'permissions-sharing']);

  /* ---------------- Reliability, security, operations ---------------- */
  Q('rel', 'Hard', `Encryption: at rest, in transit, and key management. What's the hierarchy?`,
    [`TLS 1.3 in transit; storage-level encryption at rest`, `Envelope encryption: per-chunk/per-file DEK wrapped by KEK in a KMS`, `Key rotation and access auditing`, `Customer-managed keys (CMEK) and client-side encryption trade dedup`, `Dedup vs encryption tension`],
    `<p>Chunks are encrypted with a data key (DEK) per container/extent; DEKs are wrapped by a key-encryption key (KEK) in a KMS with HSM roots. Rotating the KEK rewraps small DEKs, not bytes. Dedup works when the same plaintext maps to the same ciphertext — if you encrypt per user, you lose cross-user dedup. Convergent encryption (key = hash of content) preserves dedup but is vulnerable to confirmation-of-file attacks.</p>`,
    [`"We use HTTPS"`],
    [[`What does crypto-shredding give you?`, `Delete the KEK/DEK and all ciphertext copies (backups, replicas) become unreadable — satisfying deletion requests quickly.`]],
    ['reliability-security-observability']);
  Q('rel', 'Staff', `Load shedding: the metadata tier is overloaded at 120 % capacity. What do you drop first?`,
    [`Prioritise: commits and authz checks > listings > search/previews/background`, `Reject early with 429/503 + Retry-After`, `Per-user and per-tenant fairness`, `Disable expensive features (content search, thumbnails)`, `Protect the sync feed from stampedes`],
    `<p>Define priority classes ahead of time. Under overload: pause backfills and GC, delay thumbnails and search indexing, serve stale listings from cache, then throttle bulk-sync clients (they can wait) before interactive web users. Shed at the edge (cheap rejection) rather than letting queues grow — latency explodes beyond ~80 % utilisation. Per-tenant quotas stop one org's migration from starving everyone.</p>`,
    [`Autoscaling as the only answer`],
    [[`Why 429 over timeouts?`, `Fast failure with Retry-After lets clients back off; timeouts hold resources and amplify with retries.`]],
    ['reliability-security-observability']);
  Q('rel', 'Hard', `Which SLIs/SLOs do you set and which alerts page someone?`,
    [`Availability of API (success ratio), upload success, download TTFB`, `Durability signals: scrub errors, repair backlog, unreplicated chunks`, `Sync latency p50/p99`, `Burn-rate alerting on error budget`, `Canary probes end to end`],
    `<p>SLIs: commit success ratio (99.99 %), listing p99 300 ms, download TTFB p50 150 ms/p99 600 ms, sync latency p99 15 s, time-to-listing after upload. Page on <b>multi-window burn rate</b> (e.g. 2 % budget in 1 h), repair backlog age, and any increase in checksum failures — durability signals are leading indicators. Dashboards per cell and per region.</p>`,
    [`Alerting on CPU only`],
    [[`How do you test durability?`, `Continuous restore drills, scrub coverage SLOs, chaos kills of nodes/zones, "fire drills" on region evacuation.`]],
    ['reliability-security-observability']);
  Q('rel', 'Staff', `Abuse: one user uploads 50 PB of encrypted junk or hosts malware via links. Controls?`,
    [`Quotas and per-account rate limits`, `Account risk scoring, verification`, `Hash-based and ML detection, link download throttles`, `Billing/denial for free-tier abuse`, `Takedown tooling`],
    `<p>Layers: ingest rate limit per account/IP and per-org; quota reservations; abuse scoring (new account + huge uploads + public links); download quotas on links; scanning and hash blocklists. Operators need tools: freeze account, disable link sharing, purge with legal process. Abuse events feed back into the risk score.</p>`,
    [`Relying on user trust`],
    [[`Dedup helps or hurts?`, `Both: the same payload uploaded 10 K times costs one physical copy (helps), but it enables confirmation attacks (hurts).`]],
    ['reliability-security-observability']);
  Q('rel', 'Hard', `A bad deploy in the sync client corrupts local DBs of 2 % of users. What's the response?`,
    [`Staged rollouts with auto-rollback`, `Server-side kill switch / feature flags per client version`, `Client self-heal: detect corruption, rebuild from server`, `Telemetry on error spikes`, `Postmortem and data-safe design (never delete without verification)`],
    `<p>Stop the rollout, flip a server-side flag forcing older behaviour, and publish the fix. The client's local DB is a cache of server truth: on corruption detection (integrity check fails) it rebuilds by re-listing and rehashing. Crucially, the server rejects destructive operations from the bad version (e.g. mass deletes) via a version-gated safety check.</p>`,
    [`Hotfix to everyone at once`],
    [[`How do you prevent mass deletes from clients?`, `Server-side delete-rate limit + trash for everything + threshold confirmations.`]],
    ['sync-engine', 'reliability-security-observability']);

  /* ---------------- Cost, rollout & judgement ---------------- */
  Q('org', 'Staff', `Where does the money go at 1 EB and what are the top three levers?`,
    [`Disks/power for bytes dominates; metadata and compute are smaller`, `Lever 1: EC and tiering (1.4× vs 3×)`, `Lever 2: dedup and compression, version coalescing`, `Lever 3: egress/CDN efficiency, cold storage`, `Operational cost: repair bandwidth`],
    `<p>Rough shape: storage hardware and power ≫ network egress ≫ compute ≫ metadata DB. Levers: (1) EC for warm/cold saves ~50 % of raw; (2) dedup (30 %) + CDC deltas keep versions at ~15 % overhead; (3) push cold data to archive tiers and shape egress with edge caching. Watch the second-order cost: EC repair bandwidth and read amplification.</p>`,
    [`Optimising metadata DB cost first`],
    [[`How do you prove a lever worked?`, `Cost per logical GB per month and its trend; per-lever A/B (e.g. demote policy changed from 30 d → 21 d).`]],
    ['real-world-architectures', 'multi-region-durability']);
  Q('org', 'Senior Staff', `You inherit a Drive-like system with 3× replication everywhere and a single Postgres. 12 months, 5 engineers. What do you do first?`,
    [`Measure: cost, durability signals, top bottlenecks`, `Quick wins before rewrites: caching, indexes, tiering policy`, `Online-migratable steps: object store first, sharding, then EC`, `Define SLOs and rollback for each step`, `Sequence by risk and ROI`],
    `<p>Quarter 1: observability + durability audit (scrub, checksums), fix the worst queries, add replicas/caches. Quarter 2: <b>content-addressed chunk store</b> behind a feature flag with dual-write for new uploads; dedup gives immediate savings. Quarter 3: shard metadata online by owner. Quarter 4: tiering and RS(10,4) for warm data. Each step reversible, canaried, with a clear metric: cost/GB, p99, incidents.</p>`,
    [`Big-bang rewrite`],
    [[`How do you migrate existing data to the chunk store?`, `Background rechunk job at low priority, oldest/cold first, verifying hashes; keep old objects until verified and GC'd.`]],
    ['scaling-journey']);
  Q('org', 'Staff', `Build vs buy: object storage (S3/GCS) vs your own blob store. When do you build?`,
    [`Start with S3/GCS until cost or control justifies`, `At exabyte scale, own hardware + EC pays off (Dropbox Magic Pocket)`, `Requirements: durability tooling, small-object packing, tiering control`, `Migration cost and risk`, `Team capability`],
    `<p>Under ~10 PB the engineering and ops cost of a custom store outweighs savings. Beyond ~100 PB, owning the stack (hardware choice, SMR drives, custom EC and packing) saves tens of percent — Dropbox publicly moved off S3 to Magic Pocket; Google runs Colossus. The decision includes the migration (they ran dual systems for years), ongoing staffing, and risk to durability.</p>`,
    [`Always build because it's cheaper at scale`],
    [[`What can you buy and build later?`, `Start with S3, keep the chunk abstraction (chunk_id → location) so you can swap backends under the same manifests.`]],
    ['real-world-architectures']);
  Q('org', 'Hard', `Interviewer: "Your design uses Spanner. Why not just use S3 + DynamoDB?" Respond.`,
    [`State requirements that matter: cross-shard transactions, global consistency`, `DynamoDB transactions limits and cross-region (global tables eventual, LWW)`, `S3 fine for bytes, not metadata`, `It's a trade-off: acceptable with different cell design`, `Don't be dogmatic`],
    `<p>Technology names are less important than properties. Needed: transactional folder moves with ACL and quota updates, global read consistency with bounded staleness, automatic resharding. DynamoDB can do transactions in-region, but global tables are last-writer-wins and the 100-item transaction cap/cost may bite. If cells are strictly regional and moves are single-owner, a DynamoDB/Vitess design works — I'd choose based on where cross-entity transactions are needed.</p>`,
    [`Defensive "Google does it"`],
    [[`What breaks first in DynamoDB?`, `Hot partitions on huge shared folders and secondary index consistency for listing/search patterns.`]],
    ['real-world-architectures', 'database-at-every-stage']);
  Q('org', 'Senior Staff', `How do you decide what NOT to build in the first version of Drive?`,
    [`Start with core invariants: durable commit, listing, share basics`, `Defer: dedup, EC, global, search content, previews`, `Design seams: chunk_id abstraction, change feed, authz service interface`, `Avoid one-way doors early`, `Measure before adding`],
    `<p>The irreversible decisions are the data model (file_id, manifests, change feed) and the commit semantics; get those right. Everything else can arrive in stages (the six stages are exactly this): S1 object store + resumable upload; S2 caches/workers; S3 sharding + dedup when volume justifies. Build interfaces so replacing local blobs with a chunk store doesn't change callers.</p>`,
    [`Designing S5 on day one`],
    [[`Which decision is hardest to undo?`, `The sharding key and id format — hence the file_id → shard directory indirection.`]],
    ['scaling-journey']);

  const FC_KEY = 'gdrive-sd-flashcards';
  const MIN = 60000, DAY = 86400000;
  const emptyFc = () => ({ cards: {}, log: { again: 0, hard: 0, good: 0, easy: 0 } });
  function fcLoad() {
    try {
      const s = JSON.parse(localStorage.getItem(FC_KEY) || 'null');
      if (s && s.cards) return Object.assign(emptyFc(), s);
    } catch (e) { /* ignore */ }
    return emptyFc();
  }
  function fcSave(s) {
    try { localStorage.setItem(FC_KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
  }
  function schedule(st, grade, now) {
    const s = st ? Object.assign({}, st) : { ivl: 0, ease: 2.5, reps: 0, lapses: 0 };
    if (grade === 'again') {
      if (s.reps > 0) s.lapses++;
      s.ease = Math.max(1.3, s.ease - 0.2);
      s.ivl = 0;
      s.due = now + (s.reps > 0 ? 10 * MIN : MIN);
    } else if (grade === 'hard') {
      s.ease = Math.max(1.3, s.ease - 0.15);
      if (s.ivl < 1) { s.ivl = 0; s.due = now + 10 * MIN; } else { s.ivl = Math.max(1, s.ivl * 1.2); s.due = now + s.ivl * DAY; }
    } else if (grade === 'good') {
      s.ivl = s.ivl < 1 ? 1 : s.ivl * s.ease;
      s.due = now + s.ivl * DAY;
    } else {
      s.ease += 0.15;
      s.ivl = s.ivl < 1 ? 4 : s.ivl * s.ease * 1.3;
      s.due = now + s.ivl * DAY;
    }
    s.reps++;
    s.last = now;
    return s;
  }
  function human(ms) {
    if (ms < 60 * MIN) return Math.max(1, Math.round(ms / MIN)) + 'm';
    if (ms < DAY) return Math.round(ms / (60 * MIN)) + 'h';
    const d = ms / DAY;
    return d < 30 ? Math.round(d) + 'd' : (d / 30).toFixed(1) + 'mo';
  }

  /* ---------------- coverage keywords (Lab 3) ---------------- */
  const STOP = 'the and for with from that this into than then not are was were per each over under only also when what which your have does done their them they there about after before just like most more less very same other both some such must make made used uses using one two all any can its it\'s via e.g e.g. i.e'.split(' ');
  function kws(s) {
    const out = [];
    String(s).toLowerCase().replace(/<[^>]+>/g, ' ').replace(/[^a-z0-9%.+]+/g, ' ').split(' ').forEach((w) => {
      w = w.replace(/^\.+|\.+$/g, '');
      if (w.length >= 3 && STOP.indexOf(w) < 0 && out.indexOf(w) < 0) out.push(w);
    });
    return out;
  }
  function stem(w) {
    if (w.length > 5) { const m = w.match(/^(.{4,}?)(ing|ed|es|s)$/); if (m) return m[1]; }
    return w;
  }
  function coverage(text, must) {
    const t = ' ' + String(text).toLowerCase().replace(/[^a-z0-9%.+]+/g, ' ') + ' ';
    return must.map((m) => {
      const k = kws(m);
      const hit = k.filter((w) => t.indexOf(' ' + stem(w)) >= 0);
      const need = Math.max(1, Math.ceil(k.length * 0.4));
      return { m, k, hit, ok: hit.length >= need };
    });
  }

  const L = (id) => `<a href="#/${id}">${id}</a>`;
  const DIFFS = ['Hard', 'Staff', 'Senior Staff'];
  const diffCls = (d) => (d === 'Hard' ? 'hq-d1' : d === 'Staff' ? 'hq-d2' : 'hq-d3');
  const areaName = (k) => AREAS.find((a) => a[0] === k)[1];
  QS.forEach((x, i) => { x.id = 'Q' + (i + 1); });

  function chainDialogue(x) {
    const lines = [{ who: 'i', text: x.q }, { who: 'c', text: x.m.slice(0, 3).join('; ') + '…' }];
    x.f.forEach(([fq, fa]) => { lines.push({ who: 'i', text: fq }); lines.push({ who: 'c', text: fa }); });
    lines.push({ who: 'bad', text: 'Weak path: ' + x.t[0] + '.' });
    lines.push({ who: 'note', text: 'Each follow-up probes one level deeper. Two crisp answers in a row usually ends the chain; a vague one invites three more.' });
    return c.dialogue(lines);
  }

  function card(x) {
    return `<div class="hq-card" id="hq-${x.id}" data-area="${x.a}" data-diff="${x.d}" data-text="${c.esc((x.id + ' ' + x.q + ' ' + x.m.join(' ') + ' ' + x.f.map((p) => p[0]).join(' ')).toLowerCase())}">
      <div class="hq-head"><span class="mono hq-num">${x.id}</span><span class="pill ${diffCls(x.d)}">${x.d}</span><span class="small muted">${areaName(x.a)}</span></div>
      <p class="hq-q">${x.q}</p>
      <div class="hq-must"><b>A staff answer must hit:</b><ul>${x.m.map((m) => `<li>${m}</li>`).join('')}</ul></div>
      ${c.details('Model answer', x.ans)}
      ${c.details('Explain like an interviewer — follow-up chain', chainDialogue(x))}
      <div class="hq-tf"><b class="hq-bad">Common traps:</b> ${x.t.join(' · ')}</div>
      <p class="small muted">Review: ${x.l.map(L).join(' · ')}</p>
    </div>`;
  }

  CA.register({
    id: 'staff-hard-questions',
    section: 'interview',
    order: 200,
    title: 'Staff-Level Hard Questions (with Model Answers)',
    level: 'Expert',
    minutes: 120,
    labs: 3,
    tags: ['interview','staff','questions','flashcards','spaced repetition','chunking','dedup','sync','durability'],
    summary: QS.length + ' hard Google Drive questions across 14 areas — must-hit points, model answers, traps and interviewer follow-up chains — plus spaced-repetition flashcards, a follow-up chain drill and an answer coverage checker.',
        render(root, ctx) {
      const counts = AREAS.map(([k, n]) => [`<a href="#" data-goto="hq-sec-${k}">${n}</a>`, String(QS.filter((x) => x.a === k).length), DIFFS.map((d) => QS.filter((x) => x.a === k && x.d === d).length).join(' / ')]);
      const sections = AREAS.map(([k, n]) => `<section class="hq-sec" id="hq-sec-${k}" data-area="${k}">
        <h3 class="hq-area-h">${n}</h3>
        ${QS.filter((x) => x.a === k).map(card).join('')}
      </section>`).join('');
      const areaOpts = AREAS.map(([k, n]) => `<option value="${k}">${n}</option>`).join('');
      const diffOpts = DIFFS.map((d) => `<option>${d}</option>`).join('');
      const qOpts = QS.map((x) => `<option value="${x.id}">${x.id} · ${c.esc(x.q.slice(0, 70))}${x.q.length > 70 ? '…' : ''}</option>`).join('');

      root.innerHTML = `
<style>
.m-staff-hard-questions .hq-card { border: 1px solid var(--border); border-radius: 12px; padding: 12px 16px; margin: 14px 0; background: var(--bg2); }
.m-staff-hard-questions .hq-head { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.m-staff-hard-questions .hq-num { color: var(--accent); font-weight: 700; }
.m-staff-hard-questions .hq-q { font-weight: 700; font-size: 1.05em; margin: 8px 0; }
.m-staff-hard-questions .hq-must ul { margin: 4px 0 8px; }
.m-staff-hard-questions .hq-tf { font-size: 0.92em; margin: 8px 0 4px; }
.m-staff-hard-questions .hq-bad { color: var(--bad); }
.m-staff-hard-questions .hq-d1 { background: #1e3a5f; } .m-staff-hard-questions .hq-d2 { background: #4c1d95; } .m-staff-hard-questions .hq-d3 { background: #7c2d12; }
.m-staff-hard-questions .hq-filter { position: sticky; top: 0; z-index: 3; background: var(--bg); padding: 8px 0; border-bottom: 1px solid var(--border); }
.m-staff-hard-questions .hq-hidden { display: none; }
.m-staff-hard-questions .hq-area-h { margin-top: 26px; border-bottom: 1px solid var(--border); padding-bottom: 4px; }
.m-staff-hard-questions .fc-card { border: 1px solid var(--border); border-radius: 14px; padding: 18px; min-height: 160px; background: var(--bg2); }
.m-staff-hard-questions .fc-front { font-size: 1.1em; font-weight: 700; }
.m-staff-hard-questions .fc-back { margin-top: 12px; border-top: 1px dashed var(--border); padding-top: 10px; }
.m-staff-hard-questions .fc-grades button { min-width: 110px; }
.m-staff-hard-questions .ch-box { border: 1px solid var(--border); border-radius: 12px; padding: 14px; background: var(--bg2); min-height: 120px; }
.m-staff-hard-questions .ch-step { border-left: 3px solid var(--accent); padding: 6px 10px; margin: 8px 0; background: var(--panel2); border-radius: 0 8px 8px 0; }
.m-staff-hard-questions .ch-step.nailed { border-left-color: var(--good); }
.m-staff-hard-questions .ch-step.partial { border-left-color: var(--warn); }
.m-staff-hard-questions .ch-step.miss { border-left-color: var(--bad); }
.m-staff-hard-questions .ch-meter { height: 14px; border-radius: 7px; background: var(--panel2); overflow: hidden; border: 1px solid var(--border); }
.m-staff-hard-questions .ch-meter > div { height: 100%; background: linear-gradient(90deg, var(--bad), var(--warn), var(--good)); width: 0; transition: width .3s; }
.m-staff-hard-questions #cv-text { width: 100%; min-height: 150px; background: var(--bg); color: inherit; border: 1px solid var(--border); border-radius: 8px; padding: 10px; font: inherit; box-sizing: border-box; }
.m-staff-hard-questions .cv-row { display: flex; gap: 8px; align-items: flex-start; padding: 4px 0; border-bottom: 1px dashed var(--border); }
.m-staff-hard-questions .cv-row .cv-k { font-size: 0.82em; color: var(--muted, #94a3b8); }
.m-staff-hard-questions .cv-ok { color: var(--good); } .m-staff-hard-questions .cv-no { color: var(--bad); }
.m-staff-hard-questions mark { background: rgba(34,197,94,.25); color: inherit; border-radius: 3px; }
</style>
<p class="lead">These are the questions that separate staff from senior on "Design Google Drive": open-ended, full of trade-offs, and followed by a chain of "why?" and "what if?". Each one lists the points a staff answer must hit, a model answer, the traps, and the follow-up chain an interviewer would actually run. Practise out loud. Then drill with spaced-repetition flashcards, the follow-up chain drill and the coverage checker.</p>

<h2>How to use this bank</h2>
${c.callout('tip', 'Answer before you peek', 'Read the question, give yourself 3 minutes, answer out loud or in bullets. Then open the model answer and score yourself against the must-hit list. Hit fewer than 3 of 5? Grade the card <b>Again</b> in the flashcards.')}
${c.table(['Area', 'Questions', 'Hard / Staff / Senior Staff'], counts)}
${c.callout('info', 'What makes an answer "staff"', 'Numbers that drive decisions (225 GB/s ingest, 8 M metadata ops/s, 1 EB logical, 1.4× EC). Named trade-offs, with when you\'d pick the other side (fixed vs content-defined chunks, owner vs file sharding, replication vs RS(10,4)). The failure modes and how you detect them (scrubbing, GC races, orphan chunks, hot shards). How you roll it out and operate it. Who else is affected. A senior answer is usually correct; a staff answer is correct <i>and</i> shows judgement about cost, risk and sequencing.')}
${c.steps([
  { title: 'Restate and scope', html: '"So the goal is X under Y; I\'ll assume Z." Ten seconds that keep you from answering the wrong question.' },
  { title: 'Quantify', html: 'Name the number that makes it hard — fleet-wide and per-file/per-folder — and what it forces.' },
  { title: 'Mechanism + invariant', html: 'The core mechanism, then the invariant that makes it correct: single commit transaction, content-addressed immutable chunks, idempotent upload_id, monotonic change_id.' },
  { title: 'Failure modes', html: 'What breaks, how you detect it, how it degrades (read-only, client upload queue) instead of failing.' },
  { title: 'Operate and roll out', html: 'SLIs and alerts, migration or rollout plan, teams involved.' },
])}

<h2>Question bank (${QS.length} questions)</h2>
<div class="hq-bank">
<div class="hq-filter controls">
  <label>Area <select id="hq-area"><option value="">All areas</option>${areaOpts}</select></label>
  <label>Difficulty <select id="hq-diff"><option value="">All</option>${diffOpts}</select></label>
  <label>Search <input id="hq-search" type="search" placeholder="e.g. dedup, zookie, erasure, 5 TB"></label>
  <button class="btn btn-sm" id="hq-expand">Expand all answers</button>
  <span class="pill" id="hq-count">${QS.length} shown</span>
</div>
${sections}
</div>

<h2>Live Lab 1 — Spaced-repetition flashcards</h2>
${c.lab('Flashcard trainer', 'Every question is a card. Answer out loud, reveal, grade yourself honestly. An SM-2-style scheduler decides when you see the card again: <b>Again</b> brings it back in a minute, <b>Easy</b> pushes it out by days. Progress is saved in this browser (localStorage key <code>gdrive-sd-flashcards</code>).', `
  <div class="controls">
    <label>Area <select id="fc-area"><option value="">All</option>${areaOpts}</select></label>
    <label>Difficulty <select id="fc-diff"><option value="">All</option>${diffOpts}</select></label>
    <label><input type="checkbox" id="fc-ahead"> Study ahead (ignore due dates)</label>
    <button class="btn btn-sm" id="fc-skip">Time travel +1 day</button>
    <button class="btn btn-sm btn-danger" id="fc-reset">Reset progress</button>
  </div>
  ${c.stats([{ label: 'Cards in filter', value: '0', id: 'fc-total' }, { label: 'Due now', value: '0', id: 'fc-due', tone: 'warn' }, { label: 'New', value: '0', id: 'fc-new' }, { label: 'Learning', value: '0', id: 'fc-learn' }, { label: 'Mature (≥21d)', value: '0', id: 'fc-mature', tone: 'good' }, { label: 'Retention', value: '—', id: 'fc-ret' }])}
  <div class="fc-card" id="fc-card"></div>
  <div class="controls fc-grades" id="fc-grades"><button class="btn" id="fc-show">Show answer (Space)</button>${['again', 'hard', 'good', 'easy'].map((k, i) => `<button class="btn${k === 'again' ? ' btn-danger' : k === 'good' ? ' btn-primary' : ''}" id="fc-g-${k}" data-grade="${k}" style="display:none">${i + 1}. ${k}</button>`).join('')}</div>
  <canvas id="fc-chart" height="150" style="width:100%"></canvas>
  <p class="small muted">The chart shows how many cards in the current filter sit in each interval bucket. Keyboard: <b>Space</b> reveals; <b>1–4</b> grades (while the lab has focus).</p>
`)}

<h2>Live Lab 2 — Explain like an interviewer: follow-up chain drill</h2>
${c.lab('Follow-up chain drill', 'Interviewers rarely stop at your first answer. Pick a question (or roll a random one). Answer the opener, then the follow-ups one at a time: think or say your answer, reveal the model answer, and grade yourself <b>Nailed</b> / <b>Partial</b> / <b>Missed</b>. The depth meter shows how far down the chain you held up. Two misses in a row and the interviewer moves on — that\'s what a "lacks depth" note looks like.', `
  <div class="controls">
    <label>Question <select id="ch-q">${qOpts}</select></label>
    <button class="btn btn-sm" id="ch-rand">🎲 Random Staff+ question</button>
    <button class="btn btn-sm btn-primary" id="ch-start">Start chain</button>
  </div>
  ${c.stats([{ label: 'Depth reached', value: '0', id: 'ch-depth' }, { label: 'Chain score', value: '0%', id: 'ch-score' }, { label: 'Signal', value: '—', id: 'ch-level' }, { label: 'Chains done', value: '0', id: 'ch-done' }])}
  <div class="ch-meter"><div id="ch-bar"></div></div>
  <div class="ch-box" id="ch-box"><p class="muted">Press <b>Start chain</b>.</p></div>
  <div class="controls" id="ch-acts"><button class="btn" id="ch-show">Reveal model answer</button><button class="btn btn-primary" id="ch-g2" data-cg="2">✅ Nailed</button><button class="btn" id="ch-g1" data-cg="1">🟡 Partial</button><button class="btn btn-danger" id="ch-g0" data-cg="0">❌ Missed</button><button class="btn btn-sm" id="ch-again">Retry this chain</button><button class="btn btn-sm" id="ch-next">Next random</button></div>
`)}

<h2>Live Lab 3 — Answer coverage checker</h2>
${c.lab('Coverage checker', 'Type your answer to a question in 3 minutes. The checker matches it against the must-hit points using keywords (crude but honest: if you never said "epoch", you didn\'t mention fencing). It shows which points you covered, which you missed, and highlights the words that counted. Use <b>Load a weak sample</b> to see what a typical senior answer scores.', `
  <div class="controls">
    <label>Question <select id="cv-q">${qOpts}</select></label>
    <button class="btn btn-sm" id="cv-start">▶ Start 3-min timer</button>
    <button class="btn btn-sm" id="cv-sample">Load a weak sample</button>
    <button class="btn btn-sm btn-primary" id="cv-check">Check coverage</button>
    <button class="btn btn-sm" id="cv-clear">Clear</button>
  </div>
  <p id="cv-prompt" class="hq-q"></p>
  ${c.stats([{ label: 'Time left', value: '3:00', id: 'cv-time' }, { label: 'Must-hit covered', value: '—', id: 'cv-cov' }, { label: 'Words', value: '0', id: 'cv-words' }, { label: 'Verdict', value: '—', id: 'cv-verdict' }])}
  <textarea id="cv-text" placeholder="Write your answer here: mechanism, invariant, numbers, failure modes, rollout…"></textarea>
  <div id="cv-out"></div>
`)}

<h2>How hard questions go wrong</h2>
${c.scenario({
  title: 'Answering the dedup question with "we hash the file"',
  severity: 'high',
  context: 'Asked how Drive avoids storing duplicates, the candidate says "hash the whole file and compare" and stops.',
  symptoms: ['No chunking, so a 1-byte edit re-uploads the whole file', 'No mention of the privacy side channel', 'Cannot explain refcounts or GC races'],
  rootCause: 'Treating dedup as a lookup instead of a system: chunking, content addressing, refcounting, grace-period GC, and privacy.',
  impact: '"Lacks depth on the core storage problem" — the most common down-level on Drive interviews.',
  solutions: [
    { name: 'Chunk → address → refcount → GC', how: 'CDC (~4 MiB) → chunk_id = sha256 → POST /chunks:missing → manifest commit increments refs → 7-day grace GC.', pros: ['Covers delta sync, versions and cost'], cons: ['Needs privacy mitigations'], when: 'Any storage question.' },
    { name: 'Name the side channel yourself', how: 'Say "cross-user dedup leaks existence; I would use proof of possession or dedup post-ingest".', pros: ['Shows staff-level paranoia'], cons: [], when: 'Whenever dedup comes up.' },
  ],
  takeaway: 'Dedup is chunking + addressing + refcounting + GC + privacy. Say all five.',
})}
${c.scenario({
  title: 'Great architecture, no durability numbers',
  severity: 'medium',
  context: 'Candidate draws a perfect S5 diagram but when asked "how do you get 11 nines?" answers "we replicate 3 times".',
  symptoms: ['No repair time, no failure-domain spread', 'No mention of scrubbing or correlated failures', 'No geo story'],
  rootCause: 'Equating redundancy with durability. Durability = redundancy × fast repair × independence × detection.',
  impact: '"Strong boxes, weak guarantees" — durability is the promise of the product.',
  solutions: [
    { name: 'Four-part durability answer', how: 'RS(10,4) across racks/zones; repair within hours; scrubber verifies checksums monthly; geo-replica in a paired region.', pros: ['Complete, quantifiable'], cons: [], when: 'Any durability or region question.' },
  ],
  takeaway: 'Durability is a process (detect, repair, spread), not a replica count.',
})}
${c.scenario({
  title: 'Metadata sharded by owner, then "shared folder" asked',
  severity: 'medium',
  context: 'After choosing owner_id as the shard key the interviewer asks how Bob opens Alice\'s file.',
  symptoms: ['Scatter-gather to all 64 shards', 'No directory, no reverse index', 'Hand-waving about caching'],
  rootCause: 'Choosing a shard key without enumerating the access patterns that cross it.',
  impact: '"Didn\'t consider the second access pattern" — shows up in every sharding question.',
  solutions: [
    { name: 'Directory + reverse index', how: 'file_dir(file_id → shard) cached; shares_by_principal sharded by principal; group shares stored once, merged on read.', pros: ['Point lookups only'], cons: ['Eventual consistency on the shared list'], when: 'Any sharded design.' },
  ],
  takeaway: 'Every shard key is wrong for some query. Name that query and its escape hatch.',
})}

<h2>An interviewer chain, start to finish</h2>
${c.dialogue([
  { who: 'i', text: 'How do you make sure an acknowledged upload is never lost?' },
  { who: 'c', text: 'The commit transaction runs only after every chunk is durably acked by the blob store — for hot data a 3-way zone write, for warm an RS(10,4) stripe — so an ack means the data survives a zone loss.' },
  { who: 'i', text: 'And if the commit transaction succeeds but the response is lost?' },
  { who: 'c', text: 'The client retries with the same upload_id. The server finds the session committed and replays the original version number. No duplicate version.' },
  { who: 'i', text: 'What if the chunks were uploaded but the commit never happens?' },
  { who: 'c', text: 'Orphans. They have refcount 0 and no manifest; the GC finds them after the 7-day grace and deletes them. Upload sessions expire after 24 hours of inactivity and free the reserved quota.' },
  { who: 'bad', text: 'Weak: "We write to three replicas, so it can\'t be lost." No commit point, no failure of the retry path.' },
  { who: 'note', text: 'The strong answer names the commit point, the idempotency key and the orphan path — three mechanisms, one per failure.' },
], 'Durability chain')}

<h2>Hard follow-ups about the bank itself</h2>
${c.details('How should I use 80+ questions in two weeks?', '<p>Day 1–3: read area by area, answer aloud. Day 4–10: flashcards daily (15 min) + one follow-up chain each day. Day 11–14: full mocks (module 21) and curveballs. Prioritise chunking/dedup, metadata sharding, sync, durability and multi-region: these are asked in over 80 % of Drive interviews.</p>')}
${c.details('What if my answer disagrees with the model answer?', '<p>Fine if you can defend it with numbers and failure modes. Model answers are one good path, not the only one. Check the must-hit list, not the wording.</p>')}

<h2>Check yourself</h2>
${c.quiz([
  { q: 'Why does content-defined chunking beat fixed-size chunking for sync?', options: ['It uses less CPU', 'A byte inserted early only changes nearby chunk boundaries', 'It produces smaller manifests', 'It removes the need for hashing'], answer: 1, explain: 'Boundaries follow the content, so an insert shifts only 1–2 chunks instead of every later chunk.' },
  { q: 'A dedup hit races with GC deleting a zero-refcount chunk. The right defence is…', options: ['A global lock', 'A grace period plus conditional delete and a periodic mark-and-sweep', 'Never delete', 'Compress chunks'], answer: 1, explain: 'Grace period, conditional check on refcount/last_seen and mark-and-sweep reconciliation together close the window.' },
  { q: 'Which statement about durability is most accurate?', options: ['3 replicas = 11 nines', 'Durability depends on repair speed, failure-domain spread, scrubbing and correlated-failure defence', 'Only geo-replication matters', 'Erasure coding reduces durability'], answer: 1, explain: 'The independent-disk maths is astronomically good; correlated events and slow repair dominate.' },
  { q: '"Shared with me" for a user in 5,000 groups is best built by…', options: ['Writing a row per member at share time', 'A group-level share row merged at read time with the user\'s own shares', 'Scanning all files', 'Client-side filtering'], answer: 1, explain: 'Fan-out on write for big groups is catastrophic; merge on read.' },
  { q: 'Why does the change feed use a cursor instead of modified_at?', options: ['Timestamps are bigger', 'Clock skew and ties lose events; a per-owner monotonic id is exact', 'Cursors are encrypted', 'It saves bandwidth only'], answer: 1, explain: 'A per-owner monotonic change_id makes "after N" exact.' },
  { q: 'What is the commit point of an upload?', options: ['Last byte received', 'The single metadata transaction that makes the manifest the file head', 'The CDN purge', 'The thumbnail'], answer: 1, explain: 'Before it the upload is invisible; chunks must already be durable.' },
  { q: 'Best protection against a cross-user dedup side channel?', options: ['SHA-512', 'Proof of possession / dedup within org / post-ingest dedup with uniform responses', 'Smaller chunks', 'More replicas'], answer: 1, explain: 'The leak is the "exists" signal; remove or uniformise it.' },
])}

${c.takeaways([
  'Staff answers = mechanism + invariant + numbers + failure modes + rollout/operations.',
  'Correctness lives in two places: the single commit transaction and the content-addressed, verified, refcounted chunk store.',
  'Know the numbers: 225 GB/s ingest, 8 M metadata ops/s, 1 EB logical, RS(10,4) = 1.4×, 11 nines needs geo.',
  'Every shard key is wrong for some query — name it and its directory/index escape hatch.',
  'For deletion and residency questions, enumerate every copy: chunks, manifests, index, previews, caches, backups.',
])}
`;

      const $ = (s) => root.querySelector(s);
      const setStat = (id, v) => { const el = root.querySelector('#' + id + ' .stat-value'); if (el) el.textContent = v; };

      /* ---------- question bank filter ---------- */
      const fArea = $('#hq-area'), fDiff = $('#hq-diff'), fSearch = $('#hq-search');
      function applyFilter() {
        const a = fArea.value, d = fDiff.value, s = fSearch.value.trim().toLowerCase();
        let n = 0;
        root.querySelectorAll('.hq-card').forEach((el) => {
          const ok = (!a || el.dataset.area === a) && (!d || el.dataset.diff === d) && (!s || el.dataset.text.indexOf(s) >= 0);
          el.classList.toggle('hq-hidden', !ok);
          if (ok) n++;
        });
        root.querySelectorAll('.hq-sec').forEach((sec) => sec.classList.toggle('hq-hidden', !sec.querySelector('.hq-card:not(.hq-hidden)')));
        $('#hq-count').textContent = n + ' shown';
      }
      fArea.addEventListener('change', applyFilter);
      fDiff.addEventListener('change', applyFilter);
      fSearch.addEventListener('input', applyFilter);
      let expanded = false;
      $('#hq-expand').addEventListener('click', (e) => {
        expanded = !expanded;
        root.querySelectorAll('.hq-sec .hq-card > details').forEach((d) => { d.open = expanded; });
        e.target.textContent = expanded ? 'Collapse all answers' : 'Expand all answers';
      });
      root.querySelectorAll('[data-goto]').forEach((a) => a.addEventListener('click', (e) => {
        e.preventDefault();
        const t = root.querySelector('#' + a.dataset.goto);
        if (t && t.scrollIntoView) t.scrollIntoView({ behavior: 'smooth' });
      }));

      /* ---------- flashcards ---------- */
      let fc = fcLoad();
      let offset = 0, cur = null, revealed = false, resetArmed = false;
      const now = () => Date.now() + offset;
      function pool() {
        const a = $('#fc-area').value, d = $('#fc-diff').value;
        return QS.filter((x) => (!a || x.a === a) && (!d || x.d === d));
      }
      function nextCard() {
        const p = pool(), t = now();
        const due = p.filter((x) => fc.cards[x.id] && fc.cards[x.id].due <= t).sort((x, y) => fc.cards[x.id].due - fc.cards[y.id].due);
        if (due.length) return due[0];
        const fresh = p.filter((x) => !fc.cards[x.id]);
        if (fresh.length) return fresh[0];
        if ($('#fc-ahead').checked) return p.slice().sort((x, y) => fc.cards[x.id].due - fc.cards[y.id].due)[0] || null;
        return null;
      }
      function fcStats() {
        const p = pool(), t = now();
        let due = 0, nw = 0, learn = 0, mature = 0;
        const b = [0, 0, 0, 0, 0, 0];
        p.forEach((x) => {
          const s = fc.cards[x.id];
          if (!s) { nw++; b[0]++; return; }
          if (s.due <= t) due++;
          if (s.ivl < 1) { learn++; b[1]++; } else if (s.ivl < 3) b[2]++; else if (s.ivl < 7) b[3]++; else if (s.ivl < 21) b[4]++; else { mature++; b[5]++; }
        });
        const lg = fc.log, tot = lg.again + lg.hard + lg.good + lg.easy;
        setStat('fc-total', p.length); setStat('fc-due', due); setStat('fc-new', nw); setStat('fc-learn', learn); setStat('fc-mature', mature);
        setStat('fc-ret', tot ? Math.round(((tot - lg.again) / tot) * 100) + '%' : '—');
        sim.barChart($('#fc-chart'), { labels: ['new', 'learning', '1–3d', '3–7d', '7–21d', '21d+'], values: b, colors: ['#64748b', '#f59e0b', '#38bdf8', '#818cf8', '#a78bfa', '#22c55e'], fmt: (v) => String(Math.round(v)) });
      }
      function fcButtons(shown, empty) {
        $('#fc-show').style.display = shown || empty ? 'none' : '';
        root.querySelectorAll('[data-grade]').forEach((b) => { b.style.display = shown ? '' : 'none'; });
      }
      $('#fc-show').addEventListener('click', reveal);
      root.querySelectorAll('[data-grade]').forEach((b) => b.addEventListener('click', () => grade(b.dataset.grade)));
      function fcRender() {
        cur = nextCard();
        revealed = false;
        const box = $('#fc-card');
        if (!cur) {
          box.innerHTML = '<p class="fc-front">🎉 Nothing due in this filter.</p><p class="muted">Come back later, change the filter, tick "Study ahead", or use "Time travel" to simulate tomorrow.</p>';
          fcButtons(false, true);
          fcStats();
          return;
        }
        const st = fc.cards[cur.id];
        box.innerHTML = `<div class="small muted"><span class="mono">${cur.id}</span> · ${areaName(cur.a)} · ${cur.d} · ${st ? 'review #' + (st.reps + 1) : 'new card'}</div><p class="fc-front">${cur.q}</p><div id="fc-back"></div>`;
        fcButtons(false, false);
        fcStats();
      }
      function reveal() {
        if (!cur || revealed) return;
        revealed = true;
        $('#fc-back').innerHTML = `<div class="fc-back"><b>Must hit:</b><ul>${cur.m.map((m) => `<li>${m}</li>`).join('')}</ul>${c.details('Full model answer', cur.ans)}<p class="small"><b>Traps:</b> ${cur.t.join(' · ')}</p></div>`;
        if (CA.hydrate) CA.hydrate($('#fc-back'));
        const t = now(), st = fc.cards[cur.id];
        ['again', 'hard', 'good', 'easy'].forEach((k, i) => { $('#fc-g-' + k).textContent = (i + 1) + '. ' + k[0].toUpperCase() + k.slice(1) + ' · ' + human(schedule(st, k, t).due - t); });
        fcButtons(true, false);
      }
      function grade(g) {
        if (!cur || !revealed) return;
        fc.cards[cur.id] = schedule(fc.cards[cur.id], g, now());
        fc.log[g]++;
        fcSave(fc);
        fcRender();
      }
      ['#fc-area', '#fc-diff', '#fc-ahead'].forEach((s) => $(s).addEventListener('change', fcRender));
      $('#fc-skip').addEventListener('click', () => { offset += DAY; fcRender(); });
      $('#fc-reset').addEventListener('click', (e) => {
        if (!resetArmed) {
          resetArmed = true;
          e.target.textContent = 'Click again to confirm';
          ctx.timeout(() => { resetArmed = false; e.target.textContent = 'Reset progress'; }, 3000);
          return;
        }
        resetArmed = false;
        e.target.textContent = 'Reset progress';
        fc = emptyFc();
        offset = 0;
        fcSave(fc);
        fcRender();
      });
      const labEl = $('#fc-card').closest('.lab') || $('#fc-card').parentElement;
      labEl.setAttribute('tabindex', '0');
      labEl.addEventListener('keydown', (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
        if (e.key === ' ') { e.preventDefault(); reveal(); } else if (revealed && e.key.length === 1 && '1234'.indexOf(e.key) >= 0) grade(['again', 'hard', 'good', 'easy'][+e.key - 1]);
      });
      fcRender();

      /* ---------- follow-up chain drill ---------- */
      const ch = { x: null, step: 0, shown: false, grades: [], done: 0 };
      const chRng = sim.rng(2301);
      function chSteps(x) {
        return [[x.q, '<b>Must hit:</b> ' + x.m.join(' · ')]].concat(x.f.map(([q, a]) => [q, a]));
      }
      function chLevel() {
        const g = ch.grades;
        if (!g.length) return '—';
        const pct = g.reduce((s, v) => s + v, 0) / (2 * g.length);
        const depth = g.filter((v) => v > 0).length;
        if (pct >= 0.85 && depth >= 2) return 'Staff+';
        if (pct >= 0.6) return 'Staff (borderline)';
        if (pct >= 0.35) return 'Senior';
        return 'Not yet';
      }
      function chDraw() {
        const box = $('#ch-box');
        if (!ch.x) return;
        const steps = chSteps(ch.x);
        const g = ch.grades;
        const cls = ['miss', 'partial', 'nailed'];
        let h = `<div class="small muted"><span class="mono">${ch.x.id}</span> · ${areaName(ch.x.a)} · ${ch.x.d}</div>`;
        for (let i = 0; i < ch.step && i < steps.length; i++) {
          h += `<div class="ch-step ${cls[g[i]]}"><b>${i === 0 ? 'Opener' : 'Follow-up ' + i}:</b> ${steps[i][0]}<div class="small">${steps[i][1]}</div></div>`;
        }
        const missesInRow = g.length >= 2 && g[g.length - 1] === 0 && g[g.length - 2] === 0;
        const over = ch.step >= steps.length || missesInRow;
        if (!over) {
          h += `<div class="ch-step"><b>${ch.step === 0 ? 'Opener' : 'Follow-up ' + ch.step}:</b> ${steps[ch.step][0]}${ch.shown ? `<div class="small">${steps[ch.step][1]}</div>` : '<div class="small muted">Answer out loud first…</div>'}</div>`;
          chBtns(ch.shown ? ['ch-g2', 'ch-g1', 'ch-g0'] : ['ch-show']);
        } else {
          h += `<div class="callout ${missesInRow ? 'warn' : 'good'}" style="padding:8px 12px;margin-top:8px"><b>${missesInRow ? 'Interviewer moves on after two misses in a row.' : 'Chain complete.'}</b> Signal: ${chLevel()}. ${missesInRow ? 'Review ' + ch.x.l.map(L).join(', ') + ' and retry.' : ''}</div>`;
          chBtns(['ch-again', 'ch-next']);
          if (!ch.counted) { ch.counted = true; ch.done++; }
        }
        box.innerHTML = h;
        const pct = g.length ? Math.round((g.reduce((s, v) => s + v, 0) / (2 * g.length)) * 100) : 0;
        const depth = g.filter((v) => v > 0).length;
        setStat('ch-depth', depth + ' / ' + steps.length);
        setStat('ch-score', pct + '%');
        setStat('ch-level', chLevel());
        setStat('ch-done', ch.done);
        $('#ch-bar').style.width = Math.round((depth / steps.length) * 100) + '%';
      }
      function chBtns(on) { ['ch-show', 'ch-g2', 'ch-g1', 'ch-g0', 'ch-again', 'ch-next'].forEach((id) => { $('#' + id).style.display = on.indexOf(id) >= 0 ? '' : 'none'; }); }
      chBtns([]);
      const chOver = () => { const g = ch.grades; return !ch.x || ch.step >= chSteps(ch.x).length || (g.length >= 2 && g[g.length - 1] === 0 && g[g.length - 2] === 0); };
      $('#ch-show').addEventListener('click', () => { if (!chOver()) { ch.shown = true; chDraw(); } });
      root.querySelectorAll('[data-cg]').forEach((b) => b.addEventListener('click', () => { if (chOver() || !ch.shown) return; ch.grades.push(+b.dataset.cg); ch.step++; ch.shown = false; chDraw(); }));
      $('#ch-again').addEventListener('click', () => { if (ch.x) chStart(ch.x); });
      $('#ch-next').addEventListener('click', () => chRandom());
      function chStart(x) {
        ch.x = x; ch.step = 0; ch.shown = false; ch.grades = []; ch.counted = false;
        $('#ch-q').value = x.id;
        chDraw();
      }
      function chRandom() {
        const p = QS.filter((x) => x.d !== 'Hard');
        chStart(p[Math.floor(chRng() * p.length)]);
      }
      $('#ch-start').addEventListener('click', () => chStart(QS.find((x) => x.id === $('#ch-q').value)));
      $('#ch-rand').addEventListener('click', chRandom);

      /* ---------- coverage checker ---------- */
      let cvLeft = 180, cvTimer = null;
      const cvQ = () => QS.find((x) => x.id === $('#cv-q').value) || QS[0];
      const fmtT = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
      function cvPrompt() { $('#cv-prompt').innerHTML = cvQ().q; $('#cv-out').innerHTML = ''; setStat('cv-cov', '—'); setStat('cv-verdict', '—'); }
      function cvWords() { const t = $('#cv-text').value.trim(); setStat('cv-words', t ? t.split(/\s+/).length : 0); }
      function cvCheck() {
        const x = cvQ();
        const r = coverage($('#cv-text').value, x.m);
        const n = r.filter((v) => v.ok).length;
        setStat('cv-cov', n + ' / ' + r.length);
        setStat('cv-verdict', n >= r.length - 1 ? 'Staff ✅' : n >= Math.ceil(r.length / 2) ? 'Senior 🟡' : 'Gaps ❌');
        $('#cv-out').innerHTML = r.map((v) => `<div class="cv-row"><span class="${v.ok ? 'cv-ok' : 'cv-no'}">${v.ok ? '✓' : '✗'}</span><div>${v.m}<div class="cv-k">keywords: ${v.k.map((w) => v.hit.indexOf(w) >= 0 ? '<mark>' + c.esc(w) + '</mark>' : c.esc(w)).join(' ')}</div></div></div>`).join('')
          + (n < r.length ? c.details('Model answer', x.ans) : '');
        if (CA.hydrate) CA.hydrate($('#cv-out'));
      }
      $('#cv-q').addEventListener('change', cvPrompt);
      $('#cv-text').addEventListener('input', cvWords);
      $('#cv-check').addEventListener('click', cvCheck);
      $('#cv-clear').addEventListener('click', () => { $('#cv-text').value = ''; cvWords(); cvPrompt(); });
      $('#cv-sample').addEventListener('click', () => {
        const x = cvQ();
        $('#cv-text').value = 'I would ' + x.m[0].toLowerCase() + '. It should be scalable and highly available, so we add caching and replicas. ' + (x.m[2] ? 'Also ' + x.m[2].toLowerCase() + '.' : '');
        cvWords();
        cvCheck();
      });
      $('#cv-start').addEventListener('click', (e) => {
        if (cvTimer) { cvTimer(); cvTimer = null; e.target.textContent = '▶ Start 3-min timer'; return; }
        cvLeft = 180;
        setStat('cv-time', fmtT(cvLeft));
        e.target.textContent = '⏸ Stop timer';
        const id = ctx.interval(() => {
          cvLeft--;
          setStat('cv-time', fmtT(Math.max(0, cvLeft)));
          if (cvLeft <= 0) { cvTimer(); cvTimer = null; e.target.textContent = '▶ Start 3-min timer'; cvCheck(); }
        }, 1000);
        cvTimer = () => clearInterval(id);
      });
      $('#cv-q').value = 'Q' + (QS.findIndex((x) => x.a === 'sync') + 1);
      $('#ch-q').value = $('#cv-q').value;
      cvPrompt();
    },
  });
})();
