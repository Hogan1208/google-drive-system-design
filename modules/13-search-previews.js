/* Module 13 — Search & previews: async derived-data pipeline, ACL-aware search, thumbnail ladder + CDN */
(function () {
  const { c, sim } = CA;
  const M = '.m-search-previews';

  /* ================================================================== */
  /* CORE 1 — async processing pipeline (pure, deterministic, testable)  */
  /* ================================================================== */
  function mk(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  const STAGES = ['scan', 'thumb', 'ocr', 'index'];
  const RATE = { scan: 8, thumb: 4, ocr: 0.8, index: 10 }; // jobs/s per worker
  const INF = 11; // maxRetries slider value meaning "retry forever"

  function Q() { this.a = []; this.h = 0; }
  Q.prototype.push = function (x) { this.a.push(x); };
  Q.prototype.shift = function () { if (this.h >= this.a.length) return null; const x = this.a[this.h++]; if (this.h > 512 && this.h * 2 > this.a.length) { this.a = this.a.slice(this.h); this.h = 0; } return x; };
  Q.prototype.len = function () { return this.a.length - this.h; };

  function pct(arr, p) { if (!arr.length) return 0; const s = arr.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; }

  function Pipeline(opts) {
    const o = this.o = Object.assign({ upload: 40, interactivePct: 30, poisonPct: 0.2, maxRetries: 3, priority: true, autoscale: false, maxWorkers: 120, timeout: 10, transient: 0.03, seed: 7 }, opts || {});
    o.workers = Object.assign({ scan: 6, thumb: 10, ocr: 16, index: 5 }, (opts && opts.workers) || {});
    this.base = Object.assign({}, o.workers);
    this.rand = mk(o.seed);
    this.t = 0; this.acc = 0; this.pulls = 0;
    this.q = {}; this.delayed = {}; this.budget = {}; this.used = {}; this.usedEma = {}; this.avgCost = {}; this.pending = [];
    STAGES.forEach((s) => { this.q[s] = [new Q(), new Q(), new Q()]; this.delayed[s] = []; this.budget[s] = 0; this.used[s] = 0; this.usedEma[s] = 0; this.avgCost[s] = 1 / RATE[s]; });
    this.created = 0; this.done = 0; this.failedFiles = 0; this.dlq = []; this.dlqCount = 0; this.degraded = 0;
    this.lat = [[], [], []]; this.order = [[], [], []]; this.oh = [0, 0, 0]; this.wsTotal = 0; this.wsPoison = 0; this.retries = 0; this.lastUp = 0; this.series = [];
  }
  Pipeline.prototype.newFile = function (cls) { // cls 0 interactive, 1 bulk upload, 2 backfill
    const r = this.rand, o = this.o;
    const f = { id: ++this.created, born: this.t, cls, needsThumb: cls !== 2 && r() < 0.6, needsOcr: cls === 2 || r() < 0.2, poison: r() < o.poisonPct / 100, pStage: null, open: 0, ocrDlq: false };
    if (f.poison) { f.pStage = r() < 0.5 ? 'thumb' : 'ocr'; if (f.pStage === 'thumb' && cls !== 2) f.needsThumb = true; else { f.pStage = 'ocr'; f.needsOcr = true; } }
    f.open = (f.needsThumb ? 1 : 0) + 1; this.order[cls].push(f);
    this.enqueue(cls === 2 ? 'ocr' : 'scan', f);
    return f;
  };
  Pipeline.prototype.burst = function (n) { for (let i = 0; i < n; i++) this.newFile(2); };
  Pipeline.prototype.enqueue = function (stage, f, attempts) {
    const lvl = this.o.priority ? f.cls : 0;
    this.q[stage][lvl].push({ f, stage, attempts: attempts || 0 });
  };
  Pipeline.prototype.pull = function (stage) {
    const qs = this.q[stage];
    if (this.o.priority) {
      this.pulls++;
      if (this.pulls % 10 === 0) { for (let i = 2; i >= 0; i--) if (qs[i].len()) return qs[i].shift(); } // anti-starvation
      for (let i = 0; i < 3; i++) if (qs[i].len()) return qs[i].shift();
      return null;
    }
    return qs[0].shift();
  };
  Pipeline.prototype.finishBranch = function (f) {
    if (--f.open === 0) { this.done++; const L = this.lat[f.cls]; L.push(this.t - f.born); if (L.length > 300) L.shift(); }
  };
  Pipeline.prototype.succeed = function (job) {
    const f = job.f;
    if (job.stage === 'scan') { if (f.needsThumb) this.enqueue('thumb', f); this.enqueue(f.needsOcr ? 'ocr' : 'index', f); }
    else if (job.stage === 'ocr') this.enqueue('index', f);
    else this.finishBranch(f);
  };
  Pipeline.prototype.fail = function (job) {
    const o = this.o, f = job.f;
    job.attempts++;
    if (o.maxRetries >= INF || job.attempts <= o.maxRetries) {
      this.retries++;
      this.delayed[job.stage].push({ job, at: this.t + Math.min(Math.pow(2, job.attempts), 60) });
      return;
    }
    this.dlqCount++; if (this.dlq.length < 50) this.dlq.push({ file: f.id, stage: job.stage, attempts: job.attempts });
    if (job.stage === 'scan') { f.open = 1; this.failedFiles++; this.finishBranch(f); } // unscanned file is never served as safe
    else if (job.stage === 'ocr') { this.degraded++; this.enqueue('index', f); } // still searchable by name
    else this.finishBranch(f);
  };
  Pipeline.prototype.tick = function () {
    const o = this.o, r = this.rand; this.t++;
    this.acc += o.upload; const n = Math.floor(this.acc); this.acc -= n;
    for (let i = 0; i < n; i++) this.newFile(r() < o.interactivePct / 100 ? 0 : 1);
    STAGES.forEach((s) => {
      const d = this.delayed[s]; if (d.length) { const keep = []; d.forEach((x) => (x.at <= this.t ? this.enqueue(s, x.job.f, x.job.attempts) : keep.push(x))); this.delayed[s] = keep; }
    });
    this.pending = this.pending.filter((p) => { if (p.at <= this.t) { o.workers[p.stage] = Math.max(o.workers[p.stage], p.n); return false; } return true; });
    if (o.autoscale && this.t % 5 === 0) this.scale(); else if (!o.autoscale) STAGES.forEach((s) => { if (o.workers[s] > this.base[s] && this.pending.length === 0 && this.t - this.lastUp > 30) o.workers[s] = this.base[s]; });
    STAGES.forEach((s) => {
      const w = o.workers[s]; this.budget[s] = Math.min(this.budget[s] + w, w);
      let spent = 0;
      while (this.budget[s] > 0) {
        const job = this.pull(s); if (!job) break;
        const poisonHere = job.f.poison && job.f.pStage === s;
        const cost = poisonHere ? o.timeout : 1 / RATE[s];
        this.budget[s] -= cost; spent += cost; this.wsTotal += cost; if (poisonHere) this.wsPoison += cost;
        this.avgCost[s] = this.avgCost[s] * 0.99 + cost * 0.01;
        if (poisonHere || r() < o.transient) this.fail(job); else this.succeed(job);
      }
      this.used[s] += spent; this.usedEma[s] = this.usedEma[s] * 0.8 + spent * 0.2;
    });
    this.series.push(this.snapshot());
  };
  Pipeline.prototype.backlog = function (s) { return this.q[s][0].len() + this.q[s][1].len() + this.q[s][2].len() + this.delayed[s].length; };
  Pipeline.prototype.scale = function () {
    const o = this.o;
    STAGES.forEach((s) => {
      const qWork = this.backlog(s) * this.avgCost[s];
      const desired = Math.min(o.maxWorkers, Math.max(this.base[s], Math.ceil(qWork / 20 + this.usedEma[s] * 1.1)));
      const pend = this.pending.filter((p) => p.stage === s).reduce((m, p) => Math.max(m, p.n), 0);
      if (desired > Math.max(o.workers[s], pend)) { this.pending.push({ stage: s, n: desired, at: this.t + 10 }); this.lastUp = this.t; }
      else if (desired < o.workers[s] && this.t - this.lastUp > 30) o.workers[s] = Math.max(desired, this.base[s]);
    });
  };
  Pipeline.prototype.oldest = function (cls) { // age of the oldest unfinished file: p95 of completions alone hides files still stuck in queues
    const o = this.order[cls]; while (this.oh[cls] < o.length && o[this.oh[cls]].open === 0) this.oh[cls]++;
    return this.oh[cls] < o.length ? this.t - o[this.oh[cls]].born : 0;
  };
  Pipeline.prototype.snapshot = function () {
    const b = {}; STAGES.forEach((s) => (b[s] = this.backlog(s)));
    return { t: this.t, backlog: b, interactiveP95: Math.max(pct(this.lat[0], 0.95), this.oldest(0)), bulkP95: Math.max(pct(this.lat[1], 0.95), this.oldest(1)), backfillP95: Math.max(pct(this.lat[2], 0.95), this.oldest(2)), workers: STAGES.reduce((m, s) => m + this.o.workers[s], 0) };
  };
  Pipeline.prototype.inflight = function () { return this.created - this.done; };
  Pipeline.prototype.queued = function () { return STAGES.reduce((m, s) => m + this.backlog(s), 0); };

  /* ================================================================== */
  /* CORE 2 — inverted index + ACL-aware search                          */
  /* ================================================================== */
  const GROUPS0 = { 'g:eng': ['u:alice', 'u:bob'], 'g:finance': ['u:bob', 'u:carol'], 'g:hr': ['u:dave'], 'g:exec': ['u:carol'] };
  const USERS = ['u:alice', 'u:bob', 'u:carol', 'u:dave', 'u:erin'];
  const FOLDERS0 = { '/Finance': ['g:finance'], '/Eng': ['g:eng'], '/HR': ['g:hr'], '/Public': ['*'] };
  const DOCS = [
    { id: 1, name: 'Q3 budget forecast', folder: '/Finance', owner: 'carol', extra: ['u:alice'], restricted: false, text: 'budget forecast revenue headcount plan' },
    { id: 2, name: 'Layoffs plan 2026 (draft)', folder: '/Finance', owner: 'carol', extra: ['g:exec'], restricted: true, text: 'headcount reduction budget layoffs confidential plan' },
    { id: 3, name: 'Roadmap Q3', folder: '/Eng', owner: 'alice', extra: [], restricted: false, text: 'roadmap launch plan budget' },
    { id: 4, name: 'Onboarding handbook', folder: '/Public', owner: 'dave', extra: [], restricted: false, text: 'welcome handbook plan benefits' },
    { id: 5, name: 'Salary bands', folder: '/HR', owner: 'dave', extra: [], restricted: false, text: 'salary bands headcount budget compensation' },
    { id: 6, name: 'Incident postmortem', folder: '/Eng', owner: 'bob', extra: [], restricted: false, text: 'outage postmortem plan rollback' },
    { id: 7, name: 'Offsite whiteboard.jpg (OCR)', folder: '/Public', owner: 'erin', extra: [], restricted: false, text: 'budget offsite plan whiteboard' },
    { id: 8, name: 'Acquisition model', folder: '/Finance', owner: 'carol', extra: ['u:carol'], restricted: true, text: 'acquisition budget confidential plan' },
  ];
  const tok = (s) => (s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

  function SearchWorld() {
    this.groups = JSON.parse(JSON.stringify(GROUPS0));
    this.folders = JSON.parse(JSON.stringify(FOLDERS0));
    this.docs = JSON.parse(JSON.stringify(DOCS));
    this.inv = {}; // token -> [{id, tf}]
    this.len = {};
    this.docs.forEach((d) => { const ts = tok(d.name + ' ' + d.text); this.len[d.id] = ts.length; const tf = {}; ts.forEach((t) => (tf[t] = (tf[t] || 0) + 1)); Object.keys(tf).forEach((t) => (this.inv[t] = this.inv[t] || []).push({ id: d.id, tf: tf[t] })); });
    this.reindexAcl();
  }
  SearchWorld.prototype.truthAcl = function (d) { // effective principals (inheritance = union with parent unless restricted)
    const s = new Set(d.extra); if (!d.restricted) this.folders[d.folder].forEach((p) => s.add(p)); return s;
  };
  SearchWorld.prototype.principals = function (user) { const s = new Set([user, '*']); Object.keys(this.groups).forEach((g) => { if (this.groups[g].includes(user)) s.add(g); }); return s; };
  SearchWorld.prototype.can = function (user, d) { const p = this.principals(user); for (const x of this.truthAcl(d)) if (p.has(x)) return true; return false; };
  SearchWorld.prototype.reindexAcl = function () { // snapshot ACLs into the index AND rebuild per-user visibility (groups expanded at index time)
    this.idxAcl = {}; this.userIdx = {}; this.writes = 0;
    this.docs.forEach((d) => { this.idxAcl[d.id] = Array.from(this.truthAcl(d)); this.writes++; });
    USERS.forEach((u) => { this.userIdx[u] = new Set(this.docs.filter((d) => this.can(u, d)).map((d) => d.id)); });
  };
  SearchWorld.prototype.matches = function (q) {
    const ts = tok(q); if (!ts.length) return { ranked: [], scanned: 0 };
    let scanned = 0, cand = null;
    ts.forEach((t) => { const p = this.inv[t] || []; scanned += p.length; const m = new Map(p.map((x) => [x.id, x.tf])); cand = cand ? new Map([...cand].filter(([id]) => m.has(id)).map(([id, s]) => [id, s + m.get(id)])) : m; });
    const ranked = [...cand].map(([id, s]) => ({ id, score: s / Math.sqrt(this.len[id]) })).sort((a, b) => b.score - a.score || a.id - b.id);
    return { ranked, scanned };
  };
  const STRATS = ['post-naive', 'post-loop', 'acl-index', 'per-user', 'hybrid'];
  SearchWorld.prototype.search = function (strat, user, q, page) {
    page = page || 3;
    const { ranked, scanned } = this.matches(q), byId = (id) => this.docs.find((d) => d.id === id);
    const truth = ranked.filter((m) => this.can(user, byId(m.id)));
    let hits = [], total = ranked.length, checks = 0, extra = 0, facetLeak = false;
    if (strat === 'post-naive') { const cand = ranked.slice(0, page); checks = cand.length; hits = cand.filter((m) => this.can(user, byId(m.id))); facetLeak = true; }
    else if (strat === 'post-loop') { for (const m of ranked) { if (hits.length >= page) break; checks++; if (this.can(user, byId(m.id))) hits.push(m); } facetLeak = true; }
    else if (strat === 'acl-index') { const p = this.principals(user); const f = ranked.filter((m) => this.idxAcl[m.id].some((x) => p.has(x))); total = f.length; hits = f.slice(0, page); extra = 3; }
    else if (strat === 'per-user') { const f = ranked.filter((m) => this.userIdx[user].has(m.id)); total = f.length; hits = f.slice(0, page); }
    else { const p = this.principals(user); const f = ranked.filter((m) => this.idxAcl[m.id].some((x) => p.has(x))); total = f.length; const out = []; for (const m of f) { if (out.length >= page) break; checks++; if (this.can(user, byId(m.id))) out.push(m); } hits = out; extra = 3; }
    const leakedHits = hits.filter((m) => !this.can(user, byId(m.id))).map((m) => m.id);
    const hitIds = new Set(hits.map((m) => m.id));
    const missed = truth.slice(0, page).filter((m) => !hitIds.has(m.id)).map((m) => m.id);
    const countLeak = total > truth.length;
    const lat = 6 + scanned * 0.05 + extra + Math.ceil(checks / 10) * 4 + (strat === 'per-user' ? -1 : 0);
    return { hits: hits.map((m) => m.id), total, trueTotal: truth.length, checks, leakedHits, missed, countLeak, facetLeak: facetLeak && countLeak, latencyMs: Math.round(lat * 10) / 10 };
  };
  SearchWorld.prototype.revokeFinance = function () { this.folders['/Finance'] = []; }; // truth only; the index is stale until reindexAcl()
  SearchWorld.prototype.removeFromGroup = function (g, u) { this.groups[g] = this.groups[g].filter((x) => x !== u); };

  /* capacity maths for the “what if the corpus were real” calculator */
  function scaleModel(o) {
    const cand = Math.min(o.matches, Math.ceil(o.page / Math.max(o.visible, 1e-6)));
    const batches = Math.ceil(cand / 50);
    return {
      candidates: cand, authzCalls: cand,
      postLatencyMs: 12 + batches * 6,
      aclLatencyMs: 14,
      shareWritesAcl: o.folderDocs,
      shareWritesPerUser: o.folderDocs * o.members,
      perUserStorageGB: Math.round((o.folderDocs * o.members * 0.0000005) * 100) / 100, // ~0.5 KB of postings per doc per user
    };
  }

  /* ================================================================== */
  /* CORE 3 — preview ladder + CDN                                       */
  /* ================================================================== */
  const BYTES = (w) => Math.round(w * w * 0.2);
  function lru(cap) { const m = new Map(); return { get(k) { if (!m.has(k)) return false; const v = m.get(k); m.delete(k); m.set(k, v); return true; }, put(k) { m.set(k, 1); if (m.size > cap) m.delete(m.keys().next().value); }, size: () => m.size }; }
  function simPreviews(o) {
    o = Object.assign({ files: 5000, reqs: 60000, zipfS: 1.0, cdnCap: 2000, ladder: [128, 512, 2048], pregen: false, derive: true, seed: 11 }, o);
    const r = mk(o.seed); const sample = (() => { const w = []; let tot = 0; for (let i = 0; i < o.files; i++) { tot += 1 / Math.pow(i + 1, o.zipfS); w.push(tot); } return () => { const x = r() * tot; let lo = 0, hi = w.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (w[m] < x) lo = m + 1; else hi = m; } return lo; }; })();
    const ladder = o.ladder.slice().sort((a, b) => a - b);
    const width = () => { const x = r(); if (x < 0.15) return 40 + Math.floor(r() * 40); if (x < 0.70) return 180 + Math.floor(r() * 140); if (x < 0.90) return 700 + Math.floor(r() * 400); return 1200 + Math.floor(r() * 1000); };
    const rung = (w) => (ladder.length ? (ladder.find((x) => x >= w) || ladder[ladder.length - 1]) : w);
    const cdn = lru(o.cdnCap), store = new Set(), lats = [];
    let cdnHits = 0, originHits = 0, gens = 0, genMs = 0, storeBytes = 0, pregenMs = 0;
    const add = (f, w) => { const k = f + ':' + w; if (!store.has(k)) { store.add(k); storeBytes += BYTES(w); } };
    if (o.pregen && ladder.length) for (let f = 0; f < o.files; f++) { ladder.forEach((w) => { add(f, w); pregenMs += 120 + w * 0.2; }); }
    for (let i = 0; i < o.reqs; i++) {
      const f = sample(), w = rung(width()), k = f + ':' + w;
      if (cdn.get(k)) { cdnHits++; lats.push(25); continue; }
      let l = 25 + 70;
      if (store.has(k)) originHits++;
      else {
        const bigger = ladder.filter((x) => x > w && store.has(f + ':' + x)).sort((a, b) => a - b)[0];
        const cost = o.derive && bigger ? 60 + w * 0.1 : 400 + w * 0.15;
        gens++; genMs += cost; l += cost; add(f, w);
      }
      cdn.put(k); lats.push(l);
    }
    return { cdnHitPct: cdnHits / o.reqs * 100, originHits, gens, p50: pct(lats, 0.5), p95: pct(lats, 0.95), avg: lats.reduce((a, b) => a + b, 0) / lats.length, storeMB: storeBytes / 1e6, storeObjects: store.size, genSeconds: genMs / 1000, pregenSeconds: pregenMs / 1000, keyspace: ladder.length ? ladder.length * o.files : o.files * 900 };
  }

  CA.cores13 = { Pipeline, SearchWorld, simPreviews, scaleModel, STRATS, USERS };

  /* ================================================================== */
  /* UI                                                                  */
  /* ================================================================== */
  const style = `<style>
    ${M} .sp-two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    @media (max-width: 980px) { ${M} .sp-two { grid-template-columns: 1fr; } }
    ${M} canvas.sp-cv { width: 100%; height: 190px; display: block; background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; }
    ${M} .sp-kg { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px 16px; margin-bottom: 8px; }
    ${M} .sp-kg label { font-size: 13px; display: flex; gap: 6px; align-items: center; justify-content: space-between; }
    ${M} .sp-kg input[type=range] { width: 110px; }
    ${M} .sp-kg input[type=number] { width: 58px; }
    ${M} table.sp-t { width: 100%; border-collapse: collapse; font-size: 12.5px; }
    ${M} table.sp-t td, ${M} table.sp-t th { padding: 3px 7px; border-bottom: 1px solid var(--border); text-align: left; }
    ${M} table.sp-t tr.leak td { background: #3b0a0a; color: #fecaca; }
    ${M} table.sp-t tr.ok td { background: #0b2a1c; }
    ${M} .sp-seg { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
    ${M} .sp-seg label { border: 1px solid var(--border); border-radius: 8px; padding: 3px 9px; font-size: 12.5px; cursor: pointer; background: var(--bg2); }
    ${M} .sp-seg label.on { border-color: var(--accent); background: #172554; }
    ${M} .sp-seg input { display: none; }
    ${M} .sp-badge { display: inline-block; font-size: 11px; font-weight: 700; padding: 0 7px; border-radius: 8px; }
    ${M} .sp-badge.r { background: #7f1d1d; color: #fecaca; } ${M} .sp-badge.g { background: #14532d; color: #bbf7d0; } ${M} .sp-badge.y { background: #422006; color: #fef08a; }
    ${M} .sp-lanes { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 8px 0; }
    @media (max-width: 900px) { ${M} .sp-lanes { grid-template-columns: repeat(2, 1fr); } }
    ${M} .sp-lane { background: var(--bg2); border: 1px solid var(--border); border-radius: 8px; padding: 6px 9px; font-size: 12.5px; }
    ${M} .sp-lane .bar { height: 8px; border-radius: 4px; background: #0b1220; overflow: hidden; margin: 4px 0; }
    ${M} .sp-lane .bar i { display: block; height: 100%; background: var(--accent); transition: width .15s; }
    ${M} .sp-lane.hot .bar i { background: var(--bad); }
    ${M} .sp-ladder { display: flex; align-items: flex-end; gap: 10px; margin: 10px 0; flex-wrap: wrap; }
    ${M} .sp-ladder div { background: linear-gradient(135deg, #1e3a8a, #0e7490); border-radius: 4px; color: #e0f2fe; font-size: 11px; display: flex; align-items: flex-end; justify-content: center; padding-bottom: 2px; }
  </style>`;

  const slider = (id, label, min, max, val, step, unit) => `<label>${label} <input type="range" id="${id}" min="${min}" max="${max}" step="${step || 1}" value="${val}"><span class="control-val mono" id="${id}-v">${val}${unit || ''}</span></label>`;

  CA.register({
    id: 'search-previews', section: 'platform', order: 130,
    title: 'Search, Previews & Async Workers', level: 'Expert', minutes: 45, labs: 3,
    tags: ['search', 'ocr', 'thumbnails', 'kafka', 'acl', 'cdn', 'poison-messages'],
    summary: 'Every upload spawns scan, thumbnail, OCR and index work. Run the pipeline under load, see ACL leaks in search, and tune the preview ladder.',
    render(root, ctx) {
      root.innerHTML = style + `
      <p class="lead">An upload is <b>committed</b> in ~1 s. Everything that makes Drive <i>feel</i> smart — thumbnails, virus verdict, “search inside my PDFs” — happens <b>afterwards, asynchronously</b>. This page is about running that derived-data factory at <a href="#/scaling-journey">S2→S5</a> volumes <b>without</b> starving users, leaking private files, or melting on one corrupt PDF.</p>

      <h2>The derived-data pipeline</h2>
      <p>The upload commit transaction writes the file row, the version and an <b>outbox</b> row. A relay publishes <code>file-changes</code> (key = <code>file_id</code>) to Kafka. Independent consumer groups fan out the work — each can lag or fail <i>without</i> blocking the upload.</p>
      ${c.diagram(`  client ──PUT chunks──▶ blob store
     │ commit (1 txn: file_versions + changes + OUTBOX)
     ▼
  Postgres/Spanner ──outbox relay──▶ Kafka  file-changes (key=file_id)
                                       │
          ┌───────────────┬────────────┼──────────────┬───────────────┐
          ▼               ▼            ▼              ▼               ▼
      scan-workers   thumb-workers  ocr/extract   index-workers   activity/notify
      (ClamAV+ML)    (libvips,      (Tika, PDF,   (Elasticsearch   (see next page)
       gate: unsafe   ffmpeg, LO)    Tesseract)    bulk upsert)
       ⇒ block                         │ text
       downloads                       └──────────▶ index-requests`, 'Fan-out from one commit. Scan is a gate: previews and extraction only run on files that passed.')}
      ${c.table(['Stage', 'Work / file', 'Rate / worker', 'Share of files', 'Failure mode'], [
        ['<b>scan</b>', 'stream chunks through AV + ML classifier', '~8 files/s', '100 %', 'timeout on 5 TB zip bomb'],
        ['<b>thumb</b>', 'decode, resize ladder, encode WebP/JPEG; ffmpeg frame for video; LibreOffice for docs', '~4 /s', '~60 %', 'decoder crash (native segfault), 40 000 px image'],
        ['<b>ocr/extract</b>', 'Tika text, PDF text layer, Tesseract for scans/images, speech-to-text opt-in', '~0.8 /s', '~20 %', 'password-protected, 3 000-page PDF, adversarial'],
        ['<b>index</b>', 'tokenize name+text, ACL principals, bulk upsert (500 docs/batch)', '~10 /s', '100 %', 'ES bulk rejections (429) → backpressure'],
      ])}
      ${c.callout('key', 'Why a queue and not a synchronous call?', 'Different SLAs and cost per stage: scanning must finish within seconds, OCR can take minutes, a re-index backfill can take days. A queue per stage gives you <b>independent autoscaling, retry policy, priority and a dead-letter queue</b> per stage. Kafka (or Pub/Sub / SQS) holds the backlog durably — a worker crash never loses a file, because the offset is only committed after success.')}

      <h2>Lab 1 — Async pipeline simulator</h2>
      ${c.lab('Upload → Kafka → scan / thumb / OCR / index',
        'Each sim-second ≈ 100 ms. Press <b>Backfill</b> (re-OCR 5 000 old files) with priority off, then on. Turn the poison rate up and set retries to ∞. Enable autoscale. Watch backlog, interactive p95 and cost.',
        `<div class="sp-kg">
          ${slider('sp1-up', 'Uploads/s', 5, 120, 40)}
          ${slider('sp1-hi', 'Interactive %', 0, 100, 30, 5, '%')}
          ${slider('sp1-poison', 'Poison files %', 0, 5, 0.2, 0.1, '%')}
          ${slider('sp1-retry', 'Max retries (11=∞)', 0, 11, 3)}
          <label>Priority lanes <input type="checkbox" id="sp1-prio" checked></label>
          <label>Autoscale <input type="checkbox" id="sp1-auto"></label>
          <label>Speed <select id="sp1-speed"><option value="1">1×</option><option value="3" selected>3×</option><option value="10">10×</option></select></label>
        </div>
        <div class="controls">
          <button class="btn btn-primary" id="sp1-run">⏸ Pause</button>
          <button class="btn" id="sp1-burst">📦 Backfill 5 000 files (re-OCR)</button>
          <button class="btn" id="sp1-storm">☠️ Poison storm (3 %, retries ∞)</button>
          <button class="btn btn-ghost" id="sp1-reset">↺ Reset</button>
        </div>
        <div class="sp-lanes" id="sp1-lanes"></div>
        ${c.stats([
          { label: 'sim time', value: '0 s', id: 'sp1-s-t' }, { label: 'files done / created', value: '0', id: 'sp1-s-done' }, { label: 'interactive p95', value: '–', id: 'sp1-s-hi' },
          { label: 'bulk upload p95', value: '–', id: 'sp1-s-lo' }, { label: 'DLQ (dead letters)', value: '0', id: 'sp1-s-dlq' }, { label: 'worker-s burnt by poison', value: '0 %', id: 'sp1-s-pw' }, { label: 'workers · $/h', value: '–', id: 'sp1-s-cost' },
        ])}
        <div class="sp-two"><div><canvas class="sp-cv" id="sp1-c1"></canvas><div class="small muted">queue depth per stage (jobs)</div></div><div><canvas class="sp-cv" id="sp1-c2"></canvas><div class="small muted">p95 end-to-end latency (s), counting files still stuck in queues</div></div></div>
        <div id="sp1-log" style="margin-top:8px"></div>`)}

      <h2>Priorities, retries and poison files</h2>
      ${c.steps([
        { title: 'Separate lanes by <i>who is waiting</i>', html: 'Interactive (the user just opened the folder) → bulk uploads → backfill/re-index. Strict priority with a <b>starvation guard</b> (every 10th pull takes from the lowest lane). Kafka has no native priority → use <b>one topic per lane</b> and let workers poll in weighted order.' },
        { title: 'Retry with exponential backoff + jitter', html: 'Transient errors (503 from blob store, ES 429) heal. Retry 1 s, 2 s, 4 s … capped at 60 s, <b>via a delay topic / scheduled re-enqueue</b> so a failing message does not block its partition (head-of-line blocking).' },
        { title: 'Cap attempts, then dead-letter', html: 'A <b>poison file</b> (parser crash, OOM, infinite loop) fails every time. After N attempts move it to a <b>DLQ</b> with the stack trace and mark <code>extract_state=failed</code>. The file stays <i>searchable by name</i> — degrade, don’t block.' },
        { title: 'Bound the blast radius of one job', html: 'Run parsers in a <b>sandbox</b> (gVisor/nsjail), with CPU/memory/wall-clock limits (10 s above) and an output size cap. Hash the file: <b>don’t retry a content hash that already failed</b> — poison is a property of the bytes, so key the DLQ by <code>chunk manifest hash</code>.' },
        { title: 'Make workers idempotent', html: 'At-least-once delivery means duplicates. Key every output by <code>(file_id, version, kind)</code>: <code>INSERT … ON CONFLICT DO NOTHING</code> for previews, <code>_id=file_id:version</code> upsert in ES with <code>version_type=external</code>.' },
      ])}
      ${c.tabs([
        { label: 'Go — worker loop', html: c.code(`for msg := range consumer.Poll() {
    job := decode(msg)
    ctx, cancel := context.WithTimeout(root, stageTimeout[job.Stage]) // 10s parse budget
    err := sandbox.Run(ctx, job)                                       // separate process, rlimit'd
    cancel()
    switch {
    case err == nil:
        consumer.Commit(msg)                       // offset moves only after success
    case isPoison(err) || job.Attempt >= maxAttempts:
        dlq.Publish(job.WithError(err))            // keep bytes-hash + stack trace
        store.MarkFailed(job.FileID, job.Stage)    // degrade: name-only search, generic icon
        consumer.Commit(msg)
    default:
        delay := min(time.Second<<job.Attempt, time.Minute) + jitter()
        retryTopic.PublishAfter(job.Next(), delay) // do NOT block the partition
        consumer.Commit(msg)
    }
}`, { lang: 'go', title: 'worker.go' }) },
        { label: 'Autoscale (KEDA)', html: c.code(`# scale on consumer lag, not CPU — CPU is flat while the queue grows
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
spec:
  scaleTargetRef: { name: ocr-workers }
  minReplicaCount: 12
  maxReplicaCount: 400
  cooldownPeriod: 300
  triggers:
  - type: kafka
    metadata: { topic: ocr-requests, consumerGroup: ocr, lagThreshold: "50" }`, { lang: 'yaml', title: 'ocr-scaledobject.yaml' }) },
      ])}
      ${c.scenario({
        title: 'One corrupt PDF stalls OCR for every user', severity: 'high',
        context: 'The OCR consumer group has 16 workers. Retries are “forever” because losing an index entry felt worse than retrying.',
        symptoms: ['OCR backlog grows while CPU on workers is only 40 %', '“search inside PDFs” lags by hours for everybody', 'The same file_id appears in logs every ~60 s'],
        rootCause: 'A poison file times out at 10 s on every attempt. With infinite retries each poison file permanently burns ~10 worker-seconds per minute; 70 of them eat the entire pool (see lab: poison storm).',
        impact: 'Healthy files queue behind retries. Latency SLO for new content search breached; no data loss, just invisibility.',
        solutions: [
          { name: 'Max attempts + DLQ + degrade', how: 'Cap attempts at 3–5, DLQ the message, set extract_state=failed.', pros: ['Bounded waste per file', 'Operators can replay the DLQ after a fix'], cons: ['Needs DLQ tooling and alerts'], when: 'Always — the baseline.' },
          { name: 'Quarantine by content hash', how: 'Record failed (manifest_hash, parser_version). Skip until the parser version changes.', pros: ['Re-uploads of the same bad file cost nothing'], cons: ['Needs a hash→failure table'], when: 'Dedup makes this cheap — same bytes ⇒ same manifest.' },
          { name: 'Separate “suspect” pool', how: 'After the first failure route to a small isolated pool with strict limits.', pros: ['Healthy pool never sees crashers'], cons: ['More topics/pools'], when: 'High poison rate (user-generated media).' },
        ], takeaway: 'Retries need a budget. Treat “fails every time” as data, not as an incident.',
      })}
      ${c.scenario({
        title: 'Backfill starves interactive thumbnails', severity: 'medium',
        context: 'A new OCR model ships; ops re-queues 400 M files into the same topic as fresh uploads.',
        symptoms: ['Newly uploaded photos show a grey placeholder for 40 minutes', 'Support tickets “my file is uploaded but I cannot preview it”'],
        rootCause: 'Single FIFO topic: 400 M backfill jobs sit in front of every new upload.',
        impact: 'User-visible latency regression caused by an internal batch job.',
        solutions: [
          { name: 'Priority lanes + weighted pull', how: 'Backfill lane gets ≤ 20 % of worker slots; interactive lane first.', pros: ['Instant fix (toggle priority in the lab)'], cons: ['Backfill takes longer'], when: 'Default.' },
          { name: 'Rate-limit the producer', how: 'The backfill job paces itself by observed consumer lag (token bucket).', pros: ['No queue growth at all'], cons: ['Needs lag feedback loop'], when: 'Huge backfills.' },
          { name: 'Separate fleet on spot/preemptible', how: 'Dedicated backfill worker pool on cheap capacity.', pros: ['Zero interference; 70 % cheaper'], cons: ['Preemption → idempotence mandatory'], when: 'Daily re-processing.' },
        ], takeaway: 'Ask “who is waiting?” for every job class.',
      })}

      <h2>Content extraction &amp; OCR</h2>
      ${c.table(['Content', 'Extractor', 'Notes'], [
        ['Docs/Slides/Sheets', 'native text export (no OCR)', 'cheap; re-extract on every revision, debounced 30 s'],
        ['PDF with text layer', 'pdfium / Tika', 'cap at first 1–2 M characters; keep page offsets for “jump to page”'],
        ['Scanned PDF / image', 'Tesseract / on-device-class ML OCR', 'GPU batch; 0.8 files/s/worker CPU; only when text layer < 20 chars/page'],
        ['Office files', 'LibreOffice headless → text', 'macro-sandboxed; most common source of hangs'],
        ['Audio/video', 'ASR (opt-in), keyframe OCR', 'expensive: queue on the lowest lane'],
        ['Archives', 'list entries only (not recursive)', 'zip-bomb defence: depth, ratio and size limits'],
      ])}
      ${c.callout('warn', 'Cost shape', 'Text extraction is ~20 % of files but ≈ 80 % of pipeline CPU. Dedup helps here too: <b>extract per content hash, not per file</b> — 30 % of bytes are duplicates, and a re-upload / copy re-uses the existing extracted text (<code>extracted_text[manifest_hash]</code>).')}

      <h2>Search indexing &amp; ACL-aware search</h2>
      <p>The index is a <b>derived, eventually-consistent copy</b>. Document = <code>{file_id, name, content_text, mime, owner, modified_at, acl_principals[]}</code> (see S3 in <a href="#/database-at-every-stage">DB at every stage</a>). The hard part is not finding matches — it is <b>never showing a match the user may not see</b>, quickly and cheaply.</p>
      ${c.code(`# inverted index (what Lucene/Elasticsearch keeps per segment)
"budget"  -> [ (doc 1, tf 1), (doc 2, tf 1), (doc 3, tf 1), (doc 5, tf 1), (doc 7, tf 1), (doc 8, tf 1) ]
"plan"    -> [ (1), (2), (3), (4), (6), (7), (8) ]
# AND query = intersect posting lists, rank by BM25 (+ recency, owner, "recently opened" signals)

# ACL-in-index query (Elasticsearch)
POST /files/_search
{ "query": { "bool": {
    "must":   [ { "match": { "content_text": "budget" } } ],
    "filter": [ { "terms": { "acl_principals": ["u:alice", "g:eng", "g:all-staff", "domain:acme.com", "*"] } } ] } },
  "size": 10 }`, { lang: 'text', title: 'inverted index + terms filter' })}
      ${c.table(['Strategy', 'How', 'Leaks?', 'Latency', 'Write cost on share', 'Where it breaks'], [
        ['<b>Post-filter</b>', 'search everything, then call authz Check per hit', 'counts, facets, “did you mean”, pagination gaps', 'p ÷ visible-fraction checks per page', 'none', 'user sees 0.1 % of matches ⇒ 1000 checks per page'],
        ['<b>ACL principals in index</b>', 'doc stores <code>acl_principals[]</code>; query adds a terms filter of the user’s principal set', 'only stale window after revoke', 'one filtered query', 're-index every doc under a folder (D writes)', 'big folder share = reindex storm; group of 50 K principals as filter'],
        ['<b>Per-user index</b>', 'each user owns a private index of visible docs', 'stale window only', 'fastest', 'D × members writes', 'storage and write amplification explode'],
        ['<b>Hybrid (production)</b>', 'ACL-index prefilter, then <b>authoritative Check on the page you return</b>', 'none (fail closed)', 'filtered query + ≤ page checks', 'D writes (async, lag OK)', 'checks on a stale-heavy page can under-fill — ask for page+k'],
      ])}

      <h2>Lab 2 — ACL-aware search: leaks, latency, cost</h2>
      ${c.lab('Inverted index over 8 files, 4 strategies',
        'Pick a user and query, switch strategy. Try <b>carol → “budget”</b>, then press <b>Revoke /Finance (no reindex)</b> or <b>Remove bob from finance</b> and re-run: which strategies leak? Then press <b>Run ACL reindex</b>.',
        `<div class="controls">
          <label>User <select id="sp2-user">${USERS.map((u) => `<option>${u}</option>`).join('')}</select></label>
          <label>Query <input id="sp2-q" value="budget" style="width:130px"></label>
          <label>Page size <select id="sp2-page"><option>2</option><option selected>3</option><option>5</option></select></label>
        </div>
        <div class="sp-seg" id="sp2-strat">${[['post-naive', 'Post-filter (page only)'], ['post-loop', 'Post-filter (loop till full)'], ['acl-index', 'ACL principals in index'], ['per-user', 'Per-user index'], ['hybrid', 'Hybrid: ACL index + recheck']].map(([v, l], i) => `<label><input type="radio" name="sp2s" value="${v}" ${i === 2 ? 'checked' : ''}>${l}</label>`).join('')}</div>
        <div class="controls">
          <button class="btn btn-danger btn-sm" id="sp2-revoke">🚫 Revoke g:finance on /Finance (index not updated)</button>
          <button class="btn btn-danger btn-sm" id="sp2-group">👤 Remove bob from g:finance</button>
          <button class="btn btn-good btn-sm" id="sp2-reindex">⚙ Run ACL reindex</button>
          <button class="btn btn-ghost btn-sm" id="sp2-reset">↺ Reset world</button>
        </div>
        <div id="sp2-state" class="small muted" style="margin:6px 0"></div>
        ${c.stats([{ label: 'reported total', value: '–', id: 'sp2-s-total' }, { label: 'truly visible', value: '–', id: 'sp2-s-true' }, { label: 'leaked hits', value: '0', id: 'sp2-s-leak' }, { label: 'authz checks', value: '0', id: 'sp2-s-checks' }, { label: 'latency (model)', value: '–', id: 'sp2-s-lat' }])}
        <div id="sp2-res"></div>
        <details class="deep" open><summary>Scale what-if: the same strategies at real size</summary><div class="deep-body">
          <div class="sp-kg">
            ${slider('sp2-m', 'Matching docs (log10)', 3, 8, 6)}
            ${slider('sp2-vis', 'User can see (%)', 1, 100, 1, 1, '%')}
            ${slider('sp2-fd', 'Docs in shared folder (K)', 1, 500, 100)}
            ${slider('sp2-mem', 'Members of group', 1, 50000, 5000, 1)}
          </div>
          <div id="sp2-scale"></div>
        </div></details>`)}
      ${c.code(`# post-filter authz batch (Python) — what the “loop till full” strategy does per page
def search_page(user, query, size=10):
    out, after = [], None
    while len(out) < size:
        cands = es.search(q=query, size=size * 5, search_after=after)      # over-fetch ×5
        if not cands: break
        allowed = authz.batch_check(user, [h.file_id for h in cands])        # one RPC, ≤ 100 ids
        out += [h for h, ok in zip(cands, allowed) if ok]
        after = cands[-1].sort
    return out[:size]   # latency grows as 1/visible_fraction; totals/facets from ES still LEAK`, { lang: 'python', title: 'post_filter.py' })}
      ${c.scenario({
        title: 'Revoked access, still searchable', severity: 'critical',
        context: 'HR removes a contractor from /Finance. The file is no longer openable, but a search for “layoffs” still returns its title and snippet for 4 minutes.',
        symptoms: ['Download returns 403 but the result row shows the file name and a snippet', 'Result count “about 12 results” includes files the user cannot open'],
        rootCause: 'ACL principals are baked into the index at write time and re-indexing is async (Kafka lag + ES refresh). Counts and snippets come from the index, not from authz.',
        impact: 'Metadata/snippet disclosure — a security incident even though bytes stayed protected.',
        solutions: [
          { name: 'Authoritative recheck on what you return', how: 'Hybrid: Check() every returned hit; fail closed; build snippets <i>after</i> the check.', pros: ['Zero leak at any lag'], cons: ['≤ page-size extra checks (≈ 4 ms batched)'], when: 'Always for results; the ACL filter is just an optimisation.' },
          { name: 'Revocation fast-path', how: 'Revocation publishes to a high-priority lane; also writes a short-lived <code>revoked:{file}</code> tombstone the search tier consults.', pros: ['Seconds, not minutes'], cons: ['Extra state to expire'], when: 'Sensitive tenants.' },
          { name: 'Never expose index-derived counts', how: 'Show “10+ results”, never exact totals/facets of unauthorized docs.', pros: ['Kills count/facet side channel'], cons: ['Less exact UI'], when: 'Public-link and cross-org search.' },
        ], takeaway: 'The index is a hint; the ACL service is the truth.',
      })}

      <h2>Thumbnails &amp; the preview ladder</h2>
      <p>A thumbnail is a <b>derived blob</b>: <code>previews(file_id, version, rung, object_key, state)</code>. Clients ask for a size; the server <b>snaps it up to a fixed rung</b> so the CDN sees few distinct URLs. Arbitrary pixel sizes ⇒ millions of keys ⇒ ~0 % hit ratio.</p>
      <div class="sp-ladder">${[64, 128, 256, 512, 1024, 2048].map((w) => `<div style="width:${Math.max(34, w / 12)}px;height:${Math.max(30, w / 12)}px">${w}</div>`).join('')}<span class="small muted">≈ ${[64, 256, 1024, 2048].map((w) => w + 'px→' + sim.fmtBytes(BYTES(w))).join(' · ')}</span></div>
      ${c.code(`GET /v1/files/{id}/thumbnail?w=300&v=17     ->  302 https://cdn.drive/t/{file_id}/17/512.webp   (snap 300 → 512)
Cache-Control: public, max-age=31536000, immutable      # key includes version ⇒ never stale
# private files: signed URL (HMAC over path+exp+user-scope), CDN verifies at the edge`, { lang: 'text', title: 'preview URL design' })}
      ${c.steps([
        { title: 'Generate small rungs eagerly', html: '128 / 512 are needed by every folder view ⇒ generate at upload (on the <i>interactive</i> lane). Big rungs are lazy.' },
        { title: 'Derive down, not up', html: 'Make 256 from the stored 512 (≈ 60 ms), not from the 20 MB original (≈ 500 ms + a blob fetch).' },
        { title: 'Single-flight on miss', html: 'On a CDN miss the origin collapses concurrent requests for one key into one generation (<code>SET gen:{key} NX EX 30</code>). Else a viral file = stampede.' },
        { title: 'Video / documents', html: 'Poster frame + sprite sheet for video, page-1 render for docs/PDFs; page N rendered on demand and cached.' },
      ])}

      <h2>Lab 3 — Preview ladder &amp; CDN caching</h2>
      ${c.lab('Which rungs, eager or lazy, how big a CDN?',
        'Replays 60 000 thumbnail requests (Zipf-popular files, realistic viewport widths) through CDN → preview store → generator. Compare <b>no ladder</b>, 3 rungs and 6 rungs; eager vs lazy.',
        `<div class="sp-kg">
          <label>Ladder <select id="sp3-ladder"><option value="none">none (exact px)</option><option value="128,512,2048" selected>3 rungs 128·512·2048</option><option value="64,128,256,512,1024,2048">6 rungs</option></select></label>
          <label>Pre-generate all rungs at upload <input type="checkbox" id="sp3-pre"></label>
          <label>Derive from nearest larger rung <input type="checkbox" id="sp3-der" checked></label>
          ${slider('sp3-cdn', 'CDN capacity (objects)', 200, 20000, 2000, 100)}
          ${slider('sp3-zipf', 'Popularity skew (Zipf s)', 0.5, 1.5, 1, 0.05)}
        </div>
        ${c.stats([{ label: 'CDN hit ratio', value: '–', id: 'sp3-s-hit' }, { label: 'p50 / p95 latency', value: '–', id: 'sp3-s-lat' }, { label: 'on-path generations', value: '–', id: 'sp3-s-gen' }, { label: 'preview store', value: '–', id: 'sp3-s-store' }, { label: 'eager CPU', value: '–', id: 'sp3-s-pre' }])}
        <canvas class="sp-cv" id="sp3-c" style="height:200px"></canvas>
        <div class="small muted">bars: the five configurations side by side (CDN hit % — higher is better) for the current CDN size and skew; the selected one is highlighted</div>
        <div id="sp3-note" class="small" style="margin-top:6px"></div>`)}
      ${c.scenario({
        title: 'Thumbnail stampede on a viral shared file', severity: 'medium',
        context: 'A folder link with a 2 MB hero image is posted to a 200 K-person channel. The 1024 px rung does not exist yet.',
        symptoms: ['Generator CPU 100 %', 'Origin 5xx', 'CDN “miss” count spikes 1 000× in a second'],
        rootCause: 'Every edge POP misses simultaneously and each request triggers its own generation (no request collapsing).',
        impact: 'Preview pane broken for everyone; autoscaling lags behind the 10 s spike.',
        solutions: [
          { name: 'Request collapsing / single-flight', how: 'CDN origin shield + Redis lock per key; followers wait 1 s then read the result.', pros: ['1 generation per key'], cons: ['Wait-path code'], when: 'Always.' },
          { name: 'Generate on commit for small rungs', how: 'Eager 128/512 on the interactive lane.', pros: ['Most requests never generate'], cons: ['Wasted storage for 80 % never-viewed files'], when: 'Cheap rungs only.' },
          { name: 'Serve nearest rung while generating', how: 'Return the 512 with <code>Cache-Control: max-age=60</code> and refresh later.', pros: ['No blank tile'], cons: ['Blurry for a moment'], when: 'Viewer opens.' },
        ], takeaway: 'Hot keys need collapsing; cold keys need laziness.',
      })}

      <h2>Interview deep dive</h2>
      ${c.dialogue([
        { who: 'i', text: 'A user uploads a 40 MB PDF. Walk me through what happens until it is searchable.' },
        { who: 'bad', text: 'The server extracts the text and indexes it before returning 200.' },
        { who: 'note', text: 'Synchronous = upload latency tied to a parser, and a parser crash fails the upload.' },
        { who: 'good', text: 'Upload commits first (visible in ≤ 1 s). The commit writes an outbox row → Kafka. Scan gates everything; then extract (text layer first, OCR only if the text layer is thin) → index-requests → bulk upsert with the ACL principals. Searchable in p50 ~10 s, p99 ~2 min, and name search works immediately from the metadata index.' },
        { who: 'i', text: 'One of those PDFs crashes the parser every time. What happens?' },
        { who: 'good', text: 'Sandbox with a 10 s budget; attempt counter; exponential backoff on a retry topic so the partition does not stall; after 3 attempts → DLQ, extract_state=failed, still searchable by name. I key quarantine by manifest hash + parser version so a re-upload of the same bytes costs nothing.' },
        { who: 'i', text: 'Search must not show files a user cannot access, with 50 K-member folders. Design it.' },
        { who: 'good', text: 'ACL principals in the index for the cheap filter (user, their groups, domain, “anyone”), then an authoritative batched Check on the returned page, failing closed. Groups stay as principals (g:eng), not expanded per user, so membership changes need no reindex; folder shares reindex the D docs below it asynchronously. Counts are capped (“10+”) to close the side channel.' },
        { who: 'i', text: 'Why not a per-user index? Query is then trivially safe.' },
        { who: 'good', text: 'Write amplification D×members: sharing a 100 K-doc folder with 5 000 people is 500 M index writes and ~250 GB. Lab 2’s calculator shows it. I’d only do it for very small, very hot per-user data (e.g. “recent files”).' },
      ], 'Mock interview: search & previews')}
      ${c.details('Follow-up: how do you keep 5 B documents’ index fresh within 10 s?', 'Shard the index by <code>owner_id</code> (docs of one user colocated) with <b>routing</b>, so a user’s query hits 1–2 shards instead of all. Bulk upsert 500 docs / 1 s, <code>refresh_interval</code> 5–10 s. Shared items are the awkward part: a query for a user also needs docs in <i>other</i> users’ shards → a second tiny index of <code>shares_by_principal</code> or scatter to “shared-with-me” shards, then merge.')}
      ${c.details('Follow-up: index size and cost?', '5 B files × (name + ~2 KB text avg for the 30 % with text) + postings ≈ 3–5 TB × replicas(2) — tens of TB RAM-cached segments. Tier: <b>recent / frequently-searched users in the hot index</b>; old, cold users’ index segments on SSD and loaded on demand. Name-only search for everyone is ~20× cheaper than full content.')}
      ${c.details('Follow-up: ranking?', 'BM25 on name (boost ×3) + content, then re-rank with recency, “opened by me”, owner/shared-with-me affinity. Train on click logs; keep it a second-stage re-ranker on the top 200.')}
      ${c.details('Follow-up: re-index after an ACL change on a folder with 5 M items?', 'Never synchronously. Emit one <code>acl-changed(folder_id, new_epoch)</code>; a coordinator pages through descendants (materialized path prefix query) and enqueues low-lane index updates in batches. Index docs carry <code>acl_epoch</code>; search compares to the authz epoch and rechecks docs with stale epochs.')}

      ${c.quiz([
        { q: 'Poison messages with infinite retries mostly cause…', options: ['Data loss', 'Worker capacity burnt on jobs that can never succeed', 'Duplicate files', 'Kafka rebalance'], answer: 1, explain: 'Each attempt costs the timeout. Cap retries, DLQ, degrade.' },
        { q: 'Why snap thumbnail sizes to a ladder?', options: ['Smaller files', 'Fewer distinct CDN keys ⇒ higher hit ratio', 'Browser requirement', 'Easier encryption'], answer: 1, explain: 'Cache key cardinality is the lever.' },
        { q: 'Which strategy leaks result counts to unauthorized users?', options: ['Hybrid', 'Per-user index', 'Post-filter with index totals', 'ACL principals filter'], answer: 2, explain: 'The index counted all matches before the authz filter.' },
        { q: 'A revoked user still appears in ACL-in-index results. Best fix?', options: ['Shorter ES refresh', 'Authoritative Check on returned hits', 'Cache ACLs longer', 'Remove the index'], answer: 1, explain: 'Recheck what you return; fail closed.' },
        { q: 'Group membership changes are cheapest when…', options: ['Groups are expanded per doc at index time', 'Groups stay as principals expanded at query time', 'Per-user indexes', 'Never'], answer: 1, explain: 'g:eng in the index, membership resolved at query time ⇒ no reindex.' },
        { q: 'Autoscaling workers should key on…', options: ['CPU of workers', 'Consumer lag / queue work-seconds', 'Memory', 'Uploads/s of yesterday'], answer: 1, explain: 'CPU is flat while the backlog grows; lag is the demand signal.' },
        { q: 'Why extract text per content hash?', options: ['Smaller index', 'Dedup: identical bytes need one OCR run', 'Faster ES', 'Security'], answer: 1, explain: '30 % of bytes are duplicates.' },
      ])}
      ${c.takeaways([
        'Commit first; scan → thumb → extract → index run <b>async</b>, per-stage queues, idempotent workers.',
        'Priority lanes + starvation guard; backfills never share a lane with interactive work.',
        'Retry budget + DLQ + sandbox + hash quarantine ⇒ poison files cost a bounded amount.',
        'Search = ACL-prefilter in the index <b>and</b> authoritative recheck of the page; hide counts you cannot authorize.',
        'Thumbnail ladder + immutable versioned URLs + single-flight ⇒ CDN does the work.',
        'Next: <a href="#/notifications-activity-feed">notifications &amp; activity feed</a> reuse the same outbox → Kafka backbone.',
      ])}`;

      /* ---------------- Lab 1 wiring ---------------- */
      const $ = (s) => root.querySelector(s);
      const setStat = (id, v) => { const e = $('#' + id + ' .stat-value'); if (e) e.textContent = v; };
      let P, running = true;
      const readOpts = () => ({ upload: +$('#sp1-up').value, interactivePct: +$('#sp1-hi').value, poisonPct: +$('#sp1-poison').value, maxRetries: +$('#sp1-retry').value, priority: $('#sp1-prio').checked, autoscale: $('#sp1-auto').checked });
      const apply = () => { Object.assign(P.o, readOpts()); };
      const reset = () => { P = new Pipeline(readOpts()); log.clear(); draw(); };
      const log = sim.logger($('#sp1-log'));
      ['sp1-up', 'sp1-hi', 'sp1-poison', 'sp1-retry'].forEach((id) => { const e = $('#' + id); e.addEventListener('input', () => { $('#' + id + '-v').textContent = e.value + (id === 'sp1-hi' ? '%' : id === 'sp1-poison' ? '%' : '') + (id === 'sp1-retry' && +e.value === INF ? ' (∞)' : ''); if (P) apply(); }); });
      ['sp1-prio', 'sp1-auto'].forEach((id) => $('#' + id).addEventListener('change', () => { apply(); log.log(id === 'sp1-prio' ? 'priority lanes ' + (P.o.priority ? 'ON — only affects newly queued jobs' : 'OFF (single FIFO)') : 'autoscale ' + (P.o.autoscale ? 'ON' : 'OFF'), 'info'); }));
      function drawLanes() {
        $('#sp1-lanes').innerHTML = STAGES.map((s) => { const b = P.backlog(s), w = P.o.workers[s], hot = b > w * RATE[s] * 30; return `<div class="sp-lane ${hot ? 'hot' : ''}"><b>${s}</b> <span class="muted">×${w} workers</span><div class="bar"><i style="width:${Math.min(100, b / 40)}%"></i></div><span class="mono">${sim.fmt(b)}</span> <span class="muted">queued · cap ${sim.fmt(w * RATE[s])}/s</span></div>`; }).join('');
      }
      function draw() {
        drawLanes();
        const s = P.series, last = s[s.length - 1] || P.snapshot();
        setStat('sp1-s-t', P.t + ' s'); setStat('sp1-s-done', sim.fmt(P.done) + ' / ' + sim.fmt(P.created));
        setStat('sp1-s-hi', last.interactiveP95 ? last.interactiveP95 + ' s' : '–'); setStat('sp1-s-lo', last.bulkP95 ? last.bulkP95 + ' s' : '–');
        setStat('sp1-s-dlq', P.dlqCount); setStat('sp1-s-pw', P.wsTotal ? Math.round(P.wsPoison / P.wsTotal * 100) + ' %' : '0 %');
        setStat('sp1-s-cost', last.workers + ' · $' + (last.workers * 0.05).toFixed(2));
        const c1 = $('#sp1-c1'), c2 = $('#sp1-c2'); const win = s.slice(-240);
        sim.lineChart(c1, { series: STAGES.map((st, i) => ({ name: st, color: sim.colors.palette[i], data: win.map((x) => x.backlog[st]) })), yLabel: 'jobs', xLabel: 'last 240 s' });
        sim.lineChart(c2, { series: [{ name: 'interactive p95', color: '#22c55e', data: win.map((x) => x.interactiveP95) }, { name: 'bulk p95', color: '#f59e0b', data: win.map((x) => x.bulkP95) }, { name: 'backfill p95', color: '#8b5cf6', data: win.map((x) => x.backfillP95) }], yLabel: 's', xLabel: 'last 240 s' });
      }
      reset();
      let lastDlq = 0;
      ctx.interval(() => {
        if (!running) return;
        for (let i = 0; i < +$('#sp1-speed').value; i++) P.tick();
        if (P.dlqCount > lastDlq && P.t % 5 === 0) { const d = P.dlq[P.dlq.length - 1]; log.log('☠ dead-lettered file #' + d.file + ' at stage ' + d.stage + ' after ' + d.attempts + ' attempts — degraded: still searchable by name', 'warn'); lastDlq = P.dlqCount; }
        draw();
      }, 100);
      $('#sp1-run').onclick = () => { running = !running; $('#sp1-run').textContent = running ? '⏸ Pause' : '▶ Run'; };
      $('#sp1-burst').onclick = () => { P.burst(5000); log.log('backfill: 5 000 low-priority re-OCR jobs enqueued (priority ' + (P.o.priority ? 'ON → lowest lane' : 'OFF → same FIFO as uploads') + ')', 'warn'); };
      $('#sp1-storm').onclick = () => { $('#sp1-poison').value = 3; $('#sp1-retry').value = INF; $('#sp1-poison-v').textContent = '3%'; $('#sp1-retry-v').textContent = '11 (∞)'; apply(); log.log('☠ poison storm: 3 % of files crash their parser, retries ∞', 'err'); };
      $('#sp1-reset').onclick = reset;

      /* ---------------- Lab 2 wiring ---------------- */
      let W = new SearchWorld(), notes = [];
      const strat = () => root.querySelector('input[name=sp2s]:checked').value;
      const nm = (id) => W.docs.find((d) => d.id === id).name;
      function run2() {
        root.querySelectorAll('#sp2-strat label').forEach((l) => l.classList.toggle('on', l.querySelector('input').checked));
        const u = $('#sp2-user').value, q = $('#sp2-q').value, page = +$('#sp2-page').value;
        const r = W.search(strat(), u, q, page);
        setStat('sp2-s-total', r.total + (r.countLeak ? ' ⚠' : '')); setStat('sp2-s-true', r.trueTotal); setStat('sp2-s-leak', r.leakedHits.length); setStat('sp2-s-checks', r.checks); setStat('sp2-s-lat', r.latencyMs + ' ms');
        $('#sp2-s-leak').className = 'stat ' + (r.leakedHits.length ? 'stat-bad' : 'stat-good'); $('#sp2-s-total').className = 'stat ' + (r.countLeak ? 'stat-bad' : 'stat-good');
        const rows = r.hits.map((id) => { const leak = r.leakedHits.includes(id), d = W.docs.find((x) => x.id === id); return `<tr class="${leak ? 'leak' : 'ok'}"><td>${leak ? '🚨 LEAK' : '✔'}</td><td><b>${c.esc(d.name)}</b></td><td class="mono">${d.folder}</td><td class="mono small">${c.esc(Array.from(W.truthAcl(d)).join(', '))}</td></tr>`; }).join('');
        const msgs = [];
        if (r.countLeak) msgs.push(`<span class="sp-badge r">count leak</span> “about ${r.total} results” but the user may see ${r.trueTotal}.`);
        if (r.facetLeak) msgs.push('<span class="sp-badge r">facet leak</span> owner/folder facets computed over all matches.');
        if (r.leakedHits.length) msgs.push(`<span class="sp-badge r">stale ACL</span> ${r.leakedHits.map(nm).join(', ')} shown after access was removed.`);
        if (r.missed.length) msgs.push(`<span class="sp-badge y">under-filled / missing</span> ${r.missed.map(nm).join(', ')} should be here.`);
        if (!msgs.length) msgs.push('<span class="sp-badge g">clean</span> no leak for this query.');
        if (strat() === 'post-naive' && r.hits.length < Math.min(page, r.trueTotal)) msgs.push('<span class="sp-badge y">page holes</span> the first page lost hits after filtering — “next page” looks inconsistent.');
        $('#sp2-res').innerHTML = `<table class="sp-t"><tr><th></th><th>Result</th><th>Folder</th><th>Effective ACL (truth)</th></tr>${rows || '<tr><td colspan="4" class="muted">no results</td></tr>'}</table><div style="margin-top:6px">${msgs.join(' ')}</div>`;
        $('#sp2-state').innerHTML = notes.length ? '⚠ ' + notes.join(' · ') : 'Index ACLs in sync with the authorization service.';
      }
      ['sp2-user', 'sp2-page'].forEach((id) => $('#' + id).addEventListener('change', run2)); $('#sp2-q').addEventListener('input', run2);
      root.querySelectorAll('input[name=sp2s]').forEach((e) => e.addEventListener('change', run2));
      $('#sp2-revoke').onclick = () => { W.revokeFinance(); notes.push('/Finance revoked in authz, <b>index still has the old ACL</b>'); run2(); };
      $('#sp2-group').onclick = () => { W.removeFromGroup('g:finance', 'u:bob'); notes.push('bob removed from g:finance (query-time group expansion sees it; per-user index does not)'); run2(); };
      $('#sp2-reindex').onclick = () => { W.reindexAcl(); notes = []; run2(); };
      $('#sp2-reset').onclick = () => { W = new SearchWorld(); notes = []; run2(); };
      function scale2() {
        const m = Math.round(Math.pow(10, +$('#sp2-m').value)), vis = +$('#sp2-vis').value / 100, fd = +$('#sp2-fd').value * 1000, mem = +$('#sp2-mem').value;
        $('#sp2-m-v').textContent = sim.fmt(m); $('#sp2-fd-v').textContent = $('#sp2-fd').value + 'K'; $('#sp2-mem-v').textContent = sim.fmt(mem);
        const s = scaleModel({ matches: m, visible: vis, page: 10, folderDocs: fd, members: mem });
        $('#sp2-scale').innerHTML = c.table(['', 'Post-filter', 'ACL in index (+recheck)', 'Per-user index'], [
          ['Query cost per page', `${sim.fmt(s.candidates)} candidates → ${sim.fmt(s.authzCalls)} authz checks ≈ <b>${s.postLatencyMs} ms</b>`, `1 filtered query + 10 checks ≈ <b>${s.aclLatencyMs} ms</b>`, '1 local query ≈ 10 ms'],
          ['Share folder with group', '0 writes', `<b>${sim.fmt(s.shareWritesAcl)}</b> doc updates`, `<b>${sim.fmt(s.shareWritesPerUser)}</b> index writes (~${s.perUserStorageGB} GB)`],
          ['Leak risk', 'counts / facets', 'stale window (recheck fixes)', 'stale window'],
        ]);
      }
      ['sp2-m', 'sp2-vis', 'sp2-fd', 'sp2-mem'].forEach((id) => $('#' + id).addEventListener('input', () => { const e = $('#' + id); if (id === 'sp2-vis') $('#' + id + '-v').textContent = e.value + '%'; scale2(); }));
      run2(); scale2();

      /* ---------------- Lab 3 wiring ---------------- */
      const CONFIGS = [['none', false], ['128,512,2048', false], ['128,512,2048', true], ['64,128,256,512,1024,2048', false], ['64,128,256,512,1024,2048', true]];
      const parse = (v) => (v === 'none' ? [] : v.split(',').map(Number));
      function run3() {
        $('#sp3-cdn-v').textContent = sim.fmt(+$('#sp3-cdn').value); $('#sp3-zipf-v').textContent = $('#sp3-zipf').value;
        const base = { cdnCap: +$('#sp3-cdn').value, zipfS: +$('#sp3-zipf').value, derive: $('#sp3-der').checked };
        const ladder = $('#sp3-ladder').value, pre = $('#sp3-pre').checked;
        const r = simPreviews(Object.assign({ ladder: parse(ladder), pregen: pre }, base));
        setStat('sp3-s-hit', r.cdnHitPct.toFixed(1) + ' %'); setStat('sp3-s-lat', Math.round(r.p50) + ' / ' + Math.round(r.p95) + ' ms'); setStat('sp3-s-gen', sim.fmt(r.gens));
        setStat('sp3-s-store', r.storeMB.toFixed(0) + ' MB · ' + sim.fmt(r.storeObjects) + ' obj'); setStat('sp3-s-pre', r.pregenSeconds ? sim.fmt(Math.round(r.pregenSeconds)) + ' cpu-s' : '0');
        const all = CONFIGS.map(([l, p]) => simPreviews(Object.assign({ ladder: parse(l), pregen: p && l !== 'none' }, base)));
        const labels = CONFIGS.map(([l, p]) => (l === 'none' ? 'exact px' : l.split(',').length + ' rungs') + (p && l !== 'none' ? '\neager' : '\nlazy'));
        const sel = CONFIGS.findIndex(([l, p]) => l === ladder && (p && l !== 'none') === (pre && ladder !== 'none'));
        sim.barChart($('#sp3-c'), { labels: labels.map((x) => x.replace('\n', ' ')), values: all.map((x) => +x.cdnHitPct.toFixed(1)), colors: all.map((_, i) => (i === sel ? '#22c55e' : '#3b82f6')), yMax: 100, fmt: (v) => v + '%' });
        $('#sp3-note').innerHTML = `Selected: ${r.keyspace > 1e6 ? 'effectively unbounded key space' : sim.fmt(r.keyspace) + ' possible keys'}; eager storage ${all[4].storeMB.toFixed(0)} MB vs lazy ${all[3].storeMB.toFixed(0)} MB for the 6-rung ladder (80 % of files are never previewed).`;
      }
      ['sp3-ladder', 'sp3-pre', 'sp3-der', 'sp3-cdn', 'sp3-zipf'].forEach((id) => $('#' + id).addEventListener('input', run3));
      run3();
    },
  });
})();
