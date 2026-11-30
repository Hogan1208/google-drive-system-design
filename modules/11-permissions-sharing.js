/* Module 11 — Permissions & sharing: ACL model, Zanzibar tuples/check, groups, link sharing, revocation */
(function () {
  const { c, sim } = CA;
  const M = '.m-permissions-sharing';

  /* ================================================================== */
  /* Pure algorithms (unit-tested in e2e/perm-tests.js)                  */
  /* ================================================================== */
  const SAME_LADDER = (rel, up) => ({
    owner: [{ t: 'this' }],
    editor: [{ t: 'this' }, { t: 'cu', rel: 'owner' }, { t: 'ttu', via: 'parent', rel: 'editor' }],
    commenter: [{ t: 'this' }, { t: 'cu', rel: 'editor' }, { t: 'ttu', via: 'parent', rel: 'commenter' }],
    viewer: [{ t: 'this' }, { t: 'cu', rel: 'commenter' }, { t: 'ttu', via: 'parent', rel: 'viewer' }],
    parent: [{ t: 'this' }],
  });
  const SCHEMA = { file: SAME_LADDER(), folder: SAME_LADDER(), group: { member: [{ t: 'this' }] } };

  function parseTuple(s) {
    const m = /^(\w+):([\w.-]+)#(\w+)@(.+)$/.exec(String(s).trim());
    if (!m) return null;
    const sm = /^(\w+):([\w.*-]+)(?:#(\w+))?$/.exec(m[4]);
    if (!sm) return null;
    return { ot: m[1], oid: m[2], rel: m[3], st: sm[1], sid: sm[2], srel: sm[3] || null };
  }
  const tupleStr = (t) => `${t.ot}:${t.oid}#${t.rel}@${t.st}:${t.sid}${t.srel ? '#' + t.srel : ''}`;

  class TupleStore {
    constructor(list) { this.by = new Map(); this.set = new Set(); this.version = 0; (list || []).forEach((s) => this.write(s, true)); this.version = 0; }
    write(s, quiet) {
      const t = typeof s === 'string' ? parseTuple(s) : s;
      if (!t) return false;
      const str = tupleStr(t);
      if (this.set.has(str)) return false;
      this.set.add(str);
      const k = `${t.ot}:${t.oid}#${t.rel}`;
      if (!this.by.has(k)) this.by.set(k, []);
      this.by.get(k).push(t);
      if (!quiet) this.version++;
      return true;
    }
    remove(s) {
      const t = typeof s === 'string' ? parseTuple(s) : s;
      const str = tupleStr(t);
      if (!this.set.delete(str)) return false;
      const k = `${t.ot}:${t.oid}#${t.rel}`;
      this.by.set(k, (this.by.get(k) || []).filter((x) => tupleStr(x) !== str));
      this.version++;
      return true;
    }
    read(ot, oid, rel) { return this.by.get(`${ot}:${oid}#${rel}`) || []; }
    all() { return [...this.set]; }
  }

  /* check(user, rel, object): evaluates the userset rewrite rules with cycle protection.
     opts.cache: Map for whole-check results; opts.minVersion = zookie (entries older than it are ignored). */
  function check(store, ot, oid, rel, user, opts) {
    const o = opts || {};
    const st = { reads: 0, visits: 0, scanned: 0, cached: false, stale: false, trace: [] };
    const top = `${ot}:${oid}#${rel}@user:${user}`;
    if (o.cache) {
      const e = o.cache.get(top);
      if (e && e.v >= (o.minVersion || 0)) {
        st.cached = true; st.allowed = e.res; st.cacheVersion = e.v;
        st.stale = e.v < store.version;
        st.trace.push({ k: 'cache', obj: `${ot}:${oid}`, rel, text: `cache hit (snapshot v${e.v}, store at v${store.version})`, ok: e.res });
        return st;
      }
    }
    const visiting = new Set();
    function rec(ot, oid, rel, depth) {
      const key = `${ot}:${oid}#${rel}`;
      st.visits++;
      st.trace.push({ k: 'visit', obj: `${ot}:${oid}`, rel, depth, text: `check ${key}` });
      if (depth > (o.maxDepth || 25)) return false;
      if (visiting.has(key)) { st.trace.push({ k: 'cycle', obj: `${ot}:${oid}`, rel, text: `cycle at ${key} → skip` }); return false; }
      const rules = (SCHEMA[ot] || {})[rel];
      if (!rules) return false;
      visiting.add(key);
      let res = false;
      for (const r of rules) {
        if (r.t === 'this') {
          const ts = store.read(ot, oid, rel);
          st.reads++; st.scanned += ts.length;
          st.trace.push({ k: 'read', obj: `${ot}:${oid}`, rel, text: `read tuples ${key}@* → ${ts.length} row(s)` });
          for (const t of ts) {
            if (t.st === 'user' && (t.sid === user || t.sid === '*')) { st.trace.push({ k: 'match', tuple: tupleStr(t), obj: `${ot}:${oid}`, text: `match ${tupleStr(t)}` }); res = true; break; }
            if (t.srel && t.st !== 'user') {
              st.trace.push({ k: 'follow', tuple: tupleStr(t), obj: `${t.st}:${t.sid}`, text: `userset ${t.st}:${t.sid}#${t.srel}` });
              if (rec(t.st, t.sid, t.srel, depth + 1)) { res = true; break; }
            }
          }
        } else if (r.t === 'cu') {
          st.trace.push({ k: 'rewrite', obj: `${ot}:${oid}`, rel, text: `${rel} ⊇ ${r.rel} (computed userset)` });
          res = rec(ot, oid, r.rel, depth + 1);
        } else if (r.t === 'ttu') {
          const ps = store.read(ot, oid, r.via);
          st.reads++; st.scanned += ps.length;
          st.trace.push({ k: 'read', obj: `${ot}:${oid}`, rel: r.via, text: `read parent of ${ot}:${oid} → ${ps.map((p) => p.st + ':' + p.sid).join(', ') || 'none'}` });
          for (const p of ps) {
            st.trace.push({ k: 'follow', tuple: tupleStr(p), obj: `${p.st}:${p.sid}`, text: `inherit ${r.rel} from ${p.st}:${p.sid}` });
            if (rec(p.st, p.sid, r.rel, depth + 1)) { res = true; break; }
          }
        }
        if (res) break;
      }
      visiting.delete(key);
      return res;
    }
    st.allowed = rec(ot, oid, rel, 0);
    if (o.cache) o.cache.set(top, { res: st.allowed, v: store.version });
    return st;
  }

  /* Recursive group expansion (what a Leopard-style flattened index avoids). */
  function expandGroup(store, gid, seen) {
    const s = seen || { users: new Set(), reads: 0, scanned: 0, groups: new Set() };
    if (s.groups.has(gid)) return s;
    s.groups.add(gid);
    const ts = store.read('group', gid, 'member');
    s.reads++; s.scanned += ts.length;
    for (const t of ts) { if (t.st === 'user') s.users.add(t.sid); else expandGroup(store, t.sid, s); }
    return s;
  }
  /* build a nested group tree: N users, `depth` levels of groups, near-uniform fanout. */
  function buildGroupTree(n, depth) {
    const store = new TupleStore();
    const f = depth <= 1 ? 1 : Math.max(2, Math.ceil(Math.pow(n, 1 / depth)));
    const leaves = depth <= 1 ? 1 : Math.min(n, Math.pow(f, depth - 1));
    let id = 0, groups = 0;
    function mk(level) {
      const gid = 'g' + id++;
      groups++;
      if (level === depth - 1) return gid;
      for (let i = 0; i < f; i++) store.write(`group:${gid}#member@group:${mk(level + 1)}#member`, true);
      return gid;
    }
    const root = mk(0);
    const leafIds = [];
    for (let i = 0; i < id; i++) if (store.read('group', 'g' + i, 'member').length === 0) leafIds.push('g' + i);
    for (let u = 0; u < n; u++) store.write(`group:${leafIds[u % leafIds.length]}#member@user:u${u}`, true);
    store.version = 0;
    return { store, root, groups, leaves: leafIds.length, f };
  }
  /* worst case = a non-member (must exhaust the tree); flattened index = 1 lookup */
  function groupCheckCost(n, depth) {
    const g = buildGroupTree(n, depth);
    const st = check(g.store, 'folder', 'x', 'viewer', 'nobody');
    const s = { users: new Set(), reads: 0, scanned: 0, groups: new Set() };
    expandGroup(g.store, g.root, s);
    return { groups: g.groups, tuples: g.store.set.size, expandReads: s.reads, expandScanned: s.scanned, members: s.users.size, indexReads: 1, checkReads: st.reads };
  }

  /* "Shared with me" fan-out: sharing one folder to a group of N members. */
  function fanoutCost(p) {
    const WRITE_RATE = p.writeRate || 40000; // shared-index rows/s sustained (64 shards)
    const onWrite = { writes: p.members, writeSec: p.members / WRITE_RATE, readRpcs: 1, readNote: '1 range scan on shares_by_principal' };
    const onRead = { writes: 1, writeSec: 0.002, readRpcs: 1 + p.groupsPerUser * (1 + p.depth), readNote: `reverse-expand ${p.groupsPerUser} group(s) × depth ${p.depth} + 1 scan` };
    const small = p.members <= p.threshold;
    const hybrid = small ? { ...onWrite, mode: 'write' } : { ...onRead, mode: 'read' };
    return { write: onWrite, read: onRead, hybrid, hybridUsed: hybrid.mode };
  }

  /* Link sharing & domain policy decision */
  const VIEWERS = ['anon', 'external', 'partner', 'domain', 'listed'];
  const VIEWER_LABEL = { anon: 'Anonymous (not signed in)', external: 'Signed-in, other domain', partner: 'Allow-listed partner domain', domain: 'Same domain (employee)', listed: 'Explicitly shared (external email)' };
  function linkAccess(a) {
    const { link, role, org, viewer, legacyLink, hasKey } = a;
    const rank = { viewer: 1, commenter: 2, editor: 3 };
    if (viewer === 'listed') {
      if (org.external === 'block') return { ok: false, reason: 'Org policy blocks sharing with people outside the domain (checked again at access time).' };
      return { ok: true, role: a.explicitRole || 'viewer', reason: 'Explicit grant tuple (user:email#viewer). Independent of link settings.' };
    }
    if (link === 'restricted') return { ok: false, reason: 'Link is restricted: only principals with a tuple can open it.' };
    if (legacyLink && !hasKey && viewer !== 'domain') return { ok: false, reason: 'Pre-2021 link without resource key → blocked by the link-security update (key must be in the URL).' };
    if (link === 'domain') {
      if (viewer === 'domain') return { ok: true, role, reason: 'Domain link: the principal domain:acme.com#member matches (signed in as employee).' };
      return { ok: false, reason: 'Domain link: caller must be signed in and in the owning domain.' };
    }
    // link === 'anyone'
    if (viewer === 'domain') return { ok: true, role, reason: 'Anyone-with-link includes employees.' };
    if (viewer === 'partner') {
      if (org.external === 'block') return { ok: false, reason: 'External sharing blocked org-wide.' };
      return { ok: true, role, reason: 'Allow-listed partner domain is exempt from the public-link restriction.' };
    }
    if (org.external === 'block' || org.external === 'allowlist') return { ok: false, reason: org.external === 'block' ? 'Org policy: no access outside the domain.' : 'Org policy: only allow-listed domains may open links; the public cannot.' };
    if (viewer === 'external' && org.warn) return { ok: true, role, warn: true, reason: 'Allowed, but the UI shows an external-sharing warning (policy: warn).' };
    if (viewer === 'anon' && org.requireSignIn) return { ok: false, reason: 'Org policy requires sign-in even for public links.' };
    return { ok: true, role, reason: 'user:* tuple: any caller satisfies it' + (viewer === 'anon' ? ' (anonymous session, role capped by org policy).' : '.') };
  }

  /* Revocation timeline (seconds after revoke) */
  function revocation(p) {
    const REPL_LAG = 0.5; // s for tuple delete to become visible on all authz replicas
    const authzCache = p.cacheTtl;
    let denyFirst, denyAll, mode;
    if (p.mode === 'inherit') {
      // O(1): delete the single tuple; every descendant is denied on its next check
      denyFirst = REPL_LAG;
      denyAll = REPL_LAG + (p.zookie ? 0 : authzCache);
      mode = 'inherit';
    } else {
      const sec = p.descendants / p.copyRate;
      denyFirst = REPL_LAG + 0.05;
      denyAll = REPL_LAG + sec + (p.zookie ? 0 : authzCache);
      mode = 'copy';
    }
    const dlSec = (p.fileGB * 8000) / p.mbps;
    const urlLeft = Math.max(0, p.urlTtl - p.urlAge);
    let urlEnd, leakSec;
    if (p.edgeCheck) {
      const chunkSec = (4 * 8) / p.mbps; // one 4 MiB range at a time, each re-authorized
      urlEnd = Math.min(urlLeft, denyFirst + chunkSec);
      leakSec = Math.min(dlSec, urlEnd);
    } else {
      urlEnd = urlLeft;
      leakSec = Math.min(dlSec, urlLeft);
    }
    const leakedMB = (leakSec * p.mbps) / 8;
    return { mode, denyFirst, denyAll, dlSec, urlLeft, urlEnd, leakSec, leakedMB, exposure: Math.max(denyAll, leakSec) };
  }

  if (CA.__expose) CA.__expose('permissions-sharing', { parseTuple, tupleStr, TupleStore, check, expandGroup, buildGroupTree, groupCheckCost, fanoutCost, linkAccess, revocation, SCHEMA });

  /* ================================================================== */
  /* Styles                                                              */
  /* ================================================================== */
  const style = `<style>
    ${M} .ps-two { display: grid; grid-template-columns: minmax(280px, 0.8fr) 1.4fr; gap: 14px; align-items: start; }
    @media (max-width: 1000px) { ${M} .ps-two { grid-template-columns: 1fr; } }
    ${M} .ps-tuples { max-height: 250px; overflow-y: auto; border: 1px solid var(--border); border-radius: 8px; background: #050913; padding: 4px; font-family: var(--mono); font-size: 11.5px; }
    ${M} .ps-tuples div { display: flex; justify-content: space-between; gap: 6px; padding: 2px 6px; border-radius: 4px; }
    ${M} .ps-tuples div:hover { background: #111a30; }
    ${M} .ps-tuples button { background: none; border: 0; color: var(--bad); cursor: pointer; font-size: 13px; }
    ${M} .ps-tuples div.on { background: #14352a; }
    ${M} svg.ps-svg { width: 100%; height: auto; background: var(--bg2); border: 1px solid var(--border); border-radius: 10px; display: block; }
    ${M} .ps-node rect { fill: #162036; stroke: #334155; stroke-width: 1.5; transition: all .25s; }
    ${M} .ps-node text { fill: var(--text); font-size: 11px; font-family: var(--mono); text-anchor: middle; pointer-events: none; }
    ${M} .ps-node.cur rect { stroke: var(--warn); fill: #3b2a0a; }
    ${M} .ps-node.vis rect { stroke: var(--accent); fill: #10284a; }
    ${M} .ps-node.hit rect { stroke: var(--good); fill: #0f3a26; stroke-width: 2.5; }
    ${M} .ps-edge { stroke: #475569; stroke-width: 1.4; fill: none; transition: all .25s; }
    ${M} .ps-edge.parent { stroke-dasharray: 5 3; }
    ${M} .ps-edge.on { stroke: var(--warn); stroke-width: 3; }
    ${M} .ps-edge.won { stroke: var(--good); stroke-width: 3.5; }
    ${M} .ps-elabel { fill: #94a3b8; font-size: 9.5px; font-family: var(--mono); text-anchor: middle; }
    ${M} .ps-verdict { font-weight: 800; font-size: 15px; padding: 3px 10px; border-radius: 8px; display: inline-block; }
    ${M} .ps-verdict.ok { background: #14532d; color: #bbf7d0; } ${M} .ps-verdict.no { background: #7f1d1d; color: #fecaca; } ${M} .ps-verdict.st { background: #713f12; color: #fde68a; }
    ${M} table.ps-mx { border-collapse: collapse; width: 100%; font-size: 12.5px; }
    ${M} table.ps-mx th, ${M} table.ps-mx td { border: 1px solid var(--border); padding: 6px 8px; text-align: center; }
    ${M} table.ps-mx td.cell { cursor: pointer; font-weight: 700; }
    ${M} table.ps-mx td.cell.ok { background: #0f3a26; color: #bbf7d0; } ${M} table.ps-mx td.cell.no { background: #3a1212; color: #fca5a5; } ${M} table.ps-mx td.cell.warn { background: #3b2a0a; color: #fde68a; }
    ${M} table.ps-mx td.cell.sel { outline: 3px solid var(--accent); }
    ${M} canvas.ps-cv { width: 100%; height: 230px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; margin-top: 8px; }
    ${M} .ps-kv { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 8px 16px; }
    ${M} .ps-kv label { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; }
    ${M} .ps-kv input[type=range] { width: 120px; }
    ${M} .ps-note { font-size: 12.5px; color: var(--muted); margin-top: 6px; }
    ${M} .ps-cmp { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 8px 0; }
    @media (max-width: 800px) { ${M} .ps-cmp { grid-template-columns: 1fr; } }
    ${M} .ps-cmp > div { background: var(--bg2); border: 2px solid var(--border); border-radius: 10px; padding: 8px 10px; font-size: 12.5px; }
    ${M} .ps-cmp > div.best { border-color: var(--good); }
    ${M} .ps-cmp h5 { margin: 0 0 4px; font-size: 13px; }
  </style>`;

  /* ================================================================== */
  /* Content                                                             */
  /* ================================================================== */
  CA.register({
    id: 'permissions-sharing',
    section: 'platform',
    order: 110,
    title: 'Permissions & Sharing',
    level: 'Expert',
    minutes: 45,
    labs: 4,
    tags: ['acl', 'zanzibar', 'sharing', 'groups', 'revocation', 'link-sharing'],
    summary: 'Folder inheritance, Zanzibar relation tuples, group expansion, link sharing and the hard part: revoking access everywhere, fast.',
    render(root, ctx) {
      const stats0 = c.stats([
        { label: 'check() calls/s at S4', value: '~4.5 M', tone: 'warn' },
        { label: 'p99 check budget', value: '< 10 ms' },
        { label: 'items per shared drive', value: '5 M' },
        { label: 'revocation target', value: '< 1 s (metadata)', tone: 'good' },
      ]);
      root.innerHTML = `${style}
      <h2>Why permissions are the second-hardest data problem</h2>
      <p>Every metadata op ends in <code>"may user U do R on item F?"</code>. At S4 that is <b>1.5 M metadata ops/s × ~3 checks each</b> (the item, listings filter each child, previews, search results). Authorization is therefore on the critical path of <i>everything</i>, and it must be right: a false <b>allow</b> is a data breach, a false <b>deny</b> is an outage for one customer.</p>
      ${stats0}
      ${c.callout('key', 'Three forces that fight each other', `<b>Inheritance</b> (share a folder → 5 M descendants inherit) vs <b>speed</b> (checks in ms, cached) vs <b>revocation</b> (removal must be visible <i>now</i>, even to caches, signed URLs and downloads already running).`)}

      <h2>The ACL model: principals, roles, inheritance</h2>
      <div class="grid-2">
        <div>
          ${c.table(['Principal', 'Examples', 'Resolves to'], [
            ['user', '<code>user:42</code>', 'one account'],
            ['group', '<code>group:eng#member</code>', 'users + nested groups (cycles possible)'],
            ['domain', '<code>domain:acme.com#member</code>', 'every account of an org'],
            ['link', '<code>user:*</code> + key', 'anyone holding the URL'],
          ])}
          ${c.table(['Role', 'Can'], [
            ['viewer', 'read bytes + metadata, download (unless restricted)'],
            ['commenter', 'viewer + comment'],
            ['editor (writer)', 'upload versions, rename, move within, share (if allowed)'],
            ['owner / organizer', 'delete forever, transfer, change policy; shared drive: <b>organizer</b>'],
          ])}
        </div>
        <div>
          ${c.diagram(`folder:root   owner  alice
  └─ folder:proj   editor group:eng#member   ← one tuple
       ├─ file:spec   viewer dave (direct)
       └─ file:plan   (nothing own)

check(bob, viewer, file:plan)?
 plan ─parent→ proj ─editor⊇viewer→ group:eng
   └→ member? bob ∈ eng ✔  → ALLOW (inherited)`, 'Effective access = union of direct + inherited. Most permissive wins; deny rules are rare in Drive.')}
        </div>
      </div>
      <p><b>Inheritance has two implementations.</b> At S1–S2 (Postgres <code>file_acl</code>) you either <b>copy</b> ACLs onto descendants (fast reads, O(N) writes, O(N) revocation) or <b>walk</b> the parent chain on read. At S3+ the walk is done by the authz service over tuples:</p>
      ${c.table(['', 'Copy to descendants', 'Walk parents at check (Zanzibar)'], [
        ['Share a 5 M-item folder', 'async job writes 5 M rows (minutes)', '<b>1 tuple</b>'],
        ['Revoke', 'delete 5 M rows; window of partial revocation', '<b>delete 1 tuple</b>'],
        ['Move a folder to a new parent', 'rewrite ACLs of subtree', 'change 1 <code>parent</code> tuple'],
        ['Check cost', '1 lookup', 'depth × reads (cached/flattened)'],
        ['Listing a folder of 10 K', '1 range scan', 'batch check, parent shared → ~1 walk'],
      ])}

      <h2>Zanzibar: relation tuples and the check algorithm</h2>
      <p>Google's Zanzibar stores everything as <b>tuples</b> <code>object#relation@subject</code> and a small <b>schema</b> of <i>userset rewrites</i>. Drive-like schema (per DESIGN.md, tuples on Spanner at S5):</p>
      ${c.code(`definition file / folder {
  relation parent: folder
  relation owner:     user
  relation editor:    user | group#member | domain#member
  relation commenter: user | group#member | user:*
  relation viewer:    user | group#member | domain#member | user:*
  // rewrites: higher roles imply lower ones, and everything is inherited from the parent
  permission edit    = owner + editor + parent->edit
  permission comment = edit + commenter + parent->comment
  permission view    = comment + viewer + parent->view
}
definition group { relation member: user | group#member }`, { lang: 'text', title: 'schema (simplified Zanzibar config)' })}
      ${c.lab('Lab 1 — Zanzibar playground: tuples, check, animated traversal, cache',
        'Add / remove tuples, pick a user + object + relation and run check. “Animate” walks the rewrite rules one step at a time (amber = current, blue = visited, green = the path that granted access). Toggle the cache and then revoke Bob’s membership to see the stale-allow “new enemy” problem.',
        `<div class="ps-two">
          <div>
            <div class="small muted" style="margin-bottom:4px">Relation tuples <span class="mono">(object#relation@subject)</span></div>
            <div class="ps-tuples" id="ps-tuples"></div>
            <div class="row" style="margin-top:6px;gap:6px"><input type="text" id="ps-new" placeholder="file:plan#viewer@user:eve" style="flex:1;min-width:150px"><button class="btn btn-sm btn-primary" id="ps-add">+ add</button></div>
            <div class="ps-note" id="ps-addmsg">Examples: <span class="mono">folder:proj#viewer@user:*</span> (public link), <span class="mono">file:plan#parent@folder:root</span> (move).</div>
          </div>
          <div>
            <div class="controls" style="margin-top:0">
              <label>user <select id="ps-user"><option>alice</option><option selected>bob</option><option>carol</option><option>dave</option><option>eve</option></select></label>
              <label>relation <select id="ps-rel"><option>viewer</option><option>commenter</option><option>editor</option><option>owner</option></select></label>
              <label>object <select id="ps-obj"></select></label>
              <label title="cache whole-check results"><input type="checkbox" id="ps-cache"> cache</label>
              <label>consistency <select id="ps-fresh"><option value="any">any snapshot (fast)</option><option value="zk">≥ last write (zookie)</option></select></label>
            </div>
            <div class="row" style="gap:6px"><button class="btn btn-primary" id="ps-run">▶ Animate check</button><button class="btn" id="ps-check">⚡ Instant check</button><button class="btn btn-ghost btn-sm" id="ps-reset">Reset tuples</button><span id="ps-verdict" style="margin-left:auto"></span></div>
          </div>
        </div>
        <svg class="ps-svg" id="ps-svg" viewBox="0 0 860 330"></svg>
        ${c.stats([{ label: 'tuple-set reads', value: '–', id: 'ps-s-reads' }, { label: 'nodes visited', value: '–', id: 'ps-s-vis' }, { label: 'result', value: '–', id: 'ps-s-res' }, { label: 'store version', value: '0', id: 'ps-s-ver' }])}
        <div id="ps-log" style="max-height:200px;overflow:auto"></div>`)}
      <p class="ps-note">Try this story: (1) bob viewer file:plan → ALLOW via proj→group:eng. (2) tick <b>cache</b>, run twice (second = 0 reads). (3) × delete <span class="mono">group:eng#member@user:bob</span>. (4) run again on “any snapshot” → still ALLOW (stale!) — switch to zookie → DENY.</p>
      ${c.details('Deep dive: how real Zanzibar makes this fast', `
        <ul>
          <li><b>Zookies</b> (opaque consistency tokens = Spanner timestamps). A write returns one; storing it with the file lets later checks say “evaluate at a snapshot <i>at least as fresh as</i> this”. That fixes the <b>new enemy problem</b>: Alice removes Bob, <i>then</i> puts a secret into the doc — a stale replica must never evaluate the new content against the old ACL.</li>
          <li><b>Hot-spot handling</b>: a popular group/folder becomes a hot key. Zanzibar dedups concurrent identical checks, caches with <b>lock tables</b> and does a distributed cache with consistent hashing so the same check always lands on the same server.</li>
          <li><b>Leopard index</b>: deep/wide group nesting is <i>flattened offline</i> into <code>member→groups</code> and <code>group→members</code> sets served from memory, updated by a watch stream. Lab 2 shows why.</li>
          <li><b>Reverse queries</b> (“what can Bob see?”) are much harder than check — they need an index, not a walk.</li>
        </ul>`)}
      ${c.code(`func (a *Authz) Check(ctx context.Context, obj Object, rel string, user string, zookie Zookie) (bool, error) {
    snap := a.pickSnapshot(zookie)                 // >= zookie, else newest replicated ts
    key := fmt.Sprintf("%s#%s@%s@%d", obj, rel, user, snap/quantum) // snapshot quantized -> cache sharing
    if v, ok := a.cache.Get(key); ok { return v, nil }
    v, err := a.flight.Do(key, func() (any, error) { // collapse identical in-flight checks
        return a.eval(ctx, obj, rel, user, snap)    // userset rewrite, fan-out in parallel, short-circuit on first ALLOW
    })
    if err == nil { a.cache.Set(key, v, ttl) }
    return v.(bool), err
}`, { lang: 'go', title: 'Check with snapshot-quantized cache + singleflight' })}

      <h2>Groups: expansion cost and the "Shared with me" fan-out</h2>
      <p>A folder shared with <code>group:all-employees</code> (100 K members, nested 4 deep) is a <b>one-tuple write</b> but an expensive <b>read</b> in two places: (a) <b>check</b> must test membership through nested groups; (b) each member's <b>“Shared with me”</b> list has to <i>include</i> the folder. Lab 2 builds a real nested group tree and measures it.</p>
      ${c.lab('Lab 2 — Group expansion cost & "Shared with me" fan-out',
        'Left: worst-case (non-member) check through nested groups, measured on a real tuple store, with and without a flattened membership index. Right: sharing one folder with the group — fan-out on write vs on read vs hybrid.',
        `<div class="ps-kv">
          <label>group members <input type="range" id="ps-gn" min="1" max="5" step="0.25" value="3"><b class="mono" id="ps-gnv">1,000</b></label>
          <label>nesting depth <input type="range" id="ps-gd" min="1" max="6" value="3"><b class="mono" id="ps-gdv">3</b></label>
          <label>groups per user <input type="range" id="ps-gg" min="1" max="60" value="12"><b class="mono" id="ps-ggv">12</b></label>
          <label>hybrid threshold <input type="range" id="ps-gt" min="1" max="5" step="0.25" value="3"><b class="mono" id="ps-gtv">1,000</b></label>
        </div>
        <div class="grid-2" style="margin-top:8px">
          <div><h4 style="margin:4px 0">Check through nested groups</h4><canvas class="ps-cv" id="ps-gcv" style="height:190px"></canvas><div id="ps-gtxt" class="ps-note"></div></div>
          <div><h4 style="margin:4px 0">Share folder → group: where do you pay?</h4><div class="ps-cmp" id="ps-fan"></div><div id="ps-fantxt" class="ps-note"></div></div>
        </div>`)}
      ${c.table(['Strategy', 'Write cost (share to N)', '“Shared with me” read', 'Revoke / membership change', 'Used for'], [
        ['Fan-out on write (materialize per member)', 'N rows to <code>shares_by_principal</code>', '1 range scan ✔', 'must find &amp; delete N rows; joiner needs backfill', 'small groups, direct user shares'],
        ['Fan-out on read (store 1 tuple)', '1 tuple ✔', 'reverse-expand user→groups→shares, many lookups', 'instant ✔', 'huge groups, domains'],
        ['Hybrid by size threshold', 'N if ≤ T else 1', 'scan + merge a few big-group lookups', 'mixed', '<b>what Drive-like systems do</b>'],
      ])}
      ${c.code(`-- S3 'Shared with me': sharded by principal_id (see database-at-every-stage)
CREATE TABLE shares_by_principal (
  principal_id BIGINT NOT NULL, shared_at TIMESTAMPTZ NOT NULL, file_id UUID NOT NULL, role TEXT NOT NULL, via TEXT,   -- 'direct' | 'group:eng'
  PRIMARY KEY (principal_id, shared_at DESC, file_id));
-- listing (keyset paginated), then filter through authz.BatchCheck so revoked rows never leak:
SELECT file_id, role FROM shares_by_principal WHERE principal_id = $1 AND (shared_at, file_id) < ($2, $3) ORDER BY shared_at DESC, file_id DESC LIMIT 50;`, { lang: 'sql', title: 'Index + always re-verify with check()' })}
      ${c.callout('tip', 'The index is a hint, the tuples are the truth', 'Materialized “Shared with me” rows may lag or hold revoked entries. <b>Every row is re-checked</b> against the authz service before being shown, so a stale index can hide items briefly but never reveal them.')}

      <h2>Link sharing and domain policy</h2>
      <p>“Anyone with the link” is the tuple <code>file:f#viewer@user:*</code> (plus a <b>resource key</b> in the URL since the 2021 link-security update, so guessable old IDs stop working). The org admin layers a <b>policy</b> on top: block external sharing, allow-list partner domains, force sign-in. Policy is evaluated at <b>access time</b>, not just grant time, so tightening it takes effect on existing links.</p>
      ${c.lab('Lab 3 — Link-sharing × domain-policy matrix',
        'Pick the link setting and the org policy; the grid shows what each kind of caller gets. Click a cell for the reason chain.',
        `<div class="controls">
          <label>link setting <select id="ps-link"><option value="restricted">Restricted</option><option value="domain">Anyone in acme.com</option><option value="anyone" selected>Anyone with the link</option></select></label>
          <label>link role <select id="ps-lrole"><option>viewer</option><option>commenter</option><option>editor</option></select></label>
          <label>org: external sharing <select id="ps-org"><option value="allow" selected>allowed</option><option value="allowlist">link only for allow-listed domains</option><option value="block">blocked</option></select></label>
          <label><input type="checkbox" id="ps-warn"> warn on external</label>
          <label><input type="checkbox" id="ps-signin"> require sign-in</label>
          <label><input type="checkbox" id="ps-legacy"> legacy link (no resource key)</label>
          <label><input type="checkbox" id="ps-key"> URL carries key</label>
        </div>
        <div id="ps-matrix"></div><div id="ps-why" class="callout callout-info" style="margin-top:8px"><div class="callout-title">Why?</div><div class="callout-body">Click a cell.</div></div>`)}
      ${c.table(['Concern', 'Design'], [
        ['Link IDs must not be guessable', '128-bit random <code>file_id</code> + resource key; rate-limit 404/403 probes (enumeration)'],
        ['Anonymous download abuse', 'quota per link, bandwidth cap, CAPTCHA/“too many downloads” banner, malware gate'],
        ['Editor link', 'allowed but flagged; <b>owner can disable “editors may share”</b> (a policy bit checked on <code>share</code> writes)'],
        ['Folder link', 'tuple on the folder; inheritance gives all descendants; <i>new files uploaded later are covered automatically</i>'],
        ['Domain-wide shares', 'tuple <code>folder:f#viewer@domain:acme.com#member</code>; membership = “account’s home org” (no expansion)'],
      ])}

      <h2>Shared drives: ownership by the team, not the person</h2>
      ${c.table(['', 'My Drive item', 'Shared drive item'], [
        ['Owner', 'the creating user (quota charged to them)', '<b>the drive</b> (team quota; items survive when people leave)'],
        ['Root ACL', 'tuples on the item/folders', 'drive-level roles: organizer / content manager / contributor / commenter / viewer'],
        ['Move between', 'ownership transfer (async job, quota moves)', 'cross-drive move = copy + delete semantics'],
        ['Limits', '—', '<b>5 M items/drive</b>; hot shard risk → shard by <code>drive_id</code> and split big drives into sub-trees internally'],
        ['Trash / purge', 'owner decides', 'content managers can trash, <b>only organizers</b> purge'],
      ])}

      <h2>Revocation: making "no" propagate everywhere</h2>
      <p>Granting is easy; <b>revoking</b> is the real test. When Alice un-shares <code>folder:proj</code>, who may still see data for a while?</p>
      ${c.steps([
        { title: 'Authz tuple', html: 'Delete the tuple in Spanner. Visible to replicas in ≈ 0.5 s; descendants need <b>no work</b> (inherit-at-check).' },
        { title: 'Caches', html: 'Authz result cache, API metadata cache (<code>meta:{file_id}</code>, 5 min), sync clients’ local DB. Fix: zookie-carrying requests + short TTL + change-feed “unshare” event that tells clients to drop the subtree.' },
        { title: 'In-flight transfers', html: 'Signed URLs already handed out stay valid until <code>exp</code>. Fix: short TTL (≤ 60 s), per-range re-signing, an <b>epoch check at the data-plane edge</b> for sensitive orgs.' },
        { title: 'Derived data', html: 'Search index <code>acl_principals[]</code>, thumbnails, activity feed, “Shared with me” rows: all are <b>re-checked at read time</b> and fixed asynchronously.' },
        { title: 'Already downloaded', html: 'Bytes on a device or copied elsewhere are gone. Revocation cannot unsay what was read — be honest in the interview.' },
      ])}
      ${c.lab('Lab 4 — Revoke a shared folder: propagation, in-flight downloads, signed-URL expiry',
        'Press Revoke at t = 0. Lanes show when each layer starts denying. A reader is mid-download of a big file with a signed URL: see how many MB leak after revocation.',
        `<div class="ps-kv">
          <label>descendants <input type="range" id="ps-rd" min="2" max="7" step="0.25" value="5"><b class="mono" id="ps-rdv">100,000</b></label>
          <label>method <select id="ps-rm"><option value="inherit">inherit at check (1 tuple)</option><option value="copy">copy ACLs to descendants</option></select></label>
          <label>authz cache TTL (s) <input type="range" id="ps-rc" min="0" max="300" step="5" value="60"><b class="mono" id="ps-rcv">60</b></label>
          <label><input type="checkbox" id="ps-rz"> zookie / bypass cache after revoke</label>
          <label>signed-URL TTL (s) <input type="range" id="ps-ru" min="10" max="3600" step="10" value="900"><b class="mono" id="ps-ruv">900</b></label>
          <label>URL age at revoke (s) <input type="range" id="ps-ra" min="0" max="900" step="10" value="120"><b class="mono" id="ps-rav">120</b></label>
          <label>file size (GB) <input type="range" id="ps-rf" min="1" max="50" value="20"><b class="mono" id="ps-rfv">20</b></label>
          <label>link speed (Mbps) <input type="range" id="ps-rb" min="20" max="1000" step="20" value="200"><b class="mono" id="ps-rbv">200</b></label>
          <label><input type="checkbox" id="ps-re"> per-range re-auth at edge</label>
        </div>
        <div class="row" style="gap:6px;margin-top:6px"><button class="btn btn-danger" id="ps-rgo">⛔ Revoke now</button><button class="btn btn-ghost btn-sm" id="ps-rst">show end state</button></div>
        <canvas class="ps-cv" id="ps-rcv-c" style="height:250px"></canvas>
        ${c.stats([{ label: 'first deny', value: '–', id: 'ps-r1' }, { label: 'all descendants denied', value: '–', id: 'ps-r2' }, { label: 'in-flight leak', value: '–', id: 'ps-r3' }, { label: 'worst exposure', value: '–', id: 'ps-r4' }])}`)}
      ${c.code(`# data-plane edge: every 4 MiB range request re-validates a revocation epoch, not just the signature
def serve_range(req):
    claims = verify_hmac(req.signed_url)              # exp, file_id, version, principal, grant_epoch
    if claims.exp < now(): return 403
    cur = revocation_epoch.get(claims.file_id)        # in-memory, pushed over a watch stream (<1 s)
    if cur and cur > claims.grant_epoch: return 403   # access was revoked after this URL was minted
    return stream_chunk(claims.chunk_id, req.range)`, { lang: 'python', title: 'revocation epoch check (cheap: a map lookup, no authz RPC)' })}

      <h2>Permissions at every stage S0 → S5</h2>
      ${c.table(['Stage', 'Authz model', 'Where it lives', 'What breaks next'], [
        ['S0', 'owner_id = user only; no sharing', '<code>files.owner_id</code>', 'sharing requested'],
        ['S1', '<code>file_acl</code> rows, copy or walk in SQL', 'Postgres', 'folder shares: recursive CTE per listing'],
        ['S2', 'ACL cache in Redis, replica reads', 'Redis <code>acl:{file}</code> TTL 60 s', 'stale ACLs after revoke; 8 K ops/s × joins'],
        ['S3', '<b>Zanzibar-style authz service</b>, tuples sharded; <code>shares_by_principal</code>', 'tuple store + in-proc caches', 'big groups, hot folders'],
        ['S4', 'Leopard-style flattened groups, batch check, revocation epochs at edge', 'authz fleet ≈ 4.5 M checks/s', 'cross-region consistency'],
        ['S5', 'tuples in <b>Spanner</b>, zookies = commit timestamps, per-org residency', 'regional authz replicas', 'cost of external consistency'],
      ])}

      <h2>Interview deep dive: “Design the sharing model”</h2>
      ${c.dialogue([
        { who: 'i', text: 'A user shares a folder with 5 million files with the whole company. Walk me through the write path and the check path.' },
        { who: 'bad', text: 'I would add a row to the ACL table for each file in the folder with the group as principal. Then a check is just a lookup on file_id.' },
        { who: 'note', text: 'That is 5 M writes, minutes of partial exposure, and a file moved in later is missed. Revocation is the same 5 M deletes.' },
        { who: 'good', text: 'One tuple: <code>folder:f#viewer@domain:acme.com#member</code>. Files carry only a <code>parent</code> tuple; check walks file → parent chain and unions the rewrites. Moving a file changes one parent tuple. Cost moves from write time to check time, which I bound with caching and batch evaluation.' },
        { who: 'i', text: 'Check time then depends on depth and group nesting. A listing shows 10 K children. How does that not become 10 K × depth reads?' },
        { who: 'good', text: 'Children share the parent: I evaluate the parent-chain once (memoized per request/snapshot) and only the per-file direct tuples individually — essentially a <b>BatchCheck</b> that dedups sub-checks. Plus a snapshot-quantized cache so concurrent listings share work, and flattened group membership (Leopard) so group nesting is O(1).' },
        { who: 'i', text: 'Alice removes Bob from the folder, then uploads a sensitive file into it. A replica with a stale ACL serves Bob. How do you prevent that?' },
        { who: 'good', text: 'It is the <b>new enemy problem</b>. The ACL write returns a zookie (Spanner timestamp); the content write stores it on the file. Any check for that file must evaluate at a snapshot ≥ that zookie, so a replica that has not seen the removal waits or forwards. Everything else can use a cheaper “any recent snapshot” read.' },
        { who: 'i', text: 'And the 15-minute signed URL Bob already holds?' },
        { who: 'good', text: 'Honest answer: it keeps working until exp unless I add enforcement. I shorten TTL to ~60 s, mint per-range URLs for large files, and add a revocation epoch check at the edge for orgs that need it. For bytes already downloaded nothing helps — that is a product expectation, not a bug.' },
      ], 'Deep dive — sharing at 5 M items')}
      ${c.details('Follow-up: why not deny rules / exclusions?', `Deny breaks monotonicity: with only <i>allow</i> tuples, adding a tuple can only grant, so caches and indexes can reason “more tuples → superset”. Deny makes check order-dependent, kills efficient reverse indexes (ACL-aware search) and creates the question “does deny on a folder beat an explicit allow on a child?”. Drive exposes only “restricted” sub-folders by <i>removing inheritance</i> (a different mechanism: the child has no <code>parent</code> tuple for permission purposes).`)}
      ${c.details('Follow-up: how do you make search ACL-aware?', `Index stores <code>acl_principals[]</code> (users + groups) per doc; query adds a <code>terms</code> filter for the caller’s principals (from Leopard), then <b>post-filters the top-K with check()</b> because the index lags. Revocation is correct on read; the index is just an optimizer. See <a href="#/search-previews">Search &amp; Previews</a>.`)}
      ${c.details('Follow-up: ownership transfer & leaving employees', `Transfer = new <code>owner</code> tuple + quota move + <code>changes</code> event; old owner demoted to editor. For leavers, the admin console reassigns the user’s My Drive subtree to a manager (one tuple per top folder, quota re-accounted asynchronously). Shared drives avoid the problem by design.`)}
      ${c.details('Follow-up: auditing', `Every tuple write goes to an append-only log (<code>who, when, tuple, ip</code>) that feeds the activity feed and compliance export. Check results are <i>not</i> logged individually (4.5 M/s); access logs sample or record data-plane reads only.`)}

      <h2>Failure scenarios</h2>
      ${c.scenario({
        title: 'Stale cache serves revoked user (the “new enemy”)',
        severity: 'critical',
        context: 'Authz results are cached for 60 s at the API tier to meet the 10 ms p99 budget.',
        symptoms: ['Support ticket: “I removed a contractor and he still opened the file 40 s later.”', 'Audit shows an ALLOW after the tuple delete timestamp'],
        rootCause: 'Time-based cache TTL with no causal link between the ACL write and the content read. A replica or cache evaluated against an older snapshot.',
        impact: 'Confidential content exposed to a principal the owner already removed; compliance incident.',
        solutions: [
          { name: 'Zookie / “at least as fresh”', how: 'Return a snapshot token from every ACL write and store it with the item; checks pass it and caches key by snapshot.', pros: ['Precise: only affected items pay', 'Works across replicas'], cons: ['Needs plumbing through API + storage', 'Bypassing cache on hot folders costs latency'], when: 'Default for S3+' },
          { name: 'Short TTL + push invalidation', how: 'TTL 5–10 s and publish “acl changed {file}” on the watch stream so caches evict.', pros: ['Simple mental model'], cons: ['Gap = event lag; messages can be lost', 'More authz load'], when: 'Interim, or for low-sensitivity metadata' },
        ],
        takeaway: 'Make consistency a property of the request (token), not of cache TTLs.',
      })}
      ${c.scenario({
        title: 'Group nesting cycle / explosion melts the authz tier',
        severity: 'high',
        context: 'Admins nest groups: all-staff ⊃ eng ⊃ platform ⊃ all-staff (accident). One group has 400 K members.',
        symptoms: ['Check latency p99 jumps from 8 ms to 4 s', 'authz CPU 100 %, requests time out, Drive listing 500s'],
        rootCause: 'Recursive userset expansion without cycle detection or flattening; every check expands the whole subtree.',
        impact: 'Org-wide outage of listings for that tenant; retries amplify load.',
        solutions: [
          { name: 'Cycle detection + depth limit', how: 'visited-set per check (see Lab 1) and max depth 25; reject cycle-creating writes at group-edit time (reachability check).', pros: ['Stops infinite loops'], cons: ['Does not fix wide trees'], when: 'Always' },
          { name: 'Flattened membership index (Leopard)', how: 'Offline-compute transitive closure into member→groups sets, incrementally updated from the tuple change stream; check does 1–2 lookups.', pros: ['O(1) check', 'Isolates tuple store'], cons: ['Eventually consistent (needs zookie reconciliation)', 'Memory'], when: 'Large orgs' },
          { name: 'Limit & quota on group size', how: 'Cap nesting (e.g. 5) and members per group; large directories live in the IdP as domain principals.', pros: ['Predictable'], cons: ['Product restriction'], when: 'Policy backstop' },
        ],
        takeaway: 'Cost lives in worst-case (deny) checks; flatten and bound them.',
      })}
      ${c.scenario({
        title: 'Hot shared folder: one tuple key takes 200 K checks/s',
        severity: 'high',
        context: 'A company-wide onboarding folder is opened by 30 K new hires on Monday 9:00.',
        symptoms: ['One authz shard at 100 % CPU, neighbours slow', 'Cache hit-rate falls (thundering herd on the same key)'],
        rootCause: 'All checks resolve through the same folder#viewer tuple range; consistent hashing sends them to one server.',
        impact: 'Collateral latency for unrelated tenants on that shard.',
        solutions: [
          { name: 'Request coalescing + lock table', how: 'Singleflight identical (obj,rel,user,snapshot) checks; cache sub-results of parent-chain evaluations.', pros: ['Massive load drop'], cons: ['Memory for lock table'], when: 'First line' },
          { name: 'Replicate hot keys', how: 'Detect hot tuple ranges; serve from N in-memory replicas, spread by user hash.', pros: ['Linear scale'], cons: ['Invalidation fan-out'], when: 'Persistent hot spots' },
        ],
        takeaway: 'Authz is a read-heavy hot-key problem: coalesce first, replicate second.',
      })}
      ${c.scenario({
        title: 'Move-then-share race leaks a subtree',
        severity: 'medium',
        context: 'Alice moves <code>folder:hr</code> under <code>folder:public</code> while Bob’s check evaluates the parent chain.',
        symptoms: ['Bob briefly sees HR files', 'Both moves and shares succeed individually'],
        rootCause: 'Parent tuple change and permission evaluation are not serializable; evaluation read half-old, half-new chain.',
        impact: 'Short but real exposure window, hard to reproduce.',
        solutions: [
          { name: 'Snapshot-consistent evaluation', how: 'All reads in one check use a single Spanner read timestamp; moves are one transaction on the parent tuple.', pros: ['No torn reads'], cons: ['Needs MVCC store'], when: 'S5 / Spanner' },
          { name: 'Permission-increasing moves need confirm', how: 'Product rule: moving into a more permissive parent shows the new audience and requires owner confirmation.', pros: ['Prevents accidents'], cons: ['UX friction'], when: 'Complement' },
        ],
        takeaway: 'Evaluate against one snapshot; treat permission-widening moves as sensitive.',
      })}

      <h2>Check yourself</h2>
      ${c.quiz([
        { q: 'Why is “walk parents at check” preferred over copying ACLs to all descendants at S3+?', options: ['It makes checks faster', 'Share, revoke and move become O(1) writes instead of O(subtree)', 'It avoids needing groups', 'It removes the need for caching'], answer: 1, explain: 'Checks get somewhat costlier, but share/revoke/move touch one tuple, so there is no partial-revocation window across millions of rows.' },
        { q: 'What does a zookie guarantee?', options: ['The user is authenticated', 'The check is evaluated at a snapshot at least as fresh as a prior ACL write', 'Results are cached forever', 'Tuples are encrypted'], answer: 1, explain: 'It solves the new-enemy problem without forcing every check to be fully consistent.' },
        { q: 'Which operation is hardest to serve from tuples alone?', options: ['check(user, rel, object)', 'list everything a user can access (“Shared with me”)', 'write a tuple', 'delete a tuple'], answer: 1, explain: 'Reverse queries need an index or fan-out; check is a forward walk.' },
        { q: 'After revoking, a user keeps downloading a 20 GB file from a 15-min signed URL. Best mitigation?', options: ['Longer URL TTL', 'Short-lived, per-range URLs + edge revocation-epoch check', 'Delete the file', 'Nothing can be done'], answer: 1, explain: 'Bound the leak to one range/few seconds; bytes already delivered cannot be recalled.' },
        { q: 'Why do deny rules hurt a large-scale authz system?', options: ['They are slower to type', 'They make check non-monotonic → harder caching, indexes and reverse lookups', 'Spanner cannot store them', 'They need more groups'], answer: 1, explain: 'With allow-only tuples, more tuples can only grant more, enabling safe caching and ACL-aware indexes.' },
        { q: 'A materialized “Shared with me” row exists for a user whose access was revoked. What should happen?', options: ['Show it', 'Re-check each row with the authz service before returning it', 'Delete the table', 'Rely on TTL'], answer: 1, explain: 'The index is a hint; check() is the truth. A stale row is hidden, never revealed.' },
        { q: 'Where does Leopard-style flattening help most?', options: ['Wide, deeply nested groups on the deny path', 'Small direct shares', 'Uploads', 'Chunk dedup'], answer: 0, explain: 'A non-member check otherwise explores the entire nested tree.' },
      ])}
      ${c.takeaways([
        '<b>Inheritance by parent tuple</b>: share, revoke and move are single-tuple operations; the check walks the chain.',
        '<b>Check is the truth</b>; every index (Shared with me, search ACLs, cache) is a re-verified optimization.',
        '<b>Consistency per request</b> (zookie) beats TTL guessing; it kills the new-enemy problem.',
        'Group nesting is the performance cliff: cycle detection, depth limits and a flattened Leopard index.',
        'Revocation has layers: tuples → caches → derived data → signed URLs → in-flight bytes. Bound each, admit the last.',
        'Link sharing = <code>user:*</code> tuple + resource key + org policy evaluated at <i>access</i> time.',
        'Next: <a href="#/versioning-trash-gc">Versioning, Trash &amp; GC</a> — what happens to the bytes after the permission is gone.',
      ])}`;

      /* -------------------------------------------------------------- */
      /* Lab 1                                                           */
      /* -------------------------------------------------------------- */
      const Q = (s) => root.querySelector(s);
      const INITIAL = [
        'folder:root#owner@user:alice', 'folder:proj#parent@folder:root', 'folder:proj#editor@group:eng#member',
        'group:eng#member@user:bob', 'group:eng#member@group:core#member', 'group:core#member@user:carol',
        'file:spec#parent@folder:proj', 'file:spec#viewer@user:dave', 'file:plan#parent@folder:proj',
      ];
      let store = new TupleStore(INITIAL);
      let cache = new Map();
      let lastWriteV = 0;
      let busy = false;
      const log1 = sim.logger(Q('#ps-log'));

      function layout() {
        const objs = new Set();
        store.all().forEach((s) => { const t = parseTuple(s); objs.add(`${t.ot}:${t.oid}`); objs.add(`${t.st}:${t.sid}`); });
        const parentOf = {};
        store.all().forEach((s) => { const t = parseTuple(s); if (t.rel === 'parent') parentOf[`${t.ot}:${t.oid}`] = `${t.st}:${t.sid}`; });
        const depth = (o, n) => (parentOf[o] && n < 10 ? 1 + depth(parentOf[o], n + 1) : 0);
        const cols = { 0: [], 1: [], 2: [], g: [], u: [] };
        const maxd = Math.max(0, ...[...objs].filter((o) => /^(file|folder):/.test(o)).map((o) => depth(o, 0)));
        [...objs].sort().forEach((o) => {
          if (o.startsWith('user:')) cols.u.push(o);
          else if (o.startsWith('group:')) cols.g.push(o);
          else { const d = Math.min(2, maxd - depth(o, 0) < 0 ? 0 : maxd - depth(o, 0)); cols[d].push(o); }
        });
        const pos = {};
        const xs = { 0: 80, 1: 235, 2: 390, g: 580, u: 775 };
        for (const k of Object.keys(cols)) cols[k].forEach((o, i) => { pos[o] = { x: xs[k], y: 40 + ((i + 0.5) * 270) / cols[k].length }; });
        return { pos, objs: [...objs] };
      }
      let lay = layout();

      function renderGraph(hl) {
        hl = hl || { cur: null, vis: new Set(), hit: new Set(), edgeOn: new Set(), edgeWon: new Set() };
        lay = layout();
        const { pos } = lay;
        let svg = '<defs><marker id="ps-arr" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="#64748b"/></marker></defs>';
        store.all().forEach((s) => {
          const t = parseTuple(s);
          const a = pos[`${t.ot}:${t.oid}`], b = pos[`${t.st}:${t.sid}`];
          if (!a || !b) return;
          const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
          const x1 = a.x + (dx / len) * 52 * (Math.abs(dx) > 40 ? 1 : 0), y1 = a.y + (dy / len) * 14;
          const x2 = b.x - (dx / len) * 52 * (Math.abs(dx) > 40 ? 1 : 0), y2 = b.y - (dy / len) * 14;
          const cls = ['ps-edge', t.rel === 'parent' ? 'parent' : '', hl.edgeWon.has(s) ? 'won' : hl.edgeOn.has(s) ? 'on' : ''].join(' ');
          svg += `<path class="${cls}" d="M${x1},${y1} L${x2},${y2}" marker-end="url(#ps-arr)"/><text class="ps-elabel" x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 - 4}">${t.rel}${t.srel ? '→#' + t.srel : ''}</text>`;
        });
        for (const [o, p] of Object.entries(pos)) {
          const cls = ['ps-node', hl.cur === o ? 'cur' : '', hl.hit.has(o) ? 'hit' : hl.vis.has(o) ? 'vis' : ''].join(' ');
          const icon = o.startsWith('folder') ? '📁' : o.startsWith('file') ? '📄' : o.startsWith('group') ? '👥' : '👤';
          svg += `<g class="${cls}" transform="translate(${p.x},${p.y})"><rect x="-52" y="-14" width="104" height="28" rx="8"/><text y="4">${icon} ${o.replace(/^\w+:/, '')}</text></g>`;
        }
        Q('#ps-svg').innerHTML = svg;
      }
      function renderTuples() {
        const el = Q('#ps-tuples');
        el.innerHTML = store.all().map((s, i) => `<div data-i="${i}"><span>${s}</span><button title="delete tuple" data-del="${i}">✕</button></div>`).join('');
        el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => {
          const s = store.all()[+b.dataset.del];
          store.remove(s); lastWriteV = store.version;
          log1.log(`🗑 deleted <span class="mono">${s}</span> → store v${store.version}`, 'warn');
          refreshAll();
        }));
        const objSel = Q('#ps-obj'), prev = objSel.value;
        objSel.innerHTML = lay.objs.filter((o) => /^(file|folder):/.test(o)).sort().map((o) => `<option>${o}</option>`).join('');
        if ([...objSel.options].some((o) => o.value === prev)) objSel.value = prev; else if ([...objSel.options].some((o) => o.value === 'file:plan')) objSel.value = 'file:plan';
        Q('#ps-s-ver .stat-value').textContent = store.version;
      }
      function refreshAll() { lay = layout(); renderTuples(); renderGraph(); }
      refreshAll();

      function runCheck() {
        const user = Q('#ps-user').value, rel = Q('#ps-rel').value;
        const [ot, oid] = Q('#ps-obj').value.split(':');
        const useCache = Q('#ps-cache').checked;
        const minV = Q('#ps-fresh').value === 'zk' ? lastWriteV : 0;
        const st = check(store, ot, oid, rel, user, { cache: useCache ? cache : null, minVersion: minV });
        return { st, user, rel, ot, oid };
      }
      function showResult(r, fresh) {
        const { st } = r;
        let truth = st.allowed;
        if (st.cached) truth = check(store, r.ot, r.oid, r.rel, r.user).allowed;
        const stale = st.cached && truth !== st.allowed;
        Q('#ps-s-reads .stat-value').textContent = st.cached ? '0 (cache)' : st.reads;
        Q('#ps-s-vis .stat-value').textContent = st.cached ? '0' : st.visits;
        Q('#ps-s-res .stat-value').textContent = st.allowed ? 'ALLOW' : 'DENY';
        Q('#ps-verdict').innerHTML = `<span class="ps-verdict ${stale ? 'st' : st.allowed ? 'ok' : 'no'}">${stale ? '⚠ STALE ' : ''}${st.allowed ? 'ALLOW' : 'DENY'}</span>`;
        log1.log(`<b>check</b> ${r.user} ${r.rel} ${r.ot}:${r.oid} → <b>${st.allowed ? 'ALLOW' : 'DENY'}</b> ${st.cached ? '(from cache)' : `· ${st.reads} reads, ${st.visits} visits`}`, stale ? 'err' : st.allowed ? 'ok' : 'miss');
        if (stale) log1.log(`⚠ the cache says ALLOW but the current tuples say DENY — the <b>new-enemy</b> window. Switch consistency to “≥ last write (zookie)”.`, 'err');
      }
      Q('#ps-check').addEventListener('click', () => { if (busy) return; const r = runCheck(); renderGraph(); showResult(r); });
      Q('#ps-run').addEventListener('click', async () => {
        if (busy) return; busy = true;
        const r = runCheck();
        const hl = { cur: null, vis: new Set(), hit: new Set(), edgeOn: new Set(), edgeWon: new Set() };
        renderGraph(hl);
        if (r.st.cached) { log1.log('cache hit — no traversal', 'hit'); showResult(r); busy = false; return; }
        const speed = 480;
        for (const ev of r.st.trace) {
          if (ctx.dead) return;
          if (ev.obj) { hl.cur = ev.obj; hl.vis.add(ev.obj); }
          if (ev.tuple) hl.edgeOn.add(ev.tuple);
          if (ev.k === 'match') { hl.hit.add(ev.obj); hl.edgeWon.add(ev.tuple); }
          renderGraph(hl);
          log1.log(`<span class="mono">${ev.text}</span>`, ev.k === 'match' ? 'ok' : ev.k === 'read' ? 'db' : ev.k === 'cycle' ? 'warn' : 'dim');
          await sim.sleep(speed);
        }
        if (r.st.allowed) {
          // highlight the winning path: tuples on the trace leading to the match
          r.st.trace.filter((e) => e.k === 'follow' || e.k === 'match').forEach((e) => hl.edgeWon.add(e.tuple));
        }
        hl.cur = null; renderGraph(hl); showResult(r); busy = false;
      });
      Q('#ps-add').addEventListener('click', () => {
        const v = Q('#ps-new').value.trim();
        const t = parseTuple(v);
        const msg = Q('#ps-addmsg');
        if (!t) { msg.innerHTML = '<span class="bad">Bad syntax.</span> Use <span class="mono">type:id#relation@type:id[#rel]</span>'; return; }
        if (!SCHEMA[t.ot] || !SCHEMA[t.ot][t.rel]) { msg.innerHTML = `<span class="bad">Schema has no relation “${t.rel}” on ${t.ot}.</span>`; return; }
        if (!store.write(t)) { msg.innerHTML = 'Tuple already exists.'; return; }
        lastWriteV = store.version;
        msg.innerHTML = `<span class="good">Added.</span> store v${store.version}`;
        log1.log(`➕ wrote <span class="mono">${tupleStr(t)}</span> → v${store.version}`, 'ok');
        Q('#ps-new').value = ''; refreshAll();
      });
      Q('#ps-reset').addEventListener('click', () => { store = new TupleStore(INITIAL); cache = new Map(); lastWriteV = 0; log1.clear(); Q('#ps-verdict').innerHTML = ''; refreshAll(); });

      /* -------------------------------------------------------------- */
      /* Lab 2                                                           */
      /* -------------------------------------------------------------- */
      const gcCache = new Map();
      const log10 = (v) => Math.round(Math.pow(10, v));
      function lab2() {
        const n = log10(+Q('#ps-gn').value), d = +Q('#ps-gd').value, g = +Q('#ps-gg').value, th = log10(+Q('#ps-gt').value);
        Q('#ps-gnv').textContent = sim.fmt(n); Q('#ps-gdv').textContent = d; Q('#ps-ggv').textContent = g; Q('#ps-gtv').textContent = sim.fmt(th);
        const k = n + ':' + d;
        if (!gcCache.has(k)) gcCache.set(k, groupCheckCost(n, d));
        const r = gcCache.get(k);
        sim.barChart(Q('#ps-gcv'), { labels: ['groups read (expand)', 'tuples scanned', 'flattened index'], values: [r.expandReads, r.expandScanned, 1], colors: [sim.colors.miss, sim.colors.warn, sim.colors.hit], fmt: (v) => sim.fmt(v) });
        Q('#ps-gtxt').innerHTML = `Tree: <b>${sim.fmt(r.groups)}</b> groups, <b>${sim.fmt(r.tuples)}</b> tuples. A <b>deny</b> check reads every group = <b class="bad">${sim.fmt(r.expandReads)} RPCs</b>; Leopard answers in <b class="good">1</b>.`;
        const f = fanoutCost({ members: n, groupsPerUser: g, depth: d, sharesPerGroup: 40, threshold: th });
        const card = (h, o, best) => `<div class="${best ? 'best' : ''}"><h5>${h}</h5>write: <b>${sim.fmt(o.writes)}</b> rows<br>write time: <b>${o.writeSec < 1 ? Math.round(o.writeSec * 1000) + ' ms' : o.writeSec.toFixed(1) + ' s'}</b><br>read: <b>${o.readRpcs}</b> RPC${o.readRpcs > 1 ? 's' : ''}<div class="small muted">${o.readNote}</div></div>`;
        Q('#ps-fan').innerHTML = card('Fan-out on write', f.write, false) + card('Fan-out on read', f.read, false) + card(`Hybrid (${f.hybridUsed === 'write' ? 'small group → write' : 'big group → read'})`, f.hybrid, true);
        Q('#ps-fantxt').innerHTML = f.write.writeSec > 5 ? `<span class="warn">Fan-out on write of ${sim.fmt(n)} rows takes ${f.write.writeSec.toFixed(0)} s and every join/leave must backfill — keep this for small groups.</span>` : 'Both are cheap at this size; push members past the threshold to see the hybrid flip.';
      }
      ['#ps-gn', '#ps-gd', '#ps-gg', '#ps-gt'].forEach((s) => Q(s).addEventListener('input', lab2));
      lab2();

      /* -------------------------------------------------------------- */
      /* Lab 3                                                           */
      /* -------------------------------------------------------------- */
      let selCell = null;
      function lab3() {
        const org = { external: Q('#ps-org').value, warn: Q('#ps-warn').checked, requireSignIn: Q('#ps-signin').checked };
        const link = Q('#ps-link').value, role = Q('#ps-lrole').value, legacyLink = Q('#ps-legacy').checked, hasKey = Q('#ps-key').checked;
        const links = ['restricted', 'domain', 'anyone'];
        let h = '<table class="ps-mx"><tr><th>link setting ↓ / caller →</th>' + VIEWERS.map((v) => `<th>${VIEWER_LABEL[v]}</th>`).join('') + '</tr>';
        links.forEach((l) => {
          h += `<tr><th style="text-align:left">${l === 'restricted' ? 'Restricted' : l === 'domain' ? 'Anyone in acme.com' : 'Anyone with link'}${l === link ? ' ◀' : ''}</th>`;
          VIEWERS.forEach((v) => {
            const a = linkAccess({ link: l, role, org, viewer: v, legacyLink, hasKey, explicitRole: 'viewer' });
            h += `<td class="cell ${a.ok ? (a.warn ? 'warn' : 'ok') : 'no'}${selCell === l + '|' + v ? ' sel' : ''}" data-l="${l}" data-v="${v}">${a.ok ? (a.warn ? '⚠ ' : '✔ ') + a.role : '✕'}</td>`;
          });
          h += '</tr>';
        });
        Q('#ps-matrix').innerHTML = h + '</table>';
        Q('#ps-matrix').querySelectorAll('td.cell').forEach((td) => td.addEventListener('click', () => {
          selCell = td.dataset.l + '|' + td.dataset.v;
          const a = linkAccess({ link: td.dataset.l, role, org, viewer: td.dataset.v, legacyLink, hasKey, explicitRole: 'viewer' });
          lab3();
          Q('#ps-why').innerHTML = `<div class="callout-title">${a.ok ? '✔ Allowed' : '✕ Denied'} — ${VIEWER_LABEL[td.dataset.v]} on “${td.dataset.l}”</div><div class="callout-body">${a.reason}</div>`;
        }));
      }
      ['#ps-link', '#ps-lrole', '#ps-org', '#ps-warn', '#ps-signin', '#ps-legacy', '#ps-key'].forEach((s) => Q(s).addEventListener('change', lab3));
      lab3();

      /* -------------------------------------------------------------- */
      /* Lab 4                                                           */
      /* -------------------------------------------------------------- */
      const rp = () => ({
        descendants: log10(+Q('#ps-rd').value), mode: Q('#ps-rm').value, cacheTtl: +Q('#ps-rc').value, zookie: Q('#ps-rz').checked,
        urlTtl: +Q('#ps-ru').value, urlAge: Math.min(+Q('#ps-ra').value, +Q('#ps-ru').value), fileGB: +Q('#ps-rf').value, mbps: +Q('#ps-rb').value,
        edgeCheck: Q('#ps-re').checked, copyRate: 20000,
      });
      function drawRev(tNow) {
        const p = rp();
        const r = revocation(p);
        Q('#ps-rdv').textContent = sim.fmt(p.descendants); Q('#ps-rcv').textContent = p.cacheTtl; Q('#ps-ruv').textContent = p.urlTtl; Q('#ps-rav').textContent = p.urlAge; Q('#ps-rfv').textContent = p.fileGB; Q('#ps-rbv').textContent = p.mbps;
        const fmtS = (s) => (s < 1 ? Math.round(s * 1000) + ' ms' : s < 120 ? s.toFixed(1) + ' s' : (s / 60).toFixed(1) + ' min');
        Q('#ps-r1 .stat-value').textContent = fmtS(r.denyFirst);
        Q('#ps-r2 .stat-value').textContent = fmtS(r.denyAll);
        Q('#ps-r3 .stat-value').textContent = r.leakedMB < 1 ? '< 1 MB' : sim.fmt(Math.round(r.leakedMB)) + ' MB';
        Q('#ps-r4 .stat-value').textContent = fmtS(r.exposure);
        const cv = Q('#ps-rcv-c'), pc = sim.prepCanvas(cv);
        if (!pc) return;
        const { ctx: g, w, h } = pc;
        const T = Math.max(r.exposure * 1.15, 1), L = 150, R = w - 14;
        const X = (t) => L + (Math.min(t, T) / T) * (R - L);
        g.clearRect(0, 0, w, h);
        g.font = '12px sans-serif'; g.textBaseline = 'middle';
        const lanes = [
          ['Authz tuple (replicas)', 0, r.denyFirst, sim.colors.hit, 'denied'],
          [p.mode === 'inherit' ? 'Descendants (inherit)' : 'Descendants (copy job)', r.denyFirst, r.denyAll, p.mode === 'inherit' ? sim.colors.hit : sim.colors.warn, ''],
          ['Authz / API caches', 0, p.zookie ? r.denyFirst : p.cacheTtl + r.denyFirst, p.zookie ? sim.colors.hit : sim.colors.miss, ''],
          ['Signed URL stream', 0, r.leakSec, sim.colors.miss, `${Math.round(r.leakedMB)} MB leak`],
        ];
        lanes.forEach((ln, i) => {
          const y = 28 + i * 52;
          g.fillStyle = sim.colors.muted; g.textAlign = 'left'; g.fillText(ln[0], 8, y);
          g.fillStyle = '#1e293b'; g.fillRect(L, y - 10, R - L, 20);
          const a = X(ln[1]), b = X(ln[2]);
          g.fillStyle = ln[3]; g.globalAlpha = 0.85; g.fillRect(a, y - 10, Math.max(2, b - a), 20); g.globalAlpha = 1;
          if (ln[4]) { g.fillStyle = '#fff'; g.fillText(ln[4], Math.min(R - 90, b + 6), y); }
        });
        // time axis
        g.strokeStyle = '#334155'; g.fillStyle = sim.colors.muted; g.textAlign = 'center';
        for (let i = 0; i <= 5; i++) { const t = (T * i) / 5; g.beginPath(); g.moveTo(X(t), 14); g.lineTo(X(t), h - 24); g.stroke(); g.fillText(fmtS(t), X(t), h - 10); }
        g.strokeStyle = '#ef4444'; g.lineWidth = 2; g.beginPath(); g.moveTo(L, 12); g.lineTo(L, h - 24); g.stroke(); g.lineWidth = 1;
        g.fillStyle = '#ef4444'; g.textAlign = 'left'; g.fillText('revoke', L + 4, 8);
        if (tNow != null) { g.strokeStyle = '#fbbf24'; g.lineWidth = 2.5; g.beginPath(); g.moveTo(X(tNow), 10); g.lineTo(X(tNow), h - 24); g.stroke(); g.lineWidth = 1; }
      }
      ['#ps-rd', '#ps-rm', '#ps-rc', '#ps-rz', '#ps-ru', '#ps-ra', '#ps-rf', '#ps-rb', '#ps-re'].forEach((s) => Q(s).addEventListener('input', () => drawRev(null)));
      Q('#ps-rst').addEventListener('click', () => drawRev(null));
      let rRun = 0;
      Q('#ps-rgo').addEventListener('click', () => {
        const r = revocation(rp()), T = Math.max(r.exposure * 1.15, 1);
        const t0 = performance.now(), my = ++rRun;
        const h = ctx.interval(() => {
          if (my !== rRun) { clearInterval(h); return; }
          const t = ((performance.now() - t0) / 5000) * T;
          if (t >= T) { clearInterval(h); drawRev(null); } else drawRev(t);
        }, 50);
      });
      drawRev(null);
    },
  });
})();
