(function () {
  const { c, sim } = CA;
  const L = (id, t) => `<a href="#/${id}">${t || id}</a>`;

  const PROMPTS = [
    { key: 'drive', title: 'Design Google Drive', ask: 'Design a cloud file storage and sync service like Google Drive: upload and download files up to 5 TB, folders, sharing, versions, desktop sync, and never lose a file.',
      numbers: '1 B MAU / 250 M DAU, ~6 GB avg stored per active user → ~1 EB logical; peak 150 K uploads/s × 1.5 MB ≈ 225 GB/s; 1.5 M downloads/s; 8 M metadata ops/s; 30 % dedup, ~15 % version overhead; 11 nines durability.',
      must: ['Per-path NFRs: durability 11 nines, upload visible ≤ 1 s, sync p50 3 s, listing p99 300 ms', 'Numbers → decisions: 225 GB/s → signed URLs; bytes vs metadata split; EC vs 3×', 'Resumable upload protocol with commit as the single visibility point', 'Content-defined chunking, sha256 addressing, manifest, dedup, refcount + grace GC', 'Metadata sharded by owner with file_dir and shares_by_principal', 'Change feed + cursor sync, conflict copies, notification nudges', 'Tiering, RS(10,4), scrubber, repair; geo-replica and honest RPO'],
      deep: ['Chunking & dedup', 'Metadata sharding', 'Sync engine', 'Durability & multi-region'], links: ['high-level-architecture', 'chunking-dedup-blobstore', 'database-at-every-stage', 'sync-engine', 'multi-region-durability'] },
    { key: 'sync', title: 'Design the Drive desktop sync client + backend', ask: 'Design file sync between a laptop, a phone and the cloud: offline edits, conflicts, renames, and a 50 GB folder reorganisation.',
      numbers: '50 M online devices, change → other device p50 3 s / p99 15 s; avg 100 files/user; moves are metadata-only; 30-day change retention.',
      must: ['Three trees (local/base/remote), local SQLite, durable op queue', 'Per-owner change log + cursor persisted after apply', 'If-Match base version → 412 → conflict copy', 'Rename detection by id/inode or chunk-list match', 'Data-free push nudges, jittered reconnect, long-poll fallback', 'Delete-safety thresholds, trash, kill switch for a bad client'],
      deep: ['Local state', 'Conflicts', 'Notification fleet'], links: ['sync-engine', 'notifications-activity-feed', 'api-data-model'] },
    { key: 'dedup', title: 'Design a deduplicating blob store for Drive', ask: 'Design the storage layer: content-addressed chunks, dedup across users, deletion, and 11 nines — without leaking information between users.',
      numbers: '~10¹² chunks at ~4 MiB; chunk index ~25–100 TB; 30 % dedup; RS(10,4) = 1.4×; 90 % of bytes cold.',
      must: ['CDC chunking with min/max, sha256 ids, manifests', 'POST /chunks:missing; verify hash on write', 'Privacy side channel + proof of possession', 'Refcounts, grace period, mark-and-sweep, kill switch', 'Small-file packing into containers, compaction', 'Tiering; EC placement, scrubber, repair priority'],
      deep: ['Dedup privacy', 'GC races', 'EC repair'], links: ['chunking-dedup-blobstore', 'versioning-trash-gc', 'multi-region-durability'] },
    { key: 'sharing', title: 'Design sharing & permissions for Drive', ask: 'Owners, groups, domains, link sharing, shared drives with 100 K members; permissions inherited down folders; revocation must be prompt.',
      numbers: 'Hundreds of billions of ACL tuples; permission check on every open/listing; shared drive up to 5 M items; "Shared with me" for users in thousands of groups.',
      must: ['Relation tuples with parent inheritance (Zanzibar-style)', 'Zookies / new-enemy problem', 'shares_by_principal merged on read; no fan-out at share time', 'Link tokens ≥ 128 bits, expiry, domain policy', 'Revocation and bearer URLs (short TTL)', 'ACL-aware search'],
      deep: ['Check performance', 'Revocation', 'Shared with me'], links: ['permissions-sharing', 'search-previews'] },
    { key: 'multi', title: 'Take Drive global', ask: 'The product is in one region at S4. Take it to 1 B users across continents with residency and region-failure tolerance.',
      numbers: 'Home region per owner; Spanner metadata; blobs EC across zones + paired-region geo-replica (RPO minutes); cells to bound blast radius; EU org residency.',
      must: ['Home region and re-homing as copy-fence-flip', 'RPO/RTO per layer; read-only degrade', 'Residency applied to every derived copy', 'Cells and staged rollout', 'Cross-region sharing path', 'Cost of geo-redundancy'],
      deep: ['Failover runbook', 'Residency', 'Cells'], links: ['multi-region-durability', 'reliability-security-observability', 'real-world-architectures'] },
    { key: 'db', title: 'Evolve Drive storage from 1 user to 1 B', ask: 'Start with one VM and local disk. Walk the database and blob storage through each stage to Google scale, and say what breaks at each.',
      numbers: 'S0 5 ops/s, 15 GB · S1 150 ops/s, 1.5 TB · S2 8 K ops/s, 150 TB · S3 150 K ops/s, 5 PB, 64 shards · S4 80 PB, EC · S5 1 EB+, Spanner.',
      must: ['S0 local disk + files table; breaks on disk loss, 2 GB timeouts', 'S1 object store + resumable chunks + versions + changes', 'S2 replicas, Redis, workers, outbox', 'S3 owner-sharded metadata, chunk store + dedup, Zanzibar', 'S4 tiering, EC, sync fleet, GC', 'S5 Spanner, home regions, cells'],
      deep: ['Shard key', 'Online migration', 'Chunk index'], links: ['database-at-every-stage', 'scaling-journey'] },
  ];

  /* Phase plan for 45 min; scaled proportionally for 60. */
  const PHASES = [
    { key: 'scope', name: 'Requirements & scope', min: 5, say: 'Let\'s start. What would you like to clarify?', produce: ['In/out of scope stated, not interrogated', 'NFRs per path: durability, upload visibility, sync latency, listing', 'The 2–3 questions that fork the design: sync? 5 TB? cross-user dedup?'] },
    { key: 'est', name: 'Estimates', min: 4, say: 'What numbers will drive the design?', produce: ['~1 EB logical; 225 GB/s ingest; 8 M metadata ops/s', 'Bytes vs metadata: different systems', 'One decision per number (signed URLs, EC, sharding)'] },
    { key: 'api', name: 'API & data model', min: 5, say: 'What do the upload and sync APIs look like? What do you store?', produce: ['POST /uploads, :missing, PUT chunk, :commit (idempotent)', 'files, versions, manifests, chunks index, changes', 'Cursor-based /changes'] },
    { key: 'hld', name: 'High-level design', min: 9, say: 'Walk me through the architecture — follow one upload and one sync.', produce: ['Control plane vs data plane', 'Commit as the single visibility point', 'Async workers via outbox; notification gateways'] },
    { key: 'deep', name: 'Deep dives', min: 17, say: 'Let\'s go deeper. Where are the hard parts?', produce: ['Propose 2 dives: chunking/dedup and metadata sharding (or sync/durability)', 'Failure modes before being asked', 'Database and storage at each stage'] },
    { key: 'wrap', name: 'Wrap-up: risks & evolution', min: 5, say: 'A few minutes left. What would you do next?', produce: ['Top 3 risks with detection and mitigation', 'What changes at 10× / multi-region', '60-second summary and build order'] },
  ];

  const CURVEBALLS = [
    { key: 'tb5', text: '"A user uploads a 5 TB file over hotel Wi-Fi."', cat: ['scaling', 'deep'],
      strong: '<p>5 TB / 4 MiB ≈ <b>1.3 M chunks</b>; the manifest is ~50 MB, so it cannot ride one commit body. Append <b>manifest pages</b> as chunks complete and make the final commit a seal (count + root hash). Session lives for days: expiry extends on progress, state in SQL not only Redis, quota reserved up front. 8–16 parallel streams, adaptive; dedup skips known chunks; resume from the server\'s received set.</p><p><i>Trade-off:</i> flat paged manifest vs a Merkle tree — tree gives random-access verification at higher complexity.</p>' },
    { key: 'members10m', text: '"A folder is shared with 10 M members and someone uploads a file into it. What happens?"', cat: ['scaling', 'deep'],
      strong: '<p>Never fan out per member (10 M writes per change). The folder/shared drive has <b>one change log</b>; members hold a cursor per subscribed log. Publish one message to the drive topic; gateways nudge only the online subset (~5 % = 500 K sockets), batched and coalesced. Offline members catch up on connect. ACL is one tuple on a group/domain principal, not 10 M rows. Notification email is staggered and rate-limited per recipient.</p><p><i>Question the product:</i> "10 M members" is really a domain-wide share.</p>' },
    { key: 'region', text: '"The home region of a big cohort of users just went down. Walk me through the next five minutes."', cat: ['failure', 'deep'],
      strong: '<p>Detect by SLO burn + probes → stop routing writes → global LB drains → promote metadata leaders (Spanner quorum keeps committed commits, RPO ≈ 0) → <b>read-only</b> for affected users while checking blob replica completeness. Blobs replicate asynchronously (RPO minutes): versions whose chunks are not yet replicated are flagged not geo-safe and may be unavailable — tell users. Client upload sessions resume after re-enable. Postmortem; drills quarterly.</p>' },
    { key: 'gdpr', text: '"GDPR delete request for a user whose chunks are deduplicated with other users."', cat: ['ops', 'tradeoffs'],
      strong: '<p>Delete <b>every reference</b> now: file/version/manifest rows, ACL tuples, search entries, previews, caches, activity. A chunk still referenced by others is no longer the user\'s data and stays; the last reference triggers GC after grace. Backups and logs age out within a published window (e.g. 30–180 d); per-user envelope keys give <b>crypto-shredding</b>. Legal holds override and are recorded. Confirm with an audit trail.</p>' },
    { key: 'viral', text: '"One file goes viral: 10 M downloads in 10 minutes."', cat: ['scaling', 'failure'],
      strong: '<p>Chunks are immutable and keyed by id → <b>CDN edge caching</b> with request coalescing (100 K concurrent misses → 1 origin fetch), a regional tier-2 cache, and extra hot replicas in the blob store. ACL is validated by a short-TTL token at the edge, not in the cache key. Link-sharing download quotas protect cost and abuse.</p>' },
    { key: 'gcbug', text: '"A GC bug just deleted 0.1 % of live chunks. What do you do and what should have prevented it?"', cat: ['failure', 'ops'],
      strong: '<p>Immediately <b>halt GC</b> (kill switch). Restore from the delayed-delete window / geo-replica (deletes applied there with extra lag); rebuild stripes from parity where possible; list affected manifests via chunk-id → manifest sweep; tell owners. Prevention: two-stage delete (mark → wait 7 d → delete), two-source confirmation of the live set, rate limit (0.1 %/day), canary keyspace, alert + auto-halt on chunk 404 rate.</p>' },
    { key: 'bitrot', text: '"Scrubber reports checksum mismatches clustered on one disk model."', cat: ['failure', 'ops'],
      strong: '<p>Repair affected shards from parity (priority by remaining margin), quarantine the batch and stop placing new data on it, correlate with firmware/age. Because chunk id = sha256 end to end, reads verify and heal on access. Raise scrub frequency for that cohort; if rate is high, proactively evacuate the model. Track corruption rate per hardware batch as a leading indicator of correlated risk.</p>' },
    { key: 'orgdrive', text: '"An organisation-owned shared drive hits 200 K ops/s and its metadata shard melts."', cat: ['scaling', 'deep'],
      strong: '<p>Owner-sharding made the org one shard. Fix: <b>virtual shards</b> (4096 vnodes) with <code>hash(folder_id)</code> choosing the vnode inside a drive — folders spread, a folder\'s children stay together. Cache listings by <code>(folder_id, list_revision)</code>, cache ACL decisions with zookies, remove synchronous root counters (async aggregates), keep the 5 M item cap, and split later by vnode remap without changing ids.</p>' },
    { key: 'massdel', text: '"A buggy sync-client release deletes files for 2 % of users."', cat: ['failure', 'ops'],
      strong: '<p>Stop the rollout and flip a server-side flag that rejects destructive ops from that version. Everything deleted is in <b>trash for 30 days</b> — bulk-restore via the change log (undelete by tombstone range). Client self-heal rebuilds its local DB from server truth. Prevention: staged rollout, delete-rate limits per device, client delete-safety threshold, canary cohorts.</p>' },
    { key: 'sidech', text: '"A researcher shows they can tell whether a specific file exists on Drive via upload speed."', cat: ['tradeoffs', 'ops'],
      strong: '<p>That is the dedup existence oracle. Options: dedup within org only (loses ~20 points of savings), <b>proof of possession</b> for cross-user hits, uniform responses/timing, post-ingest dedup invisible to clients. Rate-limit probing per account, alert on high miss/hit probe patterns. Communicate the trade-off: savings vs privacy.</p>' },
    { key: 'epoch', text: '"Moving a folder with 1 M files across owners — and the process crashes halfway."', cat: ['failure', 'deep'],
      strong: '<p>With an adjacency list the move rewrites <b>one row</b> (parent pointer), not 1 M. Cross-shard: an idempotent saga (destination link → flip parent under optimistic version → tombstone source → emit changes) with a recovery job that resumes by saga id. Cycle check inside the transaction. On Spanner: a single distributed transaction.</p>' },
    { key: 'cold', text: '"Finance says the storage bill is too high. You have one quarter."', cat: ['tradeoffs', 'ops'],
      strong: '<p>Measure cost per logical GB by tier. Levers by ROI: (1) move warm/cold from 3× to RS(10,4) (saves ~50 % raw on those bytes); (2) enforce version retention/coalescing; (3) archive tier for >1 y untouched; (4) fix dedup misses (small-file packing); (5) compress before encryption. Watch repair bandwidth and read-latency regressions; roll out per cohort with a rollback.</p>' },
    { key: 'sync6m', text: '"A laptop reconnects after 6 months. What does the client and server do?"', cat: ['failure', 'deep'],
      strong: '<p>Cursor older than retention → <b>410</b> → full re-list under a snapshot token, rate-limited per device. Client does a three-way diff against its local DB. Safety: if the diff says 50 %+ vanished locally, pause and ask — don\'t propagate "missing" as delete. Server caches listings and prioritises recently active folders first.</p>' },
    { key: 'quota', text: '"100 parallel uploads from one account all pass the quota check."', cat: ['deep', 'failure'],
      strong: '<p>Check at commit is too late/racy. <b>Reserve</b> quota at session creation (<code>reserved_bytes</code> in the owner shard\'s transaction); convert to used at commit; release on abort/expiry. For shared drives use sharded counters or a reserved budget per upload to avoid a hot row. Reconcile nightly and alert on drift.</p>' },
  ];

  const RUBRIC = [
    { key: 'scope', name: 'Scoping & requirements', w: 8, items: [
      ['Stated in/out of scope within ~5 minutes (assumed, didn\'t interrogate)', 'requirements-estimation'],
      ['NFRs per path: durability 11 nines, upload visibility ≤ 1 s, sync p50 3 s', 'requirements-estimation'],
      ['Asked the questions that fork the design (sync clients, 5 TB, cross-user dedup)', 'requirements-estimation'],
    ] },
    { key: 'est', name: 'Estimation', w: 8, items: [
      ['Fleet numbers: ~1 EB, 225 GB/s ingest, 8 M metadata ops/s', 'requirements-estimation'],
      ['Separated bytes (cold, throughput) from metadata (hot, transactional)', 'requirements-estimation'],
      ['Derived a design decision from a number (signed URLs, EC, shards)', 'requirements-estimation'],
    ] },
    { key: 'api', name: 'API & data model', w: 8, items: [
      ['Resumable upload: session, :missing, idempotent chunk PUT, :commit', 'api-data-model'],
      ['Schema with manifest, versions, chunk index and a change feed with cursor', 'database-at-every-stage'],
      ['Named the commit point and the idempotency key', 'upload-download-pipeline'],
    ] },
    { key: 'hld', name: 'High-level design', w: 12, items: [
      ['Followed one upload and one sync end to end', 'high-level-architecture'],
      ['Control plane vs data plane; bytes bypass the API tier', 'high-level-architecture'],
      ['Async work off the hot path (outbox → scan, thumbnails, search, notifications)', 'search-previews'],
    ] },
    { key: 'deep', name: 'Deep-dive depth', w: 16, items: [
      ['Proposed the deep dives yourself', 'deep-dive-interviews', true],
      ['CDC chunking, sha256 addressing, dedup protocol with privacy side channel', 'chunking-dedup-blobstore'],
      ['Refcount + grace + mark-and-sweep GC with the race named', 'versioning-trash-gc'],
      ['Went two levels deeper under pushback with mechanisms', 'staff-hard-questions'],
    ] },
    { key: 'tradeoffs', name: 'Trade-offs', w: 12, items: [
      ['Compared ≥ 2 options with when you\'d pick each (fixed vs CDC, 3× vs EC)', 'chunking-dedup-blobstore'],
      ['Shard key with the query it breaks and the escape hatch', 'database-at-every-stage'],
      ['Discussed cost explicitly (cost per logical GB, EC savings)', 'multi-region-durability', true],
    ] },
    { key: 'failure', name: 'Failure modes', w: 12, items: [
      ['Crash between chunk upload and commit; lost commit response', 'upload-download-pipeline'],
      ['Durability beyond replica count: correlated failures, scrubber, repair priority', 'multi-region-durability'],
      ['Region loss with stated RPO/RTO per layer', 'multi-region-durability'],
    ] },
    { key: 'scaling', name: 'Scaling', w: 8, items: [
      ['Hot shared drive: virtual shards, caches, no root counters', 'metadata-folder-tree-scaling'],
      ['Huge fan-out (10 M members) via per-drive log, not per-member writes', 'notifications-activity-feed'],
      ['5 TB upload via paged manifest and long-lived sessions', 'upload-download-pipeline'],
    ] },
    { key: 'ops', name: 'Operability & rollout', w: 8, items: [
      ['SLIs/SLOs (commit success, time-to-listing, sync latency, scrub/repair backlog)', 'reliability-security-observability'],
      ['Safe rollout: cells, canaries, kill switches for GC and clients', 'reliability-security-observability', true],
      ['Migration plan (online sharding, S0→S5) and team/ownership boundaries', 'real-world-architectures', true],
    ] },
    { key: 'comms', name: 'Communication & leadership', w: 8, items: [
      ['Stated a time plan and stayed roughly on it', 'mock-interview-simulator'],
      ['Checked in at transitions', 'mock-interview-simulator'],
      ['Handled curveballs calmly as failure/capacity analysis', 'deep-dive-interviews'],
      ['Closed with a crisp summary of risks and next steps', 'mock-interview-simulator'],
    ] },
  ];

  const NOTES_KEY = 'gdrive-sd-mock-notes';
  const HIST_KEY = 'gdrive-sd-mock-history';

  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } };
  const mmss = (s) => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

  function rubricScore(checked) {
    let total = 0;
    const per = {};
    RUBRIC.forEach((cat) => {
      const got = cat.items.filter((_, i) => checked[cat.key + ':' + i]).length;
      per[cat.key] = got / cat.items.length;
      total += cat.w * per[cat.key];
    });
    const ss = [];
    RUBRIC.forEach((cat) => cat.items.forEach((it, i) => { if (it[2]) ss.push(!!checked[cat.key + ':' + i]); }));
    const ssHit = ss.filter(Boolean).length;
    const score = Math.round(total);
    let level;
    if (score >= 85 && ssHit >= 3) level = 'Senior Staff signals';
    else if (score >= 70) level = 'Staff';
    else if (score >= 50) level = 'Senior';
    else level = 'Below senior bar';
    return { score, per, level, ssHit, ssTotal: ss.length };
  }


  const QUIZ = [
    { q: 'At minute 10 of a 45-minute interview you should have finished…', options: ['The high-level diagram', 'Scope and the numbers that drive the design', 'Both deep dives', 'The API'], answer: 1, explain: 'Scope (5 min) and the estimate (4 min) come first; the diagram starts around minute 14.' },
    { q: '"A user uploads a 5 TB file." The best opening is…', options: ['Redesign the upload path', 'State what still works (chunked sessions), what breaks (manifest size, session lifetime) and the small changes (paged manifest, long sessions)', 'Reject files over 100 GB', 'Use one PUT'], answer: 1, explain: 'A curveball is a what-still-works / what-breaks / what-changes analysis.' },
    { q: '10 M members get a change in a shared folder. Which design scales?', options: ['Write a feed entry per member', 'One log per shared drive with per-client cursors and coalesced nudges to online devices', 'Poll every second', 'Email everyone immediately'], answer: 1, explain: 'Fan-out on write for 10 M members is a 10 M-row write per change.' },
    { q: 'Region outage with async blob replication: the honest RPO statement is…', options: ['Zero', 'Metadata ≈ 0 (quorum); blobs trail by the replication lag, which you measure per chunk', 'One day', 'Unknown'], answer: 1, explain: 'RPO differs per layer; say what users see (read-only, "recent changes unavailable").' },
    { q: 'GDPR delete of a deduplicated chunk referenced by other users means…', options: ['Delete the chunk immediately', 'Delete all of the user\'s references now; delete the bytes when the last reference is gone (after grace); backups age out in a published window', 'Refuse', 'Mark deleted and keep'], answer: 1, explain: 'The links and derived data go now; shared bytes stay under other owners\' references.' },
    { q: 'You are 6 minutes over on the high-level design. Best move?', options: ['Keep going until it is perfect', 'Say you are running behind, skip the remaining boxes, and propose the deep dives', 'Skip the deep dives', 'Ask for more time'], answer: 1, explain: 'Owning the clock out loud is the staff move.' },
    { q: 'Which rubric category usually carries the most weight at staff level?', options: ['Scoping', 'Deep-dive depth, trade-offs and failure modes', 'API naming', 'Diagram neatness'], answer: 1, explain: 'Those categories decide staff vs senior.' },
    { q: 'A good answer to the dedup side-channel curveball includes…', options: ['"Hashes are secure"', 'Proof of possession, org-scoped dedup by default, uniform timing and rate limits — with the savings trade-off stated', 'Disable all dedup without discussion', 'Use MD5'], answer: 1, explain: 'Name the oracle, mitigate in layers, state the cost.' },
  ];

  CA.register({
    id: 'mock-interview-simulator',
    section: 'interview',
    order: 210,
    title: 'Timed Mock Interview Simulator',
    level: 'Expert',
    minutes: 75,
    labs: 3,
    tags: ['interview', 'mock', 'timer', 'rubric', 'curveballs', 'staff', 'calibration'],
    summary: 'A timed 45/60-minute "Design Google Drive" mock with 6 prompts, phase timers, ' + CURVEBALLS.length + ' random curveballs (a 5 TB upload, a 10 M-member folder, region outage, GDPR delete of deduplicated data…), autosaved notes, a weighted staff rubric with saved history, and a 60-second curveball drill.',
    render(root, ctx) {
      const savedNotes = lsGet(NOTES_KEY, '');
      root.innerHTML = `
<style>
.m-mock-interview-simulator .mk-grid { display: grid; grid-template-columns: 1.3fr 1fr; gap: 14px; }
@media (max-width: 900px) { .m-mock-interview-simulator .mk-grid { grid-template-columns: 1fr; } }
.m-mock-interview-simulator .mk-panel { border: 1px solid var(--border); border-radius: 12px; padding: 12px 14px; background: var(--bg2); }
.m-mock-interview-simulator .mk-clock { font-family: var(--mono); font-size: 2.2em; font-weight: 800; letter-spacing: 0.04em; }
.m-mock-interview-simulator .mk-over { color: var(--bad); }
.m-mock-interview-simulator .mk-meter { height: 8px; border-radius: 4px; background: var(--panel2); overflow: hidden; margin: 6px 0; border: 1px solid var(--border); }
.m-mock-interview-simulator .mk-meter > div { height: 100%; background: var(--accent); width: 0; }
.m-mock-interview-simulator .mk-tl { display: flex; height: 22px; border-radius: 6px; overflow: hidden; border: 1px solid var(--border); margin: 8px 0 4px; position: relative; }
.m-mock-interview-simulator .mk-tl span { display: flex; align-items: center; justify-content: center; font-size: 0.7em; color: #e2e8f0; border-right: 1px solid var(--bg); white-space: nowrap; overflow: hidden; }
.m-mock-interview-simulator .mk-tl .mk-now { position: absolute; top: 0; bottom: 0; width: 2px; background: #fff; }
.m-mock-interview-simulator .mk-tl .mk-cbmark { position: absolute; top: -2px; font-size: 0.75em; transform: translateX(-50%); }
.m-mock-interview-simulator .mk-phases { list-style: none; padding: 0; margin: 8px 0; }
.m-mock-interview-simulator .mk-phases li { display: grid; grid-template-columns: 22px 1fr 110px; gap: 6px; padding: 4px 6px; border-radius: 6px; font-size: 0.9em; }
.m-mock-interview-simulator .mk-phases li.cur { background: #12203d; font-weight: 700; }
.m-mock-interview-simulator .mk-phases li.done { opacity: 0.6; }
.m-mock-interview-simulator .mk-cb { border: 1px solid var(--warn); border-radius: 10px; padding: 10px 12px; margin: 8px 0; background: #2a2108; }
.m-mock-interview-simulator .mk-say { font-style: italic; padding: 8px 10px; border-left: 3px solid var(--accent2); background: #1a1530; border-radius: 0 8px 8px 0; margin: 8px 0; }
.m-mock-interview-simulator textarea#mk-notes { width: 100%; min-height: 280px; font-family: var(--mono); font-size: 0.85em; box-sizing: border-box; background: var(--bg); color: inherit; border: 1px solid var(--border); border-radius: 8px; padding: 8px; }
.m-mock-interview-simulator .rb-cat { border: 1px solid var(--border); border-radius: 10px; padding: 8px 12px; margin: 8px 0; }
.m-mock-interview-simulator .rb-cat label { display: flex; gap: 8px; align-items: flex-start; margin: 4px 0; }
.m-mock-interview-simulator .rb-head { display: flex; justify-content: space-between; font-weight: 700; }
.m-mock-interview-simulator .rb-ss { font-size: 0.75em; color: var(--accent2); margin-left: 4px; }
.m-mock-interview-simulator .cd-big { font-size: 1.1em; font-weight: 700; margin: 8px 0; }
.m-mock-interview-simulator .rb-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 0 14px; }
@media (max-width: 900px) { .m-mock-interview-simulator .rb-cols { grid-template-columns: 1fr; } }
</style>
<p class="lead">Reading about interviews won't get you through one; practising under a clock will. This simulator gives you a Drive prompt, a phase plan and a running timer, and the interviewer interrupts with curveballs — "a 5 TB file upload", "a 10 M-member shared folder", "the region is down", "GDPR delete of deduplicated data". Afterwards you score yourself on a weighted staff rubric and your results are saved in this browser.</p>

<h2>How to run a mock</h2>
${c.steps([
  { title: 'Pick a prompt and a length', html: '45 minutes is the common slot; 60 gives room for a third deep dive. Start with <b>Design Google Drive</b>, then the variants (sync, dedup store, sharing, global, 1→1B).' },
  { title: 'Talk, don\'t type', html: 'Speak every decision out loud as if an interviewer were there. Notes are for numbers, schemas and the diagram — not prose.' },
  { title: 'Move phases yourself', html: 'Press <b>Next phase</b> when you hit the exit criteria. The phase bar turns amber then red when you overrun.' },
  { title: 'Answer curveballs before revealing', html: 'When a curveball lands, answer in ≤ 2 minutes, then reveal the strong response and compare.' },
  { title: 'Score honestly, then review', html: 'Tick only what you actually <i>said</i>. The rubric tells you which modules to revisit.' },
])}

<h2>Live Lab 1 — Timed mock interview</h2>
${c.lab('Mock interview simulator', 'Choose a prompt (or Random), 45 or 60 minutes, and how many curveballs. Press Start. Curveballs arrive at random times after the first third. Use the speed control to preview the flow quickly; use 1× for real practice. Notes autosave locally.', `
  <div class="controls">
    <label>Prompt <select id="mk-prompt"><option value="random">🎲 Random</option>${PROMPTS.map((p) => `<option value="${p.key}">${p.title}</option>`).join('')}</select></label>
    <label>Duration <select id="mk-dur"><option value="45" selected>45 min</option><option value="60">60 min</option></select></label>
    <label>Curveballs <select id="mk-cbn"><option value="0">0</option><option value="1">1</option><option value="2" selected>2</option><option value="3">3</option><option value="4">4</option></select></label>
    <label>Speed <select id="mk-speed"><option value="1" selected>1× (real)</option><option value="10">10×</option><option value="60">60×</option><option value="300">300× (demo)</option></select></label>
  </div>
  <div class="controls">
    <button class="btn btn-primary" id="mk-start">▶ Start</button>
    <button class="btn" id="mk-next" disabled>Next phase ⏭</button>
    <button class="btn btn-sm" id="mk-skip" disabled>+1 min</button>
    <button class="btn btn-sm" id="mk-cbnow" disabled>⚡ Curveball now</button>
    <button class="btn btn-sm btn-danger" id="mk-end" disabled>End interview</button>
    <button class="btn btn-sm" id="mk-reset">Reset</button>
  </div>
  <div class="mk-grid">
    <div>
      <div class="mk-panel" id="mk-promptcard"><p class="muted">Press Start to draw a prompt.</p></div>
      <div class="mk-panel" style="margin-top:12px">
        <div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px">
          <div><div class="small muted">Time remaining</div><div class="mk-clock" id="mk-clock">45:00</div></div>
          <div style="text-align:right"><div class="small muted">Current phase</div><div id="mk-phase-name"><b>—</b></div><div class="mono small" id="mk-phase-time">0:00 / 0:00</div></div>
        </div>
        <div class="mk-tl" id="mk-tl"></div>
        <div class="mk-meter"><div id="mk-bar-phase"></div></div>
        <div id="mk-status" class="small" style="margin-top:6px"></div>
        <ul class="mk-phases" id="mk-phases"></ul>
      </div>
      <div class="mk-panel" style="margin-top:12px">
        <b>Interviewer</b>
        <div id="mk-say" class="mk-say">…</div>
        <div id="mk-produce"></div>
        <div id="mk-curveballs"></div>
      </div>
    </div>
    <div class="mk-panel">
      <div style="display:flex;justify-content:space-between;align-items:center"><b>Your notes</b><span class="small muted" id="mk-saved">${savedNotes ? 'restored from last session' : 'autosaves locally'}</span></div>
      <textarea id="mk-notes" placeholder="Scope, numbers, protocol, schema, components, deep-dive bullets…">${c.esc(savedNotes)}</textarea>
      <div class="controls" style="margin:6px 0 0"><button class="btn btn-sm" id="mk-tmpl">Insert phase template</button><button class="btn btn-sm" id="mk-clear">Clear notes</button></div>
    </div>
  </div>
  <div id="mk-summary"></div>
`)}

<h2>Live Lab 2 — Staff rubric self-assessment</h2>
${c.lab('Score yourself honestly', 'Tick only what you actually did out loud — not what you know. Categories are weighted the way staff panels usually weigh them: deep-dive depth, trade-offs and failure modes count most. Items marked <span class="rb-ss">◆ senior-staff signal</span> separate Staff from Senior Staff. <b>Save result</b> stores the score (with the last timed run) in localStorage key <code>gdrive-sd-mock-history</code>.', `
  <div class="rb-cols" id="rb-cats">${RUBRIC.map((cat) => `<div class="rb-cat"><div class="rb-head"><span>${cat.name}</span><span class="mono small">w ${cat.w} · <span id="rb-pct-${cat.key}">0%</span></span></div>${cat.items.map((it, i) => `<label><input type="checkbox" id="rb-${cat.key}-${i}" data-rb="${cat.key}:${i}"> <span>${it[0]}${it[2] ? '<span class="rb-ss">◆ senior-staff signal</span>' : ''}</span></label>`).join('')}</div>`).join('')}</div>
  ${c.stats([{ label: 'Score', value: '0', id: 'rb-score' }, { label: 'Level calibration', value: '—', id: 'rb-level' }, { label: 'Senior-staff signals', value: '0', id: 'rb-ss' }, { label: 'Saved attempts', value: '0', id: 'rb-n' }])}
  <canvas id="rb-chart" height="170" style="width:100%"></canvas>
  <div id="rb-recs"></div>
  <div class="controls"><button class="btn btn-primary" id="rb-save">Save result to history</button><button class="btn btn-sm" id="rb-clear">Clear checkboxes</button><button class="btn btn-sm" id="rb-hclear">Clear history</button></div>
  <canvas id="rb-trend" height="140" style="width:100%"></canvas>
  <div id="rb-hist"></div>
`)}

<h2>Live Lab 3 — 60-second curveball drill</h2>
${c.lab('Curveball drill', 'Interviewers test adaptability by changing the problem mid-stream. Draw a curveball and answer out loud before the 60-second countdown ends: what still works, what breaks, how you detect it, how you mitigate, the trade-off. Then reveal the strong response and grade yourself. Filter by category to target weak spots.', `
  <div class="controls">
    <label>Category <select id="cd-cat"><option value="">All</option><option value="failure">Failure</option><option value="scaling">Scaling</option><option value="tradeoffs">Trade-offs</option><option value="deep">Deep</option><option value="ops">Ops & compliance</option></select></label>
    <button class="btn btn-primary" id="cd-draw">Draw curveball</button>
    <button class="btn btn-sm" id="cd-reveal" disabled>Reveal strong response</button>
    <span class="pill" id="cd-timer">60s</span>
    <button class="btn btn-sm btn-primary" id="cd-yes" data-cd="1" disabled>Nailed it</button><button class="btn btn-sm" id="cd-no" data-cd="0" disabled>Partially / missed</button>
    <span class="small muted" id="cd-tally">0 drilled · 0 nailed</span>
  </div>
  <div id="cd-card"><p class="muted">No curveball yet.</p></div>
`)}


<h2>The curveball deck</h2>
<p>All ${CURVEBALLS.length} curveballs the simulator can throw, with what each one is really testing. Read them <i>after</i> you've tried a few runs.</p>
${c.table(['Curveball', 'What it tests'], CURVEBALLS.map((x) => [x.text, x.cat.join(', ')]))}

<h2>What senior vs. staff interviewers expect</h2>
${c.table(['Signal', 'Senior', 'Staff', 'Senior Staff'], [
  ['Scoping', 'Asks good questions', 'States assumptions, per-path NFRs, 11 nines as a number', 'Reframes the problem (e.g. "this is two systems: a blob store and a sync service")'],
  ['Estimation', 'Computes storage and QPS', 'Bytes vs metadata; each number picks a design (signed URLs, EC, shards)', 'Turns numbers into cost per logical GB and a capacity plan'],
  ['Design', 'Correct diagram', 'Commit point, idempotency, outbox, cursor sync named', 'Shapes the design around team boundaries and evolution (S0→S5)'],
  ['Deep dive', 'One mechanism well', 'Two dives with failure modes: dedup/GC race, shard key escape hatch', 'Quantifies repair bandwidth, correlated risk and migration cost'],
  ['Failure modes', 'Mentions replicas', 'Scrubber, repair priority, region RPO/RTO, GC kill switch', 'Designs degradation modes, blast-radius cells, rollback of destructive changes'],
  ['Communication', 'Responds', 'Drives, checks in, manages time', 'Makes the interviewer\'s job easy; disagrees gracefully'],
])}
${c.details('"How many mocks before the real thing?"', '<p>Three to five full timed runs with at least two curveballs each, plus the drill until you nail ~70 % of curveballs. One mock with a friend who interrupts is worth more than three alone.</p>')}
${c.details('"The rubric says Staff but I don\'t feel ready."', '<p>Self-scoring is generous. Re-score your notes the next day and only tick an item if you can point to where you said it. Aim for three runs in a row at Staff.</p>')}
${c.details('"What if the prompt isn\'t on the list?"', '<p>Same skeleton: scope → numbers → protocol/data → one write path and one read path → two deep dives → risks. Drive-family prompts (Dropbox, S3, backup) reuse chunking, metadata sharding, sync and durability. Start from ' + L('deep-dive-interviews') + '.</p>')}

<h2>Time management</h2>
${c.table(['Phase', '45 min', '60 min', 'Exit criterion (move on when…)'], PHASES.map((p) => [p.name, p.min + ' min', Math.round((p.min * 60) / 45) + ' min', p.produce[0]]))}
${c.callout('key', 'Checkpoints that save interviews', 'At <b>minute 10</b>: numbers done. At <b>minute 23</b>: diagram done, deep dives proposed. At <b>minute 40</b>: summarising. If you\'re behind, say so and cut: "In the interest of time I\'ll skip previews and go to dedup and the shard key."')}

<h2>How to drive the interview</h2>
${c.dialogue([
  { who: 'i', text: 'Design Google Drive.' },
  { who: 'c', text: 'Plan: ~5 minutes scope, 4 on numbers, 5 on API and data, 9 on the architecture, then two deep dives — I\'d propose chunking/dedup and metadata sharding — and a wrap-up. OK?' },
  { who: 'good', text: 'Sets the agenda, proposes deep dives early, invites redirection.' },
  { who: 'i', text: 'Sure, but I care more about sync than dedup.' },
  { who: 'c', text: 'Then dedup gets two minutes inside the upload path and the change feed, cursors and conflict handling become the first deep dive.' },
  { who: 'note', text: 'Adapting without fuss is itself a signal. Serve the interviewer\'s goal.' },
  { who: 'bad', text: '"Do we need comments? Offline? Search? Previews? Office editing? Mobile? Shared drives?" — seven questions, no assumptions.' },
  { who: 'good', text: 'Better: "I\'ll assume upload/download, folders, sharing, versions and desktop sync; search and previews are async side systems; real-time editing is out."' },
], 'Opening the interview')}

<h2>Where mock interviews go wrong</h2>
${c.scenario({
  title: 'The curveball derails the whole design',
  severity: 'high',
  context: 'At minute 30: "The home region just went down." The candidate starts redesigning for active-active multi-master.',
  symptoms: ['Panic redesign', 'Deep dive abandoned', 'No statement of what still works'],
  rootCause: 'Treating a failure probe as a new problem.',
  impact: 'Loses 10 minutes and signals brittleness.',
  solutions: [
    { name: 'Triage the blast radius', how: '"Metadata is quorum-replicated so committed commits survive; blobs are EC across zones with a paired-region replica trailing by minutes. Affected users go read-only; sessions resume after."', pros: ['Shows the design anticipated it'], cons: ['Needs a design that actually did'], when: 'Any "X is down" curveball.' },
    { name: 'Ask one clarifying question', how: '"Whole region or one zone? Are users homed there?" — then answer by layer with RPO/RTO.', pros: ['Buys 20 seconds'], cons: ['Only one question'], when: 'When the failure is ambiguous.' },
  ],
  takeaway: 'Answer curveballs as failure analysis: what works, what degrades, how it recovers.',
})}
${c.scenario({
  title: 'You disagree with the interviewer',
  severity: 'medium',
  context: 'The interviewer insists that deleting a file should immediately delete its chunks, "to keep it simple".',
  symptoms: ['Temptation to argue', 'Or to cave and drop the grace period'],
  rootCause: 'They may be testing whether you can hold a position respectfully.',
  impact: 'Caving loses depth; arguing loses collaboration.',
  solutions: [
    { name: 'Acknowledge, then give a concrete failure', how: '"That is right for a single-owner store. With dedup, a chunk\'s refcount can race an in-flight upload that just referenced it; eager delete loses live data. A 7-day grace window plus mark-and-sweep trades some storage for safety — happy to simplify if we drop cross-user dedup."', pros: ['Specific, respectful, offers an alternative'], cons: ['Takes a minute'], when: 'Any time your design has a reason the interviewer hasn\'t seen.' },
  ],
  takeaway: 'Disagree with a specific failure scenario and an offer that combines both views.',
})}
${c.scenario({
  title: 'Out of time before the deep dives',
  severity: 'high',
  context: 'At minute 35 the candidate is still drawing boxes for search, previews and notifications.',
  symptoms: ['No time check at minute 23', 'Every feature drawn at equal depth', 'No commit point named'],
  rootCause: 'Breadth-first without a plan; never prioritised the upload and sync path.',
  impact: '"Couldn\'t get deep" — the most common staff no-hire.',
  solutions: [
    { name: 'Core path first, features as boxes', how: 'Draw the upload → commit → change feed path in detail; search, previews and scanning are one box fed by the outbox.', pros: ['Leaves 15+ minutes for depth'], cons: ['Features look thin'], when: 'Always.' },
    { name: 'Use the simulator\'s phase bar', how: 'Practise until you hit the minute-23 checkpoint without looking.', pros: ['Builds the habit'], cons: [], when: 'Before the real interview.' },
  ],
  takeaway: 'Breadth is a box; depth is where the level is decided.',
})}

<h2>Hard follow-ups about practising</h2>
${c.details('"Should I memorise the curveball answers?"', '<p>No. Memorise the <b>shape</b>: what still works, what breaks, the smallest change, the trade-off. Then the numbers come out naturally. Memorised answers collapse at the first follow-up.</p>')}
${c.details('"What if I freeze on a curveball?"', '<p>Restate it, name the layer it hits (bytes, metadata, sync, durability) and give the first number: "5 TB is 1.3 M chunks, so the manifest is the first thing that breaks." Momentum returns once you compute.</p>')}
${c.details('"Which modules should I revisit when my score is low?"', '<p>The rubric lists them per missed item; the summary groups them. Typically: ' + L('chunking-dedup-blobstore') + ', ' + L('multi-region-durability') + ' and ' + L('staff-hard-questions') + '.</p>')}

<h2>Check yourself</h2>
${c.quiz(QUIZ)}

${c.takeaways([
  'State a time plan in the first minute; check yourself at minutes 10, 23 and 40.',
  'Propose the deep dives yourself — chunking/dedup, metadata sharding, sync and durability are where Drive staff signal lives.',
  'Answer curveballs as failure or capacity analysis, with numbers (5 TB = 1.3 M chunks).',
  'Score yourself on the weighted rubric; depth, trade-offs and failure modes carry the most weight.',
  'Track your history: you want three runs in a row at Staff before the real interview.',
])}
`;

      const $ = (s) => root.querySelector(s);
      const setStat = (id, v) => { const el = root.querySelector('#' + id + ' .stat-value'); if (el) el.textContent = v; };
      const PCOL = ['#38bdf8', '#818cf8', '#a78bfa', '#22c55e', '#f59e0b', '#f472b6'];

      /* ---------- notes ---------- */
      const notes = $('#mk-notes');
      notes.addEventListener('input', () => { lsSet(NOTES_KEY, notes.value); $('#mk-saved').textContent = 'saved ✓'; });
      $('#mk-tmpl').addEventListener('click', () => {
        const p = S.prompt ? S.prompt.title : 'Prompt';
        notes.value = (notes.value ? notes.value + '\n\n' : '') + ['# ' + p].concat(PHASES.map((ph) => '\n## ' + ph.name + '\n- ')).join('\n');
        lsSet(NOTES_KEY, notes.value);
        $('#mk-saved').textContent = 'saved ✓';
      });
      $('#mk-clear').addEventListener('click', () => { notes.value = ''; lsSet(NOTES_KEY, ''); $('#mk-saved').textContent = 'cleared'; });

      /* ---------- timer engine ---------- */
      const S = { running: false, started: false, ended: false, elapsed: 0, total: 2700, phases: [], idx: 0, phaseStart: 0, actual: [], curve: [], fired: [], prompt: null, rng: sim.rng((Date.now() % 100000) + 1) };
      function setButtons() {
        $('#mk-start').textContent = !S.started ? '▶ Start' : S.running ? '⏸ Pause' : '▶ Resume';
        $('#mk-start').disabled = S.ended;
        ['#mk-next', '#mk-skip', '#mk-cbnow', '#mk-end'].forEach((s) => { $(s).disabled = !S.started || S.ended; });
        ['#mk-prompt', '#mk-dur', '#mk-cbn'].forEach((s) => { $(s).disabled = S.started && !S.ended; });
      }
      function planPhases() { S.total = +$('#mk-dur').value * 60; S.phases = PHASES.map((p) => Object.assign({}, p, { target: (p.min / 45) * S.total })); }
      function begin() {
        planPhases();
        const pv = $('#mk-prompt').value;
        S.prompt = pv === 'random' ? PROMPTS[Math.floor(S.rng() * PROMPTS.length)] : PROMPTS.find((p) => p.key === pv);
        S.elapsed = 0; S.idx = 0; S.phaseStart = 0; S.actual = []; S.fired = []; S.ended = false;
        const n = +$('#mk-cbn').value;
        const pool = CURVEBALLS.map((x) => ({ x, r: S.rng() })).sort((a, b) => a.r - b.r).slice(0, n).map((o) => o.x);
        S.curve = pool.map((cb, i) => ({ cb, at: S.total * (0.33 + (0.57 * (i + S.rng() * 0.8)) / Math.max(1, n)), fired: false })).sort((a, b) => a.at - b.at);
        const P = S.prompt;
        $('#mk-promptcard').innerHTML = `<div class="small muted">Prompt</div><div class="cd-big">${P.title}</div><p>${P.ask}</p>
          ${c.details('Numbers to anchor on (open only if stuck)', `<p>${P.numbers}</p>`)}
          ${c.details('After the interview: what a strong answer covers', `<ul>${P.must.map((m) => `<li>${c.esc(m)}</li>`).join('')}</ul><p><b>Likely deep dives:</b> ${P.deep.join(' · ')}</p><p class="small">Review: ${P.links.map((l) => L(l)).join(' · ')}</p>`)}`;
        if (CA.hydrate) CA.hydrate($('#mk-promptcard'));
        $('#mk-curveballs').innerHTML = '';
        $('#mk-summary').innerHTML = '';
        S.started = true; S.running = true;
        showPhase(); setButtons(); draw();
      }
      function showPhase() {
        const ph = S.phases[S.idx];
        $('#mk-say').textContent = '"' + ph.say + '"';
        $('#mk-produce').innerHTML = `<div class="small"><b>Produce in this phase:</b><ul>${ph.produce.map((x) => `<li>${x}</li>`).join('')}</ul></div>`;
      }
      function nextPhase() {
        if (!S.started || S.ended) return;
        S.actual[S.idx] = S.elapsed - S.phaseStart;
        if (S.idx >= S.phases.length - 1) { end('phases'); return; }
        S.idx++;
        S.phaseStart = S.elapsed;
        showPhase(); draw();
      }
      function fire(item) {
        item.fired = true;
        S.fired.push({ cb: item.cb, t: S.elapsed });
        $('#mk-curveballs').insertAdjacentHTML('afterbegin', `<div class="mk-cb" data-cb="${item.cb.key}"><div class="small mono">⚡ curveball at ${mmss(S.elapsed)} · tests ${item.cb.cat.join(', ')}</div><b>Interviewer: ${item.cb.text}</b>${c.details('Reveal a strong response (answer out loud first)', item.cb.strong)}</div>`);
        if (CA.hydrate) CA.hydrate($('#mk-curveballs').firstElementChild);
      }
      function injectNow() {
        if (!S.started || S.ended) return;
        const pending = S.curve.find((x) => !x.fired);
        if (pending) { pending.at = S.elapsed; fire(pending); draw(); return; }
        const used = new Set(S.fired.map((f) => f.cb.key));
        const avail = CURVEBALLS.filter((x) => !used.has(x.key));
        if (avail.length) { const it = { cb: avail[Math.floor(S.rng() * avail.length)], at: S.elapsed, fired: false }; S.curve.push(it); fire(it); draw(); }
      }
      function advance(sec) {
        if (!S.started || S.ended) return;
        S.elapsed += sec;
        S.curve.forEach((x) => { if (!x.fired && S.elapsed >= x.at) fire(x); });
        if (S.elapsed >= S.total) { S.elapsed = S.total; end('time'); return; }
        draw();
      }
      function end(reason) {
        if (S.ended) return;
        if (S.actual[S.idx] == null) S.actual[S.idx] = S.elapsed - S.phaseStart;
        S.ended = true; S.running = false;
        draw(); setButtons();
        const rows = S.phases.map((p, i) => {
          const a = S.actual[i];
          const diff = a == null ? null : a - p.target;
          return [p.name, mmss(p.target), a == null ? '<span class="muted">not reached</span>' : mmss(a), diff == null ? '—' : diff > 60 ? `<span class="bad">+${mmss(diff)} over</span>` : diff < -120 ? `<span class="warn">−${mmss(-diff)} (rushed?)</span>` : '<span class="good">on target</span>'];
        });
        const reached = S.actual.filter((a) => a != null).length;
        $('#mk-summary').innerHTML = `${c.callout(reason === 'time' ? 'warn' : 'info', reason === 'time' ? '⏰ Time is up' : 'Interview ended', `You used ${mmss(S.elapsed)} of ${mmss(S.total)} and reached ${reached}/${S.phases.length} phases; ${S.fired.length} curveball(s) were thrown. Now score yourself in <b>Live Lab 2</b>.`)}
          ${c.table(['Phase', 'Target', 'Actual', 'Verdict'], rows)}
          ${reached < S.phases.length ? c.callout('tip', 'You ran out of time', 'Usually too long on scope or the diagram. Check yourself at minutes 10 and 23.') : ''}`;
        S.lastResult = { prompt: S.prompt.title, dur: S.total / 60, reached, curveballs: S.fired.length };
      }
      function draw() {
        $('#mk-clock').textContent = mmss(S.total - S.elapsed);
        const phs = S.phases.length ? S.phases : PHASES.map((p) => Object.assign({}, p, { target: (p.min / 45) * S.total }));
        $('#mk-tl').innerHTML = phs.map((p, i) => `<span style="width:${(p.target / S.total) * 100}%;background:${PCOL[i]}${i === S.idx && S.started ? '' : '99'}">${p.key}</span>`).join('')
          + `<div class="mk-now" style="left:${Math.min(100, (S.elapsed / S.total) * 100)}%"></div>`
          + S.curve.map((x) => `<div class="mk-cbmark" style="left:${(x.at / S.total) * 100}%">${x.fired ? '⚡' : ''}</div>`).join('');
        if (!S.phases.length) return;
        const ph = S.phases[S.idx];
        const pe = S.elapsed - S.phaseStart;
        const over = pe > ph.target;
        $('#mk-phase-name').innerHTML = `<b>${S.idx + 1}. ${ph.name}</b>`;
        $('#mk-phase-time').textContent = mmss(pe) + ' / ' + mmss(ph.target);
        $('#mk-phase-time').classList.toggle('mk-over', over);
        const bar = $('#mk-bar-phase');
        bar.style.width = Math.min(100, (pe / ph.target) * 100) + '%';
        bar.style.background = over ? 'var(--bad)' : pe > ph.target * 0.8 ? 'var(--warn)' : '';
        let cum = 0, expected = S.phases.length - 1;
        for (let i = 0; i < S.phases.length; i++) { cum += S.phases[i].target; if (S.elapsed < cum) { expected = i; break; } }
        const st = $('#mk-status');
        if (S.ended) st.innerHTML = '<span class="muted">Interview over.</span>';
        else if (over) st.innerHTML = `<span class="bad">⚠ Over by ${mmss(pe - ph.target)}. Say: "In the interest of time, let me move on to ${S.phases[Math.min(S.idx + 1, S.phases.length - 1)].name.toLowerCase()}."</span>`;
        else if (expected > S.idx) st.innerHTML = `<span class="warn">Behind schedule: by the clock you should be in "${S.phases[expected].name}".</span>`;
        else st.innerHTML = '<span class="good">On schedule.</span>';
        $('#mk-phases').innerHTML = S.phases.map((p, i) => `<li class="${i < S.idx ? 'done' : i === S.idx ? 'cur' : ''}"><span>${i < S.idx ? '✓' : i === S.idx ? '▶' : '·'}</span><span>${p.name}</span><span class="mono">${i < S.idx ? mmss(S.actual[i]) + ' / ' : ''}${mmss(p.target)}</span></li>`).join('');
      }
      function reset() {
        Object.assign(S, { running: false, started: false, ended: false, elapsed: 0, idx: 0, phaseStart: 0, actual: [], curve: [], fired: [], phases: [], prompt: null, lastResult: S.lastResult });
        S.total = +$('#mk-dur').value * 60;
        $('#mk-promptcard').innerHTML = '<p class="muted">Press Start to draw a prompt.</p>';
        $('#mk-curveballs').innerHTML = '';
        $('#mk-summary').innerHTML = '';
        $('#mk-say').textContent = '…';
        $('#mk-produce').innerHTML = '';
        $('#mk-phases').innerHTML = '';
        $('#mk-phase-name').innerHTML = '<b>—</b>';
        $('#mk-phase-time').textContent = '0:00 / 0:00';
        $('#mk-status').innerHTML = '';
        $('#mk-bar-phase').style.width = '0%';
        draw(); setButtons();
      }
      $('#mk-start').addEventListener('click', () => {
        if (!S.started) begin();
        else if (!S.ended) { S.running = !S.running; setButtons(); }
      });
      $('#mk-next').addEventListener('click', nextPhase);
      $('#mk-skip').addEventListener('click', () => advance(60));
      $('#mk-cbnow').addEventListener('click', injectNow);
      $('#mk-end').addEventListener('click', () => end('manual'));
      $('#mk-reset').addEventListener('click', reset);
      $('#mk-dur').addEventListener('change', () => { if (!S.started) { S.total = +$('#mk-dur').value * 60; draw(); } });
      ctx.interval(() => { if (S.running && !S.ended) advance(0.25 * +$('#mk-speed').value); }, 250);
      reset();

      /* ---------- rubric + history ---------- */
      const HIST = () => { try { return JSON.parse(lsGet(HIST_KEY, '[]')) || []; } catch (e) { return []; } };
      function checkedMap() {
        const m = {};
        root.querySelectorAll('[data-rb]').forEach((b) => { if (b.checked) m[b.dataset.rb] = true; });
        return m;
      }
      function rbUpdate() {
        const chk = checkedMap();
        const r = rubricScore(chk);
        setStat('rb-score', r.score + ' / 100');
        setStat('rb-level', r.level);
        setStat('rb-ss', r.ssHit + ' / ' + r.ssTotal);
        RUBRIC.forEach((cat) => { $('#rb-pct-' + cat.key).textContent = Math.round(r.per[cat.key] * 100) + '%'; });
        sim.barChart($('#rb-chart'), { labels: RUBRIC.map((x) => x.key), values: RUBRIC.map((x) => Math.round(r.per[x.key] * 100)), yMax: 100, colors: RUBRIC.map((x) => (r.per[x.key] >= 0.67 ? '#22c55e' : r.per[x.key] >= 0.34 ? '#eab308' : '#ef4444')), fmt: (v) => Math.round(v) + '%' });
        const miss = {};
        RUBRIC.forEach((cat) => cat.items.forEach((it, i) => {
          if (!chk[cat.key + ':' + i]) { miss[it[1]] = miss[it[1]] || { w: 0, why: [] }; miss[it[1]].w += cat.w / cat.items.length; miss[it[1]].why.push(it[0]); }
        }));
        const recs = Object.entries(miss).sort((a, b) => b[1].w - a[1].w).slice(0, 6);
        $('#rb-recs').innerHTML = recs.length ? `<h3>Recommended review (highest weight first)</h3>${c.table(['Module', 'Points lost', 'Because you missed'], recs.map(([m, v]) => [L(m), v.w.toFixed(1), v.why.join('; ')]))}` : c.callout('tip', 'Full marks', 'Every item ticked. Would the interviewer agree? Try a harder prompt with 4 curveballs.');
        return r;
      }
      function histRender() {
        const h = HIST();
        setStat('rb-n', h.length);
        $('#rb-hist').innerHTML = h.length ? `<h3>Your history</h3>${c.table(['When', 'Prompt', 'Duration', 'Phases', 'Curveballs', 'Score', 'Level'], h.slice().reverse().map((x) => [x.when, c.esc(x.prompt), x.dur ? x.dur + ' min' : '—', x.reached != null ? x.reached + '/' + PHASES.length : '—', String(x.curveballs != null ? x.curveballs : '—'), String(x.score), x.level]))}` : '<p class="small muted">No saved attempts yet.</p>';
        const data = h.map((x) => x.score);
        const n = Math.max(2, data.length);
        sim.lineChart($('#rb-trend'), { series: [{ name: 'score', color: '#38bdf8', data: data.length ? data : [0] }, { name: 'staff bar (70)', color: '#22c55e', data: Array(n).fill(70) }], yMax: 100, yLabel: 'score', xLabel: 'attempt' });
      }
      root.querySelectorAll('[data-rb]').forEach((b) => b.addEventListener('change', rbUpdate));
      $('#rb-clear').addEventListener('click', () => { root.querySelectorAll('[data-rb]').forEach((b) => { b.checked = false; }); rbUpdate(); });
      $('#rb-save').addEventListener('click', () => {
        const r = rbUpdate();
        const lr = S.lastResult || {};
        const h = HIST();
        h.push({ when: new Date().toISOString().slice(0, 16).replace('T', ' '), prompt: lr.prompt || (S.prompt ? S.prompt.title : '(no timed run)'), dur: lr.dur, reached: lr.reached, curveballs: lr.curveballs, score: r.score, level: r.level });
        lsSet(HIST_KEY, JSON.stringify(h.slice(-30)));
        histRender();
      });
      $('#rb-hclear').addEventListener('click', () => { lsSet(HIST_KEY, '[]'); histRender(); });
      rbUpdate();
      histRender();

      /* ---------- curveball drill ---------- */
      const D = { cur: null, left: 0, n: 0, nailed: 0, revealed: false, last: '' };
      const drillRng = sim.rng(2424);
      function tally() { $('#cd-tally').textContent = D.n + ' drilled · ' + D.nailed + ' nailed'; }
      function draw2() {
        const cat = $('#cd-cat').value;
        const pool = CURVEBALLS.filter((x) => !cat || x.cat.indexOf(cat) >= 0);
        let k, tries = 0;
        do { k = pool[Math.floor(drillRng() * pool.length)]; tries++; } while (k.key === D.last && pool.length > 1 && tries < 20);
        D.last = k.key;
        D.cur = k; D.left = 60; D.revealed = false;
        $('#cd-card').innerHTML = `<div class="mk-cb"><div class="small mono">tests ${k.cat.join(', ')}</div><b>Interviewer: ${k.text}</b><p class="small muted">Answer out loud now: what still works, what breaks, how you detect it, how you mitigate, the trade-off.</p></div>`;
        $('#cd-reveal').disabled = false;
        root.querySelectorAll('[data-cd]').forEach((x) => { x.disabled = true; });
        $('#cd-timer').textContent = '60s';
      }
      function reveal2() {
        if (!D.cur || D.revealed) return;
        D.revealed = true;
        $('#cd-reveal').disabled = true;
        $('#cd-card').insertAdjacentHTML('beforeend', `<div class="mk-panel"><b>Strong response</b>${D.cur.strong}<p class="small muted">Did you hit the main points? Grade yourself with the buttons above.</p></div>`);
        root.querySelectorAll('[data-cd]').forEach((x) => { x.disabled = false; });
      }
      root.querySelectorAll('[data-cd]').forEach((b) => b.addEventListener('click', () => {
        D.n++; if (b.dataset.cd === '1') D.nailed++;
        tally();
        root.querySelectorAll('[data-cd]').forEach((x) => { x.disabled = true; });
      }));
      $('#cd-draw').addEventListener('click', draw2);
      $('#cd-reveal').addEventListener('click', reveal2);
      ctx.interval(() => {
        if (D.cur && !D.revealed && D.left > 0) {
          D.left--;
          $('#cd-timer').textContent = D.left + 's';
          if (D.left === 0) reveal2();
        }
      }, 1000);
    },
  });
})();

