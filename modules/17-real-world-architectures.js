/* Module 17 — Real-world architectures: Google Drive/Colossus/Spanner, Dropbox (Magic Pocket, Nucleus), S3, OneDrive, Box — every fact tagged public vs inferred */
(function () {
  const { c, sim } = CA;

  /* ───────────────────────── data & pure functions (unit-tested via globalThis.__GD_TEST) ───────────────────────── */
  const SYS = {
    gdrive: { name: 'Google Drive', short: 'Drive', color: '#4285f4' },
    dropbox: { name: 'Dropbox', short: 'Dropbox', color: '#0061ff' },
    s3: { name: 'Amazon S3 (as a building block)', short: 'S3', color: '#ff9900' },
    onedrive: { name: 'OneDrive / SharePoint', short: 'OneDrive', color: '#0f9ad9' },
    box: { name: 'Box', short: 'Box', color: '#0075c9' },
  };
  const P = 'public', I = 'inferred';
  // dimension → system → [ [fact, tag], … ]
  const DIMS = [
    { id: 'meta', label: 'Metadata store', cells: {
      gdrive: [['Colossus file-system metadata lives in Bigtable ("curators")', P], ['Drive file/ACL metadata on Spanner (globally consistent SQL)', I]],
      dropbox: [['Edgestore: in-house graph/metadata layer on sharded MySQL', P], ['Per-namespace Server File Journal (monotonic cursor) drives sync', P]],
      s3: [['Internal index subsystem partitioned by key prefix (documented request limits per prefix)', P], ['Exact index technology', I]],
      onedrive: [['SharePoint content databases on SQL Server lineage; Microsoft Graph "driveItem" API on top', P], ['Fine-grained partitioning of the SQL fleet in SPO', I]],
      box: [['MySQL-based metadata with sharding; custom metadata templates in the product', P], ['Exact sharding key', I]],
    } },
    { id: 'blob', label: 'Blob / chunk storage', cells: {
      gdrive: [['Colossus (GFS successor): client-driven encoding, D servers, custodians for repair', P], ['Drive blobs stored in Colossus via an internal blob layer', I]],
      dropbox: [['Magic Pocket: in-house exabyte blob store, migrated off S3 in 2015–16', P], ['SMR drives adopted for density (2018+)', P]],
      s3: [['Regional, ≥ 3 AZs; ShardStore (Rust, SOSP 2021) is the storage-node implementation', P]],
      onedrive: [['Azure Blob / Azure Storage (stream + partition layers, WAS paper)', P], ['Content split into blobs with per-chunk encryption', P]],
      box: [['Own datacentres originally; later hybrid with AWS/GCP "Box Zones"', P], ['Per-zone storage back-ends', I]],
    } },
    { id: 'chunk', label: 'Chunking & dedup', cells: {
      gdrive: [['Block-level deltas for Drive for desktop uploads', I], ['Cross-user dedup in Drive', I]],
      dropbox: [['Files split into ≤ 4 MiB blocks, SHA-256 per block; block-level dedup & delta sync', P], ['Cross-account dedup restricted after 2011 side-channel research', P]],
      s3: [['No dedup: objects are opaque; multipart upload up to 10 000 parts, 5 TiB objects', P]],
      onedrive: [['Differential sync for Office files (Cobalt / FSSHTTP protocol)', P], ['Block-level dedup for generic files', I]],
      box: [['Chunked uploads API (session-based); content hash (SHA-1) for integrity', P], ['Dedup behaviour', I]],
    } },
    { id: 'redund', label: 'Durability & redundancy', cells: {
      gdrive: [['Cloud Storage advertises 11 nines; Colossus uses Reed-Solomon / replication by tier', P], ['Drive-specific durability target = same family', I]],
      dropbox: [['Replication for new data, erasure coding (LRC-style) for older data; multi-region copies; reported ≥ 12 nines design', P], ['Exact code parameters', I]],
      s3: [['11 nines; redundant across ≥ 3 AZs (Standard)', P], ['Erasure coding parameters', I]],
      onedrive: [['Azure Storage LRS/ZRS/GRS; LRC erasure coding documented by Microsoft Research', P]],
      box: [['Replicated across datacentres / zones; durability claim 99.999999999 %', P]],
    } },
    { id: 'sync', label: 'Sync model', cells: {
      gdrive: [['Drive for desktop (File Stream + Backup & Sync merged 2021); changes feed with page tokens in the API', P], ['Real-time notification infra shared with other Google products', I]],
      dropbox: [['Nucleus (Rust, 2020) replaced the Python sync engine; randomized simulation testing; long-poll notifications', P]],
      s3: [['Not a sync system; event notifications (SNS/SQS/EventBridge) + versioning are building blocks', P]],
      onedrive: [['OneDrive sync client with Files On-Demand; delta API ("/delta") returns changes + token', P]],
      box: [['Box Drive (virtual file system), events/stream API with long poll', P]],
    } },
    { id: 'consist', label: 'Consistency', cells: {
      gdrive: [['Spanner offers externally consistent transactions (TrueTime)', P], ['Drive relies on it for folder moves / ACL changes', I]],
      dropbox: [['Strong per-namespace ordering through the file journal; sync needs linearizable commit', P]],
      s3: [['Strong read-after-write for PUT/DELETE/LIST since Dec 2020; was eventual for overwrites & listings before', P]],
      onedrive: [['Single-site SQL transactions per site collection; eventual propagation across features (search, previews)', I]],
      box: [['Transactional metadata per enterprise shard', I]],
    } },
    { id: 'enc', label: 'Encryption & keys', cells: {
      gdrive: [['Data at rest chunked; each chunk has its own key, wrapped by KMS key hierarchy', P], ['Client-side encryption (CSE) available for Workspace', P]],
      dropbox: [['AES-256 at rest, TLS in transit; keys managed internally', P]],
      s3: [['SSE-S3 / SSE-KMS / SSE-C / client-side; envelope encryption with KMS', P]],
      onedrive: [['Each file chunk encrypted with its own AES-256 key; keys in a separate key store; BYOK option', P]],
      box: [['KeySafe: customer-managed keys in cloud KMS (AWS / GCP) per enterprise', P]],
    } },
    { id: 'resid', label: 'Residency / compliance', cells: {
      gdrive: [['Data regions policy for Workspace orgs (US / Europe); legal hold via Vault', P]],
      dropbox: [['Data residency options for some plans (Europe, etc.)', P], ['Mechanism (region-pinned namespaces)', I]],
      s3: [['Region is the unit of residency; Object Lock / WORM for legal hold', P]],
      onedrive: [['Multi-Geo capabilities; per-user satellite geo', P]],
      box: [['Box Zones: per-enterprise storage region, multi-cloud', P]],
    } },
    { id: 'scale', label: 'Scale signals', cells: {
      gdrive: [['Over a billion users across Google Workspace/consumer (company statements)', P]],
      dropbox: [['Hundreds of millions registered users; Magic Pocket at exabyte scale', P]],
      s3: [['Hundreds of trillions of objects (AWS statements)', P]],
      onedrive: [['Hundreds of millions of monthly users across Microsoft 365', P], ['Per-tenant partitioning of the fleet', I]],
      box: [['100k+ enterprise customers', P]],
    } },
  ];

  const ARCH = {
    vertical: { name: 'Hyperscaler vertical stack', like: 'Google Drive (Colossus + Spanner)', build: 3, fit: { scale: 3, sync: 2, consistency: 3, compliance: 2, suite: 3 }, why: 'You own the storage, the metadata DB and the client; global consistency and EB-scale cost are solved once for many products.' },
    ownblob: { name: 'Own blob store + sharded SQL', like: 'Dropbox (Magic Pocket + Edgestore)', build: 3, fit: { scale: 3, sync: 3, consistency: 2, compliance: 2, suite: 1 }, why: 'Storage dominates COGS at EB scale; owning hardware + EC + SMR drives beats renting — if you can build and operate it.' },
    rent: { name: 'Rent object store + Postgres/Dynamo', like: 'Early Dropbox, most startups on S3', build: 0, fit: { scale: 1, sync: 2, consistency: 2, compliance: 2, suite: 1 }, why: 'Durability and capacity as a service; you build metadata, sync and dedup. Cheapest to start, expensive per GB later.' },
    suite: { name: 'Suite-integrated platform', like: 'OneDrive on SharePoint / Azure', build: 2, fit: { scale: 2, sync: 2, consistency: 2, compliance: 3, suite: 3 }, why: 'Identity, compliance, Office co-authoring and admin tooling are shared across the suite; storage rides on the cloud platform.' },
    zones: { name: 'Compliance-first, multi-cloud zones', like: 'Box (Zones, KeySafe)', build: 1, fit: { scale: 2, sync: 1, consistency: 2, compliance: 3, suite: 1 }, why: 'Customers pick region and key custody; the product is governance, with storage delegated to clouds.' },
  };
  function matchArch(req) { // req: {scale,sync,consistency,compliance,suite: 0..3 importance, team: 0..3 build capacity}
    const keys = ['scale', 'sync', 'consistency', 'compliance', 'suite'];
    const out = Object.entries(ARCH).map(([id, a]) => {
      let score = 0, max = 0; const parts = [];
      keys.forEach((k) => { const w = req[k] || 0; score += w * a.fit[k]; max += w * 3; parts.push([k, w * a.fit[k]]); });
      const penalty = Math.max(0, a.build - (req.team || 0)) * 4; // can you actually build it?
      return { id, name: a.name, like: a.like, why: a.why, score: Math.max(0, score - penalty), raw: score, penalty, max, parts };
    });
    return out.sort((x, y) => y.score - x.score);
  }
  function buildVsRent(o) { // illustrative $/month
    const gb = o.PB * 1e6, rent = gb * o.rentPerGB + o.egressTBpm * 1000 * o.egressPerGB, ownStorage = gb * o.ecOverhead * o.ownPerRawGB, ownTeam = o.teamCostPerMonth;
    const own = ownStorage + ownTeam, saving = rent - own, breakEvenMonths = saving > 0 ? o.migrationCost / saving : Infinity;
    return { rent, own, ownStorage, ownTeam, saving, breakEvenMonths };
  }
  const EVENTS = [
    { y: 2003, sys: 'gdrive', t: 'GFS paper (Google File System)', tag: P, stage: 'S4' },
    { y: 2006, sys: 's3', t: 'S3 launches: object storage as a service', tag: P, stage: 'S1' },
    { y: 2008, sys: 'dropbox', t: 'Dropbox launches on S3-backed storage; block-level sync', tag: P, stage: 'S1' },
    { y: 2010, sys: 'gdrive', t: 'Colossus replaces GFS (development from ~2010)', tag: P, stage: 'S4' },
    { y: 2012, sys: 'gdrive', t: 'Google Drive launches (April); Spanner paper (OSDI)', tag: P, stage: 'S3' },
    { y: 2012, sys: 'onedrive', t: 'Windows Azure Storage LRC erasure codes (ATC)', tag: P, stage: 'S4' },
    { y: 2013, sys: 'dropbox', t: 'Edgestore metadata system on sharded MySQL', tag: P, stage: 'S3' },
    { y: 2015, sys: 'dropbox', t: 'Magic Pocket production begins; exit from S3 starts', tag: P, stage: 'S4' },
    { y: 2016, sys: 'dropbox', t: 'Most user data served from Magic Pocket (~500 PB moved)', tag: P, stage: 'S4' },
    { y: 2017, sys: 'box', t: 'Box Zones: customer-chosen storage region on cloud partners (KeySafe keys earlier)', tag: P, stage: 'S5' },
    { y: 2018, sys: 'dropbox', t: 'SMR drives deployed in Magic Pocket', tag: P, stage: 'S4' },
    { y: 2020, sys: 'dropbox', t: 'Nucleus: Rust sync engine rewrite', tag: P, stage: 'S4' },
    { y: 2020, sys: 's3', t: 'S3 becomes strongly consistent (Dec)', tag: P, stage: 'S3' },
    { y: 2021, sys: 'gdrive', t: 'Backup & Sync + File Stream merged into Drive for desktop; "Colossus under the hood" blog', tag: P, stage: 'S5' },
    { y: 2021, sys: 's3', t: 'ShardStore paper (SOSP): verified Rust storage node', tag: P, stage: 'S4' },
  ];
  const eventsUpTo = (y, sys) => EVENTS.filter((e) => e.y <= y && (!sys || sys === 'all' || e.sys === sys));
  const ALGO = { matchArch, buildVsRent, eventsUpTo, DIMS, ARCH, EVENTS, SYS };
  if (typeof globalThis !== 'undefined' && globalThis.__GD_TEST) globalThis.__GD_TEST.m17 = ALGO;

  /* ───────────────────────── page ───────────────────────── */
  const STYLE = `<style>
  .m-real-world-architectures .ra-row { display:flex; flex-wrap:wrap; gap:10px; align-items:center; margin:6px 0; }
  .m-real-world-architectures .ra-row label { font-size:12.5px; color:var(--muted); display:flex; gap:6px; align-items:center; }
  .m-real-world-architectures .ra-mx { width:100%; border-collapse:collapse; font-size:12.5px; }
  .m-real-world-architectures .ra-mx th, .m-real-world-architectures .ra-mx td { border:1px solid var(--border); padding:6px 8px; vertical-align:top; text-align:left; }
  .m-real-world-architectures .ra-mx th.dim { width:120px; background:#0d1424; color:var(--muted); }
  .m-real-world-architectures .ra-f { margin:0 0 5px; }
  .m-real-world-architectures .ra-tag { display:inline-block; font-size:10px; padding:0 6px; border-radius:8px; margin-right:5px; vertical-align:1px; font-weight:700; }
  .m-real-world-architectures .ra-tag.public { background:#123d2b; color:#3ddc97; } .m-real-world-architectures .ra-tag.inferred { background:#3b2e10; color:#ffb454; }
  .m-real-world-architectures .ra-f.dim { opacity:.25; }
  .m-real-world-architectures .ra-bar { height:16px; border-radius:4px; display:inline-block; vertical-align:middle; background:#6cb4ff; }
  .m-real-world-architectures .ra-rank { padding:8px 10px; border:1px solid var(--border); border-radius:8px; margin:5px 0; background:#0d1424; }
  .m-real-world-architectures .ra-rank.top { border-color:#3ddc97; }
  .m-real-world-architectures .ra-tl { display:flex; gap:6px; overflow-x:auto; padding:8px 0; }
  .m-real-world-architectures .ra-ev { min-width:170px; max-width:190px; border:1px solid var(--border); border-radius:8px; padding:6px 8px; font-size:12px; background:#0d1424; }
  .m-real-world-architectures .ra-ev.new { border-color:#ffb454; box-shadow:0 0 0 1px #ffb454 inset; } .m-real-world-architectures .ra-ev.off { opacity:.2; }
  .m-real-world-architectures .ra-ev b { display:block; }
  </style>`;
  const tag = (t) => `<span class="ra-tag ${t}">${t === P ? 'PUBLIC' : 'INFERRED'}</span>`;

  CA.register({
    id: 'real-world-architectures',
    section: 'global',
    order: 170,
    title: 'Real-World Architectures',
    level: 'Advanced',
    minutes: 30,
    labs: 4,
    tags: ['google-drive', 'colossus', 'spanner', 'dropbox', 'magic-pocket', 'nucleus', 's3', 'onedrive', 'box'],
    summary: 'How Google, Dropbox, S3, OneDrive and Box actually built it — and why — with every claim tagged PUBLIC or INFERRED.',
    render(root, ctx) {
      root.innerHTML = STYLE + `
      <p class="lead">You now have a full design. Staff interviews end with: <b>"how does this compare to what the real systems did?"</b> This page lines up five real systems along the same dimensions as the course — and is strict about what is <b>public</b> (papers, blogs, docs) versus <b>inferred</b> (educated reading between the lines).</p>
      ${c.callout('warn', 'Honesty rule', 'Internal designs change and most details are unpublished. ' + tag(P) + ' = stated in a paper, engineering blog or official documentation. ' + tag(I) + ' = my inference from public hints. In an interview, say "publicly, Dropbox did X; I\'d guess Y because…" — never state inference as fact.')}

      <h2>Five architectures at a glance</h2>
      ${c.tabs([
        { label: 'Google Drive', html: c.diagram(`  Drive clients ─▶ Google Front End ─▶ Drive API servers
                                   │
                  metadata + ACL ──┴── file bytes
                  Spanner (inferred)    blob layer ─▶ Colossus
                                                       ├ curators (metadata in Bigtable)   [public]
                                                       ├ D servers (disks/flash)            [public]
                                                       └ custodians (repair/rebalance)      [public]
  encryption: per-chunk DEK wrapped by KMS keys [public] · Docs co-editing via OT service (see Docs course)`, 'Colossus facts are public (2021 blog); Drive-on-Spanner is inferred') + '<p class="small"><b>Why:</b> one storage substrate for all of Google, globally consistent metadata with TrueTime, vertical integration for cost.</p>' },
        { label: 'Dropbox', html: c.diagram(`  desktop client ─▶ block server / metaserver
         │  4 MiB blocks, SHA-256 [public]
         ├─ Nucleus sync engine (Rust)         [public]
         ├─ Edgestore + Server File Journal    [public]  (sharded MySQL, per-namespace cursor)
         └─ Magic Pocket blob store            [public]
              buckets → 1 GB extents → volumes; replication for new data, LRC erasure for old [public]
              zone/region replicas, SMR disks    [public]`, 'Built after leaving S3 in 2015–16') + '<p class="small"><b>Why:</b> at exabyte scale storage is the main COGS line; reported savings of tens of millions of dollars over two years (S-1) paid for the build.</p>' },
        { label: 'S3', html: c.diagram(`  PUT/GET ─▶ front-end fleet ─▶ index (key → location)   [partitioned by prefix: public docs]
                          └──▶ storage nodes (ShardStore)  [public paper]
  ≥ 3 AZs, erasure-coded (params inferred), 11 nines, strong consistency since Dec 2020`, 'A primitive, not a Drive: no folders, no sync, no ACL inheritance') + '<p class="small"><b>Why it matters:</b> most Drive-likes started as "S3 + a database". Everything in this course above the object layer (chunk manifests, dedup, sync, folder tree, ACL) is what S3 does not give you.</p>' },
        { label: 'OneDrive', html: c.diagram(`  OneDrive client ─▶ Graph / SharePoint Online front doors
        ├─ metadata: SharePoint content DBs (SQL Server lineage)  [public]
        ├─ blobs: Azure Storage; each chunk with its own AES-256 key, keys in separate store [public]
        ├─ Files On-Demand, /delta API, Cobalt differential sync for Office files            [public]
        └─ Multi-Geo for residency                                                           [public]`, 'Part of Microsoft 365') + '<p class="small"><b>Why:</b> shared identity, compliance (eDiscovery, retention) and Office co-authoring dominate; storage rides on Azure.</p>' },
        { label: 'Box', html: c.diagram(`  Box clients / API ─▶ metadata (MySQL, sharded)   [public-ish]
        ├─ Box Zones: enterprise picks storage region, AWS / GCP back-ends  [public]
        ├─ KeySafe: customer-held keys in cloud KMS                          [public]
        └─ governance: retention, legal hold, classification, Box Relay`, 'Enterprise content management') + '<p class="small"><b>Why:</b> the product is trust and governance; raw storage is commodity delegated to clouds.</p>' },
      ])}

      <h2>Lab 1 · Architecture comparison matrix</h2>
      ${c.lab('Same dimensions, five systems, tagged facts', 'Pick the systems and a dimension filter. Toggle "public facts only" to dim anything inferred.', `
        <div class="ra-row">${Object.keys(SYS).map((k) => `<label><input type="checkbox" class="ra-sys" value="${k}" ${k === 's3' ? '' : 'checked'}> ${SYS[k].short}</label>`).join('')}
          <label><input type="checkbox" id="ra-pub"> public facts only</label>
          <label>Dimension <select id="ra-dim"><option value="all">all</option>${DIMS.map((d) => `<option value="${d.id}">${d.label}</option>`).join('')}</select></label></div>
        <div id="ra-mx" style="overflow-x:auto"></div><div id="ra-sum" class="small muted"></div>`)}

      <h2>What they converge on (and where they diverge)</h2>
      ${c.table(['Question', 'Convergent answer', 'Where they differ'], [
        ['Where do bytes live?', 'Immutable, content-addressed or versioned chunks/blocks; metadata separate', 'Own hardware (Dropbox, Google) vs rented (Box, OneDrive on Azure, S3 users)'],
        ['How is metadata scaled?', 'Sharded transactional store with a per-namespace/user ordering', 'Spanner (Google) vs sharded MySQL (Dropbox, Box) vs SQL Server (SharePoint)'],
        ['How is durability met?', 'Replicate hot, erasure-code cold, scrub continuously, geo-copy', 'EC family: RS vs LRC; geo-sync vs async'],
        ['How does sync work?', 'Cursor-based change feed + push hint + local state DB + conflict copies', 'Delta granularity (block vs file), protocol (Cobalt, long-poll, WebSocket)'],
        ['How are keys handled?', 'Envelope encryption: per-chunk/file DEKs under a KMS hierarchy', 'BYOK / CMEK depth (Box KeySafe, OneDrive BYOK, Google CSE)'],
      ])}

      <h2>How each maps to the course stages</h2>
      ${c.table(['Stage', 'Dropbox', 'Google Drive', 'OneDrive', 'Box'], [
        ['S1 object store + DB', '2008–2015 on S3 + MySQL', '—', '—', 'early own DCs'],
        ['S3 sharded metadata + CAS chunks', 'Edgestore + 4 MiB blocks', 'Spanner / Bigtable layers', 'SQL fleet + Azure blobs', 'sharded MySQL'],
        ['S4 EC + tiering + sync fleet', 'Magic Pocket LRC, SMR, Nucleus', 'Colossus RS, flash tiering', 'Azure Storage LRC', 'cloud tiering'],
        ['S5 global / residency', 'multi-region Magic Pocket', 'Spanner multi-region', 'Multi-Geo', 'Zones + KeySafe'],
      ])}

      <h2>Lab 2 · Requirement matcher</h2>
      ${c.lab('Which architecture fits your product?', 'Set how much each requirement matters (0 = ignore, 3 = critical) and how big a platform team you have. The matcher ranks the five archetypes and says why — and penalises designs you cannot afford to build.', `
        <div class="ra-row">
          <label>EB-scale cost pressure <input id="ra-r-scale" type="range" min="0" max="3" value="2"> <b id="ra-r-scalev">2</b></label>
          <label>Desktop/mobile sync quality <input id="ra-r-sync" type="range" min="0" max="3" value="2"> <b id="ra-r-syncv">2</b></label>
          <label>Global strong consistency <input id="ra-r-consistency" type="range" min="0" max="3" value="1"> <b id="ra-r-consistencyv">1</b></label>
        </div><div class="ra-row">
          <label>Compliance / residency / BYOK <input id="ra-r-compliance" type="range" min="0" max="3" value="1"> <b id="ra-r-compliancev">1</b></label>
          <label>Office-suite integration <input id="ra-r-suite" type="range" min="0" max="3" value="0"> <b id="ra-r-suitev">0</b></label>
          <label>Platform team (0 = 5 eng … 3 = 500+) <input id="ra-r-team" type="range" min="0" max="3" value="1"> <b id="ra-r-teamv">1</b></label>
          <select id="ra-r-preset"><option value="">presets…</option><option value="startup">Startup, 10 engineers</option><option value="eb">Exabyte-scale file sync company</option><option value="reg">Regulated enterprise vault</option><option value="suite">Productivity suite vendor</option></select>
        </div><div id="ra-r-out"></div>`)}

      <h2>Lab 3 · Build vs rent: when does your own blob store win?</h2>
      ${c.lab('Magic Pocket economics (illustrative)', 'Dropbox moved ~500 PB off S3. Slide the data size and see monthly rent vs own-hardware cost (EC 1.3×) plus a platform team, and the payback period of the migration.', `
        <div class="ra-row">
          <label>Stored PB <input id="ra-b-pb" type="range" min="1" max="1000" value="100"> <b id="ra-b-pbv">100 PB</b></label>
          <label>Rent $/GB-mo <input id="ra-b-rent" type="range" min="5" max="30" value="21"> <b id="ra-b-rentv">$0.021</b></label>
          <label>Own $/raw GB-mo <input id="ra-b-own" type="range" min="2" max="10" value="4"> <b id="ra-b-ownv">$0.004</b></label>
          <label>Team + DC ops $M/mo <input id="ra-b-team" type="range" min="0" max="10" step="0.5" value="3"> <b id="ra-b-teamv">$3 M</b></label>
        </div><div id="ra-b-out"></div>`)}

      <h2>Lab 4 · Evolution timeline</h2>
      ${c.lab('Two decades of history in 15 events', 'Drag the year slider (or press Play). Cards light up as each design milestone arrives, tagged with the course stage it corresponds to.', `
        <div class="ra-row"><label>Year <input id="ra-t-y" type="range" min="2003" max="2021" value="2008"> <b id="ra-t-yv">2008</b></label>
          <label>System <select id="ra-t-sys"><option value="all">all</option>${Object.keys(SYS).map((k) => `<option value="${k}">${SYS[k].short}</option>`).join('')}</select></label>
          <button class="btn btn-sm btn-primary" id="ra-t-play">▶ Play</button></div>
        <div id="ra-t-out" class="ra-tl"></div><div id="ra-t-note" class="small muted"></div>`)}

      ${c.dialogue([
        { who: 'i', text: 'Why not just build Drive on S3 plus Postgres? That\'s what most startups do.' },
        { who: 'bad', text: 'Google and Dropbox built their own because they are big companies and like building things.' },
        { who: 'good', text: 'S3 + Postgres is exactly the right S1–S3 answer: durability and capacity as a service. The decision to leave is economics plus control: at ~exabyte scale storage is the largest COGS line, and owning hardware, erasure codes (LRC), SMR drives and placement can beat rent by tens of millions a year — Dropbox publicly reported ≈ $75 M over two years. You also get latency and consistency control. The break-even needs a platform team of hundreds and a migration with shadow-writing and verification; for most companies the answer stays "rent".' },
        { who: 'i', text: 'And what would you take from Google specifically?' },
        { who: 'good', text: 'Publicly: separate the file-system metadata plane (Bigtable curators) from the data plane (D servers), client-driven encoding so the storage tier is dumb and cheap, background custodians for repair. And Spanner for metadata that needs cross-shard transactions — folder moves and ACL changes. I\'d be explicit that Drive-on-Spanner is my inference, not a published fact.' },
        { who: 'note', text: 'Staff signal: tags claims public vs inferred, and frames build-vs-rent as a scale/economics threshold rather than pride.' },
      ], 'Interview · "Compare to the real thing"')}

      ${c.scenario({
        title: 'Leaving the object store: a risky migration', severity: 'high',
        context: 'Custom blob store is ready; 500 PB must move without losing a byte or any availability.',
        symptoms: ['two systems of record during transition', 'unknown unknown bugs in the new store'],
        rootCause: 'Durability claims are only credible after years of production verification; a new store has no track record.',
        impact: 'One bug in placement/EC could lose customer data silently.',
        solutions: [
          { name: 'Dual-write + shadow read + verify', how: 'Write to both, read from old, compare hashes asynchronously; flip reads per cohort; keep old copy for months.', pros: ['Reversible'], cons: ['2× cost for a while'], when: 'Default migration plan' },
          { name: 'Cold-first migration', how: 'Move old, immutable data first (EC-friendly, low risk), hot data last.', pros: ['Low risk to latency'], cons: ['Longest tail'], when: 'Large archives' },
        ],
        takeaway: 'Trust is earned with verification, not with architecture diagrams — scrubbers and continuous hash audits first.',
      })}
      ${c.scenario({
        title: 'Object-store listing used as metadata', severity: 'medium',
        context: 'A startup stores folders as key prefixes in S3 and uses LIST for folder views and move = copy + delete.',
        symptoms: ['moves take minutes for big folders', 'renamed folders briefly show both names', 'hot prefixes throttle (503 SlowDown)'],
        rootCause: 'An object store has no atomic rename or directory tree; prefix rate limits are per prefix, and before Dec 2020 LIST was eventually consistent.',
        impact: 'Wrong folder contents, expensive moves, throttling.',
        solutions: [
          { name: 'Transactional metadata DB, flat blob keys', how: 'Keys = chunk_id / file_id; folders and names live in SQL, moves are one UPDATE (module 10).', pros: ['O(1) moves', 'consistent'], cons: ['Build the DB'], when: 'Always for Drive-like products' },
        ],
        takeaway: 'Use object stores for bytes only; names, trees and ACLs belong in a database.',
      })}
      ${c.scenario({
        title: 'Rewriting the sync engine', severity: 'medium',
        context: 'The original sync client has accumulated races; every fix breaks another case (public: Dropbox motivation for Nucleus).',
        symptoms: ['rare conflict-copy storms', 'data-loss bug reports with no repro'],
        rootCause: 'Sync is a distributed state machine run on millions of unreliable devices; ad-hoc code cannot enumerate interleavings.',
        impact: 'Trust erosion; support load.',
        solutions: [
          { name: 'Deterministic, testable core', how: 'Single-threaded state machine with explicit inputs, a three-tree model (remote / synced / local), and randomized simulation testing with fault injection.', pros: ['Reproducible bugs'], cons: ['Rewrite cost'], when: 'After correctness debt dominates' },
        ],
        takeaway: 'Make sync deterministic and simulate it; correctness comes from testing infrastructure, not code review (module 9).',
      })}

      <h2>Hard follow-ups</h2>
      ${c.details('If you were CTO, would you use Spanner or sharded MySQL for metadata?', 'Spanner when you need cross-shard transactions (folder moves, ACL changes) with external consistency and multi-region leaders, and you can pay the latency of Paxos commits. Sharded MySQL + a directory service when 95 % of operations are single-shard and you want cheap, well-understood operations — Dropbox\'s publicly documented path.')}
      ${c.details('Why did Dropbox restrict cross-account dedup?', 'Publicly, researchers showed in 2011 that a client could learn whether another user had a file by observing whether bytes were uploaded (hash-based confirmation). Dropbox changed behaviour — see module 16 for the convergent-encryption trade-off.')}
      ${c.details('Is "11 nines" the same promise everywhere?', 'No. It is a design target per object per year for the storage layer, not an SLA on availability, and it ignores operator error and bugs. Compare what is guaranteed contractually (SLA) vs advertised (design).')}
      ${c.details('What would you copy from S3 into a Drive?', 'Strong consistency on the index, per-prefix partition awareness (use hashed chunk ids), verified storage nodes (ShardStore\'s lightweight formal methods), and multi-AZ placement by default.')}

      ${c.quiz([
        { q: 'Which statement is PUBLIC (documented by Google)?', options: ['Drive metadata is stored in Spanner', 'Colossus metadata is stored in Bigtable', 'Drive dedups across all users', 'Drive uses RS(10,4)'], answer: 1, explain: 'Google\'s Colossus blog describes curators storing metadata in Bigtable; the other statements are inferences.' },
        { q: 'Dropbox moved off S3 mainly because…', options: ['S3 lost data', 'at exabyte scale owning hardware + EC beats rent', 'S3 had no encryption', 'latency to users'], answer: 1, explain: 'Economics and control at scale; ≈ $75 M savings reported over two years.' },
        { q: 'Nucleus is…', options: ['Dropbox\'s Rust sync engine rewrite', 'Google\'s metadata DB', 'S3\'s index', 'a CDN'], answer: 0, explain: 'Public Dropbox blog (2020).' },
        { q: 'Since December 2020 S3 provides…', options: ['eventual consistency only', 'strong read-after-write consistency', 'atomic folder rename', 'cross-object transactions'], answer: 1, explain: 'But still no atomic rename or transactions across objects.' },
        { q: 'OneDrive\'s documented encryption design uses…', options: ['one key per tenant only', 'each chunk encrypted with its own key, stored separately', 'no encryption at rest', 'client-side only'], answer: 1, explain: 'Microsoft documents per-chunk AES-256 keys in a key store separate from content.' },
        { q: 'Best archetype for a 20-engineer startup?', options: ['own blob store + Spanner', 'rent object store + Postgres', 'multi-cloud zones', 'vertical stack'], answer: 1, explain: 'Build capacity is the constraint; rent bytes, build metadata and sync.' },
        { q: 'Which is a build-vs-rent break-even driver?', options: ['logo colour', 'stored PB × (rent − own $/GB) vs team cost + migration', 'number of folders', 'client OS'], answer: 1, explain: 'Savings per month must exceed the platform team and amortise the migration.' },
      ])}
      ${c.takeaways([
        'Everyone converges: <b>immutable chunks + a transactional metadata layer + EC for cold data + cursor-based sync + envelope encryption</b>.',
        'Google: Colossus (Bigtable metadata, client-side encoding, custodians) is public; Drive-on-Spanner is an inference.',
        'Dropbox: leaving S3 for Magic Pocket was an economics decision at exabyte scale; Nucleus was a correctness decision.',
        'S3 is the byte layer most Drive-likes start with — names, trees, ACLs, sync and dedup are on you.',
        'OneDrive and Box differentiate on suite integration and governance (Multi-Geo, Zones, KeySafe), not on storage.',
        'In interviews: tag claims <b>public vs inferred</b> and justify choices by your numbers, not by authority.',
      ])}
      <p class="muted small">Next: <a href="#/live-system-lab">Live system lab →</a> · Previous: <a href="#/reliability-security-observability">Reliability, security &amp; observability</a></p>`;

      const $ = (s) => root.querySelector(s), $$ = (s) => Array.from(root.querySelectorAll(s));

      /* ---------- Lab 1 ---------- */
      function matrix() {
        const sys = $$('.ra-sys').filter((e) => e.checked).map((e) => e.value), pub = $('#ra-pub').checked, dim = $('#ra-dim').value;
        const rows = DIMS.filter((d) => dim === 'all' || d.id === dim);
        let np = 0, ni = 0;
        $('#ra-mx').innerHTML = `<table class="ra-mx"><tr><th class="dim"></th>${sys.map((k) => `<th style="color:${SYS[k].color}">${SYS[k].name}</th>`).join('')}</tr>` + rows.map((d) => `<tr><th class="dim">${d.label}</th>${sys.map((k) => `<td>${(d.cells[k] || []).map(([t, g]) => { g === P ? np++ : ni++; return `<div class="ra-f ${pub && g === I ? 'dim' : ''}">${tag(g)}${c.esc(t)}</div>`; }).join('') || '<span class="muted">—</span>'}</td>`).join('')}</tr>`).join('') + '</table>';
        $('#ra-sum').innerHTML = `${np} public facts · ${ni} inferred shown. <b>Rule:</b> prefer the public ones in an interview and flag the rest.`;
      }
      $$('.ra-sys, #ra-pub, #ra-dim').forEach((e) => e.addEventListener('change', matrix)); matrix();

      /* ---------- Lab 2 ---------- */
      const rk = ['scale', 'sync', 'consistency', 'compliance', 'suite', 'team'];
      function matcher() {
        const req = {}; rk.forEach((k) => { req[k] = +$('#ra-r-' + k).value; $('#ra-r-' + k + 'v').textContent = req[k]; });
        const res = matchArch(req), top = Math.max(1, res[0].score);
        $('#ra-r-out').innerHTML = res.map((r, i) => `<div class="ra-rank ${i === 0 ? 'top' : ''}"><b>${i + 1}. ${r.name}</b> <span class="muted small">(${r.like})</span> <span class="ra-bar" style="width:${Math.max(3, r.score / top * 45)}%"></span> <b>${r.score}</b>${r.penalty ? ` <span class="bad small">− ${r.penalty} (needs a bigger platform team)</span>` : ''}<div class="small muted">${r.why}</div></div>`).join('');
      }
      rk.forEach((k) => $('#ra-r-' + k).addEventListener('input', matcher));
      $('#ra-r-preset').addEventListener('change', (e) => { const p = { startup: [1, 2, 1, 1, 0, 0], eb: [3, 3, 2, 1, 0, 3], reg: [1, 1, 2, 3, 1, 1], suite: [2, 2, 2, 3, 3, 2] }[e.target.value]; if (p) { rk.forEach((k, i) => ($('#ra-r-' + k).value = p[i])); matcher(); } });
      matcher();

      /* ---------- Lab 3 ---------- */
      function bvr() {
        const pb = +$('#ra-b-pb').value, o = { PB: pb, rentPerGB: +$('#ra-b-rent').value / 1000, ownPerRawGB: +$('#ra-b-own').value / 1000, ecOverhead: 1.3, teamCostPerMonth: +$('#ra-b-team').value * 1e6, egressTBpm: 0, egressPerGB: 0, migrationCost: pb * 1e6 * 0.002 };
        $('#ra-b-pbv').textContent = o.PB + ' PB'; $('#ra-b-rentv').textContent = '$' + o.rentPerGB.toFixed(3); $('#ra-b-ownv').textContent = '$' + o.ownPerRawGB.toFixed(3); $('#ra-b-teamv').textContent = '$' + o.teamCostPerMonth / 1e6 + ' M';
        const r = buildVsRent(o), M = (v) => '$' + (v / 1e6).toFixed(1) + ' M', mx = Math.max(r.rent, r.own);
        const bar = (v, col, l) => `<div style="margin:4px 0"><span style="display:inline-block;width:200px" class="small">${l}</span><span class="ra-bar" style="width:${Math.max(2, v / mx * 55)}%;background:${col}"></span> <b>${M(v)}/mo</b></div>`;
        $('#ra-b-out').innerHTML = bar(r.rent, '#ff9900', 'Rent object storage') + bar(r.own, '#3ddc97', 'Own (EC 1.3× + team)') + c.stats([{ label: 'Monthly saving', value: M(r.saving), tone: r.saving > 0 ? 'good' : 'bad' }, { label: 'Migration payback', value: r.breakEvenMonths === Infinity ? 'never' : r.breakEvenMonths.toFixed(1) + ' months', tone: r.breakEvenMonths < 24 ? 'good' : 'warn' }, { label: 'Team share of own cost', value: (r.ownTeam / r.own * 100).toFixed(0) + ' %' }]) + `<div class="small muted">Illustrative prices. Try 5 PB: the platform team dwarfs the saving — "rent" wins. At 500 PB+: owning wins by a wide margin.</div>`;
      }
      $$('#ra-b-pb, #ra-b-rent, #ra-b-own, #ra-b-team').forEach((e) => e.addEventListener('input', bvr)); bvr();

      /* ---------- Lab 4 ---------- */
      function timeline() {
        const y = +$('#ra-t-y').value, sys = $('#ra-t-sys').value; $('#ra-t-yv').textContent = y;
        $('#ra-t-out').innerHTML = EVENTS.filter((e) => sys === 'all' || e.sys === sys).map((e) => `<div class="ra-ev ${e.y > y ? 'off' : e.y === y ? 'new' : ''}"><b style="color:${SYS[e.sys].color}">${e.y} · ${SYS[e.sys].short}</b>${c.esc(e.t)}<div style="margin-top:3px">${tag(e.tag)}<span class="muted">≈ ${e.stage}</span></div></div>`).join('');
        const n = eventsUpTo(y, sys).length; $('#ra-t-note').textContent = `${n} milestones so far. Pattern: rent (S1) → own metadata (S3) → own storage + erasure coding (S4) → global & compliance (S5).`;
      }
      $('#ra-t-y').addEventListener('input', timeline); $('#ra-t-sys').addEventListener('change', timeline);
      $('#ra-t-play').addEventListener('click', () => { $('#ra-t-y').value = 2003; timeline(); const id = setInterval(() => { if (ctx.dead || +$('#ra-t-y').value >= 2021) { clearInterval(id); return; } $('#ra-t-y').value = +$('#ra-t-y').value + 1; timeline(); }, 450); ctx.onCleanup(() => clearInterval(id)); });
      timeline();
    },
  });
})();
