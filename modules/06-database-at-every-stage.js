/* Module 06 — The database at every stage (S0 → S5): ERDs, DDL, sample rows, queries, sizes, migrations */
(function () {
  const { c, sim } = CA;
  const esc = c.esc;
  const MiB = 1048576;
  const szf = (n) => (n >= MiB ? +(n / MiB).toFixed(1) + ' MiB' : n >= 1024 ? +(n / 1024).toFixed(1) + ' KiB' : n + ' B');
  const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

  /* ================================================================== */
  /* Running example                                                     */
  /* ================================================================== */
  const U = {
    42: { n: 'Alice', e: 'alice@acme.com', col: '#60a5fa', reg: 'europe-west1', sh: 42 },
    77: { n: 'Bob', e: 'bob@acme.com', col: '#22c55e', reg: 'us-east1', sh: 13 },
    105: { n: 'Carol', e: 'carol@acme.com', col: '#f97316', reg: 'us-east1', sh: 41 },
  };
  const CH = { c1: ['a3f19c', 4 * MiB], c2: ['7be204', 4 * MiB], c3: ['51d8e0', 2 * MiB], c4: ['e90b77', 2 * MiB], c5: ['2c6d41', 2 * MiB], c6: ['b17f93', 2 * MiB] };
  const STAGES = [
    { k: 'S0', name: 'One server, local disk', files: '10 K', w: '5 meta ops/s' },
    { k: 'S1', name: 'App + Postgres + object store', files: '1 M', w: '150 meta ops/s' },
    { k: 'S2', name: 'Stateless API, CDN, replicas, workers', files: '100 M', w: '8 K meta ops/s' },
    { k: 'S3', name: 'Sharded metadata + content-addressed chunks', files: '5 B', w: '150 K meta ops/s' },
    { k: 'S4', name: 'Tiers, erasure coding, sync fleet', files: '80 B', w: '1.5 M meta ops/s' },
    { k: 'S5', name: 'Global: Spanner, regions, cells', files: '500 B+', w: '8 M meta ops/s' },
  ];
  const DBS = {
    pg: ['🐘 Postgres', '#3b82f6'], disk: ['💽 Local disk', '#94a3b8'], obj: ['🪣 Object store', '#eab308'], redis: ['🟥 Redis', '#ef4444'],
    citus: ['🧩 Sharded SQL', '#6366f1'], bt: ['🌾 Chunk index', '#22c55e'], kafka: ['📨 Kafka', '#a78bfa'], es: ['🔎 Elastic', '#f97316'],
    authz: ['🔐 Authz', '#14b8a6'], sp: ['🌐 Spanner', '#38bdf8'], pres: ['📡 Presence', '#06b6d4'], cache: ['⚡ Cache', '#f43f5e'],
    bt2: ['🌾 Geo replica', '#4d7c0f'], cdn: ['🌍 CDN', '#ec4899'],
  };

  /* ================================================================== */
  /* State machine: Alice, Bob, Carol and one 10 MiB file                */
  /* ================================================================== */
  function freshState(stage) {
    return {
      stage, day: 0, edits: 0, files: [{ k: 'prj', n: 7, u: 'd40e5b02', own: 42, par: null, name: 'Projects', dir: 1, ver: 0, size: 0, tr: 0 }],
      vers: [], mans: [], chunks: {}, acl: [], chg: [], cc: { 42: 0, 77: 0, 105: 0 }, used: { 42: 0, 77: 0, 105: 0 }, kafka: [], gc: [], stripes: [],
      redis: {}, outbox: [], prev: [], act: [], tuples: [], sess: [], devs: [], seq: { m: 0, up: 0, st: 0 }, cur: 0,
      log: [], banner: null, snap: {}, nUp: 0,
    };
  }
  const W = (s, db, t, k) => s.log.push({ k: k || 'w', db, t });
  const fileBy = (s, k) => s.files.find((f) => f.k === k);
  const fid = (s, f) => (f ? (s.stage === 0 ? String(f.n) : f.u) : 'NULL');
  const par = (s, f) => (f.par ? fid(s, fileBy(s, f.par)) : 'NULL');
  const chunkKey = (s, who, cid) => (s.stage >= 5 ? U[who].reg.split('-')[0] + '|' + cid : cid);
  const cid6 = (id) => CH[id][0] + '…';
  const manOf = (s, fk, v) => s.mans.find((m) => m.fk === fk && m.v === v);
  const nextChange = (s, own, f, kind) => {
    s.chg.push({ own, id: ++s.cc[own], fk: f.k, kind });
    return s.cc[own];
  };
  const kafka = (s, topic, key, msg) => {
    s.kafka.push({ topic, key, msg, off: s.kafka.length });
    W(s, 'kafka', `produce ${topic}  key=${key}  ${msg}`, 'a');
  };
  const physBytes = (s) => {
    if (s.stage === 0) return s.files.filter((f) => !f.dir).reduce((a, f) => a + f.size, 0);
    if (s.stage < 3) return s.vers.reduce((a, v) => a + v.size, 0);
    return Object.values(s.chunks).reduce((a, k) => a + k.b, 0);
  };
  const logicalBytes = (s) => (s.stage === 0 ? physBytes(s) : s.vers.reduce((a, v) => a + v.size, 0));
  const rawBytes = (s) => {
    if (s.stage === 0) return physBytes(s);
    if (s.stage < 4) return physBytes(s) * 3;
    return Object.values(s.chunks).reduce((a, k) => a + k.b * (k.ec === 'rs10_4' ? 1.4 : 3) + (s.stage >= 5 ? k.b * 1.4 : 0), 0);
  };
  const shardOf = (own) => U[own].sh;

  /* ----- one commit path for upload / duplicate / edit ----- */
  function commit(s, o) {
    const st = s.stage, who = o.who, A = U[who].n;
    const ids = o.ch, bytes = ids.reduce((a, id) => a + CH[id][1], 0);
    let f = fileBy(s, o.fk);
    const isNew = !f;
    const pf = o.parent ? fileBy(s, o.parent) : null;
    const nn = 12 + s.files.length;
    if (isNew) { f = { k: o.fk, n: nn, u: o.fk === 'rep' ? 'f7a1c902' : 'f91c3a77', own: who, par: o.parent || null, name: o.name, dir: 0, ver: 0, size: 0, tr: 0 }; s.files.push(f); }
    const ver = f.ver + 1, F = fid(s, f), P = pf ? fid(s, pf) : 'NULL';
    const up = 'u-' + (++s.seq.up);
    f.ver = ver; f.size = bytes;
    const oldBytes = isNew ? 0 : s.vers.length ? s.vers.filter((v) => v.fk === f.k).slice(-1)[0].size : 0;
    s.used[who] += bytes;
    if (st === 0) {
      W(s, 'app', `POST /upload  (multipart, ${szf(bytes)} streamed through the app process)`, 'n');
      if (isNew) {
        W(s, 'disk', `write /data/uploads/${F.slice(0, 2)}/${F.slice(2, 4)}/${F}   (${szf(bytes)})`);
        W(s, 'pg', `INSERT INTO files (owner_id, parent_id, name, size_bytes, disk_path)\nVALUES (${who}, ${P}, '${o.name}', ${bytes}, '/data/uploads/${F.slice(0, 2)}/${F.slice(2, 4)}/${F}')  → id ${f.n}`);
      } else {
        W(s, 'disk', `overwrite /data/uploads/${F.slice(0, 2)}/${F.slice(2, 4)}/${F}  — old bytes are GONE`);
        W(s, 'pg', `UPDATE files SET size_bytes = ${bytes}, updated_at = now() WHERE id = ${f.n}`);
      }
      W(s, 'pg', `UPDATE users SET used_bytes = used_bytes + ${bytes} WHERE id = ${who}`);
      s.nUp++;
      return f;
    }
    s.vers.push({ fk: f.k, v: ver, size: bytes, who, ch: ids.slice(), man: null });
    const vr = s.vers[s.vers.length - 1];
    const key = `s3://drive-blobs/${F}/${ver}`;
    if (st <= 2) {
      W(s, 'app', `POST /uploads {name:'${o.name}', total:${bytes}, chunk:4194304}  → upload_id ${up}`, 'n');
      s.sess.push({ id: up, fk: f.k, total: bytes, state: 'committed' });
      W(s, 'pg', `INSERT INTO upload_sessions (id, file_id, owner_id, total_bytes, chunk_size, state, expires_at)\nVALUES ('${up}', '${F}', ${who}, ${bytes}, 4194304, 'open', now() + interval '24 hours')`);
      if (st === 2) { W(s, 'redis', `SADD upl:${up} 0 1 2   (received chunks; TTL 24 h)`); W(s, 'redis', `INCR rl:${who}  → rate limit counter`); }
      W(s, 'obj', `PUT ${ids.length} parts × signed URL → multipart upload → whole object ${key}  (${szf(bytes)})`);
      W(s, 'pg', `BEGIN;  -- commit = the commit point`, 'w');
      W(s, 'pg', `  INSERT INTO file_versions (file_id, version, size_bytes, sha256, object_key, created_by)\n  VALUES ('${F}', ${ver}, ${bytes}, '\\x…', '${key}', ${who});`);
      if (isNew) W(s, 'pg', `  INSERT INTO files (id, owner_id, parent_id, name, head_version, size_bytes)\n  VALUES ('${F}', ${who}, ${P === 'NULL' ? 'NULL' : "'" + P + "'"}, '${o.name}', 1, ${bytes});`);
      else W(s, 'pg', `  UPDATE files SET head_version = ${ver}, size_bytes = ${bytes}, updated_at = now() WHERE id = '${F}' AND head_version = ${ver - 1};`);
      const ch = nextChange(s, who, f, isNew ? 'create' : 'update');
      W(s, 'pg', `  INSERT INTO changes (owner_id, file_id, kind) VALUES (${who}, '${F}', '${isNew ? 'create' : 'update'}');  -- change_id ${ch}`);
      W(s, 'pg', `  UPDATE users SET used_bytes = used_bytes + ${bytes} WHERE id = ${who};  UPDATE upload_sessions SET state='committed' WHERE id='${up}';`);
      if (st === 2) {
        const ob = ++s.seq.st;
        s.outbox.push({ id: ob, type: 'file.' + (isNew ? 'created' : 'updated'), fk: f.k, v: ver, pub: 0 });
        W(s, 'pg', `  INSERT INTO outbox (id, type, payload) VALUES (${ob}, 'file.${isNew ? 'created' : 'updated'}', '{"file":"${F}","v":${ver}}');`);
      }
      W(s, 'pg', `COMMIT;`);
      if (st === 2) {
        W(s, 'redis', `DEL upl:${up};  DEL meta:${F}   (invalidate hot metadata)`);
        s.redis['meta:' + F] = 'invalidated';
        delete s.redis['meta:' + F];
        s.outbox.forEach((x) => (x.pub = 1));
        kafka(s, 'file-changes', F, `{v:${ver}}`);
        kafka(s, 'scan-requests', F, 'virus scan');
        kafka(s, 'preview-requests', F, 'thumbnail');
        kafka(s, 'index-requests', F, 'extract text');
        s.prev.push({ fk: f.k, v: ver, kind: 'thumb', state: 'pending' });
        W(s, 'pg', `replica lag ≈ 0.3 s → client sends min_change_id=${ch} so the next listing reads the primary or a caught-up replica`, 'n');
      }
      s.nUp++;
      return f;
    }
    /* S3+ : content-addressed */
    const sh = shardOf(who);
    const reg = U[who].reg;
    const missing = ids.filter((id) => !s.chunks[chunkKey(s, who, id)]);
    const keys = ids.map((id) => cid6(id));
    W(s, 'app', `POST /uploads {name:'${o.name}', total:${bytes}}  → upload_id ${up};  client chunks locally (CDC avg 4 MiB) and hashes each chunk`, 'n');
    W(s, 'bt', `POST /chunks:missing  ${JSON.stringify(keys)}\n  → multiGet chunk index ⇒ missing = ${missing.length ? JSON.stringify(missing.map(cid6)) : '[]   ← every chunk already stored (dedup!)'}`, 'r');
    if (missing.length) W(s, 'obj', `PUT ${missing.length} chunk(s) direct to chunk store (${szf(missing.reduce((a, id) => a + CH[id][1], 0))} on the wire) — bytes of the ${ids.length - missing.length} known chunk(s) are NOT sent`);
    else W(s, 'obj', `0 bytes uploaded — client only sends the manifest`, 'n');
    const mid = 'm-' + (++s.seq.m);
    vr.man = mid;
    s.mans.push({ id: mid, fk: f.k, v: ver, ch: ids.slice(), by: who });
    const dbn = st >= 5 ? 'sp' : 'citus';
    const where = st >= 5 ? `Spanner (home ${reg}, one RW transaction)` : `shard ${sh}  (owner_id ${who} % 64)`;
    W(s, dbn, `BEGIN;  -- ${where}`);
    W(s, dbn, `  INSERT INTO manifests (manifest_id, file_id, version, chunk_count, bytes) VALUES ('${mid}', '${F}', ${ver}, ${ids.length}, ${bytes});`);
    W(s, dbn, `  INSERT INTO manifest_chunks (manifest_id, idx, chunk_id) VALUES ${ids.map((id, i) => `('${mid}',${i},'${cid6(id)}')`).join(', ')};`);
    W(s, dbn, `  INSERT INTO file_versions (file_id, version, manifest_id, size_bytes, created_by) VALUES ('${F}', ${ver}, '${mid}', ${bytes}, ${who});`);
    if (isNew) W(s, dbn, `  INSERT INTO files (id, owner_id, parent_id, name, head_version, size_bytes${st >= 5 ? ', home_region, cell_id' : ''}) VALUES ('${F}', ${who}, ${P === 'NULL' ? 'NULL' : "'" + P + "'"}, '${o.name}', 1, ${bytes}${st >= 5 ? `, '${reg}', 'cell-${reg.slice(0, 2)}-1'` : ''});`);
    else W(s, dbn, `  UPDATE files SET head_version = ${ver}, size_bytes = ${bytes} WHERE id = '${F}' AND head_version = ${ver - 1};`);
    const chg = nextChange(s, who, f, isNew ? 'create' : 'update');
    W(s, dbn, `  INSERT INTO changes (owner_id, file_id, kind) VALUES (${who}, '${F}', '${isNew ? 'create' : 'update'}');  -- change_id ${chg}`);
    if (st >= 4) W(s, dbn, `  UPDATE quotas SET used = used + ${bytes} WHERE principal = 'user:${who}';  -- charged LOGICAL bytes (dedup is invisible to users)`);
    W(s, dbn, `COMMIT;`);
    ids.forEach((id) => {
      const ck = chunkKey(s, who, id);
      if (!s.chunks[ck]) s.chunks[ck] = { id, h: CH[id][0], b: CH[id][1], ref: 0, cls: 'hot', ec: '3x', stripe: null, reg: reg, born: s.day, zero: null };
      s.chunks[ck].ref++;
    });
    W(s, 'bt', `increment ref for ${ids.length} chunks (+1 each, idempotent per manifest ${mid}):\n  ${ids.map((id) => cid6(id) + ' → ref ' + s.chunks[chunkKey(s, who, id)].ref).join('\n  ')}`);
    if (isNew) {
      if (!s.dir) s.dir = [];
      s.dir.push(f.k);
      W(s, dbn === 'sp' ? 'sp' : 'citus', `INSERT INTO file_dir (file_id, owner_id, shard) VALUES ('${F}', ${who}, ${sh});  -- directory for shared lookups`);
      s.tuples.push({ o: 'file:' + F, r: 'owner', s: 'user:' + who });
      s.tuples.push({ o: 'file:' + F, r: 'parent', s: pf ? 'folder:' + P : 'folder:root-' + who });
      W(s, 'authz', `WRITE tuples ('file:${F}', owner, user:${who}), ('file:${F}', parent, ${pf ? 'folder:' + P : 'folder:root-' + who})`, 'a');
    }
    kafka(s, 'file-changes', F, `{v:${ver}}`);
    kafka(s, 'index-requests', F, 'extract text → ES');
    if (st >= 4) W(s, 'pres', `notify sync fleet: user ${who} cursor → ${chg}; push to ${A}'s devices (long-lived gateways)`, 'a');
    s.nUp++;
    return f;
  }

  function exec(s, act) {
    const st = s.stage;
    s.log = []; s.banner = null;
    s.snap = snapshot(s);
    const rep = fileBy(s, 'rep'), cp = fileBy(s, 'cp');
    const warn = (h) => { s.banner = { tone: 'warn', html: h }; };
    switch (act) {
      case 'upload': {
        if (rep) return warn('Alice already uploaded report.pdf — press ✏️ Alice edits for v2, or 📋 Bob uploads the same file.');
        commit(s, { who: 42, fk: 'rep', name: 'report.pdf', parent: null, ch: ['c1', 'c2', 'c3'] });
        s.banner = { tone: 'good', html: st < 3 ? '<b>10 MiB written.</b> Whole-file object — chunking exists only on the wire.' : '<b>3 chunks stored</b> (4 + 4 + 2 MiB), manifest <code>m-1</code> points at them.' };
        break;
      }
      case 'dup': {
        if (cp) return warn('Bob already uploaded his copy.');
        commit(s, { who: 77, fk: 'cp', name: 'report-copy.pdf', parent: null, ch: ['c1', 'c2', 'c3'] });
        s.banner = st < 3 ? { tone: 'bad', html: '<b>Another full 10 MiB stored.</b> Identical bytes, no dedup before S3.' } : { tone: 'good', html: '<b>0 bytes uploaded.</b> Only a manifest + refcount increments — physical bytes unchanged.' };
        break;
      }
      case 'edit': {
        if (!rep) return warn('Upload report.pdf first.');
        if (rep.tr) return warn('The file is in the trash.');
        s.edits++;
        const nc = 'c' + (3 + s.edits);
        if (!CH[nc]) return warn('Enough edits for this demo — reset to start over.');
        commit(s, { who: 42, fk: 'rep', name: 'report.pdf', parent: rep.par, ch: ['c1', 'c2', nc] });
        s.banner = st === 0 ? { tone: 'bad', html: '<b>v1 is gone</b> — the file was overwritten in place. No history, no undo.' }
          : st < 3 ? { tone: 'warn', html: '<b>+10 MiB for a 2 MiB change:</b> every version is a whole object.' }
            : { tone: 'good', html: `<b>Only ${cid6(nc)} (2 MiB) uploaded.</b> v2 reuses c1 + c2 — version overhead is the changed chunk.` };
        break;
      }
      case 'move': {
        if (!rep) return warn('Upload report.pdf first.');
        const to = fileBy(s, 'prj');
        const F = fid(s, rep), P = fid(s, to);
        rep.par = 'prj';
        if (st === 0) W(s, 'pg', `UPDATE files SET parent_id = ${P}, updated_at = now() WHERE id = ${rep.n}  -- bytes do not move`);
        else {
          const db = st >= 5 ? 'sp' : st >= 3 ? 'citus' : 'pg';
          W(s, db, `BEGIN;  UPDATE files SET parent_id = '${P}', updated_at = now() WHERE id = '${F}';  -- uniqueness (owner, parent, name) checked by the index`);
          const ch = nextChange(s, 42, rep, 'move');
          W(s, db, `  INSERT INTO changes (owner_id, file_id, kind) VALUES (42, '${F}', 'move');  -- change_id ${ch}\nCOMMIT;`);
          if (st >= 3) { s.tuples.forEach((t) => { if (t.o === 'file:' + F && t.r === 'parent') t.s = 'folder:' + P; }); W(s, 'authz', `WRITE tuple ('file:${F}', parent, folder:${P}); DELETE old parent tuple`, 'a'); }
          if (st === 2) { W(s, 'redis', `DEL meta:${F}`); kafka(s, 'file-changes', F, '{move}'); }
          if (st >= 3) kafka(s, 'file-changes', F, '{move}');
        }
        s.banner = { tone: 'good', html: 'A move is <b>one row update</b> — no bytes copied, chunks untouched.' };
        break;
      }
      case 'share': {
        if (!rep) return warn('Upload report.pdf first.');
        if (st === 0) return (s.banner = { tone: 'bad', html: '<b>S0 has no sharing</b> — there is no ACL table. Carol would need Alice\'s password.' });
        const F = fid(s, rep);
        if (s.acl.find((a) => a.fk === 'rep')) return warn('Already shared with Carol.');
        s.acl.push({ fk: 'rep', who: 105, role: 'viewer' });
        if (st <= 2) {
          W(s, 'pg', `INSERT INTO file_acl (file_id, principal_type, principal_id, role) VALUES ('${F}', 'user', '105', 'viewer')`);
          const ch = nextChange(s, 42, rep, 'share');
          W(s, 'pg', `INSERT INTO changes (owner_id, file_id, kind) VALUES (42, '${F}', 'share');  -- change_id ${ch}`);
          if (st === 2) { W(s, 'redis', `DEL meta:${F}`); kafka(s, 'notifications', 'user:105', '{shared report.pdf}'); s.act.push({ who: 42, fk: 'rep', kind: 'share' }); W(s, 'pg', `INSERT INTO activity (owner_id, actor_id, file_id, kind) VALUES (42, 42, '${F}', 'share')`, 'a'); }
        } else {
          const db = st >= 5 ? 'sp' : 'citus';
          s.tuples.push({ o: 'file:' + F, r: 'viewer', s: 'user:105' });
          W(s, 'authz', `WRITE tuple ('file:${F}', viewer, user:105)  → zookie z-${s.tuples.length}`);
          W(s, db, `INSERT INTO shares_by_principal (principal_id, file_id, role) VALUES (105, '${F}', 'viewer');  -- ${st >= 5 ? 'Spanner, Carol\'s key range' : 'shard 41 = 105 % 64'}`);
          const c2 = nextChange(s, 105, rep, 'share');
          W(s, db, `INSERT INTO changes (owner_id, file_id, kind) VALUES (105, '${F}', 'share');  -- fan-out on write into Carol's own feed, change_id ${c2}`);
          kafka(s, 'file-changes', F, '{share}');
          kafka(s, 'notifications', 'user:105', '{shared report.pdf}');
        }
        s.banner = { tone: 'good', html: st <= 2 ? 'ACL row written; Carol\'s device only learns about it by <b>polling</b> her own listing.' : 'Tuple + <code>shares_by_principal</code> row (keyed by <b>Carol</b>) + a change in <b>Carol\'s</b> feed.' };
        break;
      }
      case 'shared': {
        if (st === 0) return (s.banner = { tone: 'bad', html: '<b>No such feature in S0.</b>' });
        if (!s.acl.length) return warn('Nothing shared with Carol yet — press 🔗 Share first.');
        if (st <= 2) {
          W(s, 'pg', `SELECT f.* FROM file_acl a JOIN files f ON f.id = a.file_id\nWHERE a.principal_id = '105' AND f.trashed_at IS NULL ORDER BY f.updated_at DESC LIMIT 50;\n  -- needs INDEX file_acl_principal (principal_type, principal_id); PK is (file_id, …) → without it: seq scan`, 'r');
        } else {
          W(s, st >= 5 ? 'sp' : 'citus', `SELECT file_id, role FROM shares_by_principal WHERE principal_id = 105 ORDER BY updated_at DESC LIMIT 50;  -- ONE shard (key = principal)`, 'r');
          W(s, 'citus', `SELECT * FROM files WHERE id IN (…)  -- via file_dir → owner shard(s): 1 hop, batched by shard`, 'r');
          W(s, 'authz', `Check(file:${fid(s, rep)}, viewer, user:105) for each row  → allowed`, 'r');
        }
        s.banner = { tone: 'good', html: st <= 2 ? 'One indexed join on one box.' : '<b>1 shard</b> for the list + 1 batched hop to owner shards — never a scatter over all 64.' };
        break;
      }
      case 'download': {
        if (!rep) return warn('Upload report.pdf first.');
        if (rep.tr) return warn('The file is in the trash.');
        const F = fid(s, rep);
        if (st === 0) { W(s, 'pg', `SELECT disk_path, size_bytes FROM files WHERE id = ${rep.n} AND owner_id = 42`, 'r'); W(s, 'disk', `stream /data/uploads/… through the app process (${szf(rep.size)})`, 'n'); }
        else if (st <= 2) {
          if (st === 2) W(s, 'redis', `GET meta:${F}  → miss`, 'r');
          W(s, 'pg', `SELECT v.object_key, v.size_bytes FROM files f JOIN file_versions v ON v.file_id = f.id AND v.version = f.head_version WHERE f.id = '${F}'`, 'r');
          W(s, 'obj', `sign GET ${'s3://drive-blobs/' + F + '/' + rep.ver} (TTL 5 min) → client downloads directly${st === 2 ? ' / CDN' : ''}`, 'n');
          if (st === 2) { s.redis['meta:' + F] = 'v' + rep.ver + '|42|report.pdf'; W(s, 'redis', `SET meta:${F} … EX 300`); }
        } else {
          const m = manOf(s, 'rep', rep.ver);
          const db = st >= 5 ? 'sp' : 'citus';
          W(s, db, `SELECT mc.idx, mc.chunk_id FROM files f JOIN file_versions v ON (v.file_id = f.id AND v.version = f.head_version)\nJOIN manifest_chunks mc ON mc.manifest_id = v.manifest_id WHERE f.id = '${F}' ORDER BY mc.idx;  -- ${m.ch.length} rows, 1 shard`, 'r');
          W(s, 'bt', `multiGet chunk index for ${m.ch.length} chunk ids → locations (${st >= 4 ? 'class, stripe, zone list' : 'node list'})`, 'r');
          W(s, 'obj', `sign ${m.ch.length} chunk GETs → client downloads in parallel (range / CDN edge), verifies SHA-256 per chunk`, 'n');
        }
        s.banner = { tone: 'good', html: st < 3 ? 'Single lookup → one object.' : 'Manifest read = one range on one shard; the chunks come from many nodes in parallel.' };
        break;
      }
      case 'sync': {
        const own = 42;
        const rows = s.chg.filter((x) => x.own === own && x.id > s.cur);
        const cur0 = s.cur;
        if (st === 0) { W(s, 'app', 'S0 has no change feed — the client re-lists the folder (GET /files?parent=…) and diffs it itself.', 'n'); W(s, 'pg', 'SELECT * FROM files WHERE owner_id = 42 ORDER BY updated_at DESC', 'r'); s.banner = { tone: 'warn', html: 'Polling the whole listing: cost grows with <i>folder size</i>, not with <i>what changed</i>.' }; break; }
        const db = st >= 5 ? 'sp' : st >= 3 ? 'citus' : 'pg';
        W(s, db, `SELECT change_id, file_id, kind FROM changes WHERE owner_id = 42 AND change_id > ${cur0} ORDER BY change_id LIMIT 500;\n  -- PK range scan (owner_id, change_id): ${rows.length} rows`, 'r');
        s.cur = rows.length ? rows[rows.length - 1].id : cur0;
        W(s, 'app', `→ ${rows.map((r) => `#${r.id} ${r.kind}`).join(', ') || 'nothing new'};  device B stores cursor = ${s.cur}`, 'n');
        if (st >= 4) { if (!s.devs.length) s.devs.push({ dev: 'alice-laptop', gw: 'gw-17', cur: 0 }, { dev: 'alice-phone', gw: 'gw-203', cur: 0 }); s.devs.forEach((d) => (d.cur = s.cur)); W(s, 'pres', `HSET sync:alice-laptop cursor ${s.cur} gateway gw-17  (presence store)`); }
        s.banner = { tone: 'good', html: `Cost ∝ changes since the cursor (<b>${rows.length}</b> rows), not the number of files.` };
        break;
      }
      case 'trash': {
        if (!rep) return warn('Upload report.pdf first.');
        if (rep.tr) return warn('Already trashed.');
        const F = fid(s, rep);
        rep.tr = 1;
        if (st === 0) {
          W(s, 'pg', `DELETE FROM files WHERE id = ${rep.n}`);
          W(s, 'disk', `unlink /data/uploads/${F.slice(0, 2)}/${F.slice(2, 4)}/${F}  — bytes freed immediately`);
          s.files = s.files.filter((f) => f !== rep);
          s.used[42] -= rep.size;
          s.banner = { tone: 'bad', html: '<b>Hard delete.</b> No trash, no undo — a mis-click loses the file forever.' };
        } else {
          const db = st >= 5 ? 'sp' : st >= 3 ? 'citus' : 'pg';
          W(s, db, `BEGIN;  UPDATE files SET trashed_at = now() WHERE id = '${F}';  -- tombstone (soft delete)`);
          const ch = nextChange(s, 42, rep, 'trash');
          W(s, db, `  INSERT INTO changes (owner_id, file_id, kind) VALUES (42, '${F}', 'trash');  -- change_id ${ch}\nCOMMIT;`);
          if (st === 2) { W(s, 'redis', `DEL meta:${F}`); kafka(s, 'file-changes', F, '{trash}'); kafka(s, 'index-requests', F, 'remove from index'); }
          if (st >= 3) { kafka(s, 'file-changes', F, '{trash}'); kafka(s, 'index-requests', F, 'remove from ES'); }
          s.banner = { tone: 'good', html: 'Soft delete: bytes and chunks are <b>untouched</b>; 30-day retention before purge.' };
        }
        break;
      }
      case 'age': {
        if (st < 4) return (s.banner = { tone: 'warn', html: 'Nothing to tier yet — S0–S3 keep everything on one class (3× replicated). Tiering arrives at S4.' });
        s.day += 90;
        const cs = Object.values(s.chunks).filter((k) => k.cls === 'hot' && !k.zero);
        if (!cs.length) return warn('No hot chunks to demote — upload something first.');
        const sid = 'st-' + (++s.seq.st);
        const db = 'bt';
        W(s, 'bt', `+90 days. Tiering job scans chunks with last_seen < now() - 90 d AND storage_class = 'hot'  → ${cs.length} chunks`, 'n');
        W(s, 'bt', `pack ${cs.length} chunks into stripe ${sid}; encode RS(10,4) → 14 shards across 14 racks / 3 zones`);
        cs.forEach((k) => { k.cls = 'warm'; k.ec = 'rs10_4'; k.stripe = sid; });
        s.stripes.push({ id: sid, scheme: 'rs10_4', shards: 14, n: cs.length, bytes: cs.reduce((a, k) => a + k.b, 0), state: 'sealed' });
        W(s, 'bt', `UPDATE chunk index SET storage_class='warm', ec_scheme='rs10_4', stripe_id='${sid}'  (${cs.length} rows) — only then delete the 3 hot replicas`);
        W(s, 'citus', `INSERT INTO stripes (stripe_id, scheme, shards, state) VALUES ('${sid}', 'rs10_4', ARRAY[14 locations], 'sealed')`);
        s.banner = { tone: 'good', html: 'Raw bytes drop from <b>3×</b> to <b>1.4×</b> for these chunks — the reason S4 exists.' };
        break;
      }
      case 'gc': {
        const tr = s.files.filter((f) => f.tr);
        if (st === 0) return (s.banner = { tone: 'warn', html: 'No GC at S0 — delete is immediate (and irreversible).' });
        if (tr.length) {
          s.day += 30;
          W(s, 'app', '+30 days: retention job purges files with trashed_at < now() - 30 d', 'n');
          tr.forEach((f) => {
            const F = fid(s, f);
            const vs = s.vers.filter((v) => v.fk === f.k);
            if (st <= 2) {
              W(s, 'pg', `DELETE FROM file_versions WHERE file_id = '${F}';  DELETE FROM file_acl WHERE file_id = '${F}';  DELETE FROM files WHERE id = '${F}'`);
              vs.forEach((v) => W(s, 'obj', `DELETE s3://drive-blobs/${F}/${v.v}  (${szf(v.size)} freed)`));
              s.vers = s.vers.filter((v) => v.fk !== f.k);
              s.sess = s.sess.filter((x) => x.fk !== f.k);
              s.prev = s.prev.filter((x) => x.fk !== f.k);
              if (st === 2) s.outbox.push({ id: ++s.seq.st, type: 'file.purged', fk: f.k, v: 0, pub: 1 });
            } else {
              const db = st >= 5 ? 'sp' : 'citus';
              W(s, db, `BEGIN;  -- purge ${f.name}: ${vs.length} versions`);
              vs.forEach((v) => {
                const m = s.mans.find((x) => x.id === v.man);
                W(s, db, `  DELETE FROM manifest_chunks WHERE manifest_id = '${m.id}';  DELETE FROM manifests WHERE manifest_id = '${m.id}';`);
                m.ch.forEach((id) => {
                  const k = s.chunks[chunkKey(s, f.own, id)];
                  k.ref--;
                  if (k.ref === 0) {
                    if (st === 3) { W(s, 'bt', `ref ${cid6(id)} → 0  ⇒ delete chunk NOW (S3 has no grace window — races with a concurrent dedup, see scenario)`, 'x'); k.dead = 1; }
                    else { k.zero = s.day; s.gc.push({ key: chunkKey(s, f.own, id), id, at: s.day }); W(s, 'bt', `ref ${cid6(id)} → 0  ⇒ INSERT gc_candidates (first_zero_ref_at = day ${s.day}); NOT deleted yet`); }
                  } else W(s, 'bt', `ref ${cid6(id)} → ${k.ref}  (still referenced — chunk stays)`);
                });
              });
              W(s, db, `  DELETE FROM file_versions WHERE file_id = '${F}';  DELETE FROM files WHERE id = '${F}';  DELETE FROM shares / tuples for file;\nCOMMIT;`);
              s.vers = s.vers.filter((v) => v.fk !== f.k);
              s.mans = s.mans.filter((m) => m.fk !== f.k);
              s.tuples = s.tuples.filter((t) => t.o !== 'file:' + F);
              s.acl = s.acl.filter((a) => a.fk !== f.k);
              s.chg = s.chg.filter((x) => x.fk !== f.k || true);
              Object.keys(s.chunks).forEach((k) => { if (s.chunks[k].dead) delete s.chunks[k]; });
            }
            s.used[f.own] -= vs.reduce((a, v) => a + v.size, 0);
            s.files = s.files.filter((x) => x !== f);
          });
          s.banner = st <= 2 ? { tone: 'good', html: 'Whole objects deleted; space reclaimed. Simple — because nothing is shared.' }
            : st === 3 ? { tone: 'warn', html: 'Chunks with ref 0 deleted <b>immediately</b>. Works… until a dedup upload races it (see scenarios).' }
              : { tone: 'good', html: 'Refcounts dropped; zero-ref chunks are only <b>candidates</b>. Press 🧹 GC again after the 7-day grace.' };
          break;
        }
        if (s.gc.length) {
          s.day += 7;
          W(s, 'app', '+7 days: sweeper — re-check refcount, then delete (mark-and-sweep + grace)', 'n');
          s.gc.forEach((g) => {
            const k = s.chunks[g.key];
            if (k && k.ref === 0) { W(s, 'bt', `re-read ref ${cid6(g.id)} = 0 and last_seen older than grace → delete chunk bytes + index row`); delete s.chunks[g.key]; }
            else W(s, 'bt', `ref ${cid6(g.id)} = ${k ? k.ref : '?'} → resurrected by a newer upload; drop candidate`, 'n');
          });
          W(s, 'citus', `DELETE FROM gc_candidates WHERE chunk_id IN (…${s.gc.length})`);
          s.gc = [];
          s.banner = { tone: 'good', html: 'Swept after the grace window — a dedup that arrived meanwhile would have <b>resurrected</b> the chunk.' };
          break;
        }
        W(s, 'app', 'Nothing to purge and no GC candidates — trash a file first.', 'n');
        s.banner = { tone: 'warn', html: 'Nothing to collect. Trash the file (🗑️), then press GC.' };
        break;
      }
      default: break;
    }
    if (st >= 1 && act !== 'sync' && act !== 'shared' && act !== 'download' && act !== 'age') { /* writes already logged */ }
    return null;
  }

  /* diff snapshot for row flashing */
  function snapshot(s) {
    const out = {};
    views(s).forEach((v) => { out[v.name] = {}; v.rows.forEach((r) => (out[v.name][r.slice(0, v.kn || 1).join('|')] = r.join('¦'))); });
    return out;
  }

  /* ================================================================== */
  /* Views: what the stores look like at each stage                      */
  /* ================================================================== */
  const nodesOf = (h) => {
    const a = sim.fnv1a(h);
    return 'n' + (a % 40) + ',n' + ((a >> 5) % 40 + 40) + ',n' + ((a >> 11) % 40 + 80);
  };
  const T0 = (db, name, cols, rows, kn, note) => ({ db, name, cols, rows, kn: kn || 1, note: note || '' });

  function views(s) {
    const st = s.stage, V = [];
    const fl = s.files.slice().sort((a, b) => a.n - b.n);
    const fil = (f) => fid(s, f);
    const trashed = (f) => (f.tr ? 'day ' + s.day : 'NULL');
    if (st === 0) {
      V.push(T0('pg', 'users', ['id', 'email', 'quota_bytes', 'used_bytes'], Object.keys(U).map((id) => [id, U[id].e, '16106127360', String(s.used[id])])));
      V.push(T0('pg', 'files', ['id', 'owner_id', 'parent_id', 'name', 'is_folder', 'size_bytes', 'disk_path'], fl.map((f) => [String(f.n), String(f.own), par(s, f), f.name, f.dir ? 't' : 'f', f.dir ? 'NULL' : String(f.size), f.dir ? 'NULL' : `/data/uploads/${f.u.slice(0, 2)}/${f.u.slice(2, 4)}/${f.u}`])));
      V.push(T0('disk', 'local disk', ['path', 'size'], fl.filter((f) => !f.dir).map((f) => [`/data/uploads/${f.u.slice(0, 2)}/${f.u.slice(2, 4)}/${f.u}`, szf(f.size)]), 1, 'single volume, no copy'));
      return V;
    }
    V.push(T0(st >= 5 ? 'sp' : st >= 3 ? 'citus' : 'pg', st >= 5 ? 'Files' : 'files',
      st >= 5 ? ['id', 'owner_id', 'parent_id', 'name', 'head_ver', 'size_bytes', 'trashed_at', 'home_region', 'cell_id'] : ['id', 'owner_id', 'parent_id', 'name', 'head_version', 'size_bytes', 'trashed_at'],
      fl.map((f) => {
        const r = [fil(f), String(f.own) + (st >= 3 && st < 5 ? ' (sh ' + shardOf(f.own) + ')' : ''), par(s, f), f.name, String(f.ver), f.dir ? 'NULL' : String(f.size), trashed(f)];
        if (st >= 5) r.push(U[f.own].reg, 'cell-' + U[f.own].reg.slice(0, 2) + '-1');
        return r;
      }), 1));
    if (st <= 2) {
      V.push(T0('pg', 'file_versions', ['file_id', 'version', 'size_bytes', 'object_key', 'created_by'], s.vers.map((v) => [fil(fileBy(s, v.fk)), String(v.v), String(v.size), `s3://drive-blobs/${fil(fileBy(s, v.fk))}/${v.v}`, String(v.who)]), 2));
      V.push(T0('pg', 'upload_sessions', ['id', 'file_id', 'total_bytes', 'state'], s.sess.map((x) => [x.id, fil(fileBy(s, x.fk)), String(x.total), x.state])));
      V.push(T0('pg', 'file_acl', ['file_id', 'principal', 'role'], s.acl.map((a) => [fil(fileBy(s, a.fk)), 'user:' + a.who, a.role]), 2));
      V.push(T0('pg', 'changes', ['owner_id', 'change_id', 'file_id', 'kind'], s.chg.map((x) => [String(x.own), String(x.id), fil(fileBy(s, x.fk)), x.kind]), 2));
      V.push(T0('obj', 'object store', ['key', 'size'], s.vers.map((v) => [`drive-blobs/${fil(fileBy(s, v.fk))}/${v.v}`, szf(v.size)]), 1, 'whole objects, 3× replicated inside the store'));
      if (st === 2) {
        V.push(T0('pg', 'outbox', ['id', 'type', 'file', 'published'], s.outbox.map((o) => [String(o.id), o.type, fil(fileBy(s, o.fk) || { u: '—', n: 0 }), o.pub ? 't' : 'f'])));
        const rd = Object.keys(s.redis).map((k) => [k, s.redis[k], '300 s']);
        [42, 77].forEach((w) => { const n = s.vers.filter((v) => v.who === w).length; if (n) rd.push(['rl:' + w, String(n), '60 s']); });
        V.push(T0('redis', 'redis keys', ['key', 'value', 'TTL'], rd));
        V.push(T0('pg', 'previews', ['file_id', 'version', 'kind', 'state'], s.prev.map((p) => [fil(fileBy(s, p.fk)), String(p.v), p.kind, 'ready']), 2));
        V.push(T0('kafka', 'kafka (last 8)', ['offset', 'topic', 'key', 'msg'], s.kafka.slice(-8).map((k) => [String(k.off), k.topic, k.key, k.msg])));
      }
      return V;
    }
    const dbn = st >= 5 ? 'sp' : 'citus';
    V.push(T0(dbn, st >= 5 ? 'FileVersions' : 'file_versions', ['file_id', 'version', 'manifest_id', 'size_bytes', 'created_by'], s.vers.map((v) => [fil(fileBy(s, v.fk)), String(v.v), v.man, String(v.size), String(v.who)]), 2));
    V.push(T0(dbn, st >= 5 ? 'Manifests' : 'manifests', ['manifest_id', 'file_id', 'version', 'chunk_count', 'bytes'], s.mans.map((m) => [m.id, fil(fileBy(s, m.fk)), String(m.v), String(m.ch.length), String(m.ch.reduce((a, id) => a + CH[id][1], 0))])));
    const mcr = [];
    s.mans.forEach((m) => m.ch.forEach((id, i) => mcr.push([m.id, String(i), cid6(id)])));
    V.push(T0(dbn, st >= 5 ? 'ManifestChunks' : 'manifest_chunks', ['manifest_id', 'idx', 'chunk_id'], mcr, 2));
    V.push(T0(dbn, 'file_dir', ['file_id', 'owner_id', 'shard'], (s.dir || []).filter((k) => fileBy(s, k)).map((k) => { const f = fileBy(s, k); return [fil(f), String(f.own), String(shardOf(f.own))]; }), 1, 'global directory'));
    V.push(T0(dbn, 'shares_by_principal', ['principal_id', 'file_id', 'role'], s.acl.map((a) => [String(a.who), fil(fileBy(s, a.fk)), a.role]), 2, 'sharded by principal'));
    V.push(T0(dbn, 'changes', ['owner_id', 'change_id', 'file_id', 'kind'], s.chg.map((x) => [String(x.own), String(x.id), fil(fileBy(s, x.fk)), x.kind]), 2));
    const ck = Object.keys(s.chunks).sort();
    const ccols = st >= 5 ? ['row key', 'refcount', 'bytes', 'class', 'ec_scheme', 'stripe', 'replica_region'] : st >= 4 ? ['row key (chunk_id)', 'refcount', 'bytes', 'storage_class', 'ec_scheme', 'stripe_id'] : ['row key (chunk_id)', 'refcount', 'bytes', 'location', 'last_seen'];
    V.push(T0('bt', st >= 5 ? 'chunk index (per region)' : 'chunk index', ccols, ck.map((k) => {
      const x = s.chunks[k];
      const base = [st >= 5 ? k.replace('|', ' / ') + '…' : cid6(x.id), String(x.ref), String(x.b)];
      if (st >= 5) return base.concat([x.cls, x.ec, x.stripe || '—', x.reg === 'europe-west1' ? 'europe-north1' : 'us-west1']);
      if (st >= 4) return base.concat([x.cls, x.ec, x.stripe || '—']);
      return base.concat([nodesOf(x.h), 'day ' + x.born]);
    })));
    if (st >= 4) {
      V.push(T0('bt', 'stripes', ['stripe_id', 'scheme', 'shards', 'chunks', 'bytes', 'state'], s.stripes.map((x) => [x.id, x.scheme, String(x.shards), String(x.n), String(x.bytes), x.state])));
      V.push(T0('bt', 'gc_candidates', ['chunk_id', 'first_zero_ref_at', 'grace_until'], s.gc.map((g) => [cid6(g.id), 'day ' + g.at, 'day ' + (g.at + 7)])));
      V.push(T0(dbn, 'quotas', ['principal', 'used', 'limit'], Object.keys(U).map((id) => ['user:' + id, String(s.used[id]), '16106127360'])));
      V.push(T0('pres', 'sync presence', ['device', 'gateway', 'last_cursor'], s.devs.map((d) => [d.dev, d.gw, String(d.cur)])));
    }
    V.push(T0('authz', st >= 5 ? 'RelationTuples' : 'relation tuples', ['object', 'relation', 'subject'], s.tuples.map((t) => [t.o, t.r, t.s]), 3));
    V.push(T0('es', 'elasticsearch files', ['file_id', 'name', 'acl_principals'], s.files.filter((f) => !f.dir && !f.tr).map((f) => [fil(f), f.name, '[user:' + f.own + (s.acl.find((a) => a.fk === f.k) ? ',user:105' : '') + ']'])));
    V.push(T0('kafka', 'kafka (last 6)', ['offset', 'topic', 'key', 'msg'], s.kafka.slice(-6).map((k) => [String(k.off), k.topic, k.key, k.msg])));
    return V;
  }

  function renderViewsHTML(s, flash) {
    const snap = flash ? s.snap : {};
    return views(s).map((v) => {
      const pv = snap[v.name] || {};
      const rows = v.rows.map((r) => {
        const key = r.slice(0, v.kn || 1).join('|');
        const j = r.join('¦');
        const cls = !flash ? '' : pv[key] === undefined ? 'dx-ins' : pv[key] !== j ? 'dx-upd' : '';
        return `<tr class="${cls}">${r.map((x) => `<td>${esc(x)}</td>`).join('')}</tr>`;
      }).join('');
      const d = DBS[v.db];
      return `<div class="dx-card" style="--dbc:${d[1]}"><div class="dx-card-h"><span class="dx-db">${d[0]}</span><b>${esc(v.name)}</b> <span class="dim small">${v.rows.length} row${v.rows.length === 1 ? '' : 's'}${v.note ? ' · ' + esc(v.note) : ''}</span></div>
        <div class="dx-tw"><table class="dx-t"><thead><tr>${v.cols.map((x) => `<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${rows || `<tr><td colspan="${v.cols.length}" class="dim">(empty)</td></tr>`}</tbody></table></div></div>`;
    }).join('');
  }
  const logHTML = (entries) => entries.map((e) => `<div class="dx-st dx-k-${e.k}" style="--dbc:${DBS[e.db] ? DBS[e.db][1] : '#64748b'}"><span class="dx-db">${DBS[e.db] ? DBS[e.db][0] : '🖥️ app'}</span><pre>${esc(e.t)}</pre></div>`).join('');

  const SCRIPT = ['upload', 'dup', 'edit', 'move', 'share'];
  function scripted(stage) {
    const s = freshState(stage);
    const all = [];
    SCRIPT.concat(stage >= 4 ? ['age'] : []).forEach((a) => { exec(s, a); all.push.apply(all, s.log); });
    s.log = all;
    return s;
  }

  /* ================================================================== */
  /* ERD / store-map engine (SVG, diff-highlighted vs previous stage)    */
  /* ================================================================== */
  // column markers: * PK, + new column, - removed, ~ changed
  const T = (n, st, cols, x) => Object.assign({ n, st, cols }, x || {});
  const G = (label, db, tables) => ({ label, db, tables });
  const ERD = [
    { // S0
      cols: [
        [G('Postgres · same VM', 'pg', [
          T('users', 'new', ['*id BIGSERIAL', 'email UNIQUE', 'quota_bytes, used_bytes']),
          T('files', 'new', ['*id BIGSERIAL', 'owner_id, parent_id', 'name, is_folder', 'size_bytes, mime', 'disk_path', 'idx (owner_id, parent_id, name)']),
        ])],
        [G('Local disk · same VM', 'disk', [T('/data/uploads/ab/cd/<uuid>', 'new', ['one file per upload', 'no copy, no versions', 'full disk = outage'], { v: 'local disk' })])],
      ],
      edges: [['files', '/data/uploads/ab/cd/<uuid>', 'disk_path']],
    },
    { // S1
      cols: [
        [G('Postgres · one primary', 'pg', [
          T('files', 'changed', ['*id UUID', 'owner_id, parent_id, name', '+head_version, trashed_at', '~size_bytes (of head)', 'UNIQUE (owner,parent,name) WHERE live']),
          T('file_versions', 'new', ['*file_id, *version', 'size_bytes, sha256', 'object_key', 'created_by'], { child: 1 }),
          T('upload_sessions', 'new', ['*id UUID', 'file_id, owner_id', 'total_bytes, chunk_size', 'received_bitmap', 'state, expires_at']),
        ])],
        [G('Postgres · sharing & sync', 'pg', [
          T('file_acl', 'new', ['*file_id, *principal', 'role viewer|commenter|editor']),
          T('changes', 'new', ['*owner_id, *change_id', 'file_id, kind', 'sync cursor = change_id']),
          T('users', 'same', ['*id', 'quota_bytes, used_bytes']),
        ])],
        [G('Object store (S3/GCS)', 'obj', [T('drive-blobs/{file_id}/{ver}', 'moved', ['whole object per version', 'multipart upload parts', 'signed URLs'], { from: 'local disk', v: 'object store' })])],
      ],
      edges: [['file_versions', 'drive-blobs/{file_id}/{ver}', 'object_key']],
    },
    { // S2
      cols: [
        [G('Postgres primary', 'pg', [
          T('files', 'changed', ['*id UUID', '… as S1', '+thumb_state, scan_state']),
          T('file_versions', 'same', ['*file_id, *version', 'object_key'], { child: 1 }),
          T('outbox', 'new', ['*id', 'type, payload', 'published'], { v: 'outbox' }),
          T('previews', 'new', ['*file_id, *version, *kind', 'object_key, state']),
          T('activity', 'new', ['*owner_id, *ts', 'actor_id, file_id, kind']),
        ]), G('2 read replicas', 'pg', [T('replica reads', 'new', ['listings, Shared-with-me', 'lag ≤ 2 s', 'min_change_id token'])])],
        [G('Redis', 'redis', [T('upl:{upload_id}', 'new', ['received chunk set', 'TTL 24 h'], { v: 'redis keys' }), T('meta:{file_id}', 'new', ['hot metadata', 'TTL 5 min'], { v: 'redis keys' }), T('rl:{user}', 'new', ['rate-limit counters'], { v: 'redis keys' })]),
          G('Postgres · unchanged', 'pg', [T('changes, file_acl, upload_sessions', 'same', ['as S1'])])],
        [G('Kafka', 'kafka', [T('file-changes', 'new', ['key file_id'], { v: 'kafka (last 8)' }), T('scan-requests', 'new', ['key file_id']), T('preview-requests', 'new', ['key file_id']), T('index-requests', 'new', ['key file_id']), T('notifications', 'new', ['key user_id'])])],
        [G('Object store + CDN', 'obj', [T('drive-blobs/…', 'same', ['whole objects'], { v: 'object store' }), T('thumbs/…', 'new', ['preview renditions'])]), G('CDN', 'cdn', [T('edge cache', 'new', ['download GETs', 'signed URL aware'])])],
      ],
      edges: [['outbox', 'file-changes', 'relay'], ['files', 'replica reads', 'WAL']],
    },
    { // S3
      cols: [
        [G('Sharded SQL · 64 shards · key owner_id', 'citus', [
          T('files', 'moved', ['*id UUID', 'owner_id (shard key)', 'parent_id, name', 'head_version'], { v: 'files' }),
          T('file_versions', 'changed', ['*file_id, *version', '~manifest_id (was object_key)', 'size_bytes'], { child: 1 }),
          T('manifests', 'new', ['*manifest_id', 'file_id, version', 'chunk_count, bytes'], { child: 1 }),
          T('manifest_chunks', 'new', ['*manifest_id, *idx', 'chunk_id → index'], { child: 1 }),
          T('changes', 'moved', ['*owner_id, *change_id', 'file_id, kind']),
        ])],
        [G('Directory & shares', 'citus', [
          T('file_dir', 'new', ['*file_id', 'owner_id, shard'], { v: 'file_dir' }),
          T('shares_by_principal', 'new', ['*principal_id, *file_id', 'role · shard key principal'], { v: 'shares_by_principal' }),
        ]), G('Authz (Zanzibar)', 'authz', [T('relation tuples', 'new', ['(object, relation, subject)', 'file:f1 viewer user:105'], { v: 'relation tuples' })])],
        [G('Chunk index · Bigtable / Cassandra', 'bt', [T('chunk index', 'new', ['*row key = chunk_id (sha256)', 'refcount, bytes', 'location{nodes}, last_seen'], { v: 'chunk index' })]),
          G('Chunk store (object storage)', 'obj', [T('gs://chunks/ab/cdef…', 'changed', ['content-addressed', 'immutable, 3× replicated'])])],
        [G('Kafka', 'kafka', [T('file-changes · notifications', 'changed', ['+ per-user change log'], { v: 'kafka (last 6)' })]),
          G('Elasticsearch', 'es', [T('files index', 'new', ['name, content_text, mime', 'acl_principals[], owner'], { v: 'elasticsearch files' })])],
      ],
      edges: [['manifest_chunks', 'chunk index', 'chunk_id'], ['file_dir', 'files', 'lookup'], ['shares_by_principal', 'file_dir', 'then']],
    },
    { // S4
      cols: [
        [G('Sharded SQL · 256 shards', 'citus', [
          T('files, versions, manifests …', 'same', ['as S3 (resharded 64 → 256)']),
          T('quotas', 'new', ['*principal', 'used, limit'], { v: 'quotas' }),
          T('stripes', 'new', ['*stripe_id', 'scheme rs10_4', 'shards[14], state'], { v: 'stripes' }),
        ])],
        [G('Chunk index', 'bt', [
          T('chunk index', 'changed', ['*chunk_id', 'refcount, bytes', '+storage_class hot|warm|cold', '+ec_scheme 3x|rs10_4', '+stripe_id, shard_locations[]'], { v: 'chunk index' }),
          T('gc_candidates', 'new', ['*chunk_id', 'first_zero_ref_at', 'grace 7 days'], { v: 'gc_candidates' }),
        ])],
        [G('Tiered chunk store', 'obj', [T('hot · SSD · 3× replicas', 'new', ['small/recent chunks']), T('warm · HDD · RS(10,4) 1.4×', 'new', ['> 90 d untouched']), T('cold · RS(14,4) / archive', 'new', ['> 1 y'])])],
        [G('Sync fleet', 'pres', [T('sync presence', 'new', ['device → gateway', 'last_cursor'], { v: 'sync presence' })]), G('Authz · ES · Kafka', 'authz', [T('tuples · files index', 'same', ['as S3'], { v: 'relation tuples' })])],
      ],
      edges: [['chunk index', 'stripes', 'stripe_id'], ['gc_candidates', 'chunk index', 'sweep']],
    },
    { // S5
      cols: [
        [G('Spanner · global (multi-region)', 'sp', [
          T('Files', 'moved', ['*FileId', 'OwnerId, ParentId, Name', '+HomeRegion, +CellId', 'HeadVer, TrashedAt'], { v: 'Files' }),
          T('FileVersions', 'moved', ['*FileId, *Version', 'ManifestId'], { child: 1, v: 'FileVersions' }),
          T('Manifests', 'moved', ['*FileId, *ManifestId', 'ChunkCount, Bytes'], { child: 1, v: 'Manifests' }),
          T('ManifestChunks', 'moved', ['*…, *Idx', 'ChunkId'], { child: 1, v: 'ManifestChunks' }),
        ])],
        [G('Spanner · global', 'sp', [
          T('RelationTuples', 'moved', ['*Namespace, *ObjectId', '*Relation, *Subject', 'commit ts = zookie'], { v: 'RelationTuples' }),
          T('SharesByPrincipal', 'moved', ['*PrincipalId, *FileId', 'Role'], { v: 'shares_by_principal' }),
          T('Changes · Quotas · FileDir', 'moved', ['change log per owner', 'quota rows, directory'], { v: 'changes' }),
        ])],
        [G('Home region europe-west1 · 3 zones', 'bt', [T('chunk index (regional)', 'changed', ['*chunk_id', 'refcount, class, stripe', '+replica_region'], { v: 'chunk index (per region)' }), T('EC stripes ×3 zones', 'changed', ['RS(10,4) across zones', 'hot = 3× in-zone'])]),
          G('Paired region europe-north1', 'bt2', [T('geo-replica', 'new', ['async EC copy', 'RPO ≈ minutes'])])],
        [G('Per region · per cell', 'kafka', [T('Kafka · ES · sync fleet', 'changed', ['regional topics', 'indexed in home region'], { v: 'kafka (last 6)' })]), G('Residency', 'cache', [T('org policy', 'new', ['EU data stays in EU', 'no cross-region dedup'])])],
      ],
      edges: [['chunk index (regional)', 'geo-replica', 'async'], ['ManifestChunks', 'chunk index (regional)', 'chunk_id']],
    },
  ];
  const ST_STYLE = { new: ['#22c55e', 'NEW'], moved: ['#a78bfa', 'MOVED'], changed: ['#eab308', 'CHANGED'], same: ['#334155', ''] };
  let erdSeq = 0;
  function erdSVG(stage) {
    const spec = ERD[stage];
    const W = 1000, gap = 14, n = spec.cols.length;
    const colW = (W - 20 - gap * (n - 1)) / n;
    const boxes = {}, parts = [];
    let H = 0;
    const id = 'erd' + ++erdSeq;
    const cw = 6.1;
    spec.cols.forEach((groups, ci) => {
      const cx = 10 + ci * (colW + gap);
      let y = 6;
      groups.forEach((g) => {
        const gy = y, gc = DBS[g.db][1];
        y += 22;
        const inner = [];
        g.tables.forEach((t) => {
          const indent = t.child ? 16 : 0;
          const bx = cx + 8 + indent, bw = colW - 16 - indent;
          const lines = (t.from ? 1 : 0) + t.cols.length;
          const bh = 20 + lines * 13 + 5;
          const ss = ST_STYLE[t.st] || ST_STYLE.same;
          const maxc = Math.floor((bw - 12) / cw);
          let ty = y + 32;
          const rows = [];
          if (t.from) { rows.push(`<text x="${bx + 6}" y="${ty}" class="e-from">${esc(trunc('← from ' + t.from, maxc))}</text>`); ty += 13; }
          t.cols.forEach((col) => {
            const m = /^([*+\-~]*)(.*)$/.exec(col);
            const f = m[1], txt = m[2];
            const cls = f.includes('+') ? 'e-add' : f.includes('-') ? 'e-del' : f.includes('~') ? 'e-chg' : f.includes('*') ? 'e-pk' : 'e-col';
            const pre = f.includes('+') ? '+ ' : f.includes('-') ? '− ' : f.includes('*') ? '⚷ ' : f.includes('~') ? '~ ' : '  ';
            rows.push(`<text x="${bx + 6}" y="${ty}" class="${cls}">${esc(trunc(pre + txt, maxc))}</text>`);
            ty += 13;
          });
          const bw2 = ss[1].length * 6.4 + 6;
          const badge = ss[1] ? `<rect x="${bx + bw - bw2 - 4}" y="${y + 4}" width="${bw2}" height="13" rx="3" fill="${ss[0]}"/><text x="${bx + bw - bw2 - 1}" y="${y + 14}" class="e-badge">${ss[1]}</text>` : '';
          const tmax = Math.floor((bw - 12 - (ss[1] ? bw2 + 6 : 0)) / 6.6);
          inner.push(`<g class="e-box" data-v="${esc(t.v || t.n)}" data-db="${g.db}">${t.child ? `<path d="M${bx - 10} ${y - 6} V${y + 11} H${bx}" class="e-child"/>` : ''}
            <rect x="${bx}" y="${y}" width="${bw}" height="${bh}" rx="6" class="e-rect" style="stroke:${ss[0]}" ${t.st !== 'same' ? 'stroke-width="2"' : ''}/>
            <rect x="${bx}" y="${y}" width="${bw}" height="20" rx="6" fill="${gc}" fill-opacity="0.22"/>
            <text x="${bx + 6}" y="${y + 14}" class="e-title">${esc(trunc(t.n, tmax))}</text>${badge}${rows.join('')}</g>`);
          boxes[t.n] = { x: bx, y, w: bw, h: bh, ci };
          y += bh + 8;
        });
        parts.push(`<rect x="${cx}" y="${gy}" width="${colW}" height="${y - gy + 2}" rx="9" class="e-group" style="stroke:${gc}"/><text x="${cx + 8}" y="${gy + 15}" class="e-glabel" style="fill:${gc}">${esc(trunc(g.label, Math.floor((colW - 14) / 6.3)))}</text>` + inner.join(''));
        y += 12;
      });
      H = Math.max(H, y);
    });
    const edges = (spec.edges || []).map(([a, b, label]) => {
      const A = boxes[a], B = boxes[b];
      if (!A || !B) return '';
      const y1 = A.y + Math.min(A.h / 2, 28), y2 = B.y + Math.min(B.h / 2, 28);
      let x1, x2, d;
      if (A.ci === B.ci) { x1 = A.x + A.w; x2 = B.x + B.w; d = `M${x1} ${y1} C${x1 + 40} ${y1}, ${x2 + 40} ${y2}, ${x2 + 2} ${y2}`; }
      else if (A.ci < B.ci) { x1 = A.x + A.w; x2 = B.x; d = `M${x1} ${y1} C${x1 + 40} ${y1}, ${x2 - 40} ${y2}, ${x2 - 2} ${y2}`; }
      else { x1 = A.x; x2 = B.x + B.w; d = `M${x1} ${y1} C${x1 - 40} ${y1}, ${x2 + 40} ${y2}, ${x2 + 2} ${y2}`; }
      const mx = (x1 + x2) / 2 + (A.ci === B.ci ? 30 : 0), my = (y1 + y2) / 2, lw = label.length * 6 + 8;
      return `<path d="${d}" class="e-edge" marker-end="url(#${id}-ar)"/><rect x="${mx - lw / 2}" y="${my - 8}" width="${lw}" height="14" rx="3" class="e-elbg"/><text x="${mx}" y="${my + 3}" class="e-elabel" text-anchor="middle">${esc(label)}</text>`;
    }).join('');
    return `<svg class="erd" viewBox="0 0 ${W} ${H + 4}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Store map for stage S${stage}"><defs><marker id="${id}-ar" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="#94a3b8"/></marker></defs>${parts.join('')}${edges}</svg>`;
  }
  const ERD_LEGEND = `<div class="erd-legend"><span><i style="background:#22c55e"></i>new table/store</span><span><i style="background:#a78bfa"></i>moved to another store</span><span><i style="background:#eab308"></i>changed</span><span><i style="background:#334155"></i>unchanged</span><span class="e-pk">⚷ primary key</span><span class="e-add">+ new column</span></div>`;

  /* ================================================================== */
  /* Styles                                                              */
  /* ================================================================== */
  const P = '.m-database-at-every-stage';
  const STYLE = `<style>
    ${P} svg.erd { width: 100%; height: auto; display: block; background: #070b16; border: 1px solid var(--border); border-radius: 10px; margin: 10px 0 4px; }
    ${P} .e-group { fill: #0b1224; stroke-opacity: .55; stroke-width: 1.2; }
    ${P} .e-glabel { font: 700 11px var(--mono); }
    ${P} .e-rect { fill: #0f172a; }
    ${P} .e-title { font: 700 11.5px var(--mono); fill: #e2e8f0; }
    ${P} .e-col { font: 10.5px var(--mono); fill: #94a3b8; }
    ${P} .e-pk { font: 700 10.5px var(--mono); fill: #fde68a; color: #fde68a; }
    ${P} .e-add { font: 700 10.5px var(--mono); fill: #4ade80; color: #4ade80; }
    ${P} .e-del { font: 10.5px var(--mono); fill: #f87171; }
    ${P} .e-chg { font: 10.5px var(--mono); fill: #facc15; }
    ${P} .e-from { font: italic 10px var(--mono); fill: #c4b5fd; }
    ${P} .e-badge { font: 800 9.5px var(--mono); fill: #0b1020; }
    ${P} .e-child { stroke: #64748b; fill: none; stroke-width: 1.2; }
    ${P} .e-edge { stroke: #94a3b8; fill: none; stroke-width: 1.3; stroke-dasharray: 4 3; }
    ${P} .e-elbg { fill: #111a2e; stroke: #334155; }
    ${P} .e-elabel { font: 10px var(--mono); fill: #cbd5e1; }
    ${P} .e-box.hot .e-rect { fill: #3b2a0a; stroke: #f97316 !important; stroke-width: 3; }
    ${P} .e-box.hot .e-title { fill: #fdba74; }
    ${P} .erd-legend { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 12px; color: var(--muted); margin: 4px 0 10px; }
    ${P} .erd-legend i { display: inline-block; width: 11px; height: 11px; border-radius: 3px; margin-right: 5px; vertical-align: -1px; }
    ${P} .dx-stagebar { display: flex; gap: 6px; flex-wrap: wrap; }
    ${P} .dx-stagebar .btn.on { border-color: var(--accent); background: #1e3a8a; }
    ${P} .dx-acts { display: flex; flex-wrap: wrap; gap: 6px; }
    ${P} .dx-clients { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 8px 0; }
    ${P} .dx-client { border: 1px solid var(--border); border-radius: 8px; background: #0a1122; padding: 6px 10px; font-size: 13px; min-width: 0; }
    ${P} .dx-client .who { font-weight: 700; font-size: 12px; }
    ${P} .dx-main { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr); gap: 12px; align-items: start; }
    @media (max-width: 1100px) { ${P} .dx-main { grid-template-columns: 1fr; } }
    ${P} .dx-stores { display: grid; grid-template-columns: 1fr; gap: 8px; }
    ${P} .dx-stores.two { grid-template-columns: 1fr 1fr; }
    @media (max-width: 900px) { ${P} .dx-stores.two { grid-template-columns: 1fr; } }
    ${P} .dx-card { border: 1px solid var(--border); border-left: 3px solid var(--dbc); border-radius: 8px; background: #0a1122; overflow: hidden; }
    ${P} .dx-card-h { padding: 4px 8px; font-size: 12.5px; background: #0f1930; }
    ${P} .dx-db { font-size: 11px; font-weight: 700; color: var(--dbc); margin-right: 4px; white-space: nowrap; }
    ${P} .dx-tw { overflow-x: auto; }
    ${P} table.dx-t { border-collapse: collapse; width: 100%; font: 11.5px var(--mono); }
    ${P} table.dx-t th { text-align: left; color: #93c5fd; font-weight: 600; padding: 3px 7px; border-bottom: 1px solid var(--border); white-space: nowrap; }
    ${P} table.dx-t td { padding: 3px 7px; border-bottom: 1px solid #16213a; white-space: nowrap; color: #cbd5e1; }
    ${P} tr.dx-ins td { background: #14532d88; color: #dcfce7; animation: dxflash 1.6s ease-out; }
    ${P} tr.dx-upd td { background: #713f1288; color: #fef3c7; animation: dxflash 1.6s ease-out; }
    @keyframes dxflash { 0% { box-shadow: inset 0 0 0 2px #f97316; } 100% { box-shadow: none; } }
    ${P} .dx-log { max-height: 640px; overflow-y: auto; border: 1px solid var(--border); border-radius: 8px; background: #070b16; padding: 6px; }
    ${P} .dx-st { border-left: 3px solid var(--dbc); margin: 0 0 6px; padding: 3px 6px; background: #0b1224; border-radius: 4px; }
    ${P} .dx-st pre { margin: 2px 0 0; white-space: pre-wrap; word-break: break-word; font: 11.5px/1.45 var(--mono); color: #e2e8f0; }
    ${P} .dx-st.dx-k-r pre { color: #93c5fd; }
    ${P} .dx-st.dx-k-x { background: #2a0f12; } ${P} .dx-st.dx-k-x pre { color: #fca5a5; }
    ${P} .dx-st.dx-k-n pre { color: #94a3b8; font-style: italic; }
    ${P} .dx-st.dx-k-a { background: #1a1230; } ${P} .dx-st.dx-k-a pre { color: #d8b4fe; }
    ${P} .dx-sep { font: 700 11px var(--mono); color: var(--accent); margin: 8px 0 4px; border-top: 1px dashed #334155; padding-top: 4px; }
    ${P} .dx-banner { padding: 7px 10px; border-radius: 8px; margin: 6px 0; font-size: 13.5px; }
    ${P} .dx-banner.bad { background: #450a0a; border: 1px solid #991b1b; }
    ${P} .dx-banner.warn { background: #422006; border: 1px solid #a16207; }
    ${P} .dx-banner.good { background: #052e16; border: 1px solid #166534; }
    ${P} .dx-erdwrap svg.erd { max-height: 430px; }
    ${P} .bar2 { display: flex; height: 18px; border-radius: 5px; overflow: hidden; background: #1e293b; margin-top: 3px; }
    ${P} .bar2 i { display: block; height: 100%; transition: width .3s; }
    ${P} .qp-lanes { display: grid; gap: 6px; }
    ${P} .qp-lane { display: grid; grid-template-columns: 190px 1fr; gap: 8px; align-items: center; }
    ${P} .qp-lname { font: 12px var(--mono); color: var(--muted); text-align: right; }
    ${P} .qp-cells { display: flex; flex-wrap: wrap; gap: 3px; }
    ${P} .qp-cell { width: 13px; height: 13px; border-radius: 3px; background: #1e293b; border: 1px solid #273449; transition: background .25s, box-shadow .25s; }
    ${P} .qp-cell.big { width: 64px; height: 20px; font: 10px var(--mono); color: #94a3b8; display: grid; place-items: center; }
    ${P} .qp-cell.on { background: #f97316; border-color: #fdba74; box-shadow: 0 0 6px #f97316aa; color: #111; }
    ${P} .qp-plan { font: 12px/1.5 var(--mono); background: #070b16; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; white-space: pre-wrap; margin: 8px 0; }
    ${P} .rk-keys { font: 11.5px/1.5 var(--mono); background: #070b16; border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; max-height: 190px; overflow: auto; }
    ${P} .atlas-sum { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; margin: 10px 0; }
    ${P} .atlas-sum a { display: block; padding: 7px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg2); font-size: 12px; color: var(--text); }
    ${P} .atlas-sum a b { display: block; font-size: 15px; color: var(--accent); }
    ${P} .atlas-sum a:hover { border-color: var(--accent); text-decoration: none; }
    @media (max-width: 900px) { ${P} .atlas-sum { grid-template-columns: repeat(3, 1fr); } ${P} .dx-clients { grid-template-columns: 1fr; } }
    ${P} .calc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 6px 16px; }
    ${P} .calc-grid label { font-size: 13px; display: flex; gap: 6px; align-items: center; }
    ${P} .calc-grid input[type=range] { flex: 1; }
  </style>`;

  /* ================================================================== */
  /* Per-stage content                                                   */
  /* ================================================================== */
  const SQ = [
    { // ------------------------------------------------------------ S0
      lead: 'One VM, one Postgres, one disk. A file is a <b>row + a path</b>; the bytes sit in <code>/data/uploads/ab/cd/&lt;uuid&gt;</code>. No versions, no sharing, no sync — and the simplest possible schema.',
      stats: [{ label: 'Files', value: '10 K' }, { label: 'Logical bytes', value: '15 GB' }, { label: 'files table', value: '~1.5 MB', tone: 'good' }, { label: 'Meta ops/s (peak)', value: '5' }],
      ddl: [{ t: 'Postgres — users + files', lang: 'sql', code: `CREATE TABLE users (id BIGSERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL,
  quota_bytes BIGINT NOT NULL DEFAULT 16106127360, used_bytes BIGINT NOT NULL DEFAULT 0);
CREATE TABLE files (
  id          BIGSERIAL PRIMARY KEY,
  owner_id    BIGINT NOT NULL REFERENCES users(id),
  parent_id   BIGINT REFERENCES files(id),     -- NULL = root; folders are rows with is_folder
  name        TEXT NOT NULL,
  is_folder   BOOLEAN NOT NULL DEFAULT false,
  size_bytes  BIGINT, mime TEXT,
  disk_path   TEXT,                             -- /data/uploads/ab/cd/<uuid>  (bytes live on the VM disk)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX files_parent ON files (owner_id, parent_id, name);` }],
      q: [
        ['List folder', "SELECT id, name, is_folder, size_bytes FROM files WHERE owner_id=42 AND parent_id=7 ORDER BY name LIMIT 100", 'files_parent', '1 index range · &lt; 1 ms'],
        ['Upload commit', "INSERT INTO files (…) ; UPDATE users SET used_bytes = used_bytes + $1", 'PK', 'No transaction around the disk write → crash = orphan file'],
        ['Dedup check', '— none —', '—', 'Not possible: nothing is hashed'],
        ['Download', "SELECT disk_path, size_bytes FROM files WHERE id=$1 AND owner_id=$2", 'PK', 'Then the app streams the file (ties up a worker)'],
        ['Changes since cursor', "SELECT * FROM files WHERE owner_id=42 AND updated_at > $1", 'seq scan / none', 'No feed: clients re-list and diff'],
        ['Shared with me', '— no sharing —', '—', 'n/a'],
        ['GC candidates', '— none: DELETE + unlink —', '—', 'Immediate, irreversible'],
      ],
      sizes: [['files', '10 K', '~1.5 MB', 'all in RAM'], ['users', '50', '10 KB', ''], ['/data/uploads', '10 K files', '15 GB', 'single disk, no redundancy']],
      breaks: { metric: 'disk full / disk dies = data gone', html: 'No redundancy, a 2 GB upload times out and restarts from byte 0, the app process streams bytes, no versions (overwrite = loss), no sharing, no sync. <b>Everything in one failure domain.</b>' },
      mig: [{ title: 'Stand up an object store bucket', html: 'Private bucket <code>drive-blobs</code>, versioning on.' }, { title: 'Create the S1 tables next to <code>files</code>', html: '<code>file_versions</code>, <code>upload_sessions</code>, <code>file_acl</code>, <code>changes</code>. Add <code>head_version</code>, <code>trashed_at</code> to <code>files</code> (nullable → no table rewrite).' }, { title: 'Backfill', html: 'Copy each disk file to <code>drive-blobs/{id}/1</code>, compute SHA-256, insert version 1. Throttled batch job, resumable by <code>id &gt; last</code>.' }, { title: 'Dual-read, then cut over', html: 'Reads prefer the object store, fall back to <code>disk_path</code>. When 100 % are copied and verified, new uploads go to the object store; delete <code>disk_path</code> later (contract).' }],
    },
    { // ------------------------------------------------------------ S1
      lead: 'Bytes move to an <b>object store</b>; Postgres keeps metadata. Uploads are <b>chunked &amp; resumable</b>; <b>commit = one metadata transaction</b>. Versions appear as whole objects; sharing is an ACL table; sync is a <code>changes</code> log with a per-owner cursor.',
      stats: [{ label: 'Files', value: '1 M' }, { label: 'Logical bytes', value: '1.5 TB' }, { label: 'Metadata total', value: '~1.5 GB', tone: 'good' }, { label: 'Commits/s', value: '3' }],
      ddl: [{ t: 'Postgres — files, versions, sessions, ACL, changes', lang: 'sql', code: `CREATE TABLE files (
  id UUID PRIMARY KEY, owner_id BIGINT NOT NULL, parent_id UUID, name TEXT NOT NULL,
  is_folder BOOLEAN NOT NULL DEFAULT false, head_version INT NOT NULL DEFAULT 0,
  size_bytes BIGINT, mime TEXT, trashed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE UNIQUE INDEX files_name_uq ON files (owner_id, parent_id, name) WHERE trashed_at IS NULL;  -- partial unique

CREATE TABLE file_versions (
  file_id UUID NOT NULL, version INT NOT NULL, size_bytes BIGINT NOT NULL, sha256 BYTEA NOT NULL,
  object_key TEXT NOT NULL,            -- s3://drive-blobs/{file_id}/{version}  (whole object)
  created_by BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (file_id, version));

CREATE TABLE upload_sessions (
  id UUID PRIMARY KEY, file_id UUID, owner_id BIGINT NOT NULL, total_bytes BIGINT NOT NULL, chunk_size INT NOT NULL,
  received_bitmap BYTEA, state TEXT NOT NULL CHECK (state IN ('open','committed','aborted','expired')),
  expires_at TIMESTAMPTZ NOT NULL);

CREATE TABLE file_acl (file_id UUID, principal_type TEXT, principal_id TEXT, role TEXT,
  PRIMARY KEY (file_id, principal_type, principal_id));
CREATE INDEX file_acl_principal ON file_acl (principal_type, principal_id);   -- "Shared with me"

CREATE TABLE changes (owner_id BIGINT NOT NULL, change_id BIGSERIAL, file_id UUID NOT NULL,
  kind TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (owner_id, change_id));` }],
      q: [
        ['List folder', "SELECT id,name,is_folder,size_bytes FROM files WHERE owner_id=42 AND parent_id=$1 AND trashed_at IS NULL AND (name > $last) ORDER BY name LIMIT 100", 'files_name_uq (keyset)', '1 range · ~1 ms; OFFSET pagination degrades at depth'],
        ['Upload commit', "BEGIN; INSERT file_versions; UPDATE files SET head_version=head_version+1 … WHERE head_version=$old; INSERT changes; UPDATE users; COMMIT", 'PKs', '1 txn, ~4 writes · 5–10 ms'],
        ['Dedup check', "SELECT 1 FROM file_versions WHERE sha256=$1 LIMIT 1  -- possible but pointless: the object is per-version", 'none (needs idx on sha256)', 'Whole-file only; gains almost nothing'],
        ['Download manifest', "SELECT v.object_key FROM files f JOIN file_versions v ON v.file_id=f.id AND v.version=f.head_version WHERE f.id=$1", 'PKs', '1 row · &lt; 1 ms → signed URL'],
        ['Changes since cursor', "SELECT change_id,file_id,kind FROM changes WHERE owner_id=$1 AND change_id>$cursor ORDER BY change_id LIMIT 500", 'PK (owner_id, change_id)', 'Range ∝ new changes'],
        ['Shared with me', "SELECT f.* FROM file_acl a JOIN files f ON f.id=a.file_id WHERE a.principal_type='user' AND a.principal_id=$1 AND f.trashed_at IS NULL", 'file_acl_principal', 'Fast with the index, seq scan without'],
        ['GC candidates', "SELECT file_id,version,object_key FROM file_versions v JOIN files f ON f.id=v.file_id WHERE f.trashed_at < now()-interval '30 days'", 'idx trashed_at', 'Nightly job; then DELETE objects'],
      ],
      sizes: [['files', '1 M', '~300 MB incl. idx', ''], ['file_versions', '1.3 M', '~250 MB', '+30 % rows from edits'], ['changes', '~10 M', '~600 MB', 'prune &gt; 90 d'], ['object store', '1.3 M objects', '1.5 TB', 'every version is whole']],
      breaks: { metric: 'Postgres CPU on listings; duplicates waste space', html: 'Listing + <i>Shared with me</i> + changes polling all hit one Postgres; the API still proxies some bytes; a folder with 100 K children makes OFFSET pages slow; identical files are stored again and again (no dedup).' },
      mig: [{ title: 'Add the stateless API tier behind an L7 LB', html: 'Sessions already live in Postgres, so servers are interchangeable.' }, { title: 'Add a streaming replica', html: 'Route listings / Shared-with-me to it; send a <code>min_change_id</code> token so a user reads their own write.' }, { title: 'Introduce Redis + Kafka behind feature flags', html: 'Upload progress and hot metadata move to Redis first (cache-aside, TTL), no schema change.' }, { title: 'Add the outbox table', html: 'Same txn as the commit; a relay publishes to Kafka. Workers (thumbs, scan, index) consume.' }],
    },
    { // ------------------------------------------------------------ S2
      lead: 'Same relational core, plus <b>Redis</b> (upload progress, hot metadata, rate limits), <b>read replicas</b>, a <b>CDN</b> and <b>Kafka workers</b> for thumbnails/scan/index fed by a transactional <b>outbox</b>. Metadata is still one Postgres primary.',
      stats: [{ label: 'Files', value: '100 M' }, { label: 'Logical bytes', value: '150 TB' }, { label: 'Postgres primary', value: '~150 GB', tone: 'warn' }, { label: 'Meta ops/s (peak)', value: '8 K' }],
      ddl: [
        { t: 'Postgres — additions', lang: 'sql', code: `ALTER TABLE files ADD COLUMN thumb_state TEXT, ADD COLUMN scan_state TEXT;     -- nullable → metadata-only change
CREATE TABLE previews (file_id UUID, version INT, kind TEXT, object_key TEXT, state TEXT, PRIMARY KEY (file_id, version, kind));
CREATE TABLE activity (owner_id BIGINT, ts TIMESTAMPTZ, actor_id BIGINT, file_id UUID, kind TEXT, PRIMARY KEY (owner_id, ts, file_id));
CREATE TABLE outbox   (id BIGSERIAL PRIMARY KEY, type TEXT NOT NULL, payload JSONB NOT NULL, published BOOLEAN NOT NULL DEFAULT false,
                       created_at TIMESTAMPTZ DEFAULT now());
CREATE INDEX outbox_unpub ON outbox (id) WHERE NOT published;                     -- relay polls this
-- partition the log table before it hurts:
-- CREATE TABLE changes (...) PARTITION BY HASH (owner_id);   -- 16 partitions` },
        { t: 'Redis — keys', lang: 'redis', code: `SADD   upl:{upload_id} 0 1 2            # received chunk indexes     TTL 24 h
EXPIRE upl:{upload_id} 86400
SET    meta:{file_id} "v2|42|report.pdf|10485760" EX 300    # hot metadata (cache-aside, DEL on write)
INCR   rl:{user_id}                      # fixed-window rate limit    EXPIRE 60` },
        { t: 'Kafka topics', lang: 'bash', code: `kafka-topics.sh --create --topic file-changes     --partitions 64 --replication-factor 3   # key = file_id (per-file ordering)
kafka-topics.sh --create --topic scan-requests    --partitions 32 ...
kafka-topics.sh --create --topic preview-requests --partitions 32 ...
kafka-topics.sh --create --topic index-requests   --partitions 32 ...
kafka-topics.sh --create --topic notifications    --partitions 64 ...                      # key = user_id` }],
      q: [
        ['List folder', "-- replica: SELECT … FROM files WHERE owner_id=$1 AND parent_id=$2 AND trashed_at IS NULL AND name > $last ORDER BY name LIMIT 100", 'files_name_uq', '~1 ms on a replica; lag ≤ 2 s → use min_change_id'],
        ['Upload commit', "BEGIN; … INSERT outbox …; COMMIT;  then Redis DEL meta:{id}, relay → Kafka", 'PK + outbox', '5–10 ms primary; async side effects'],
        ['Dedup check', '— still none (whole objects) —', '—', 'Duplicate bytes are the next pain'],
        ['Download manifest', "GET meta:{file_id} → miss → SELECT … → SET EX 300; signed URL / CDN", 'Redis → PK', '~0.3 ms hit · 85–95 % hit ratio'],
        ['Changes since cursor', "SELECT … FROM changes_p{owner_id%16} WHERE owner_id=$1 AND change_id>$c ORDER BY change_id LIMIT 500", 'PK per partition', '1 partition'],
        ['Shared with me', "replica: JOIN file_acl_principal … ORDER BY updated_at DESC LIMIT 50", 'file_acl_principal', 'Index range of the user\'s shares'],
        ['GC candidates', "nightly: SELECT … WHERE trashed_at < now()-30d LIMIT 10000; worker deletes objects", 'idx trashed_at', 'Batch; bounded'],
      ],
      sizes: [['files', '100 M', '~35 GB (+idx 45 GB)', 'fits one box, barely'], ['file_versions', '130 M', '~25 GB', ''], ['changes (90 d)', '~1.2 B', '~80 GB', '16 hash partitions'], ['Redis', '~5 M keys', '~2 GB', 'meta + upload sets'], ['object store', '140 M objects', '150 TB', '']],
      breaks: { metric: 'single primary: 8 K ops/s + vacuum + 100 M-row indexes', html: 'Autovacuum and index bloat on <code>files</code>/<code>changes</code>; failover takes minutes; schema changes lock hot tables; a single primary cannot scale writes; <b>30 % of bytes are duplicates</b> and every version is a whole copy.' },
      mig: [{ title: 'Pick the shard key: owner_id', html: 'Almost every query is "my files". Shared items need a <code>file_dir</code> directory and <code>shares_by_principal</code>.' }, { title: 'Create the sharded cluster (Vitess/Citus, 64 shards) + chunk index', html: 'Empty, with the S3 schema (manifests, manifest_chunks, shares_by_principal, file_dir).' }, { title: 'Backfill per owner', html: 'Snapshot owner → copy rows + <b>chunk-ify the objects</b> (read blob, CDC, hash, write chunks + manifest). Cursor = last owner_id.' }, { title: 'Dual-write via the outbox, verify, cut over per owner', html: 'Shadow-read and diff; flip a per-owner routing flag; keep Postgres as rollback for a week.' }],
    },
    { // ------------------------------------------------------------ S3
      lead: 'Metadata is <b>sharded by owner_id</b> (64 shards). Bytes are <b>content-addressed chunks</b>: <code>chunk_id = sha256(content)</code>, refcounted in a wide-column <b>chunk index</b>. A file version points at a <b>manifest</b> (ordered chunk ids). Sharing gets its own index keyed by <b>principal</b>; permissions move to Zanzibar-style tuples.',
      stats: [{ label: 'Files', value: '5 B' }, { label: 'Logical bytes', value: '5 PB' }, { label: 'Metadata / shard', value: '~125 GB', tone: 'good' }, { label: 'Chunk rows', value: '~3 B', tone: 'warn' }],
      ddl: [
        { t: 'Sharded SQL — 64 shards by owner_id (Vitess vindex / Citus distribution column)', lang: 'sql', code: `CREATE TABLE files (id UUID PRIMARY KEY, owner_id BIGINT NOT NULL, parent_id UUID, name TEXT NOT NULL, is_folder BOOLEAN,
  head_version INT, size_bytes BIGINT, mime TEXT, trashed_at TIMESTAMPTZ, updated_at TIMESTAMPTZ);
CREATE UNIQUE INDEX files_name_uq ON files (owner_id, parent_id, name) WHERE trashed_at IS NULL;
CREATE TABLE file_versions (file_id UUID, version INT, manifest_id UUID NOT NULL, size_bytes BIGINT, created_by BIGINT,
  created_at TIMESTAMPTZ, PRIMARY KEY (file_id, version));
CREATE TABLE manifests (manifest_id UUID PRIMARY KEY, file_id UUID NOT NULL, version INT NOT NULL, chunk_count INT, bytes BIGINT);
CREATE TABLE manifest_chunks (manifest_id UUID, idx INT, chunk_id BYTEA NOT NULL, PRIMARY KEY (manifest_id, idx));
CREATE TABLE changes (owner_id BIGINT, change_id BIGINT, file_id UUID, kind TEXT, PRIMARY KEY (owner_id, change_id));` },
        { t: 'Directory + share index (their own shard keys)', lang: 'sql', code: `-- global directory sharded by file_id: "which owner/shard holds this file?"
CREATE TABLE file_dir (file_id UUID PRIMARY KEY, owner_id BIGINT NOT NULL, shard SMALLINT NOT NULL);
-- sharded by principal_id: ONE shard answers "Shared with me"
CREATE TABLE shares_by_principal (principal_id BIGINT, file_id UUID, role TEXT, updated_at TIMESTAMPTZ,
  PRIMARY KEY (principal_id, file_id));
CREATE INDEX shares_recent ON shares_by_principal (principal_id, updated_at DESC);` },
        { t: 'Chunk index — Bigtable (row layout) and Cassandra (CQL)', lang: 'sql', code: `-- Bigtable:  cbt createtable chunks families=m:maxversions=1,r:maxversions=1
--   row key   = chunk_id (32 B SHA-256, uniformly distributed → no hotspot)
--   m:bytes, m:locations{n12,n77,n203}, m:created, m:last_seen    r:count (ReadModifyWrite increment)
-- Cassandra: counters cannot share a table with regular columns → two tables
CREATE TABLE chunks (chunk_id blob PRIMARY KEY, bytes int, locations set<text>, created_at timestamp, last_seen timestamp);
CREATE TABLE chunk_refs (chunk_id blob PRIMARY KEY, refcount counter);
-- idempotency of "+1 per manifest": a marker row decides whether this manifest already counted
CREATE TABLE manifest_applied (manifest_id uuid PRIMARY KEY);   -- INSERT … IF NOT EXISTS  (LWT) before incrementing` },
        { t: 'Zanzibar tuples + Elasticsearch mapping', lang: 'json', code: `// tuples (namespace:object, relation, subject)
["file:f7a1c902", "owner",  "user:42"]       ["file:f7a1c902", "parent", "folder:d40e5b02"]
["file:f7a1c902", "viewer", "user:105"]      ["folder:d40e5b02", "editor", "group:eng#member"]
// PUT files
{ "mappings": { "properties": {
  "file_id": {"type":"keyword"}, "name": {"type":"text","fields":{"raw":{"type":"keyword"}}},
  "content_text": {"type":"text"}, "mime": {"type":"keyword"}, "owner": {"type":"keyword"},
  "acl_principals": {"type":"keyword"}, "modified_at": {"type":"date"} } } }` }],
      q: [
        ['List folder', "SELECT id,name,… FROM files WHERE owner_id=42 AND parent_id=$p AND trashed_at IS NULL AND name > $last ORDER BY name LIMIT 100", 'files_name_uq', '1 shard (owner_id) · 2–5 ms'],
        ['Upload commit', "BEGIN; INSERT manifests; INSERT manifest_chunks …; INSERT file_versions; UPDATE files …WHERE head_version=$old; INSERT changes; COMMIT; then chunk-index refcount +1 and file_dir / tuples", 'PKs', '1 shard txn · 8 ms; cross-store steps are idempotent + retried'],
        ['Dedup check', "POST /chunks:missing [ids] → Bigtable multiGet (row key = chunk_id)", 'row key', '1 RPC; tablets touched ≈ min(#ids, #tablets) · 3–8 ms'],
        ['Download manifest', "SELECT mc.idx, mc.chunk_id FROM file_versions v JOIN manifest_chunks mc USING (manifest_id) WHERE v.file_id=$f AND v.version=$head ORDER BY idx", 'PK (manifest_id, idx)', '1 shard range · then multiGet locations'],
        ['Changes since cursor', "SELECT … FROM changes WHERE owner_id=$o AND change_id>$c ORDER BY change_id LIMIT 500  (+ Carol's own feed has share events)", 'PK', '1 shard'],
        ['Shared with me', "SELECT file_id, role FROM shares_by_principal WHERE principal_id=$me ORDER BY updated_at DESC LIMIT 50  → file_dir → owner shards (batched)", 'shares_recent', '1 + k shards, k = distinct sharers (≤ 5 typical)'],
        ['GC candidates', "-- no secondary index on refcount: scan Bigtable for r:count = 0  ← expensive; at S3 most teams delete at ref 0 immediately (risky)", 'none', 'full scan of ~3 B rows or inline delete'],
      ],
      sizes: [['files', '5 B', '~1.2 TB + 2 TB idx', '64 shards → ~50 GB each + idx'], ['file_versions + manifests + manifest_chunks', '~6.5 B / 7 B / 9 B', '~2.5 TB', ''], ['shares_by_principal', '~2 B', '~200 GB', 'shard by principal'], ['chunk index', '~3 B rows', '~450 GB', 'row key = sha256 → even spread'], ['chunk store', '3 B objects', '3.5 PB physical (5 PB logical)', '30 % dedup saved 1.5 PB']],
      breaks: { metric: '3× replication cost at PB scale + GC races + hot shards', html: '3.5 PB × 3 = 10.5 PB raw. A huge shared drive concentrates on one <code>owner_id</code> shard. Refcounts and mark-sweep are hard (<b>GC deleting a chunk a new upload just deduped against</b>). Cross-shard moves between owners are not atomic.' },
      mig: [{ title: 'Add storage_class, ec_scheme, stripe_id to the chunk index', html: 'New columns on a schemaless family — no migration, old rows read as <code>hot / 3x</code>.' }, { title: 'Add gc_candidates + stripes + quotas', html: 'Replace "delete at ref 0" with <i>candidate → grace → re-check → sweep</i>.' }, { title: 'Reshard 64 → 256 online', html: 'Vitess <code>MoveTables</code>/<code>Reshard</code>: copy, VReplication catch-up, verify, switch reads, then writes.' }, { title: 'Start the tiering job', html: 'Pack cold chunks into stripes, encode RS(10,4), update the index <b>before</b> deleting replicas.' }],
    },
    { // ------------------------------------------------------------ S4
      lead: 'Same logical schema, new <b>physical</b> dimension: chunks have a <b>storage class</b> (hot 3× SSD → warm RS(10,4) HDD → cold RS(14,4)), cold data is packed into <b>stripes</b>, deletes go through <b>gc_candidates</b> with a 7-day grace, and a <b>sync fleet</b> keeps cursors in a presence store. Metadata reshards to 256.',
      stats: [{ label: 'Files', value: '80 B' }, { label: 'Logical bytes', value: '80 PB' }, { label: 'Raw / physical', value: '~1.6×', tone: 'good' }, { label: 'Shards', value: '256' }],
      ddl: [
        { t: 'Chunk index additions + new tables', lang: 'sql', code: `-- Bigtable m: family gains  storage_class (hot|warm|cold), ec_scheme ('3x'|'rs10_4'|'rs14_4'), stripe_id, shard_locations[]
CREATE TABLE stripes (stripe_id TEXT PRIMARY KEY, scheme TEXT NOT NULL, shards TEXT[] NOT NULL,   -- 14 locations for RS(10,4)
  bytes BIGINT, state TEXT CHECK (state IN ('open','sealed','repairing','retired')));
CREATE TABLE gc_candidates (chunk_id BYTEA PRIMARY KEY, first_zero_ref_at TIMESTAMPTZ NOT NULL);  -- grace 7 days
CREATE INDEX gc_due ON gc_candidates (first_zero_ref_at);
CREATE TABLE quotas (principal TEXT PRIMARY KEY, used BIGINT NOT NULL, quota_limit BIGINT NOT NULL);
-- presence store (Redis-class): sync_sessions
HSET sync:alice-laptop cursor 5 gateway gw-17 last_seen 1735689600    EXPIRE sync:alice-laptop 90` },
        { t: 'Sweeper (mark-and-sweep with grace) — Go', lang: 'go', code: `// Runs per index partition; safe to re-run. A chunk is deleted only if it is STILL unreferenced after the grace window.
func sweep(ctx context.Context, p Partition) error {
  for _, cand := range gcDue(p, time.Now().Add(-7*24*time.Hour)) {
    ref, lastSeen := idx.Get(cand.ChunkID)               // re-read, never trust the candidate row
    if ref > 0 || lastSeen.After(cand.FirstZeroRefAt) {   // dedup upload resurrected it
      gcDelete(cand); continue
    }
    if !verifyUnreferenced(cand.ChunkID) { continue }     // optional mark phase: scan manifests (offline snapshot)
    store.Delete(cand.ChunkID); idx.Delete(cand.ChunkID); gcDelete(cand)
  }
  return nil
}` }],
      q: [
        ['List folder', "same as S3 (1 shard of 256)", 'files_name_uq', '2–5 ms; cache ~70 % hit'],
        ['Upload commit', "as S3 + UPDATE quotas SET used=used+$bytes WHERE principal=$p AND used+$bytes <= quota_limit", 'PK', '1 shard txn; quota row is a hot spot for orgs'],
        ['Dedup check', "multiGet chunk index; hit only if storage_class ≠ 'cold-offline'", 'row key', '3–8 ms; batch ≤ 500 ids'],
        ['Download manifest', "manifest range + multiGet locations → hot: any 1 of 3 replicas; warm: any 10 of 14 shards (or full-stripe read)", 'PK + row key', 'cold chunk: restore 100 ms – 1.5 s'],
        ['Changes since cursor', "same; fleet pushes the new cursor to presence store so a gateway only sends 'something changed, cursor N'", 'PK', '1 shard'],
        ['Shared with me', "shares_by_principal (1 shard) → file_dir → batched owner shards; result cached 60 s", 'shares_recent', '1 + k shards'],
        ['GC candidates', "SELECT chunk_id FROM gc_candidates WHERE first_zero_ref_at < now()-interval '7 days' ORDER BY first_zero_ref_at LIMIT 10000", 'gc_due', 'range scan, no full table scan'],
      ],
      sizes: [['files + versions + manifests', '80 B / 100 B / 120 B', '~120 TB', '256 shards → ~470 GB each'], ['chunk index', '~37 B rows', '~7 TB', 'tablets ≈ 100 GB'], ['gc_candidates', '~1 B (7-day window)', '~60 GB', 'drained daily'], ['hot / warm / cold', '5 % / 25 % / 70 % of bytes', '56 PB physical', '1.6× avg overhead vs 3×']],
      breaks: { metric: 'one region down = everything down', html: 'Cross-continent latency for far users; <b>no answer for a region outage</b> — 11 nines needs a copy in another region; compliance (residency) is impossible with one global dedup namespace; cost of cross-region traffic.' },
      mig: [{ title: 'Choose Spanner for the strongly-consistent metadata', html: 'Tables map 1:1; <code>owner_id</code> becomes the leading PK column (locality), interleaving removes joins.' }, { title: 'Stream-copy shards to Spanner', html: 'Dataflow/Beam batch import + CDC tail from the sharded SQL binlogs; verify row counts and checksums per range.' }, { title: 'Assign home regions + cells', html: 'Per owner/org (residency policy); add <code>HomeRegion</code>/<code>CellId</code>; routing table decides where writes go.' }, { title: 'Turn on geo-replication', html: 'Async EC copy of every sealed stripe to the paired region; track lag as the RPO SLI.' }],
    },
    { // ------------------------------------------------------------ S5
      lead: 'Metadata and ACL tuples live in <b>Spanner</b> with child tables <b>INTERLEAVED</b> under <code>Files</code> (one split, one read for a file\'s manifest). Every owner/shared drive has a <b>home region</b> and a <b>cell</b>. The chunk index and EC stripes are <b>per region</b> with a <b>geo-replica pointer</b>; dedup is scoped to the region (residency).',
      stats: [{ label: 'Files', value: '500 B+' }, { label: 'Logical bytes', value: '1 EB+' }, { label: 'Spanner metadata', value: '~0.8 PB', tone: 'warn' }, { label: 'Region-loss RPO', value: '~minutes' }],
      ddl: [{ t: 'Spanner — interleaved hierarchy', lang: 'sql', code: `CREATE TABLE Files (
  FileId STRING(36) NOT NULL, OwnerId INT64 NOT NULL, ParentId STRING(36), Name STRING(1024) NOT NULL,
  IsFolder BOOL NOT NULL, HeadVer INT64 NOT NULL, SizeBytes INT64, TrashedAt TIMESTAMP,
  HomeRegion STRING(32) NOT NULL, CellId STRING(16) NOT NULL,
  LiveParent STRING(36) AS (IF(TrashedAt IS NULL, ParentId, NULL)) STORED,   -- Spanner has no partial indexes
  UpdatedAt TIMESTAMP NOT NULL OPTIONS (allow_commit_timestamp = true),
) PRIMARY KEY (FileId);
CREATE UNIQUE NULL_FILTERED INDEX FilesByParent ON Files (OwnerId, LiveParent, Name);   -- live rows only
CREATE TABLE FileVersions (FileId STRING(36) NOT NULL, Version INT64 NOT NULL, ManifestId STRING(36) NOT NULL, SizeBytes INT64, CreatedBy INT64)
  PRIMARY KEY (FileId, Version), INTERLEAVE IN PARENT Files ON DELETE CASCADE;
CREATE TABLE Manifests (FileId STRING(36) NOT NULL, ManifestId STRING(36) NOT NULL, ChunkCount INT64, Bytes INT64)
  PRIMARY KEY (FileId, ManifestId), INTERLEAVE IN PARENT Files ON DELETE CASCADE;
CREATE TABLE ManifestChunks (FileId STRING(36) NOT NULL, ManifestId STRING(36) NOT NULL, Idx INT64 NOT NULL, ChunkId BYTES(32) NOT NULL)
  PRIMARY KEY (FileId, ManifestId, Idx), INTERLEAVE IN PARENT Manifests ON DELETE CASCADE;
-- independent root tables (their own access paths):
CREATE TABLE SharesByPrincipal (PrincipalId INT64 NOT NULL, FileId STRING(36) NOT NULL, Role STRING(16), UpdatedAt TIMESTAMP) PRIMARY KEY (PrincipalId, FileId);
CREATE TABLE Changes (OwnerId INT64 NOT NULL, ChangeId INT64 NOT NULL, FileId STRING(36), Kind STRING(16)) PRIMARY KEY (OwnerId, ChangeId);
CREATE TABLE RelationTuples (Namespace STRING(32), ObjectId STRING(64), Relation STRING(32), Subject STRING(96)) PRIMARY KEY (Namespace, ObjectId, Relation, Subject);` },
        { t: 'Chunk index per region + residency', lang: 'text', code: `chunk index (Bigtable, per region)   row key = chunk_id        m:bytes m:storage_class m:ec_scheme m:stripe_id m:replica_region
europe-west1 : a3f19c… ref 1  warm rs10_4  st-1  replica_region=europe-north1
us-east1     : a3f19c… ref 1  hot  3x      —     replica_region=us-west1      ← SAME bytes stored again: dedup is per region
Rule: a chunk may be referenced only by manifests homed in its region (data-residency + RPO policy per org).` }],
      q: [
        ['List folder', "SELECT FileId,Name,… FROM Files@{FORCE_INDEX=FilesByParent} WHERE OwnerId=@o AND ParentId=@p AND Name > @last ORDER BY Name LIMIT 100", 'FilesByParent', 'stale read (≤ 10 s) 3–6 ms local; strong read in home region ~8 ms'],
        ['Upload commit', "one RW txn: Files + FileVersions + Manifests + ManifestChunks (same split!) + Changes; then regional chunk-index refs", 'PK (interleaved)', 'single-split txn ≈ 1 Paxos round · 10–15 ms in home region'],
        ['Dedup check', "multiGet regional chunk index (home region only)", 'row key', '3–8 ms; never crosses regions'],
        ['Download manifest', "SELECT Idx, ChunkId FROM ManifestChunks WHERE FileId=@f AND ManifestId=@m ORDER BY Idx  -- ONE split (interleaved)", 'PK prefix', '5 ms; no join'],
        ['Changes since cursor', "SELECT … FROM Changes WHERE OwnerId=@o AND ChangeId > @c LIMIT 500  (stale read OK; cursor monotonic)", 'PK', '1 split'],
        ['Shared with me', "SELECT FileId, Role FROM SharesByPrincipal WHERE PrincipalId=@me ORDER BY UpdatedAt DESC LIMIT 50 → batched point reads by FileId", 'PK prefix', '1 split + k parallel reads'],
        ['GC candidates', "per-region sweeper over gc_candidates (range by first_zero_ref_at)", 'gc_due', 'regional, async, rate-limited'],
      ],
      sizes: [['Spanner metadata', '500 B files + children', '~0.8 PB', '~5 K nodes across regions; splits ≈ 4 GB'], ['RelationTuples', '~3 T', '~300 TB', 'Zanzibar-style; check cache hit > 95 %'], ['chunk index (all regions)', '~450 B rows', '~90 TB', 'per-region partitions'], ['chunk store', '1 EB logical → ~0.7 EB physical', '~1 EB raw', 'EC across zones + geo replica']],
      breaks: { metric: 'cost and operational scale, not correctness', html: 'You now add <b>cells</b> instead of making cells bigger. Residency makes dedup regional (cost +5–10 %), a moved user needs a home-region migration, and cross-region folder sharing reads remote splits.' },
      mig: [{ title: 'There is no S6', html: 'Growth = more cells and regions. Re-homing a tenant is an online migration: freeze writes (seconds), copy delta, flip <code>HomeRegion</code>, resume.' }, { title: 'Keep the schema boring', html: 'Interleave only parent-child access paths; every other access path (principal, parent folder) gets its own index.' }],
    },
  ];

  /* ================================================================== */
  /* Sections                                                            */
  /* ================================================================== */
  const S = {};
  S.intro = () => `
    <h2>The running example: one 10 MiB file, three people</h2>
    <p>Every table on this page shows the <b>same story</b> at every stage, so you can compare stage to stage.
    The file is <code>report.pdf</code> — <b>10 MiB</b>, cut by the client into <b>3 chunks</b> (4 + 4 + 2 MiB).</p>
    <div class="dx-clients">
      <div class="dx-client"><div class="who" style="color:${U[42].col}">Alice · user 42 · Europe</div><div class="small muted">uploads report.pdf, later edits the last chunk (v2), moves it to <code>Projects/</code>, shares it, trashes it</div></div>
      <div class="dx-client"><div class="who" style="color:${U[77].col}">Bob · user 77 · US</div><div class="small muted">uploads the <b>identical</b> file as <code>report-copy.pdf</code> (duplicate)</div></div>
      <div class="dx-client"><div class="who" style="color:${U[105].col}">Carol · user 105 · US</div><div class="small muted">receives a <b>viewer</b> share; opens <i>Shared with me</i>; syncs</div></div>
    </div>
    ${c.steps([
      { title: 'Alice uploads report.pdf (10 MiB)', html: 'Where do the bytes go? What is the commit point? How is it chunked?' },
      { title: 'Bob uploads the same bytes', html: 'Before S3: stored twice. From S3: <b>0 bytes</b> sent — only a manifest and refcount increments.' },
      { title: 'Alice edits → v2 (last chunk changes)', html: 'Whole new object (S1–S2) vs one new 2 MiB chunk reusing two old ones (S3+).' },
      { title: 'Move · share with Carol · Carol\'s Shared-with-me · sync', html: 'A move is a row update; sharing needs an index keyed by <i>Carol</i>; sync needs a per-user log.' },
      { title: 'Trash → purge → GC', html: 'Hard delete (S0), soft delete (S1+), refcounts + grace-period sweeps (S3+).' },
    ])}
    <h3>The six stages at a glance</h3>
    <div class="atlas-sum">${STAGES.map((x, i) => `<a href="javascript:void 0" data-go="${i}"><b>${x.k}</b>${esc(x.name)}<br><span class="dim">${x.files} files · ${x.w}</span></a>`).join('')}</div>
    ${c.table(['Stage', 'Where metadata lives', 'Where bytes live', 'Shard / partition key', 'Breaks when…'], [
      ['<b>S0</b>', 'Postgres on the VM', 'local disk', '—', 'disk fills / dies; no versions, sharing, sync'],
      ['<b>S1</b>', 'one Postgres', 'object store (whole objects)', '—', 'listing CPU; duplicates; big folders'],
      ['<b>S2</b>', 'PG primary + replicas, Redis, Kafka', 'object store + CDN', 'hash partitions of <code>changes</code> (16)', 'one primary at 100 M files; 30 % duplicate bytes'],
      ['<b>S3</b>', 'sharded SQL (64) + file_dir + shares index + tuples', 'content-addressed chunks (3×)', '<code>owner_id</code>; <code>principal_id</code>; row key <code>chunk_id</code>', '3× cost at PB; GC races; hot shared drives'],
      ['<b>S4</b>', 'sharded SQL (256), gc_candidates, quotas', 'hot / warm / cold, RS(10,4)', 'same + tablets by chunk_id', 'region outage; residency'],
      ['<b>S5</b>', 'Spanner (interleaved) + regional chunk index', 'EC across zones + geo replica', '<code>FileId</code> interleave; home region; cell', 'you add cells instead'],
    ])}
    ${c.callout('key', 'The one-sentence story', 'Keep <b>bytes</b> out of the database → address bytes by <b>content</b> so identical chunks are stored once → give every access path its <b>own key</b> (owner, principal, chunk) → add <b>tiers and grace periods</b> → pin tenants to <b>home regions</b>. Every step is an <i>online</i> migration (expand → backfill → dual-write → verify → cut over → contract).')}
  `;

  S.explorer = () => `
    <h2>Lab 1 · Stage DB explorer</h2>
    ${c.lab('Stage DB explorer — watch the rows change', 'Pick a stage, then press the actions in any order. Each statement is shown on the right (blue = read, white = write, red = unsafe, purple = async consumer). New rows flash green, updated rows amber; the touched stores glow orange on the map. Compare "Bob uploads a duplicate" at S2 vs S3, and "Alice edits" at S1 vs S3.', `
      <div class="controls">
        <span class="dx-stagebar" id="dx-stages">${STAGES.map((x, i) => `<button class="btn btn-sm" id="dx-s${i}" data-s="${i}" title="${esc(x.name)}">${x.k}</button>`).join('')}</span>
        <span class="small muted" id="dx-sname"></span>
      </div>
      <div class="dx-acts">
        <button class="btn btn-sm" id="dx-upload">⬆️ Alice uploads report.pdf</button>
        <button class="btn btn-sm" id="dx-dup">📋 Bob uploads the same file</button>
        <button class="btn btn-sm" id="dx-edit">✏️ Alice edits (v2)</button>
        <button class="btn btn-sm" id="dx-move">📁 Move to Projects/</button>
        <button class="btn btn-sm" id="dx-share">🔗 Share with Carol</button>
        <button class="btn btn-sm" id="dx-shared">📥 Carol: Shared with me</button>
        <button class="btn btn-sm" id="dx-download">⬇️ Download</button>
        <button class="btn btn-sm" id="dx-sync">🔄 Alice's phone syncs</button>
        <button class="btn btn-sm" id="dx-trash">🗑️ Alice trashes</button>
        <button class="btn btn-sm" id="dx-age">⏳ +90 days (tiering)</button>
        <button class="btn btn-sm" id="dx-gc">🧹 Purge / GC</button>
        <button class="btn btn-sm btn-primary" id="dx-play">▶ Play the script</button>
        <button class="btn btn-sm btn-ghost" id="dx-reset">Reset</button>
      </div>
      <div id="dx-banner"></div>
      <div class="grid-3" style="margin:8px 0" id="dx-bytes"></div>
      <div class="dx-erdwrap" id="dx-erd"></div>
      <div class="dx-main">
        <div class="dx-stores" id="dx-stores"></div>
        <div><div class="small muted" style="margin-bottom:4px">Statements, newest first</div><div class="dx-log" id="dx-log"></div></div>
      </div>`)}
  `;

  S.stage = (i) => {
    const d = SQ[i], x = STAGES[i];
    const s = scripted(i);
    const label = 'Alice uploads · Bob uploads a duplicate · Alice edits (v2) · move to Projects/ · share with Carol' + (i >= 4 ? ' · +90 days tiering' : '');
    return `
    <h2 id="db-s${i}">${x.k} · ${esc(x.name)}</h2>
    <p>${d.lead}</p>
    ${c.stats(d.stats)}
    ${erdSVG(i)}
    ${ERD_LEGEND}
    ${c.tabs([
      { label: '📜 DDL', html: d.ddl.map((b) => c.code(b.code, { lang: b.lang, title: b.t })).join('') },
      { label: '🧾 Sample rows', html: `<p class="small muted">State after: ${esc(label)}.</p><div class="dx-stores two">${renderViewsHTML(s, false)}</div>
          ${c.details('Every statement the script ran at ' + x.k + ' (' + s.log.length + ')', '<div class="dx-log" style="max-height:420px">' + logHTML(s.log) + '</div>')}` },
      { label: '🔍 Queries & indexes', html: c.table(['Operation', 'Exact query', 'Index', 'Cost'], d.q.map((r) => [`<b>${r[0]}</b>`, `<code class="small">${esc(r[1])}</code>`, `<code>${r[2]}</code>`, r[3]])) },
      { label: '📏 Size & what breaks', html: c.table(['Table / store', 'Rows', 'Size', 'Notes'], d.sizes) + c.callout('danger', 'What breaks: ' + d.breaks.metric, d.breaks.html) },
      { label: i < 5 ? `🚚 Migration → S${i + 1}` : '🚚 Beyond S5', html: c.steps(d.mig) },
    ])}`;
  };

  S.planner = () => `
    <h2>Lab 2 · Query planner &amp; cost</h2>
    ${c.lab('Where does this query go?', 'Pick a query and a stage, flip the optimisation, then run 2,000 simulated requests. Orange cells are the shards / tablets / splits touched; latency = the <b>slowest</b> call in each parallel hop (tail amplification). Try <b>Shared with me</b> at S3 with and without the principal-keyed index, and <b>List folder</b> with 1 M children using OFFSET vs keyset.', `
      <div class="controls">
        <label>Query <select id="qp-q">
          <option value="list">List folder</option><option value="shared">Shared with me</option><option value="dedup">Dedup check (batch of chunk ids)</option>
          <option value="manifest">Download manifest</option><option value="changes">Changes since cursor</option><option value="commit">Upload commit</option><option value="gc">GC candidates</option></select></label>
        <label>Stage <select id="qp-st">${STAGES.map((x, i) => `<option value="${i}"${i === 3 ? ' selected' : ''}>${x.k} · ${esc(x.name)}</option>`).join('')}</select></label>
        <label><input type="checkbox" id="qp-opt" checked> <span id="qp-optl">optimised</span></label>
      </div>
      <div class="controls">
        <label id="qp-nw">Folder size <input type="range" id="qp-n" min="1" max="6" value="3" step="0.1"> <span id="qp-nv" class="control-val"></span></label>
        <label id="qp-kw">Chunk ids per batch <input type="range" id="qp-k" min="1" max="500" value="3"> <span id="qp-kv" class="control-val"></span></label>
        <button class="btn btn-primary btn-sm" id="qp-run">▶ Run 2,000 requests</button>
      </div>
      <div class="qp-plan" id="qp-plan"></div>
      <div class="qp-lanes" id="qp-lanes"></div>
      <div id="qp-stats" style="margin-top:8px"></div>
      <canvas id="qp-chart" style="height:170px"></canvas>`)}
  `;

  S.calc = () => `
    <h2>Lab 3 · Dedup &amp; refcount calculator</h2>
    ${c.lab('Logical vs physical bytes', 'Move the knobs: duplicate share, versions per file, how much of a file an edit changes, tier mix and deletion rate. The chart walks the same data through S1 (whole-object versions, 3×), S3 (chunk dedup, 3×) and S4 (EC tiers). The last block is the garbage that is <b>in flight</b> because of trash retention + GC grace.', `
      <div class="calc-grid">
        <label>Users (M) <input type="range" id="cc-u" min="1" max="1000" value="200"><span id="cc-uv" class="control-val"></span></label>
        <label>Stored GB / user (averaged over MAU: 0.4 GB × 200 M = S4's 80 PB) <input type="range" id="cc-g" min="0.1" max="20" step="0.1" value="0.4"><span id="cc-gv" class="control-val"></span></label>
        <label>Cross-user duplicates <input type="range" id="cc-d" min="0" max="60" value="30"><span id="cc-dv" class="control-val"></span></label>
        <label>Versions kept / file <input type="range" id="cc-v" min="1" max="10" step="0.5" value="3"><span id="cc-vv" class="control-val"></span></label>
        <label>Edit changes % of file <input type="range" id="cc-c" min="1" max="100" value="7.5" step="0.5"><span id="cc-cv" class="control-val"></span></label>
        <label>Hot tier % of bytes <input type="range" id="cc-h" min="1" max="50" value="5"><span id="cc-hv" class="control-val"></span></label>
        <label>Cold tier % of bytes <input type="range" id="cc-k" min="0" max="95" value="70"><span id="cc-kv" class="control-val"></span></label>
        <label>Deleted / day (% of bytes) <input type="range" id="cc-x" min="0" max="1" step="0.01" value="0.1"><span id="cc-xv" class="control-val"></span></label>
        <label>Trash retention (days) <input type="range" id="cc-t" min="0" max="60" value="30"><span id="cc-tv" class="control-val"></span></label>
        <label>GC grace (days) <input type="range" id="cc-r" min="0" max="14" value="7"><span id="cc-rv" class="control-val"></span></label>
      </div>
      <div id="cc-stats" style="margin-top:8px"></div>
      <canvas id="cc-chart" style="height:230px"></canvas>
      <div id="cc-note" class="small muted" style="margin-top:6px"></div>`)}
  `;

  S.rowkey = () => `
    <h2>Lab 4 · Chunk-index row-key &amp; hotspot designer</h2>
    ${c.lab('Row key design: hotspots vs dedup', 'The chunk index takes ~3 chunk writes per upload (refcount ++). Choose a key design and a popularity skew (a few chunks — the empty file, a popular installer — are referenced millions of times). Each tablet absorbs ~10 K writes/s. Watch the bars cross the red capacity line.', `
      <div class="controls">
        <label>Row key <select id="rk-d">
          <option value="sha">chunk_id (sha256) — content-addressed</option>
          <option value="ts">created_ts#chunk_id — monotonic prefix</option>
          <option value="owner">owner_id#chunk_id — per-user key</option>
          <option value="salt">salt(16)#ts#chunk_id — salted time prefix</option></select></label>
        <label>Popularity skew (Zipf s) <input type="range" id="rk-s" min="0" max="1.6" step="0.05" value="1.0"><span id="rk-sv" class="control-val"></span></label>
        <label>Refcount sub-counters <input type="range" id="rk-c" min="1" max="16" value="1"><span id="rk-cv" class="control-val"></span></label>
      </div>
      <div class="controls">
        <label>Chunk writes / s <input type="range" id="rk-w" min="10" max="300" value="90"><span id="rk-wv" class="control-val"></span> K</label>
        <label>Tablets <input type="range" id="rk-t" min="16" max="256" step="16" value="64"><span id="rk-tv" class="control-val"></span></label>
        <button class="btn btn-sm btn-ghost" id="rk-go">↻ Resample</button>
      </div>
      <div id="rk-stats" style="margin:8px 0"></div>
      <canvas id="rk-chart" style="height:200px"></canvas>
      <div class="small muted" style="margin:6px 0 2px">Sample row keys</div><div class="rk-keys" id="rk-keys"></div>
      <div id="rk-note" class="small" style="margin-top:6px"></div>`)}
  `;

  S.playbook = () => `
    <h2>The online migration playbook</h2>
    <p>Each stage change above is the same five-beat pattern. Nothing is ever "stop the world, copy, start".</p>
    ${c.steps([
      { title: '1 · Expand', html: 'Add the new schema/store <b>next to</b> the old one. Only additive, nullable, no table rewrite.' },
      { title: '2 · Dual-write', html: 'Every write goes to both — via the <b>outbox</b> (txn-safe) or a change stream, never "write A then write B" in app code.' },
      { title: '3 · Backfill', html: 'Throttled, resumable batch copy of history with a cursor; idempotent upserts so it can re-run.' },
      { title: '4 · Verify + shadow-read', html: 'Diff old vs new on a sample of live reads and per-range checksums; alert on any mismatch.' },
      { title: '5 · Cut over per tenant, then contract', html: 'Flip reads, then writes, by routing flag (1 % → 10 % → 100 %). Keep the old store a week for rollback, then drop it.' },
    ])}
    ${c.tabs([
      { label: 'Backfill worker (Python)', html: c.code(`def backfill(owner_batch=500):
    last = state.get('last_owner', 0)
    while True:
        owners = old_pg.query("SELECT id FROM users WHERE id > %s ORDER BY id LIMIT %s", last, owner_batch)
        if not owners: break
        for o in owners:
            for f in old_pg.stream("SELECT * FROM files WHERE owner_id=%s", o.id):
                for v in old_pg.query("SELECT * FROM file_versions WHERE file_id=%s", f.id):
                    manifest = chunkify(object_store.get(v.object_key))      # CDC + sha256 per chunk
                    new_db.upsert_version(f, v, manifest)                      # idempotent: PK (file_id, version)
                    chunk_index.add_ref_once(manifest.id, manifest.chunk_ids)  # marker row → exactly-once +1
            checksum_compare(o.id)                                             # per-owner row counts + hashes
            last = o.id; state.put('last_owner', last)
        throttle(max_qps=2000)                                                 # protect the live primary`, { lang: 'python', title: 'S2 → S3 backfill (resumable, idempotent)' }) },
      { label: 'Routing flag (Go)', html: c.code(`// per-owner routing: 'old' → 'dual' → 'new_read' → 'new'
func store(ownerID int64) Store {
    switch routing.Phase(ownerID) {
    case Old:      return oldPG
    case Dual:     return dualWrite{primary: oldPG, shadow: newDB, diff: diffMetrics}   // reads old, writes both, diffs reads
    case NewRead:  return newDB.withFallback(oldPG)
    default:       return newDB
    }
}`, { lang: 'go', title: 'Cut-over by owner, not by table' }) },
    ])}
    ${c.callout('warn', 'Chunk refcounts are the dangerous part', 'Refcounts are <b>derived data</b> that must match the manifests. Backfill increments through a per-manifest marker (so retries don\'t double-count), and the S4 sweeper can <b>recompute</b> truth by scanning manifests — treat the counter as a cache of "who references me", not as the source of truth.')}
  `;

  S.dialogue = () => `
    <h2>Interview deep dive: "design the metadata layer"</h2>
    ${c.dialogue([
      { who: 'i', text: 'We\'re designing Drive. Where does the data live — start with the simplest thing that works.' },
      { who: 'bad', text: 'Postgres with a <code>files</code> table. Store the file in a <code>BYTEA</code> column so it\'s transactional.' },
      { who: 'note', text: 'Transactions on bytes sound attractive, but it ties the database to terabytes, WAL volume, and backup size. This is the classic "why not store files in the DB" trap.' },
      { who: 'c', text: 'Two different shapes of data. <b>Metadata</b> — rows of ~200 B, transactional, queried by folder/owner. <b>Bytes</b> — immutable, large, write-once-read-many, need replication/erasure coding. So: Postgres for metadata with a <code>path/key</code> pointing at an object store; the <b>commit point</b> is one metadata transaction after the bytes are durable.' },
      { who: 'i', text: 'Why not keep the bytes in the DB? Fewer moving parts, atomic.' },
      { who: 'c', text: 'A 10 MiB blob is ~2,500 8 KB pages and it all flows through WAL and replication — one 5 TB file would be impossible. Vacuum, backups, <code>pg_dump</code>, failover time all scale with bytes. And I want direct-to-storage signed URLs so API servers never touch the data path. The "atomicity" I give up is recovered by ordering: <i>bytes first, then the metadata commit</i>; an orphaned object is garbage-collectable, a metadata row pointing at nothing is never created.' },
      { who: 'i', text: 'Fine. You\'re at 100 M files. Why not one big Postgres forever? People run 50 TB Postgres.' },
      { who: 'c', text: 'You can, and I would until it hurts. What hurts first isn\'t size, it\'s the <b>single primary</b>: ~8 K metadata ops/s peak is OK, but autovacuum on 100 M-row indexes, failover minutes, schema-change locks and no horizontal write scale. The usable trigger is "primary at > 50 % CPU at peak <i>or</i> a table > ~1 TB <i>or</i> failover RTO > SLO". Then shard by <code>owner_id</code>: 64 shards, because "my files" is the dominant access path.' },
      { who: 'i', text: 'Sharding by owner — what about shared folders? Carol needs everything shared with her.' },
      { who: 'bad', text: 'Query all shards for <code>file_acl WHERE principal = carol</code>.' },
      { who: 'note', text: 'Scatter-gather: latency = slowest of 64 (or 256) shards and cost scales with shard count. At 150 K ops/s it also multiplies load ×64.' },
      { who: 'c', text: 'Give that access path its <b>own key</b>. <code>shares_by_principal(principal_id, file_id, role)</code> sharded by <i>principal</i>: one shard returns Carol\'s list; then <code>file_dir(file_id → owner shard)</code> lets me fetch the rows by batching one call per distinct owner shard. It\'s an index that I maintain on write, transactionally with the share — denormalise for the read that is 10× more frequent than the write. The price: two writes to two shards, so I use the outbox/tuple write as the source of truth and treat the index as rebuildable.' },
      { who: 'i', text: 'Tell me about the chunk index. Why a separate store from your SQL?' },
      { who: 'c', text: 'Different shape and scale: ~3 B rows at S3 (37 B at S4), key-value, single-row operations, <code>chunk_id = sha256</code> is already uniformly random so a wide-column store spreads it with no hotspot, and the only operations are "multiGet", "increment" and "delete". No joins, no range scans — SQL would add cost without value. Bigtable/Cassandra give me linear scale and single-digit-ms multiGets.' },
      { who: 'i', text: 'But a refcount in a different store from the manifest rows… how do you keep them consistent?' },
      { who: 'c', text: 'I don\'t promise atomicity across them; I promise <b>safety</b>: a chunk is never deleted while some committed manifest references it. Ordering: bytes → increment refs (idempotent per manifest via a marker row) → commit manifest <i>or</i> commit manifest with the refs recorded in an outbox applied by a consumer. Deletes are the dangerous direction, so they go through <code>gc_candidates</code> with a grace window and a <b>re-check against truth</b> before the sweep. Worst case of a lost increment is a garbage chunk that is collected later; worst case of a lost decrement is leaked space. Neither loses data.' },
      { who: 'i', text: 'Why would you move to Spanner at S5? You said sharded SQL worked.' },
      { who: 'c', text: 'Three things stop being solvable by <i>more shards</i>: (1) <b>cross-region</b> consistency — a user in Europe sharing with someone in the US should get externally consistent ACL checks, not eventual; (2) cross-shard transactions — moving a folder between owners, quota + file commit, share + tuple — become single transactions with interleaved tables; (3) operating 1,000+ MySQL shards (resharding, failover, schema change) is a full-time org. Spanner buys TrueTime-based consistency and automatic splits. What I pay: write latency (a Paxos round, 10–15 ms in-region), cost, and I must design keys carefully because the primary key <i>is</i> the physical layout.' },
      { who: 'i', text: 'And interleaving — what does it actually do?' },
      { who: 'c', text: '<code>FileVersions</code>, <code>Manifests</code>, <code>ManifestChunks</code> are physically stored inside their parent <code>Files</code> row\'s key range. An upload commit touching all four is a <b>single-split</b> transaction (one Paxos group, no 2PC), and a manifest read is one contiguous range. I do <i>not</i> interleave what has its own access path — <code>SharesByPrincipal</code> and <code>Changes</code> are root tables keyed by principal/owner. And I avoid monotonic keys: <code>ChangeId</code> is prefixed by <code>OwnerId</code> so inserts spread across splits.' },
      { who: 'good', text: 'Why this lands: it ties every storage choice to an access path, names the failure that triggers each migration, states the invariant (never delete referenced chunks) rather than promising impossible atomicity, and shows what each choice costs.' },
    ], 'Design the metadata layer — with pushback')}
    <h3>Follow-up deep dives</h3>
    ${c.details('How many bytes of metadata per file, and does it fit in memory?', `<p>Per file: <code>files</code> ~250 B + 2 indexes ~300 B, <code>file_versions</code> ~120 B × 1.3, <code>manifests</code> ~100 B, <code>manifest_chunks</code> 1.4 chunks × ~70 B, <code>shares</code>/tuples ~100 B → <b>~1 KB/file all-in</b>. 5 B files → ~5 TB (S3); 500 B files → ~500 TB before replication (S5 ≈ 0.8 PB). It never fits in RAM; what matters is that the <b>working set</b> (hot folders, recent changes) does — which is why listing is by keyset on a covering index.</p>`)}
    ${c.details('Why a per-owner change_id and not a global sequence or timestamp?', `<p>A global sequence is a single hotspot and a cross-shard coordination point. Timestamps collide and clock skew re-orders. A <b>per-owner monotonic counter</b> (assigned inside the owner\'s shard transaction) gives a gap-free-enough, totally ordered log per user; cursor = "last change_id I saw". Shared items: fan-out on write — a share writes a change into the <i>recipient\'s</i> feed too — so one cursor suffices.</p>`)}
    ${c.details('What about huge folders (1 M children) and moves of huge folders?', `<p>Listing is keyset-paginated on <code>(owner_id, parent_id, name)</code> — O(page) regardless of folder size. A move is a <b>single row update</b> on the folder (parent pointer) because children point to the folder, not to a path; if you stored materialised paths a move would rewrite 1 M rows. See the <a href="#/metadata-folder-tree-scaling">folder-tree page</a> for closure tables and shared-drive hot shards.</p>`)}
    ${c.details('How do you make "Bob uploads a duplicate" safe against the dedup side channel?', `<p>If the server says "already have that chunk" to a <i>different</i> user, an attacker can probe whether a specific file exists. Mitigations: only dedup after the client proves possession (hash of a server-chosen random sample), rate-limit <code>chunks:missing</code>, dedup only <i>within</i> an org for sensitive tenants, and charge <b>logical</b> bytes to the quota so there is no observable difference. See the <a href="#/chunking-dedup-blobstore">chunking &amp; dedup page</a>.</p>`)}
  `;

  S.scenarios = () => `
    <h2>When the database bites: scenarios</h2>
    ${c.scenario({
      title: 'GC deletes a chunk that a brand-new upload just deduped against',
      severity: 'critical',
      context: 'S3: refcount hits 0 when Alice\'s last version is purged, and the sweeper deletes immediately. At that moment Bob uploads the same file; <code>/chunks:missing</code> says "chunk exists".',
      symptoms: ['Downloads of Bob\'s file fail with "chunk not found" for exactly one chunk', 'Integrity scrubber reports 1 manifest referencing a missing chunk', 'Happens only for popular content (races need two writers)'],
      rootCause: '<code>missing</code> check (read) and <code>refcount++</code> (write) are not atomic with the sweeper\'s "ref == 0 → delete". Classic TOCTOU between dedup and GC.',
      impact: 'Silent data loss for an acknowledged upload — violates the 11-nines promise.',
      solutions: [
        { name: 'Grace period + re-check (S4 design)', how: 'ref 0 only creates a <code>gc_candidates</code> row. The sweeper waits 7 days, re-reads the refcount and <code>last_seen</code>, and drops the candidate if it was resurrected. A dedup hit also bumps <code>last_seen</code>.', code: { lang: 'sql', title: 'resurrection check', code: `-- sweeper, per candidate
SELECT refcount, last_seen FROM chunk_index WHERE chunk_id = $1;
-- delete only if refcount = 0 AND last_seen < now() - interval '7 days'` }, pros: ['Closes the race with time, no distributed lock', 'Simple to reason about'], cons: ['Garbage lingers 7 extra days (~0.1 %/day × 7 of physical bytes)'], when: 'Always, at PB scale.' },
        { name: 'Mark-and-sweep from manifests', how: 'Periodically build the set of referenced chunk ids from an offline snapshot of manifests; anything unreferenced AND older than the snapshot + grace is deletable. Ignores the counter entirely.', pros: ['Self-heals counter drift', 'Counters become an optimisation'], cons: ['Full scan of billions of manifest rows (batch job)'], when: 'As the periodic audit behind the counters.' },
      ],
      takeaway: 'Never delete on "ref == 0". Make deletion a two-phase, time-delayed, re-checked decision.',
    })}
    ${c.scenario({
      title: '"Shared with me" scatter-gathers 256 shards and times out',
      severity: 'high',
      context: 'S4: shares are stored with the file on the owner\'s shard (<code>file_acl</code>). The home screen asks "everything shared with Carol".',
      symptoms: ['p99 of the Shared tab ≈ 1.8 s while p50 is 40 ms', 'Metadata cluster QPS has a 256× amplification from this one endpoint', 'One slow shard drags every request'],
      rootCause: 'The access path (by <i>principal</i>) doesn\'t match the shard key (by <i>owner</i>), so the query must visit every shard — and latency is the max of 256 calls.',
      impact: 'Timeouts, capacity burned on a read-mostly screen.',
      solutions: [
        { name: 'shares_by_principal index (sharded by principal)', how: 'Write a row on share/unshare, keyed by <code>(principal_id, file_id)</code>; read = 1 shard + batched fetch by owner shard via <code>file_dir</code>.', pros: ['1 + k shards instead of 256', 'Tail ≈ one shard'], cons: ['Two writes per share; must be repaired if they diverge'], when: 'The default.' },
        { name: 'Cache the result', how: 'Per-user cached list with 60 s TTL, invalidated by a notification on share/unshare.', pros: ['Almost free for repeat opens'], cons: ['Stale for ≤ 60 s unless invalidation is perfect'], when: 'In front of the index for heavy users.' },
      ],
      takeaway: 'Every access path that doesn\'t start with the shard key needs its own index — or you pay N shards per request.',
    })}
    ${c.scenario({
      title: 'A viral installer makes one chunk-index row a hotspot',
      severity: 'high',
      context: 'S4: 40 M users upload the same 3 MB installer today. Each upload does <code>refcount++</code> on the same chunk rows. The row key is uniform, but this key is not.',
      symptoms: ['One Bigtable tablet at 100 % CPU, others idle', 'Commit latency p99 spikes for <i>unrelated</i> uploads that live on that tablet', 'Splitting the tablet doesn\'t help'],
      rootCause: 'A single row can\'t be split; all increments serialise on it. Uniform hashing spreads <i>distinct</i> keys, not repeated writes to one key.',
      impact: 'Upload failures for a tablet\'s worth of keys.',
      solutions: [
        { name: 'Sharded counters', how: 'Store <code>chunk_id#00 … chunk_id#15</code> sub-rows; increment a random one; refcount = sum on the (rare) read.', pros: ['16× write headroom', 'Reads are rare (GC only)'], cons: ['Reading refcount is 16 gets'], when: 'For chunks flagged "hot" (count > threshold).' },
        { name: 'Skip the increment for known-hot chunks', how: 'Pin chunks with ≥ 1 M refs as "immortal": refcount frozen, never GC-candidates until a manual audit.', pros: ['Zero write cost for the hottest 0.001 %'], cons: ['Storage leak if they are ever truly orphaned (tiny)'], when: 'Empty file, common installers, stock images.' },
      ],
      takeaway: 'Content-addressed keys are well-distributed by <i>distinct</i> value — popularity skew still creates single-row hotspots. Use sharded counters.',
    })}
    ${c.scenario({
      title: 'Backfill and live writes disagree during the S2 → S3 cut-over',
      severity: 'medium',
      context: 'You dual-write new uploads and backfill history. A user edits a file during the backfill of that same owner.',
      symptoms: ['Shadow-read diff shows old head_version=7 vs new head_version=6', 'A few owners\' files show an older version after cut-over'],
      rootCause: 'Backfill copied a stale snapshot over a newer dual-written row (last-writer-wins by wall-clock).',
      impact: 'Lost edits for a small cohort — the kind of bug found by users.',
      solutions: [
        { name: 'Version-guarded upserts', how: 'Backfill uses <code>INSERT … ON CONFLICT DO UPDATE WHERE excluded.head_version &gt; files.head_version</code>; live writes always win.', pros: ['Idempotent and order-independent'], cons: ['Requires a monotonic version on every table'], when: 'Always.' },
        { name: 'Per-owner freeze window', how: 'Pause writes for one owner for a few seconds while flipping the route, then replay the dual-write buffer.', pros: ['Simple correctness argument'], cons: ['Visible write blip; big owners (shared drives) take longer'], when: 'For the final cut-over of large tenants.' },
      ],
      takeaway: 'Migrations are concurrency problems. Make every copy idempotent and monotonic, and verify with diffs before you flip.',
    })}
  `;

  S.hard = () => `
    <h2>Hard follow-up questions</h2>
    ${c.details('Chunk size 4 MiB — what does it do to the metadata?', `<p>It sets metadata amplification: a 5 TB file = 1.25 M chunks → a 1.25 M-row manifest (~90 MB). Too small (64 KiB) → <i>16× more</i> manifest rows and chunk-index entries per byte; too big (64 MiB) → one changed byte re-uploads 64 MiB and dedup granularity is useless. Content-defined 1/4/16 MiB (min/avg/max) balances dedup hit rate against index size. Huge files store the manifest as paged chunks-of-chunk-ids to avoid a single giant row.</p>`)}
    ${c.details('Would you ever store small files inside the metadata row?', `<p>Yes — an "inline data" optimisation for files &lt; ~64 KB (≈ 50 % of files by count, &lt; 1 % of bytes): the bytes live in the manifest/row itself (or in a packed blob), saving an object-store round trip and 1 chunk-index entry. Cost: bigger rows, can\'t dedup them across users (fine — tiny), and moving to a chunk when it grows. See small-file packing on the chunking page.</p>`)}
    ${c.details('Why Bigtable/Cassandra for the chunk index and not Spanner?', `<p>Chunk index operations are single-row increments and multiGets at 100 K+/s with <b>no cross-row transactions</b>; consistency is guarded by idempotency and the GC grace window, so I don\'t need to pay Spanner\'s Paxos-per-write and per-node price for ~450 B rows. The <i>metadata</i> needs cross-row transactions (version + manifest + change + quota) → Spanner. Match the store to the consistency requirement of each shape.</p>`)}
    ${c.details('How do you reshard 64 → 256 online?', `<p>Vitess <code>Reshard</code>: create target shards, VReplication copies rows by the vindex range and tails the binlog, you verify with <code>VDiff</code>, switch <b>reads</b> then <b>writes</b> (a few-second write pause, replicated reverse stream kept for rollback), and finally retire the sources. With 256 = 4×64 each old shard splits into 4 — no data crosses between unrelated shards.</p>`)}
    ${c.details('Where would you not use a secondary index?', `<p>On the chunk index (no <code>refcount = 0</code> index — it would make every increment a write to two places and hotspots the zero bucket); use the <code>gc_candidates</code> table fed at the 1→0 transition instead. Also not on <code>changes</code> beyond the PK (it\'s append-only), and not on <code>file_versions.sha256</code> (dedup is per chunk, not per file).</p>`)}
    ${c.details('Single region vs multi-region consistency for "just uploaded, list now"?', `<p>The upload ack comes from the <b>home region</b> leader, so the owner reading in their home region is strongly consistent. Other regions use stale reads (≤ ~10 s) for listings and a <b>min_change_id / commit timestamp token</b> for read-your-writes — if the replica hasn\'t reached the token, the read waits or goes to the leader. That\'s the Spanner-style "bounded staleness + causal token" pattern.</p>`)}
  `;

  const QUIZ = [
    { q: 'Why does Drive keep file bytes out of Postgres from S1 on?', options: ['Postgres cannot store binary data', 'Bytes would dominate WAL, replication, backups and vacuum; object storage gives cheap durable replication and direct signed-URL transfer', 'Object stores support SQL', 'To make uploads slower but safer'], answer: 1, explain: 'Metadata (small, transactional) and bytes (large, immutable) have opposite storage needs; separate them and order the commit (bytes first, then metadata).' },
    { q: 'At S3 what is the shard key for "list my folder" and what must "Shared with me" use instead?', options: ['file_id for both', 'owner_id for listing; a separate index keyed by principal_id for shares', 'name for listing; owner_id for shares', 'Timestamp for both'], answer: 1, explain: 'Each access path gets its own key; otherwise you scatter-gather every shard.' },
    { q: 'Bob uploads a file identical to Alice\'s at S3. What is physically written?', options: ['A full 10 MiB copy', 'Only a new manifest, file/version rows, and refcount increments — 0 chunk bytes', 'Only the last chunk', 'Nothing, Bob\'s file is a pointer to Alice\'s row'], answer: 1, explain: 'The client asks /chunks:missing, learns every chunk exists, and commits a manifest of the same chunk ids; refcounts go to 2.' },
    { q: 'Alice edits the last 2 MiB of a 10 MiB file. Physical bytes added at S1 vs S3?', options: ['10 MiB vs 2 MiB', '2 MiB vs 2 MiB', '10 MiB vs 10 MiB', '2 MiB vs 10 MiB'], answer: 0, explain: 'S1 stores every version as a whole object; S3 reuses c1 and c2 and adds only the new chunk.' },
    { q: 'Which is the SAFE way to garbage-collect chunks?', options: ['Delete when refcount reaches 0', 'Record candidates at ref 0, wait a grace period, re-check refcount/last_seen, then delete', 'Delete on a nightly timer all chunks older than 30 days', 'Never delete chunks'], answer: 1, explain: 'Dedup can resurrect a chunk between "ref = 0" and the delete; grace + re-check closes the race.' },
    { q: 'Why is chunk_id (SHA-256) a good Bigtable row key but created_ts#chunk_id is not?', options: ['Timestamps are longer', 'SHA-256 spreads writes uniformly over tablets; a monotonic prefix sends all new writes to the last tablet', 'Bigtable cannot sort timestamps', 'Hex is faster than binary'], answer: 1, explain: 'Monotonic keys concentrate load on one tablet (hotspot).' },
    { q: 'What does INTERLEAVE IN PARENT Files buy in Spanner?', options: ['Smaller rows', 'Child rows (versions, manifests, manifest chunks) are co-located with the file row, so an upload commit is a single-split transaction and a manifest read is one range', 'Automatic sharding by name', 'Faster indexes on Name'], answer: 1, explain: 'Interleaving is physical co-location by primary-key prefix.' },
    { q: 'A single viral chunk gets 40 M refcount increments. Best fix?', options: ['Add more tablets', 'Sharded counters (chunk_id#00…#15) and/or pin it as immortal', 'Use a bigger machine for the tablet', 'Drop the refcount'], answer: 1, explain: 'A row cannot be split; spread the increments across sub-rows.' },
    { q: 'Why is user quota charged in LOGICAL bytes even when a chunk was deduplicated?', options: ['To maximise revenue', 'To avoid a side channel revealing whether others store the same content, and keep accounting independent of GC', 'Because physical bytes are unknown', 'Quota is not charged at all'], answer: 1, explain: 'A dedup-dependent quota would leak existence of content and change when other users delete.' },
    { q: 'Why move to Spanner at S5 instead of resharding to 1,024 MySQL shards?', options: ['SQL is not supported on shards', 'Cross-region consistency, single-transaction cross-entity updates via interleaving, and no resharding/failover toil', 'Spanner is cheaper per GB', 'Shards cannot be replicated'], answer: 1, explain: 'The pain isn\'t row count; it\'s global consistency, cross-shard transactions and operating the fleet.' },
  ];
  const TAKEAWAYS = [
    '<b>Bytes and metadata are different shapes.</b> Postgres (then sharded SQL → Spanner) for small transactional rows; object/chunk storage for bytes; the commit point is a single metadata transaction.',
    '<b>Every access path needs its own key.</b> Listing by <code>owner_id</code>, Shared-with-me by <code>principal_id</code>, chunk lookups by <code>sha256</code>, changes by <code>(owner_id, change_id)</code>.',
    '<b>Content addressing</b> (S3) turns duplicates and versions into manifest rows + refcounts: Bob\'s duplicate and Alice\'s v2 cost almost no bytes.',
    '<b>Refcounts are derived data.</b> Safety = grace period + re-check + (periodic) mark-and-sweep from manifests; never delete on ref 0.',
    '<b>Physical layout evolves independently of the logical schema:</b> S4 adds storage class, EC stripes, gc_candidates and quotas without changing manifests.',
    '<b>Spanner at S5</b> is about global consistency and cross-entity transactions: <code>INTERLEAVE IN PARENT Files</code> makes commit single-split. Dedup is regional because of residency.',
    '<b>Every stage change is an online migration:</b> expand → dual-write (outbox) → backfill (idempotent, version-guarded) → verify → per-tenant cut-over → contract.',
  ];

  /* ================================================================== */
  /* Wiring                                                              */
  /* ================================================================== */
  const LABEL = { upload: '⬆️ Alice uploads', dup: '📋 Bob uploads the same file', edit: '✏️ Alice edits', move: '📁 Move', share: '🔗 Share with Carol', shared: '📥 Carol: Shared with me', download: '⬇️ Download', sync: '🔄 Phone syncs', trash: '🗑️ Trash', age: '⏳ +90 days', gc: '🧹 Purge / GC' };
  const ACTS = Object.keys(LABEL);
  const tile = (label, value, sub, tone) => `<div class="stat${tone ? ' stat-' + tone : ''}"><div class="stat-label">${label}</div><div class="stat-value">${value}</div><div class="small dim">${sub || ''}</div></div>`;

  function wireExplorer(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    let s, groups, n, playing = 0;
    const draw = () => {
      $('dx-stores').innerHTML = renderViewsHTML(s, true);
      $('dx-banner').innerHTML = s.banner ? `<div class="dx-banner ${s.banner.tone}">${s.banner.html}</div>` : '';
      $('dx-log').innerHTML = groups.length ? groups.slice().reverse().map((g) => `<div class="dx-sep">${esc(g.label)}</div>` + logHTML(g.entries)).join('') : '<div class="dim small" style="padding:6px">Press an action — the statements appear here.</div>';
      const lg = logicalBytes(s), ph = physBytes(s), rw = rawBytes(s);
      $('dx-bytes').innerHTML = tile('Logical bytes (all versions)', szf(lg), 'what users think they store') +
        tile('Physical unique bytes', szf(ph), lg ? (ph < lg ? 'saved ' + Math.round((1 - ph / lg) * 100) + ' % by dedup' : 'no dedup at this stage') : '', ph < lg ? 'good' : '') +
        tile('Raw bytes on disks', szf(rw), s.stage === 0 ? '1 copy, 1 disk' : s.stage < 4 ? '3× replication' : 'hot 3× · warm RS(10,4) 1.4×' + (s.stage >= 5 ? ' · + geo copy' : ''), rw > ph * 2.9 ? 'warn' : 'good');
      $('dx-erd').innerHTML = erdSVG(s.stage);
      const cur = {};
      views(s).forEach((v) => { const pv = s.snap[v.name] || {}; if (v.rows.some((r) => pv[r.slice(0, v.kn || 1).join('|')] !== r.join('¦'))) cur[v.name] = 1; });
      const readDbs = {};
      s.log.forEach((e) => { if (e.k === 'r') readDbs[e.db] = 1; });
      const boxes = [...$('dx-erd').querySelectorAll('.e-box')];
      boxes.forEach((b) => { if (cur[b.getAttribute('data-v')] || readDbs[b.getAttribute('data-db')]) b.classList.add('hot'); });
      ctx.timeout(() => boxes.forEach((b) => b.classList.remove('hot')), 1800);
    };
    const run = (act) => {
      const a = s.log.length;
      exec(s, act);
      n++;
      groups.push({ label: `#${n} ${LABEL[act]} · ${STAGES[s.stage].k}`, entries: s.log.slice(a) });
      if (groups.length > 30) groups.shift();
      draw();
    };
    const setStage = (i) => {
      playing++;
      s = freshState(i);
      groups = []; n = 0;
      STAGES.forEach((_, j) => $('dx-s' + j).classList.toggle('on', j === i));
      $('dx-sname').textContent = `${STAGES[i].k} · ${STAGES[i].name} · ${STAGES[i].files} files · ${STAGES[i].w}`;
      draw();
    };
    STAGES.forEach((_, i) => $('dx-s' + i).addEventListener('click', () => setStage(i)));
    ACTS.forEach((a) => $('dx-' + a).addEventListener('click', () => { playing++; run(a); }));
    $('dx-reset').addEventListener('click', () => setStage(s.stage));
    $('dx-play').addEventListener('click', () => {
      setStage(s.stage);
      const token = playing;
      ['upload', 'dup', 'edit', 'move', 'share', 'shared', 'sync', 'download', 'age', 'trash', 'gc', 'gc'].forEach((a, k) => ctx.timeout(() => { if (!ctx.dead && token === playing) run(a); }, 300 + k * 1300));
    });
    setStage(3);
  }

  /* ---------- Lab 2: query planner ---------- */
  const SHN = [1, 1, 1, 64, 256, 500];
  const TAB = [1, 1, 1, 200, 2000, 20000];
  const MDN = ['Postgres (the VM)', 'Postgres primary', 'Postgres replica', 'metadata shards', 'metadata shards', 'Spanner splits'];
  const BASE = [1.2, 2, 1.5, 3, 3.5, 6];
  const OPTL = { list: 'keyset pagination (vs OFFSET)', shared: 'principal-keyed index', dedup: 'batched multiGet (vs one RPC per id)', manifest: 'immutable manifest cache', changes: 'cursor on (owner_id, change_id)', commit: 'co-located data (shard by owner / interleaved)', gc: 'gc_candidates / trashed_at index' };
  function plan(q, st, o) {
    const sh = SHN[st], b = BASE[st], opt = o.opt, md = MDN[st];
    const lane = (name, total, t) => ({ name, total, t });
    const r = { lanes: [], hops: [], hit: 0, text: '', na: '' };
    const SQLT = {
      list: opt ? 'SELECT … FROM files WHERE owner_id=$o AND parent_id=$p AND name > $last ORDER BY name LIMIT 100' : 'SELECT … FROM files WHERE owner_id=$o AND parent_id=$p ORDER BY name LIMIT 100 OFFSET $deep',
    };
    if (q === 'list') {
      const nn = Math.round(Math.pow(10, o.n));
      const rows = opt ? 100 : Math.min(nn, Math.round(nn / 2) + 100);
      r.hops = [{ n: 1, med: b + rows * 0.003, sig: 0.35 }];
      r.lanes = [lane(md, sh, 1)];
      r.text = `${SQLT.list}\n<span class="ph">index</span> files_name_uq (owner_id, parent_id, name)   <span class="ph">rows examined</span> ${sim.fmt(rows)}  (folder has ${sim.fmt(nn)} children)\n<span class="ph">routing</span> owner_id → ${st >= 3 ? '1 of ' + sh + ' shards' : 'the one primary'}`;
    } else if (q === 'shared') {
      if (st === 0) r.na = 'S0 has no sharing — there is no ACL table.';
      else if (st <= 2) {
        const acl = [0, 3e5, 3e7][st];
        r.hops = [{ n: 1, med: opt ? b + 1 : b + acl * 0.0001, sig: 0.35 }];
        r.lanes = [lane(md, 1, 1)];
        r.text = `SELECT f.* FROM file_acl a JOIN files f ON f.id=a.file_id WHERE a.principal_id=$me …\n<span class="ph">index</span> ${opt ? 'file_acl_principal (principal_type, principal_id) → ~50 entries' : 'NONE → sequential scan of file_acl (' + sim.fmt(acl) + ' rows)'}`;
      } else if (opt) {
        r.hops = [{ n: 1, med: b, sig: 0.35 }, { n: 5, med: b, sig: 0.4 }];
        r.lanes = [lane('shares_by_principal (1 shard)', sh, 1), lane('owner shards via file_dir', sh, 5)];
        r.text = `SELECT file_id, role FROM shares_by_principal WHERE principal_id=$me ORDER BY updated_at DESC LIMIT 50\n→ file_dir → batched SELECT per distinct owner shard\n<span class="ph">hops</span> 2 sequential · parallel fan-out k≈5 owner shards`;
      } else {
        const T = sh;
        r.hops = [{ n: T, med: b * 2, sig: 0.5 }];
        r.lanes = [lane(md + ' (scatter)', sh, T)];
        r.text = `SELECT … FROM file_acl WHERE principal_id=$me   -- acl stored with the FILE on the OWNER's shard\n<span class="ph">routing</span> shard key is owner_id → principal query must visit ALL ${sim.fmt(T)} shards; latency = max of ${sim.fmt(T)} calls`;
      }
    } else if (q === 'dedup') {
      if (st < 3) r.na = 'No chunk index before S3 — nothing to deduplicate against (whole objects per version).';
      else {
        const k = o.k, tab = TAB[st];
        r.hops = opt ? [{ n: Math.min(k, tab), med: b, sig: 0.45 }] : [{ n: 1, med: b, sig: 0.45, rep: k }];
        r.lanes = [lane('chunk-index tablets (of ' + sim.fmt(tab) + ')', Math.min(tab, 64), Math.min(opt ? k : 1, 64))];
        r.text = `POST /chunks:missing  [${k} chunk ids]\n<span class="ph">row key</span> chunk_id (sha256) → ${opt ? 'one multiGet, ids grouped per tablet, parallel' : k + ' sequential single-row RPCs'}\n<span class="ph">tablets touched</span> ≈ ${Math.min(k, tab)}`;
      }
    } else if (q === 'manifest') {
      const k = o.k;
      if (st === 0) { r.hops = [{ n: 1, med: b, sig: 0.3 }]; r.lanes = [lane(md, 1, 1)]; r.text = 'SELECT disk_path FROM files WHERE id=$1  → then the app streams from disk'; }
      else if (st <= 2) { r.hops = [{ n: 1, med: b, sig: 0.3 }]; r.lanes = [lane(md, 1, 1)]; r.hit = st === 2 && opt ? 0.9 : 0; r.text = `SELECT object_key FROM files JOIN file_versions …  (1 row)\n${st === 2 ? '<span class="ph">cache</span> Redis meta:{file_id} ' + (opt ? '90 % hit' : 'off') : ''}`; }
      else {
        r.hops = [{ n: 1, med: b, sig: 0.35 }, { n: Math.min(k, 64), med: b + 1, sig: 0.4 }];
        r.hit = opt ? 0.95 : 0;
        r.lanes = [lane('manifest shard', sh, 1), lane('chunk-index tablets (locations)', 64, Math.min(k, 64))];
        r.text = `SELECT idx, chunk_id FROM manifest_chunks WHERE manifest_id=$m ORDER BY idx   -- ${k} rows, 1 ${st === 5 ? 'split (interleaved)' : 'shard'}\nmultiGet locations for ${k} chunks\n<span class="ph">cache</span> a manifest is immutable → cache ${opt ? 'ON: 95 % hit, skips both hops' : 'OFF'}`;
      }
    } else if (q === 'changes') {
      const files = [1e4, 1e6, 1e8, 5e9 / 64, 80e9 / 256, 500e9 / 500][st];
      if (st === 0) { r.hops = [{ n: 1, med: 12, sig: 0.4 }]; r.lanes = [lane(md, 1, 1)]; r.text = 'No change feed: client re-lists everything (10 K rows) and diffs locally'; }
      else if (opt) { r.hops = [{ n: 1, med: b + 0.5, sig: 0.35 }]; r.lanes = [lane(md, sh, 1)]; r.text = `SELECT change_id,file_id,kind FROM changes WHERE owner_id=$o AND change_id > $cursor LIMIT 500\n<span class="ph">PK range</span> (owner_id, change_id) → rows ∝ new changes`; }
      else { r.hops = [{ n: sh, med: b + files * 0.0001, sig: 0.4 }]; r.lanes = [lane(md + ' (scatter)', sh, sh)]; r.text = `SELECT … FROM files WHERE updated_at > $t   -- no per-owner log\n<span class="ph">scan</span> ${sim.fmt(files)} rows per shard × ${sim.fmt(sh)} shards`; }
    } else if (q === 'commit') {
      if (st === 0) { r.hops = [{ n: 1, med: 3, sig: 0.4 }]; r.lanes = [lane(md, 1, 1)]; r.text = 'INSERT files; UPDATE users  (no txn with the disk write)'; }
      else if (st <= 2) { r.hops = [{ n: 1, med: st === 1 ? 8 : 9, sig: 0.4 }]; r.lanes = [lane(md, 1, 1)]; r.text = `BEGIN; INSERT file_versions; UPDATE files; INSERT changes; UPDATE users${st === 2 ? '; INSERT outbox' : ''}; COMMIT\n1 primary · ~4 row writes`; }
      else if (st <= 4) {
        r.hops = opt ? [{ n: 1, med: 8, sig: 0.4 }, { n: 3, med: 4, sig: 0.45 }] : [{ n: 3, med: 8, sig: 0.4 }, { n: 3, med: 8, sig: 0.4 }];
        r.lanes = [lane(md, sh, opt ? 1 : 3), lane('chunk-index tablets', 64, 3)];
        r.text = opt ? `1 shard txn (manifest, manifest_chunks, version, file, change) then 3 chunk-index increments\n<span class="ph">single-shard</span> ✔` : `files / manifests / versions sharded by DIFFERENT keys → 3 shards ⇒ two-phase commit (prepare + commit)\n<span class="ph">cross-shard txn</span> ✘`;
      } else {
        r.hops = opt ? [{ n: 1, med: 12, sig: 0.4 }, { n: 3, med: 4, sig: 0.45 }] : [{ n: 4, med: 12, sig: 0.4 }, { n: 4, med: 12, sig: 0.4 }, { n: 3, med: 4, sig: 0.45 }];
        r.lanes = [lane('Spanner splits', 64, opt ? 1 : 4), lane('regional chunk-index tablets', 64, 3)];
        r.text = opt ? 'Files + FileVersions + Manifests + ManifestChunks INTERLEAVED → ONE split → one Paxos round (no 2PC)' : 'Un-interleaved tables → rows in 4 different splits → 2PC across 4 Paxos groups (+1–2 round trips)';
      }
    } else if (q === 'gc') {
      if (st === 0) r.na = 'No GC at S0: DELETE + unlink is immediate.';
      else if (st <= 2) {
        const rows = [0, 1.3e6, 1.3e8][st];
        r.hops = [{ n: 1, med: opt ? b + 3 : b + rows * 0.0001, sig: 0.4 }];
        r.lanes = [lane(md, 1, 1)];
        r.text = `SELECT … FROM file_versions JOIN files WHERE trashed_at < now()-30d\n<span class="ph">index</span> ${opt ? 'idx trashed_at → only candidates' : 'none → scan ' + sim.fmt(rows) + ' rows'}`;
      } else {
        const tab = TAB[st], rows = [0, 0, 0, 3e9, 37e9, 450e9][st];
        r.hops = opt ? [{ n: 1, med: b + 35, sig: 0.4 }] : [{ n: Math.min(tab, 2000), med: (rows / tab / 1e6) * 1000, sig: 0.3 }];
        r.lanes = [lane('chunk-index tablets', 64, opt ? 1 : 64)];
        r.text = opt ? 'SELECT chunk_id FROM gc_candidates WHERE first_zero_ref_at < now()-7d LIMIT 10000   -- range on gc_due' : `scan chunk index for refcount = 0 → ${sim.fmt(rows)} rows ÷ ${sim.fmt(tab)} tablets (~1 M rows/s each)`;
      }
    }
    return r;
  }

  function wirePlanner(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    const rand = sim.rng(11);
    const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
    const draw = (h) => h.med * Math.exp(h.sig * gauss());
    const fmtMs = (x) => (x < 1000 ? (x < 10 ? x.toFixed(1) : Math.round(x)) + ' ms' : (x / 1000).toFixed(1) + ' s');
    let last;
    const cfg = () => ({ opt: $('qp-opt').checked, n: +$('qp-n').value, k: +$('qp-k').value });
    const lanes = (p, touch) => {
      $('qp-lanes').innerHTML = p.lanes.map((l) => {
        const cells = Math.min(l.total, 64);
        const pick = new Set();
        const want = Math.min(touch ? Math.max(1, Math.round(l.t * cells / Math.max(1, l.total))) : 0, cells);
        while (pick.size < want) pick.add(Math.floor(rand() * cells));
        const html = cells <= 1 ? `<div class="qp-cell big ${touch ? 'on' : ''}">${touch ? '1 / 1' : '1'}</div>` : Array.from({ length: cells }, (_, i) => `<div class="qp-cell ${pick.has(i) ? 'on' : ''}"></div>`).join('');
        return `<div class="qp-lane"><div class="qp-lname">${esc(l.name)}<br><span class="dim">touched ${sim.fmt(l.t)} of ${sim.fmt(l.total)}${l.total > 64 ? ' (64 shown)' : ''}</span></div><div class="qp-cells">${html}</div></div>`;
      }).join('');
    };
    const refresh = () => {
      const q = $('qp-q').value, st = +$('qp-st').value;
      $('qp-optl').textContent = OPTL[q];
      $('qp-nw').style.display = q === 'list' ? '' : 'none';
      $('qp-kw').style.display = q === 'dedup' || q === 'manifest' ? '' : 'none';
      $('qp-nv').textContent = sim.fmt(Math.round(Math.pow(10, +$('qp-n').value))) + ' children';
      $('qp-kv').textContent = $('qp-k').value;
      const p = plan(q, st, cfg());
      last = p;
      $('qp-plan').innerHTML = p.na ? `<span class="ph">n/a at ${STAGES[st].k}</span> — ${esc(p.na)}` : p.text;
      lanes(p.na ? { lanes: [] } : p, false);
      if (p.na) { $('qp-stats').innerHTML = ''; const cv = $('qp-chart'); const x = sim.prepCanvas(cv); if (x) x.ctx.clearRect(0, 0, x.w, x.h); }
      else $('qp-stats').innerHTML = '<span class="dim small">Press ▶ Run to simulate 2,000 requests.</span>';
    };
    const run = () => {
      refresh();
      const p = last;
      if (p.na) return;
      const L = [];
      for (let i = 0; i < 2000; i++) {
        if (p.hit && rand() < p.hit) { L.push(0.4 + rand() * 0.3); continue; }
        let t = 0;
        for (const h of p.hops) {
          const reps = h.rep || 1;
          for (let r = 0; r < reps; r++) { let m = 0; for (let j = 0; j < h.n; j++) m = Math.max(m, draw(h)); t += m; }
        }
        L.push(t);
      }
      L.sort((a, b) => a - b);
      const q = (f) => L[Math.min(L.length - 1, Math.floor(f * L.length))];
      const calls = p.hops.reduce((a, h) => a + h.n * (h.rep || 1), 0);
      const p99 = q(0.99);
      $('qp-stats').innerHTML = c.stats([{ label: 'p50', value: fmtMs(q(0.5)) }, { label: 'p95', value: fmtMs(q(0.95)) }, { label: 'p99', value: fmtMs(p99), tone: p99 > 300 ? 'bad' : p99 > 50 ? 'warn' : 'good' }, { label: 'backend calls / request', value: sim.fmt(calls), tone: calls > 50 ? 'bad' : calls > 6 ? 'warn' : 'good' }, { label: 'backend calls/s @ 10 K req/s', value: sim.fmt(calls * 1e4), tone: calls > 50 ? 'bad' : '' }]);
      lanes(p, true);
      const edges = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 3000, 1e9];
      const labels = ['<1', '1-2', '2-5', '5-10', '10-20', '20-50', '50-100', '100-200', '200-500', '0.5-1s', '1-3s', '>3s'];
      const cnt = labels.map(() => 0);
      L.forEach((v) => { const i = edges.findIndex((e) => v < e); cnt[Math.max(0, i - 1 < 0 ? 0 : i - 1)]++; });
      const cols = labels.map((_, i) => (i >= 8 ? '#ef4444' : i >= 6 ? '#eab308' : '#22c55e'));
      sim.barChart($('qp-chart'), { labels, values: cnt, colors: cols, fmt: (v) => String(Math.round(v)) });
    };
    ['qp-q', 'qp-st', 'qp-opt', 'qp-n', 'qp-k'].forEach((id) => $(id).addEventListener('input', refresh));
    $('qp-run').addEventListener('click', run);
    refresh();
  }

  /* ---------- Lab 3: dedup & refcount calculator ---------- */
  function wireCalc(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    const ids = ['u', 'g', 'd', 'v', 'c', 'h', 'k', 'x', 't', 'r'];
    const unit = { u: ' M', g: ' GB', d: ' %', v: '', c: ' %', h: ' %', k: ' %', x: ' %/day', t: ' d', r: ' d' };
    const calc = () => {
      const v = {};
      ids.forEach((i) => { v[i] = +$('cc-' + i).value; $('cc-' + i + 'v').textContent = v[i] + unit[i]; });
      const L = v.u * 1e6 * v.g * 1e9;                         // logical, one version of everything
      const naive = L * v.v;                                    // S1/S2: every version a whole object
      const chunkOv = 1 + (v.v - 1) * (v.c / 100);
      const unique = L * chunkOv * (1 - v.d / 100);             // S3: chunk dedup
      const hot = v.h / 100, cold = Math.min(v.k / 100, 1 - hot), warm = Math.max(0, 1 - hot - cold);
      const ecf = hot * 3 + warm * 1.4 + cold * (18 / 14);
      const raw3 = unique * 3, raw4 = unique * ecf;
      const garbage = unique * (v.x / 100) * (v.t + v.r);
      const cost = (b) => b / 1e12 * 20;                        // $20 / TB-month
      $('cc-stats').innerHTML = c.stats([
        { label: 'Logical (1 version)', value: sim.fmtBytes(L) },
        { label: 'S1/S2 raw (whole versions ×3)', value: sim.fmtBytes(naive * 3), tone: 'bad' },
        { label: 'S3 raw (chunk dedup ×3)', value: sim.fmtBytes(raw3), tone: 'warn' },
        { label: 'S4 raw (EC tiers ' + ecf.toFixed(2) + '×)', value: sim.fmtBytes(raw4), tone: 'good' },
        { label: 'Version overhead (chunked)', value: '+' + Math.round((chunkOv - 1) * 100) + ' %' },
        { label: 'Garbage in flight', value: sim.fmtBytes(garbage), tone: garbage > unique * 0.05 ? 'warn' : '' },
        { label: 'Saved vs S2 / month', value: '$' + sim.fmt(cost(naive * 3 - raw4)) },
      ]);
      sim.barChart($('cc-chart'), { labels: ['Logical', 'S1/S2 whole ×3', 'S3 dedup ×3', 'S4 EC tiers', 'Physical unique', 'Garbage'], values: [L, naive * 3, raw3, raw4, unique, garbage], colors: ['#64748b', '#ef4444', '#eab308', '#22c55e', '#38bdf8', '#a78bfa'], fmt: (b) => sim.fmtBytes(b) });
      $('cc-note').innerHTML = `Chunk-level versions: 1 + (${v.v} − 1) × ${v.c} % = <b>${chunkOv.toFixed(2)}×</b> vs ${v.v}× for whole objects. ${warn(v)}`;
    };
    const warn = (v) => (v.r === 0 ? '<span class="bad">Grace 0 days → the dedup-vs-GC race is wide open.</span>' : v.t + v.r > 45 ? 'A long retention + grace keeps a lot of garbage in flight — it is the price of safety.' : 'Garbage in flight = deleted/day × (retention + grace).');
    ids.forEach((i) => $('cc-' + i).addEventListener('input', calc));
    calc();
  }

  /* ---------- Lab 4: row-key designer ---------- */
  function wireRowkey(root, ctx) {
    const $ = (id) => root.querySelector('#' + id);
    const NC = 100000, N = 20000;
    let seed = 5;
    const run = () => {
      const d = $('rk-d').value, s = +$('rk-s').value, cn = +$('rk-c').value, w = +$('rk-w').value * 1000, T = +$('rk-t').value;
      $('rk-sv').textContent = s.toFixed(2); $('rk-cv').textContent = cn; $('rk-wv').textContent = $('rk-w').value; $('rk-tv').textContent = T;
      const rand = sim.rng(seed);
      const zc = sim.zipf(NC, s, rand), zo = sim.zipf(10000, 1.1, rand);
      const load = new Array(T).fill(0), keys = [];
      for (let i = 0; i < N; i++) {
        const ch = zc();
        const sub = cn > 1 ? Math.floor(rand() * cn) : 0;
        let t, key;
        const cid = ('00000' + (ch * 2654435761 % 4294967296).toString(16)).slice(-8) + '…';
        if (d === 'sha') { t = sim.fnv1a('c' + ch + '#' + sub) % T; key = cid + (cn > 1 ? '#' + sub : ''); }
        else if (d === 'ts') { t = T - 1; key = '1735689' + (600 + (i >> 6)) + '#' + cid; }
        else if (d === 'owner') { const o = zo(); t = sim.fnv1a('o' + o) % T; key = 'u' + o + '#' + cid; }
        else { const salt = Math.floor(rand() * 16); t = Math.floor(salt * (T / 16)); key = ('0' + salt).slice(-2) + '#1735689' + (600 + (i >> 6)) + '#' + cid; }
        load[t]++;
        if (i < 14) keys.push({ key, t });
      }
      const ps = load.map((x) => (x / N) * w);
      const cap = 10000;
      const mx = Math.max(...ps), over = ps.filter((x) => x > cap).length;
      const hotT = ps.indexOf(mx);
      $('rk-stats').innerHTML = c.stats([
        { label: 'Hottest tablet', value: sim.fmt(mx) + '/s', tone: mx > cap ? 'bad' : mx > cap * 0.6 ? 'warn' : 'good' },
        { label: 'Utilisation', value: Math.round(mx / cap * 100) + ' %', tone: mx > cap ? 'bad' : '' },
        { label: 'Tablets over capacity', value: String(over), tone: over ? 'bad' : 'good' },
        { label: 'Cross-user dedup', value: d === 'owner' ? 'broken (0 %)' : 'works', tone: d === 'owner' ? 'bad' : 'good' },
        { label: 'Busy tablets', value: ps.filter((x) => x > 0.05 * (w / T)).length + ' / ' + T },
      ]);
      $('rk-keys').innerHTML = keys.map((k) => `<div class="${ps[k.t] > cap ? 'hot' : ''}">${esc(k.key)}  → tablet ${k.t}</div>`).join('');
      const note = { sha: 'Uniform for <i>distinct</i> chunks, but a popular chunk is one row: raise Zipf s and watch one bar jump. Sub-counters spread that row\'s increments across tablets.', ts: 'Every new write lands on the last tablet — the classic monotonic-key hotspot. Capacity does not scale with tablets.', owner: 'Even-ish by owner (whales skew it) but the same content under two owners is two rows: <b>dedup ratio drops to 0</b> — you re-created S2.', salt: 'Salting fixes the monotonic hotspot but only across <b>16</b> tablets (salt count caps parallelism) and range reads need 16 scans.' }[d];
      $('rk-note').innerHTML = '💡 ' + note;
      const p = sim.prepCanvas($('rk-chart'));
      if (!p) return;
      const { ctx: g, w: W, h: H } = p;
      g.clearRect(0, 0, W, H);
      const pad = { l: 50, r: 10, t: 10, b: 20 };
      const ymax = Math.max(mx, cap) * 1.15;
      const bw = (W - pad.l - pad.r) / T;
      g.font = '11px ui-monospace, monospace';
      ps.forEach((x, i) => { const hh = (x / ymax) * (H - pad.t - pad.b); g.fillStyle = x > cap ? '#ef4444' : i === hotT && x > cap * 0.6 ? '#f97316' : '#22c55e'; g.fillRect(pad.l + i * bw, H - pad.b - hh, Math.max(1, bw - 1), hh); });
      const yc = H - pad.b - (cap / ymax) * (H - pad.t - pad.b);
      g.strokeStyle = '#ef4444'; g.setLineDash([5, 4]); g.beginPath(); g.moveTo(pad.l, yc); g.lineTo(W - pad.r, yc); g.stroke(); g.setLineDash([]);
      g.fillStyle = '#fca5a5'; g.fillText('capacity ~10 K/s', pad.l + 4, yc - 4);
      g.fillStyle = '#64748b'; g.fillText(sim.fmt(ymax) + '/s', 4, pad.t + 8); g.fillText('0', 30, H - pad.b); g.fillText('tablet 0 → ' + (T - 1) + ' (key range order)', pad.l, H - 4);
    };
    ['rk-d', 'rk-s', 'rk-c', 'rk-w', 'rk-t'].forEach((id) => $(id).addEventListener('input', run));
    $('rk-go').addEventListener('click', () => { seed += 7; run(); });
    run();
  }

  CA.register({
    id: 'database-at-every-stage',
    section: 'journey',
    order: 60,
    title: 'The Database at Every Stage',
    level: 'Expert',
    minutes: 55,
    labs: 4,
    tags: ['database', 'schema', 'ERD', 'DDL', 'Postgres', 'Bigtable', 'Spanner', 'Cassandra', 'sharding', 'dedup', 'refcount', 'migration', 'chunk index'],
    summary: 'One 10 MiB file, three people, six stages: ERDs with diffs, full DDL, sample rows, exact queries and indexes, sizes, what breaks and the online migration to the next stage — plus four labs.',
    render(root, ctx) {
      root.innerHTML = STYLE + S.intro() + S.explorer() + [0, 1, 2, 3, 4, 5].map(S.stage).join('') + S.planner() + S.calc() + S.rowkey() + S.playbook() + S.dialogue() + S.scenarios() + S.hard() + c.quiz(QUIZ) + c.takeaways(TAKEAWAYS);
      root.querySelectorAll('[data-go]').forEach((a) => a.addEventListener('click', (e) => {
        e.preventDefault();
        const h = root.querySelector('#db-s' + a.getAttribute('data-go'));
        if (h) h.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }));
      wireExplorer(root, ctx);
      wirePlanner(root, ctx);
      wireCalc(root, ctx);
      wireRowkey(root, ctx);
    },
  });
})();
