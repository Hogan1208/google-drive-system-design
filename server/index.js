#!/usr/bin/env node
'use strict';
/*
 * mini-Drive: a runnable Stage-1..S4 Google-Drive-style backend in one Node process, zero npm dependencies (Node >= 22).
 *
 *   node server/index.js                      # http://localhost:7272  (also serves the whole course)
 *   node server/index.js --reset              # wipe server/data/ (SQLite + node dirs) and re-seed
 *   node server/index.js --nodes 8 --port 7272 --gc-grace 60000 --repair-after 15000
 */
const path = require('node:path');
const { openDb, openReadOnly } = require('./lib/db');
const { ChunkStore } = require('./lib/chunkstore');
const { Drive } = require('./lib/drive');
const { EventLog } = require('./lib/events');
const { buildApi, Jobs } = require('./api');
const { createServer } = require('./lib/http');
const { seed } = require('./seed');

async function startServer(opts = {}) {
  const dataDir = opts.dataDir || path.join(__dirname, 'data');
  const { db, file } = openDb(dataDir, { reset: !!opts.reset });
  const events = new EventLog();
  const cfg = {
    nodes: opts.nodes || 6, chunkSize: 1 << 20, chunkMax: 16 << 20, sessionTtlMs: opts.sessionTtlMs ?? 30 * 60 * 1000,
    gcGraceMs: opts.gcGraceMs ?? 60000, pinSessions: opts.pinSessions ?? true, coldAfterMs: opts.coldAfterMs ?? 5 * 60 * 1000,
    repairAfterMs: opts.repairAfterMs ?? 15000, gcEveryMs: opts.gcEveryMs ?? 20000, scrubEveryMs: opts.scrubEveryMs ?? 45000,
    repairEveryMs: opts.repairEveryMs ?? 5000, tierEveryMs: opts.tierEveryMs ?? 60000,
  };
  const store = new ChunkStore(db, path.join(dataDir, 'nodes'), { nodes: cfg.nodes, k: 4, events });
  const drive = new Drive({ db, store, events, cfg });
  if (!drive.get('SELECT 1 AS x FROM users LIMIT 1') && opts.seed !== false) await seed(drive);
  const ro = openReadOnly(file);
  const jobs = new Jobs(drive, store, cfg, events);
  if (opts.jobs !== false) jobs.start();
  const startedAt = Date.now();
  const port = opts.port === undefined ? 7272 : opts.port;
  const router = buildApi({ drive, store, events, cfg, jobs, ro, startedAt, port });
  const server = createServer({ router, staticRoot: path.resolve(__dirname, '..') });
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, opts.host, () => { router.port = server.address().port; resolve(server.address().port); });
  });
  async function close() {
    jobs.stop();
    router.closeStreams();
    server.closeAllConnections && server.closeAllConnections();
    await new Promise((r) => server.close(() => r()));
    ro.close();
    db.close();
  }
  return { drive, store, jobs, events, cfg, server, router, ready, close, db, dataDir };
}

module.exports = { startServer };

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const num = (v, d) => (v !== undefined && v !== true && isFinite(Number(v)) ? Number(v) : d);
  startServer({
    port: num(process.env.PORT || args.port, 7272), reset: !!args.reset, nodes: num(args.nodes, 6),
    gcGraceMs: num(args['gc-grace'], undefined), repairAfterMs: num(args['repair-after'], undefined), coldAfterMs: num(args['cold-after'], undefined),
    sessionTtlMs: num(args['session-ttl'], undefined),
  }).then(async (app) => {
    const port = await app.ready;
    const base = `http://localhost:${port}`;
    console.log(`\n  📁  mini-Drive listening on ${base}${args.reset ? '   (data reset + seeded)' : ''}`);
    console.log(`      Course:     ${base}/#/live-system-lab`);
    console.log(`      Drive app:  ${base}/server/app.html`);
    console.log(`      Dashboard:  ${base}/server/dashboard.html`);
    console.log(`      Storage:    ${app.cfg.nodes} nodes in server/data/nodes/n1..n${app.cfg.nodes} (hot = 3x replication, warm = EC ${app.store.k}+1)   SQLite: server/data/drive.db (WAL)\n`);
    let closing = false;
    const shutdown = (sig) => {
      if (closing) return;
      closing = true;
      console.log(`\n${sig} — shutting down`);
      app.close().then(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  }, (e) => {
    if (e.code === 'EADDRINUSE') console.error('Port in use — try: PORT=7373 node server/index.js');
    else console.error(e);
    process.exit(1);
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) out[k] = v;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) out[k] = argv[++i];
    else out[k] = true;
  }
  return out;
}
