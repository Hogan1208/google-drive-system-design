/* Module 14 — Notifications & activity feed: change-feed fan-out, push to devices, activity aggregation, digest pipeline */
(function () {
  const { c, sim } = CA;
  const M = '.m-notifications-activity-feed';

  function mk(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

  /* ================================================================== */
  /* CORE 1 — fan-out of one hot shared folder (second-by-second model)  */
  /* ================================================================== */
  function runFanout(p) {
    p = Object.assign({ members: 50000, eventsPerSec: 2, mode: 'write', online: 0.3, batchWindow: 5, writeCap: 20000, pushCap: 5000, readCap: 2000, tailCache: false, burst: true, seconds: 180 }, p);
    const onlineN = p.members * p.online;
    let fb = 0, pb = 0, rb = 0, totalWrites = 0, totalPushes = 0, peakLag = 0, peakWrites = 0, peakHot = 0;
    const series = [];
    for (let t = 0; t < p.seconds; t++) {
      const ev = p.eventsPerSec * (p.burst && t >= 30 && t < 40 ? 50 : 1);
      let writes = 0, evProc = 0, hotLoad = 0;
      if (p.mode === 'write') { writes = ev * p.members; fb += writes; const proc = Math.min(fb, p.writeCap); fb -= proc; evProc = proc / p.members; }
      else if (p.mode === 'hybrid') { writes = ev * onlineN; fb += writes; const proc = Math.min(fb, p.writeCap); fb -= proc; evProc = proc / Math.max(onlineN, 1); }
      else { writes = ev; evProc = ev; }
      let demand = evProc * onlineN;
      if (p.batchWindow > 0) demand = Math.min(demand, onlineN / p.batchWindow);
      pb += demand; const sent = Math.min(pb, p.pushCap); pb -= sent; totalPushes += sent;
      if (p.mode === 'read') { hotLoad = p.tailCache ? sent * 0.02 : sent; rb += hotLoad; rb -= Math.min(rb, p.readCap); }
      const fanLag = fb / p.writeCap, pushLag = pb / p.pushCap, readLag = rb / p.readCap;
      totalWrites += writes; peakWrites = Math.max(peakWrites, writes); peakHot = Math.max(peakHot, hotLoad);
      const total = fanLag + pushLag + readLag; peakLag = Math.max(peakLag, total);
      series.push({ t, writes, fanLag, pushLag, readLag, total, sent, hotLoad });
    }
    const steadyWrites = p.eventsPerSec * (p.mode === 'write' ? p.members : p.mode === 'hybrid' ? onlineN : 1);
    return { series, peakLag, totalWrites, peakWrites, peakHot, totalPushes, rowsPerDay: steadyWrites * 86400, endLag: series[series.length - 1].total, pushesPerMemberEvent: totalPushes / Math.max(1, p.members * p.online) };
  }

  /* ================================================================== */
  /* CORE 2 — activity feed: ACL filter first, then aggregate            */
  /* ================================================================== */
  const ACTORS = ['carol', 'dave', 'alice'];
  const FOLDER_ACL = { '/Launch': ['alice', 'bob', 'carol', 'dave'], '/Private': ['alice', 'carol'] };
  function genActivity(seed, n) {
    const r = mk(seed), ev = []; let ts = 0;
    for (let i = 0; i < n; i++) {
      ts += r() < 0.7 ? Math.floor(r() * 90) : 600 + Math.floor(r() * 1500);
      const x = r(), kind = x < 0.55 ? 'edited' : x < 0.72 ? 'uploaded' : x < 0.88 ? 'commented on' : x < 0.95 ? 'shared' : 'moved';
      ev.push({ id: i, ts, actor: ACTORS[Math.floor(r() * 3)], kind, folder: r() < 0.65 ? '/Launch' : '/Private', file: (r() < 0.65 ? 'launch-' : 'secret-') + (1 + Math.floor(r() * 9)) + '.doc' });
    }
    return ev;
  }
  function buildFeed(events, user, windowSec, aclFirst) {
    const can = (e) => FOLDER_ACL[e.folder].includes(user);
    const visibleRaw = events.filter(can).length;
    const src = aclFirst ? events.filter(can) : events; // naive: aggregate over everything, hide only whole groups later
    const open = {}, items = [];
    src.slice().sort((a, b) => a.ts - b.ts).forEach((e) => {
      const key = e.actor + '|' + e.kind; const g = open[key];
      if (g && e.ts - g.last <= windowSec) { g.count++; g.last = e.ts; g.files.add(e.file); g.folders.add(e.folder); g.visibleCount += can(e) ? 1 : 0; }
      else { const ng = { actor: e.actor, kind: e.kind, first: e.ts, last: e.ts, count: 1, files: new Set([e.file]), folders: new Set([e.folder]), visibleCount: can(e) ? 1 : 0 }; open[key] = ng; items.push(ng); }
    });
    const shown = aclFirst ? items : items.filter((g) => g.visibleCount > 0); // naive still shows the global count / file list
    const leaks = aclFirst ? 0 : shown.filter((g) => g.count > g.visibleCount).length;
    return { items: shown.sort((a, b) => b.last - a.last), raw: events.length, visibleRaw, leaks };
  }

  /* ================================================================== */
  /* CORE 3 — notification pipeline: dedupe, coalesce, cap, quiet, digest */
  /* ================================================================== */
  const IMMEDIATE = { share: 1, mention: 1, comment: 1 };
  function genDay(seed, n) {
    const r = mk(seed), ev = [], actors = ['carol', 'dave', 'erin', 'frank', 'gus', 'hana'], kinds = ['edit', 'edit', 'edit', 'edit', 'edit', 'upload', 'upload', 'comment', 'comment', 'mention', 'share'];
    for (let i = 0; i < n; i++) {
      const ts = r() < 0.75 ? 9 * 3600 + Math.floor(r() * 9 * 3600) : Math.floor(r() * 86400);
      const e = { ts, kind: kinds[Math.floor(r() * kinds.length)], actor: actors[Math.floor(r() * actors.length)], file: 'f' + (1 + Math.floor(r() * r() * 20)) };
      ev.push(e); if (r() < 0.15) ev.push({ ts: ts + 1 + Math.floor(r() * 25), kind: e.kind, actor: e.actor, file: e.file }); // at-least-once duplicate
    }
    return ev.sort((a, b) => a.ts - b.ts);
  }
  function runNotif(events, cfg) {
    cfg = Object.assign({ dedupe: true, coalesceSec: 60, digestMin: 60, hourCap: 6, quiet: true }, cfg);
    const pushes = [], pool = [], seen = {}, lastPush = {}, hourCnt = {};
    let suppressed = 0, merged = 0, demoted = 0, held = 0;
    const inQuiet = (ts) => { const h = Math.floor(ts / 3600) % 24; return h >= 23 || h < 7; };
    const morning = (ts) => (Math.floor(ts / 3600) % 24 >= 23 ? 86400 : 0) + 7 * 3600;
    events.forEach((e) => {
      const key = e.kind + '|' + e.file + '|' + e.actor;
      if (cfg.dedupe) { if (seen[key] !== undefined && e.ts - seen[key] < 300) { suppressed++; return; } seen[key] = e.ts; }
      if (!IMMEDIATE[e.kind]) { if (cfg.digestMin > 0) pool.push(e); else pushes.push({ ts: e.ts, kind: e.kind, file: e.file, count: 1 }); return; }
      let ts = e.ts; if (cfg.quiet && inQuiet(ts)) { ts = morning(ts); held++; }
      const lp = lastPush[e.file];
      if (cfg.coalesceSec > 0 && lp && Math.abs(ts - lp.ts) <= cfg.coalesceSec) { lp.count++; merged++; return; }
      const hr = Math.floor(ts / 3600);
      if (cfg.hourCap > 0 && (hourCnt[hr] || 0) >= cfg.hourCap) { demoted++; pool.push(e); return; }
      const push = { ts, kind: e.kind, file: e.file, count: 1 }; pushes.push(push); lastPush[e.file] = push; hourCnt[hr] = (hourCnt[hr] || 0) + 1;
    });
    const digests = {}; const step = Math.max(cfg.digestMin, 1) * 60;
    pool.forEach((e) => { let b = Math.ceil(e.ts / step) * step; if (cfg.quiet && inQuiet(b)) b = morning(b); (digests[b] = digests[b] || { ts: b, count: 0, kinds: {} }).count++; digests[b].kinds[e.kind] = (digests[b].kinds[e.kind] || 0) + 1; });
    const dl = Object.values(digests).sort((a, b) => a.ts - b.ts);
    const pushByHour = new Array(24).fill(0), rawByHour = new Array(24).fill(0);
    pushes.forEach((p) => pushByHour[Math.floor(p.ts / 3600) % 24]++); events.forEach((e) => rawByHour[Math.floor(e.ts / 3600) % 24]++);
    pushes.sort((a, b) => a.ts - b.ts);
    return { raw: events.length, pushes, digests: dl, suppressed, merged, demoted, held, pushByHour, rawByHour, maxPerHour: Math.max(0, ...pushByHour) };
  }

  CA.cores14 = { runFanout, buildFeed, genActivity, genDay, runNotif };

  /* ================================================================== */
  /* UI                                                                  */
  /* ================================================================== */
  const style = `<style>
    ${M} canvas.nf-cv { width: 100%; height: 200px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; }
    ${M} .nf-two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    @media (max-width: 980px) { ${M} .nf-two { grid-template-columns: 1fr; } }
    ${M} .nf-kg { display: grid; grid-template-columns: repeat(auto-fit, minmax(215px, 1fr)); gap: 8px 16px; margin-bottom: 8px; }
    ${M} .nf-kg label { font-size: 13px; display: flex; gap: 6px; align-items: center; justify-content: space-between; }
    ${M} .nf-kg input[type=range] { width: 110px; }
    ${M} table.nf-t { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    ${M} table.nf-t td, ${M} table.nf-t th { padding: 3px 7px; border-bottom: 1px solid var(--border); text-align: left; }
    ${M} table.nf-t tr.sel td { background: #172554; }
    ${M} table.nf-t td.bad { color: #fca5a5; font-weight: 700; } ${M} table.nf-t td.good { color: #86efac; font-weight: 700; }
    ${M} .nf-feed { border: 1px solid var(--border); border-radius: 8px; background: var(--bg2); max-height: 300px; overflow-y: auto; }
    ${M} .nf-item { padding: 6px 10px; border-bottom: 1px solid var(--border); font-size: 13px; display: flex; justify-content: space-between; gap: 10px; }
    ${M} .nf-item.leak { background: #3b0a0a; }
    ${M} .nf-item small { color: var(--muted); }
    ${M} .nf-phone { width: 210px; border: 2px solid var(--border); border-radius: 18px; padding: 8px; background: #050913; font-size: 12px; margin: 6px 0; }
    ${M} .nf-phone div { background: var(--bg2); border-radius: 8px; padding: 5px 8px; margin: 4px 0; }
  </style>`;
  const slider = (id, label, min, max, val, step) => `<label>${label} <input type="range" id="${id}" min="${min}" max="${max}" step="${step || 1}" value="${val}"><span class="control-val mono" id="${id}-v">${val}</span></label>`;
  const hhmm = (s) => { s = Math.floor(s) % 86400; return String(Math.floor(s / 3600)).padStart(2, '0') + ':' + String(Math.floor(s / 60) % 60).padStart(2, '0'); };

  CA.register({
    id: 'notifications-activity-feed', section: 'platform', order: 140,
    title: 'Notifications, Activity Feed & Fan-out', level: 'Expert', minutes: 45, labs: 3,
    tags: ['fan-out', 'push', 'fcm', 'activity-feed', 'digest', 'consumer-lag', 'dedupe'],
    summary: 'One edit in a folder with 50 000 members: do you write 50 000 rows, or let 50 000 devices pull? Fan-out simulator, activity feed and digest pipeline.',
    render(root, ctx) {
      root.innerHTML = style + `
      <p class="lead">Drive is a graph of shared things changing all the time. Three different products hide inside “something changed”: the <b>sync wake-up</b> (milliseconds, tiny), the <b>activity feed</b> (history you scroll), and the <b>notification</b> (a human interrupt, scarce). Mixing them is the classic mistake. The hard number: one edit in a shared folder with <b>50 000 members</b>.</p>

      <h2>Three kinds of “something changed”</h2>
      ${c.table(['', 'Sync wake-up', 'Activity feed', 'Notification'], [
        ['Audience', 'every online device with the folder synced', 'people who open “Activity” / the file’s details', 'a human, on phone/email'],
        ['Payload', 'a cursor bump (“changes available”) — no content', 'who did what to which file, aggregated', 'rendered text, deep-link'],
        ['Latency', '< 3 s p50, 15 s p99', 'seconds–minutes OK; must be complete', 'seconds for @mention/share; hours OK for digest'],
        ['Loss tolerance', 'lossy OK — the cursor pull repairs it', 'must not lose or leak', 'duplicates annoy, losses hurt trust'],
        ['Volume', 'members × events', 'events (stored once)', 'throttled to a few per user per hour'],
        ['Storage', 'none (ephemeral)', 'append-only log (days–years)', 'outbox + delivery log (weeks)'],
      ])}
      ${c.callout('key', 'Rule of thumb', 'Make the <b>data path pull-based</b> (<code>GET /changes?cursor</code>, see <a href="#/sync-engine">sync engine</a>) and the <b>signal path push-based and lossy</b>. Then fan-out is of a few bytes, not of data, and you can drop/batch it freely.')}

      <h2>Change feed &amp; fan-out: write vs read</h2>
      ${c.diagram(`  edit in /Team  ──commit──▶ changes(owner,change_id) + OUTBOX ──▶ Kafka  file-changes (key = folder_id)
                                                     │
                       ┌─────────────────────────────┼───────────────────────────────┐
                       ▼                             ▼                               ▼
              FAN-OUT ON WRITE               FAN-OUT ON READ                   HYBRID
       for m in members: INSERT inbox   one append: folder_log(folder,seq)   write only to ACTIVE members;
       (50 000 rows per edit)           readers pull tail since cursor        inactive pull the log on login
       read = 1 cheap point query       read = merge / hot partition          bounded writes, bounded reads`, 'Where do you pay: at write time, at read time, or only for the people who are listening?')}
      ${c.table(['', 'Fan-out on write', 'Fan-out on read', 'Hybrid (push to active, pull the rest)'], [
        ['Write cost / event', '<b>N</b> inbox rows (50 000)', '<b>1</b> log append', 'N × online% (15 000)'],
        ['Read cost', '1 point lookup in own inbox', 'tail of each followed log; hot partition if everybody follows one folder', 'inbox for active, log tail for returners'],
        ['Storage / day (2 ev/s)', '2 × 50 000 × 86 400 ≈ <b>8.6 B rows</b>', '172 800 rows', '2.6 B rows'],
        ['Shines when', 'small groups, feed-heavy reads', 'huge groups, “celebrity” folders', 'most real systems'],
        ['Fails when', 'big groups + bursts ⇒ consumer lag', 'cache misses on the one hot key', 'complexity: two code paths'],
      ])}

      <h2>Lab 1 — Change-feed fan-out simulator</h2>
      ${c.lab('50 K members, burst of changes, push gateway, consumer lag',
        'Defaults: 50 000 members, 2 edits/s, a 10-second 50× burst (bulk upload) at t = 30 s. Start in <b>write</b> mode and watch lag explode; switch to <b>read</b>, then enable <b>batching</b> and the <b>tail cache</b>. The table compares all three modes with your current parameters.',
        `<div class="nf-kg">
          ${slider('nf1-mem', 'Members', 1000, 100000, 50000, 1000)}
          ${slider('nf1-ev', 'Events/s', 0.5, 10, 2, 0.5)}
          ${slider('nf1-on', 'Online %', 5, 100, 30, 5)}
          ${slider('nf1-bw', 'Batch window (s, 0=off)', 0, 30, 5)}
          ${slider('nf1-wc', 'Inbox write capacity /s', 5000, 200000, 20000, 5000)}
          ${slider('nf1-pc', 'Push gateway cap /s', 1000, 50000, 5000, 1000)}
          <label>Mode <select id="nf1-mode"><option value="write">fan-out on write</option><option value="read">fan-out on read (+ ping)</option><option value="hybrid">hybrid (active only)</option></select></label>
          <label>Tail cache (read mode) <input type="checkbox" id="nf1-cache"></label>
          <label>Burst ×50 at 30 s <input type="checkbox" id="nf1-burst" checked></label>
        </div>
        <div class="controls"><button class="btn btn-primary" id="nf1-play">▶ Replay</button><button class="btn btn-ghost" id="nf1-end">⏭ Show full run</button></div>
        ${c.stats([{ label: 'inbox writes/s (now)', value: '–', id: 'nf1-s-w' }, { label: 'delivery lag now', value: '–', id: 'nf1-s-lag' }, { label: 'peak lag', value: '–', id: 'nf1-s-peak' }, { label: 'pushes sent', value: '–', id: 'nf1-s-push' }, { label: 'hot-partition reads/s', value: '–', id: 'nf1-s-hot' }])}
        <div class="nf-two"><div><canvas class="nf-cv" id="nf1-c1"></canvas><div class="small muted">end-to-end delivery lag (s) = fan-out backlog + push queue + hot-read queue</div></div><div><canvas class="nf-cv" id="nf1-c2"></canvas><div class="small muted">load: inbox writes/s (÷1000) and pushes/s (÷1000)</div></div></div>
        <div id="nf1-cmp" style="margin-top:8px"></div>`)}
      ${c.scenario({
        title: 'Everyone hits “save” at 9 AM: fan-out lag of 40 minutes', severity: 'high',
        context: 'A company-wide shared drive has 50 K members. Fan-out-on-write inserts one inbox row per member per change. A bulk migration moves 10 000 files.',
        symptoms: ['Consumer lag on <code>fanout-workers</code> grows 4 s per second', 'Normal edits (the p99 3 s sync SLO) arrive 40 minutes late', 'Inbox DB write IOPS saturated'],
        rootCause: 'Write amplification = events × members = 500 M row writes for the migration, against a 20 K rows/s budget (see lab: burst).',
        impact: 'Sync latency SLO broken for the <i>whole</i> tenant, not just the shared drive; retries amplify.',
        solutions: [
          { name: 'Switch big groups to fan-out on read', how: 'Above a threshold (e.g. 1 000 members) write one log row; members pull the tail by cursor; send only a ping.', pros: ['Write cost independent of N'], cons: ['Hot partition on the folder log → cache the tail'], when: 'Shared drives, org-wide folders.' },
          { name: 'Hybrid — write to active members only', how: 'Maintain a presence set; fan out to online members; offline ones rebuild from the log on connect.', pros: ['70 % fewer writes at 30 % online'], cons: ['Two paths to keep consistent'], when: 'Mixed workloads.' },
          { name: 'Coalesce + isolate', how: 'Merge events per folder per second before fan-out; dedicated queue per tenant tier so a migration cannot starve small teams.', pros: ['A 10 000-file migration becomes ~10 fan-outs'], cons: ['Up to 1 s extra latency'], when: 'Always, on top of either strategy.' },
        ], takeaway: 'Fan-out cost = events × audience. Bound one of the two.',
      })}

      <h2>Push to devices at scale</h2>
      <p>Two separate pipes: a <b>live connection</b> for online desktop/web (WebSocket / long-poll via the sync gateway fleet, S4) and <b>mobile push</b> (APNs / FCM) for the app that is not running. Both carry a <i>tiny</i> signal; the client then pulls.</p>
      ${c.diagram(`  Kafka notifications ─▶ notifier (per-user prefs, dedupe) ─▶ presence store: user → {gateway-17, device tokens}
        online? ─yes─▶ gateway-17 ─WebSocket frame {folder:123, cursor:98765}─▶ client → GET /changes?cursor
                 └no──▶ APNs/FCM (HTTP/2, collapse_key = folder:123, TTL 4 h, priority normal)

  scale:  1 B users · 250 M DAU · 50 M concurrent sockets  ⇒ ≈ 1 000 gateways @ 50 K conns each`, 'Gateways own sockets; the notifier is stateless and looks up the owner in the presence store.')}
      ${c.code(`# presence + wake-up (Redis)
HSET   pres:u:42  dev:laptop gw-17   dev:phone gw-203          # who holds this user's sockets
EXPIRE pres:u:42  120                                          # heartbeat refreshes
PUBLISH gw-17 '{"u":42,"f":123,"cur":98765}'                    # to the owning gateway

# FCM message: collapse_key makes 20 pings for one folder arrive as ONE
{ "token": "fcm:...", "android": { "collapse_key": "f123", "ttl": "14400s", "priority": "normal" },
  "data": { "f": "123", "cur": "98765" } }                      # data-only: wakes the app to sync`, { lang: 'text', title: 'wake-up path' })}
      ${c.table(['Concern', 'Mechanism'], [
        ['Dead tokens', 'APNs 410 / FCM UNREGISTERED ⇒ delete token; prune tokens unseen for 60 days'],
        ['Platform throttling', 'APNs/FCM rate-limit per device & per sender; use <code>collapse_key</code>/<code>apns-collapse-id</code>; priority “normal” for sync pings'],
        ['Thundering herd after outage', 'when gateways restart, 1 M sockets reconnect — jittered backoff + connection admission control'],
        ['Per-user ordering', 'partition Kafka by <code>user_id</code> (or folder_id) so notifier processes one stream in order'],
      ])}

      <h2>Dedupe &amp; batching</h2>
      ${c.steps([
        { title: 'Idempotency at the door', html: 'At-least-once means duplicates. Key = <code>hash(user, kind, file, actor, change_id)</code>; <code>SET dd:{key} 1 NX EX 300</code> in Redis — if it returns nil, drop.' },
        { title: 'Coalesce within a window', html: 'Hold a per-(user,file) slot for ~60 s: “Dana added 3 comments on Plan.doc”. Implement as a Redis sorted set of due times or Kafka delay topic.' },
        { title: 'Rate caps per user', html: 'N pushes per hour; overflow demotes to the digest. Quiet hours hold until morning (except security alerts).' },
        { title: 'Digest', html: 'Low-importance events (edits, uploads) are never pushed individually: hourly in-app summary or daily email grouped by folder.' },
      ])}
      ${c.code(`def should_send(user, ev, now):
    key = f"dd:{user}:{ev.kind}:{ev.file}:{ev.actor}"
    if not redis.set(key, 1, nx=True, ex=300):          # at-least-once → drop duplicates
        return DROP
    if ev.kind in IMMEDIATE:                            # share / mention / reply
        slot = f"co:{user}:{ev.file}"
        if redis.set(slot, now, nx=True, ex=60):        # first in the window schedules the send
            return SEND_AFTER(60)
        return MERGE                                    # later ones just bump the counter
    return DIGEST                                       # edits/uploads: hourly summary`, { lang: 'python', title: 'notifier decision' })}

      <h2>Consumer lag &amp; backpressure</h2>
      <p>Lag = <code>log-end-offset − committed-offset</code> per partition. Alert on <b>time lag</b> (age of the oldest unprocessed event), not on message counts, and tier your consumers by SLA.</p>
      ${c.table(['Consumer group', 'SLO', 'On overload'], [
        ['sync-wakeup', 'p99 &lt; 3 s', 'coalesce harder; drop duplicates; never block on ACK'],
        ['mention/share notifier', 'p99 &lt; 10 s', 'scale out; separate topic from bulk'],
        ['activity-feed writer', 'minutes', 'lag is fine; ordering and completeness matter'],
        ['digest builder', 'hours', 'batch; run on spot capacity'],
      ])}
      ${c.code(`# which partition is hot? one folder = one key = one partition ⇒ salt big keys
partition = hash(folder_id) % P                       # small folders
partition = hash(folder_id, seq % 16) % P             # known-huge folders spread over 16 partitions (order within seq bucket only)
kafka-consumer-groups.sh --describe --group notifier  # LAG column; alert if max-age > 10 s`, { lang: 'bash', title: 'partitioning & lag' })}

      <h2>Activity feed design</h2>
      <p>The feed is an <b>append-only event log</b> stored once per <i>object</i> (folder/file), not per viewer. Reading assembles the views a user is allowed to see.</p>
      ${c.code(`-- Cassandra / Bigtable: partition = the object the event happened on, newest first
CREATE TABLE activity_by_folder (
  folder_id uuid, day date, ts timeuuid, actor_id bigint, file_id uuid, kind text, detail map<text,text>,
  PRIMARY KEY ((folder_id, day), ts)) WITH CLUSTERING ORDER BY (ts DESC) AND default_time_to_live = 31536000;

-- "My activity": merge the newest N rows from the folders I can see (k-way merge, N≈50, cached 30 s)
-- "File activity" (details pane): single partition read — the cheap, most common case`, { lang: 'sql', title: 'activity schema' })}
      ${c.callout('danger', 'ACL before aggregation', 'Aggregating <i>then</i> filtering leaks: “Carol edited 7 files” when you can see 2 reveals 5 secrets. <b>Filter by permission first, then group.</b> The lab below shows the leak. Also evaluate ACL at <i>read</i> time — the feed rows were written when the file was shared differently.')}

      <h2>Lab 2 — Activity feed: aggregation window &amp; ACL</h2>
      ${c.lab('Group raw events into “Carol edited 5 files”',
        'Raw events are generated for two folders (/Private is visible only to alice and carol). Widen the window to compress. Switch user to <b>bob</b> and turn the <b>ACL-first</b> checkbox off to see a count leak.',
        `<div class="controls">
          <label>Viewer <select id="nf2-user"><option>alice</option><option selected>bob</option><option>carol</option><option>dave</option></select></label>
          ${slider('nf2-win', 'Window (min)', 0, 30, 10)}
          <label>ACL filter first <input type="checkbox" id="nf2-acl" checked></label>
          <button class="btn btn-sm" id="nf2-new">🎲 New events</button>
        </div>
        ${c.stats([{ label: 'raw events', value: '–', id: 'nf2-s-raw' }, { label: 'feed items', value: '–', id: 'nf2-s-items' }, { label: 'compression', value: '–', id: 'nf2-s-cmp' }, { label: 'items that leak counts', value: '0', id: 'nf2-s-leak' }])}
        <div class="nf-feed" id="nf2-feed"></div>`)}

      <h2>Notification pipeline with digest</h2>
      ${c.diagram(`  Kafka file-changes ─▶ fan-out (recipients = ACL ∩ subscriptions) ─▶ notifier
                                                                    │ 1 dedupe (Redis NX)
                                                                    │ 2 importance: share/@mention/reply = IMMEDIATE, rest = LOW
                                                                    │ 3 coalesce per (user,file) 60 s
                                                                    │ 4 caps + quiet hours (demote ⇒ digest)
                                          ┌─────────────────────────┴───────────────┐
                                     push (FCM/APNs/WebSocket)                  digest store ─▶ hourly/daily builder ─▶ email / in-app
                                          └──── delivery log (outbox, status, provider id) ───┘`)}
      ${c.table(['Event', 'Importance', 'Channel', 'Latency'], [
        ['Someone shared a file with me', 'immediate', 'push + in-app + email', '< 10 s'],
        ['@mention / comment reply', 'immediate', 'push + in-app', '< 10 s'],
        ['Comment on a file I own', 'normal', 'in-app; push if cap allows', 'minutes'],
        ['Edits / uploads in shared folders', 'low', 'activity feed + digest', 'hourly/daily'],
        ['Storage 90 % full, suspicious sign-in', 'critical', 'push + email, ignores quiet hours', 'immediate'],
      ])}

      <h2>Lab 3 — Digest &amp; notification-fatigue lab</h2>
      ${c.lab('One user, one day, raw events → pushes',
        'Generate a day of events for a collaborator on many shared items (15 % are at-least-once duplicates, 25 % arrive at night). Switch features on one by one: dedupe → coalesce → cap → quiet hours → digest, and watch the pushes line collapse.',
        `<div class="nf-kg">
          ${slider('nf3-n', 'Events/day', 20, 600, 220, 10)}
          <label>Dedupe <input type="checkbox" id="nf3-dd"></label>
          <label>Coalesce 60 s <input type="checkbox" id="nf3-co"></label>
          <label>Hourly push cap <select id="nf3-cap"><option value="0">none</option><option value="3">3</option><option value="6">6</option><option value="10">10</option></select></label>
          <label>Quiet hours 23–07 <input type="checkbox" id="nf3-q"></label>
          <label>Digest <select id="nf3-dg"><option value="0">off (push everything)</option><option value="15">every 15 min</option><option value="60">hourly</option><option value="240">every 4 h</option></select></label>
          <button class="btn btn-sm" id="nf3-new">🎲 New day</button>
        </div>
        ${c.stats([{ label: 'raw events', value: '–', id: 'nf3-s-raw' }, { label: 'pushes', value: '–', id: 'nf3-s-push' }, { label: 'digest msgs', value: '–', id: 'nf3-s-dg' }, { label: 'duplicates dropped', value: '–', id: 'nf3-s-sup' }, { label: 'merged / demoted / held', value: '–', id: 'nf3-s-md' }, { label: 'max pushes in an hour', value: '–', id: 'nf3-s-max' }])}
        <div class="nf-two"><div><canvas class="nf-cv" id="nf3-c"></canvas><div class="small muted">by hour of day: raw events (blue) vs pushes (red)</div></div><div><div class="nf-phone" id="nf3-phone"></div><div class="small muted">first notifications the phone would show</div></div></div>`)}
      ${c.scenario({
        title: '10 000 pushes after one bulk upload', severity: 'medium',
        context: 'Dana drags 10 000 photos into a shared album with 200 collaborators.',
        symptoms: ['200 phones buzz for minutes', 'FCM returns 429 / throttling', 'Users disable notifications for the app'],
        rootCause: 'One notification per file per recipient: 2 M pushes with no coalescing or caps.',
        impact: 'The notification channel — the scarcest resource — is burnt; opt-outs are permanent.',
        solutions: [
          { name: 'Batch by (actor, folder, kind) window', how: 'Hold 60 s, then send “Dana added 10 000 photos to Trip”.', pros: ['1 push per recipient'], cons: ['≤ 60 s delay'], when: 'Always for upload/edit kinds.' },
          { name: 'Per-user hourly cap with digest overflow', how: 'Over cap ⇒ digest.', pros: ['Hard bound on interrupts'], cons: ['Important item might hide in digest — keep @mention exempt up to a higher cap'], when: 'Always.' },
          { name: 'Importance routing', how: 'Only share/mention/reply interrupt; edits go to feed.', pros: ['Right signal'], cons: ['Needs a taxonomy'], when: 'Design time.' },
        ], takeaway: 'Notifications are rate-limited by human attention, not by your fleet.',
      })}
      ${c.scenario({
        title: 'Feed reveals a private file name', severity: 'critical',
        context: 'The “Team activity” card says “Carol edited layoffs-plan.doc in /Private”.',
        symptoms: ['A user without access sees the file name in their feed', 'Aggregated count “5 files” exceeds the user’s visible files'],
        rootCause: 'The feed row was stored per recipient at write time (fan-out on write) when the user had access, or aggregation ran before ACL filtering.',
        impact: 'Metadata disclosure.',
        solutions: [
          { name: 'Filter at read, aggregate after', how: 'Check each row (batched) against the authz service; then group.', pros: ['Always current'], cons: ['Extra Check RPCs (cache per folder)'], when: 'Always.' },
          { name: 'Revocation sweeps', how: 'On ACL removal, enqueue deletion of materialized rows for the user.', pros: ['Smaller read cost'], cons: ['Eventually consistent — keep the read-time check anyway'], when: 'With fan-out-on-write inboxes.' },
        ], takeaway: 'Anything derived and cached needs a read-time authorization check.',
      })}
      ${c.scenario({
        title: 'Duplicate and ghost notifications', severity: 'low',
        context: 'Kafka consumer rebalances; the notifier processes a batch twice. A deleted file still produces “X shared…”.',
        symptoms: ['Two identical pushes 2 s apart', 'Tapping a push says “file not found”'],
        rootCause: 'At-least-once processing with no idempotency key; notification rendered from the event, not from current state.',
        impact: 'Trust erosion.',
        solutions: [
          { name: 'Idempotency key + delivery log', how: 'Unique (user, event_id, channel) before sending; outbox row records provider id.', pros: ['Exactly-once-looking'], cons: ['One more write'], when: 'Always.' },
          { name: 'Re-validate at send time', how: 'Check the file still exists and the user can still access it right before sending.', pros: ['No ghosts'], cons: ['Extra lookup'], when: 'After any delay (batching, digest).' },
        ], takeaway: 'Dedupe on the way in, validate on the way out.',
      })}

      <h2>Interview deep dive</h2>
      ${c.dialogue([
        { who: 'i', text: 'A shared drive has 50 000 members. Someone edits a doc. How do the other devices find out?' },
        { who: 'bad', text: 'We insert a notification row for each member and push to each.' },
        { who: 'note', text: '50 000 writes per edit: at 2 edits/s that is 8.6 B rows a day, and a bulk upload melts the queue.' },
        { who: 'good', text: 'Separate the data path from the signal. The edit is one row in the change log. Online devices get a tiny wake-up {folder, cursor} through the gateway they are connected to, coalesced per folder in a window, and they pull GET /changes?cursor. Offline ones learn on connect. Push cost is O(online) bytes, write cost is O(1).' },
        { who: 'i', text: 'Now 50 000 devices all pull the same folder log at once. Hot partition?' },
        { who: 'good', text: 'Yes — one key. Serve the log tail from a cache (Redis/edge) — 98 % hit — plus jittered wake-ups so pulls spread over a couple of seconds; for known-huge folders salt the partition. The lab’s “tail cache” cuts hot-partition load 50×.' },
        { who: 'i', text: 'How do you avoid spamming users?' },
        { who: 'good', text: 'Importance taxonomy; dedupe via NX keys; coalescing windows; per-user caps with demotion into digest; quiet hours; and I validate permissions again at send time. I measure opt-out rate and pushes per user per day as product guardrails.' },
        { who: 'i', text: 'Fan-out on write for the activity feed instead?' },
        { who: 'good', text: 'For small folders it can be fine (cheap reads). I’d pick by audience size with a threshold — the hybrid — and still ACL-check at read. Feed is stored once per object so ACL changes do not need a rewrite.' },
      ], 'Mock interview: fan-out & notifications')}
      ${c.details('Follow-up: guarantees — can a user miss a change?', 'Notification is a hint. Correctness comes from the cursor: every client periodically (and on reconnect/app-open) calls <code>GET /changes?cursor</code>; a lost wake-up costs only latency. So push can be best-effort, lossy and coalesced. This is why S4’s sync fleet scales to 50 M sockets with a simple at-most-once design.')}
      ${c.details('Follow-up: capacity of the sync fleet', '50 M concurrent sockets at 50 K per gateway = 1 000 gateways (each ~ 4 GB RAM for sockets + buffers). Heartbeats every 60 s ⇒ 830 K msgs/s just for keepalives; use long intervals on mobile. A wake-up fan-out of one 50 K folder = 50 K frames ≈ 5 MB at 100 B — trivial per event, dominant only for bursts ⇒ coalesce.')}
      ${c.details('Follow-up: email digest at 1 B users', 'Daily digest for ~100 M active users: bucket by user hash into 24 hourly cohorts (by timezone). Batch job reads digest store partitions, renders templates, sends via SES-like service at ≤ 5 K emails/s/IP pool. Skip users whose digest is empty; unsubscribe link must update prefs within a minute.')}
      ${c.details('Follow-up: where would you put the push token store?', 'Key-value: <code>tokens(user_id, device_id) → (platform, token, last_seen, app_version, locale)</code> partitioned by <code>user_id</code>. Small (1 B × 3 devices × 200 B = 600 GB). Cached in the notifier; pruned on 410/UNREGISTERED.')}

      ${c.quiz([
        { q: 'Edits/s = 2, members = 50 000. Fan-out on write rows/day?', options: ['172 800', '8.6 billion', '100 000', '50 000'], answer: 1, explain: '2 × 50 000 × 86 400.' },
        { q: 'What should a sync wake-up contain?', options: ['The file content', 'A cursor/folder id only', 'The ACL', 'The thumbnail'], answer: 1, explain: 'Signal only; the client pulls by cursor.' },
        { q: 'Why aggregate the feed after ACL filtering?', options: ['Faster', 'Counts/names would leak private items', 'Smaller index', 'Kafka ordering'], answer: 1, explain: '“5 files” discloses hidden files.' },
        { q: 'Best collapse mechanism for 20 wake-ups for the same folder to an offline phone?', options: ['Retry', 'collapse_key / apns-collapse-id', 'Bigger TTL', 'Email'], answer: 1, explain: 'The platform keeps only the latest.' },
        { q: 'Hot key (one huge folder) mitigation?', options: ['Cache the log tail + jitter', 'More replicas of Zookeeper', 'Fan-out on write', 'Bigger payload'], answer: 0, explain: 'Spreads and absorbs the pull storm.' },
        { q: 'Notification over the hourly cap should…', options: ['Be dropped', 'Be demoted to the digest', 'Be retried forever', 'Block the queue'], answer: 1, explain: 'Demote, never lose.' },
        { q: 'Which lag matters for alerting?', options: ['Messages behind', 'Age of the oldest unprocessed message', 'Broker CPU', 'Topic size'], answer: 1, explain: 'Time lag maps to the user-visible SLO.' },
      ])}
      ${c.takeaways([
        'Three products: wake-up (lossy, tiny), activity feed (complete, ACL-checked), notification (scarce, rate-limited).',
        'Fan-out cost = events × audience. Large audiences ⇒ fan-out on read (+ a ping) or hybrid on active users.',
        'Cache the hot log tail; jitter and coalesce the wake-ups; salt known-huge keys.',
        'Dedupe on the way in (NX keys), coalesce in a window, cap per user, digest the rest, validate at send time.',
        'Filter by permission first, aggregate afterwards — at read time.',
        'Previous: <a href="#/search-previews">search &amp; previews</a>. Next: <a href="#/multi-region-durability">multi-region durability</a>.',
      ])}`;

      const $ = (s) => root.querySelector(s);
      const setStat = (id, v) => { const e = $('#' + id + ' .stat-value'); if (e) e.textContent = v; };
      const val = (id) => +$('#' + id).value;

      /* ---------------- Lab 1 ---------------- */
      let R = null, head = 180, playing = false;
      const labels1 = { write: 'fan-out on write', read: 'fan-out on read', hybrid: 'hybrid (active only)' };
      const p1 = (mode) => ({ members: val('nf1-mem'), eventsPerSec: val('nf1-ev'), online: val('nf1-on') / 100, batchWindow: val('nf1-bw'), writeCap: val('nf1-wc'), pushCap: val('nf1-pc'), tailCache: $('#nf1-cache').checked, burst: $('#nf1-burst').checked, mode });
      const fmtLag = (s) => (s < 1 ? '< 1 s' : s < 120 ? Math.round(s) + ' s' : s < 7200 ? (s / 60).toFixed(1) + ' min' : (s / 3600).toFixed(1) + ' h');
      function draw1() {
        const sl = R.series.slice(0, head), cur = sl[sl.length - 1];
        setStat('nf1-s-w', sim.fmt(Math.round(cur.writes))); setStat('nf1-s-lag', fmtLag(cur.total));
        setStat('nf1-s-peak', fmtLag(Math.max(...sl.map((x) => x.total)))); setStat('nf1-s-push', sim.fmt(Math.round(sl.reduce((a, x) => a + x.sent, 0)))); setStat('nf1-s-hot', sim.fmt(Math.round(cur.hotLoad)));
        $('#nf1-s-lag').className = 'stat ' + (cur.total > 15 ? 'stat-bad' : cur.total > 3 ? 'stat-warn' : 'stat-good');
        const pad = (f) => { const a = sl.map(f); while (a.length < R.series.length) a.push(null); return a; };
        sim.lineChart($('#nf1-c1'), { series: [{ name: 'total lag', color: '#ef4444', data: pad((x) => Math.min(x.total, 3600)) }, { name: 'fan-out backlog', color: '#f59e0b', data: pad((x) => Math.min(x.fanLag, 3600)) }, { name: 'push queue', color: '#3b82f6', data: pad((x) => Math.min(x.pushLag, 3600)) }], yLabel: 's', xLabel: 'seconds' });
        sim.lineChart($('#nf1-c2'), { series: [{ name: 'writes/s ÷1000', color: '#f59e0b', data: pad((x) => x.writes / 1000) }, { name: 'pushes/s ÷1000', color: '#3b82f6', data: pad((x) => x.sent / 1000) }, { name: 'hot reads ÷1000', color: '#8b5cf6', data: pad((x) => x.hotLoad / 1000) }], yLabel: 'K/s', xLabel: 'seconds' });
      }
      function table1() {
        const sel = $('#nf1-mode').value;
        const rows = ['write', 'read', 'hybrid'].map((m) => { const r = runFanout(p1(m)); return `<tr class="${m === sel ? 'sel' : ''}"><td><b>${labels1[m]}</b></td><td class="${r.peakLag > 30 ? 'bad' : 'good'}">${fmtLag(r.peakLag)}</td><td>${sim.fmt(Math.round(r.peakWrites))}/s</td><td>${sim.fmt(Math.round(r.rowsPerDay))}</td><td class="${r.peakHot > p1(m).readCap ? 'bad' : ''}">${sim.fmt(Math.round(r.peakHot))}/s</td><td>${sim.fmt(Math.round(r.totalPushes))}</td></tr>`; }).join('');
        $('#nf1-cmp').innerHTML = `<table class="nf-t"><tr><th>Mode (current params)</th><th>Peak delivery lag</th><th>Peak inbox writes</th><th>Steady rows/day</th><th>Peak hot-partition reads</th><th>Pushes in 180 s</th></tr>${rows}</table>`;
      }
      function recompute1() { R = runFanout(p1($('#nf1-mode').value)); head = R.series.length; draw1(); table1(); }
      const fmts = { 'nf1-mem': (v) => sim.fmt(v), 'nf1-on': (v) => v + '%', 'nf1-wc': (v) => sim.fmt(v), 'nf1-pc': (v) => sim.fmt(v), 'nf1-bw': (v) => v + 's' };
      ['nf1-mem', 'nf1-ev', 'nf1-on', 'nf1-bw', 'nf1-wc', 'nf1-pc', 'nf1-mode', 'nf1-cache', 'nf1-burst'].forEach((id) => $('#' + id).addEventListener('input', () => { if ($('#' + id + '-v')) $('#' + id + '-v').textContent = (fmts[id] || ((v) => v))(val(id)); playing = false; recompute1(); }));
      $('#nf1-play').onclick = () => { head = 1; playing = true; };
      $('#nf1-end').onclick = () => { playing = false; head = R.series.length; draw1(); };
      ctx.interval(() => { if (!playing) return; head = Math.min(R.series.length, head + 3); draw1(); if (head >= R.series.length) playing = false; }, 80);
      recompute1();

      /* ---------------- Lab 2 ---------------- */
      let evs = genActivity(5, 70), seed2 = 5;
      function run2() {
        const w = val('nf2-win') * 60; $('#nf2-win-v').textContent = val('nf2-win') + ' min';
        const r = buildFeed(evs, $('#nf2-user').value, w, $('#nf2-acl').checked);
        setStat('nf2-s-raw', r.visibleRaw + ' visible / ' + r.raw); setStat('nf2-s-items', r.items.length); setStat('nf2-s-cmp', r.items.length ? (r.visibleRaw / r.items.length).toFixed(1) + '×' : '–');
        setStat('nf2-s-leak', r.leaks); $('#nf2-s-leak').className = 'stat ' + (r.leaks ? 'stat-bad' : 'stat-good');
        $('#nf2-feed').innerHTML = r.items.slice(0, 40).map((g) => { const files = [...g.files]; const leak = g.count > g.visibleCount && !$('#nf2-acl').checked; return `<div class="nf-item ${leak ? 'leak' : ''}"><span><b>${g.actor}</b> ${g.kind} ${g.count > 1 ? '<b>' + (g.files.size > 1 ? g.files.size + ' files' : files[0]) + '</b> (' + g.count + ' events)' : '<b>' + files[0] + '</b>'} <small>in ${[...g.folders].join(', ')}</small>${leak ? ' <span class="pill pill-miss">LEAK: user can see only ' + g.visibleCount + '</span>' : ''}</span><small>${hhmm(g.last)}</small></div>`; }).join('') || '<div class="nf-item muted">nothing visible</div>';
      }
      ['nf2-user', 'nf2-win', 'nf2-acl'].forEach((id) => $('#' + id).addEventListener('input', run2));
      $('#nf2-new').onclick = () => { evs = genActivity(++seed2 * 13, 70); run2(); };
      run2();

      /* ---------------- Lab 3 ---------------- */
      let day = genDay(21, 220), seed3 = 21;
      function run3() {
        $('#nf3-n-v').textContent = val('nf3-n');
        const r = runNotif(day, { dedupe: $('#nf3-dd').checked, coalesceSec: $('#nf3-co').checked ? 60 : 0, hourCap: val('nf3-cap'), quiet: $('#nf3-q').checked, digestMin: val('nf3-dg') });
        setStat('nf3-s-raw', r.raw); setStat('nf3-s-push', r.pushes.length); setStat('nf3-s-dg', r.digests.length); setStat('nf3-s-sup', r.suppressed); setStat('nf3-s-md', r.merged + ' / ' + r.demoted + ' / ' + r.held); setStat('nf3-s-max', r.maxPerHour);
        $('#nf3-s-push').className = 'stat ' + (r.pushes.length > 60 ? 'stat-bad' : r.pushes.length > 15 ? 'stat-warn' : 'stat-good');
        sim.lineChart($('#nf3-c'), { series: [{ name: 'raw events', color: '#3b82f6', data: r.rawByHour }, { name: 'pushes', color: '#ef4444', data: r.pushByHour }], yLabel: 'per hour', xLabel: 'hour of day (0–23)' });
        const first = r.pushes.slice(0, 5).map((p) => `<div><b>${hhmm(p.ts)}</b> ${c.esc(p.kind)}${p.count > 1 ? ' ×' + p.count : ''} on ${p.file}</div>`).join('');
        const dg = r.digests[0] ? `<div style="background:#14532d">📬 digest ${hhmm(r.digests[0].ts)}: ${r.digests[0].count} updates</div>` : '';
        $('#nf3-phone').innerHTML = (first || '<div class="muted">no pushes</div>') + dg + (r.pushes.length > 5 ? '<div class="muted">… +' + (r.pushes.length - 5) + ' more</div>' : '');
      }
      ['nf3-dd', 'nf3-co', 'nf3-cap', 'nf3-q', 'nf3-dg'].forEach((id) => $('#' + id).addEventListener('input', run3));
      $('#nf3-n').addEventListener('input', () => { day = genDay(seed3, val('nf3-n')); run3(); });
      $('#nf3-new').onclick = () => { day = genDay(++seed3 * 7, val('nf3-n')); run3(); };
      run3();
    },
  });
})();
