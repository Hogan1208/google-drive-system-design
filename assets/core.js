/* Google Drive System Design Academy — core runtime (router, components, simulation helpers).
   No build step, no dependencies. Modules call CA.register({...}). */
(function () {
  'use strict';
  const CA = (window.CA = {});
  const modules = [];
  const STORE_KEY = 'gdrive-sd-academy-progress-v1';

  CA.sections = [
    { id: 'framing', title: 'Interview Framing', icon: '🎯' },
    { id: 'journey', title: 'Scaling Journey: 1 → 1B Users', icon: '📈' },
    { id: 'core', title: 'Core Deep Dives: Chunking, Storage, Sync', icon: '🧱' },
    { id: 'platform', title: 'Sharing, Lifecycle, Search & Previews', icon: '🔐' },
    { id: 'global', title: 'Reliability & Global Scale', icon: '🌍' },
    { id: 'lab', title: 'Practical Lab (Real Servers)', icon: '🧪' },
    { id: 'interview', title: 'Staff-Level Interview', icon: '🧠' },
  ];

  /* ------------------------------------------------------------------ */
  /* Registry                                                            */
  /* ------------------------------------------------------------------ */
  CA.register = function (m) {
    const required = ['id', 'section', 'title', 'order', 'render'];
    for (const k of required) {
      if (m[k] === undefined) {
        console.error('[CA] module missing field', k, m);
        return;
      }
    }
    if (!CA.sections.find((s) => s.id === m.section)) {
      console.error('[CA] unknown section', m.section, 'in', m.id);
      return;
    }
    if (modules.find((x) => x.id === m.id)) {
      console.error('[CA] duplicate module id', m.id);
      return;
    }
    m.level = m.level || 'Intermediate';
    m.minutes = m.minutes || 15;
    m.summary = m.summary || '';
    modules.push(m);
  };
  CA.modules = () => modules.slice().sort((a, b) => a.order - b.order);
  CA.getModule = (id) => modules.find((m) => m.id === id);

  /* ------------------------------------------------------------------ */
  /* Progress                                                            */
  /* ------------------------------------------------------------------ */
  function loadProgress() {
    try {
      return JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    } catch (e) {
      return {};
    }
  }
  function saveProgress(p) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(p));
    } catch (e) {}
  }
  CA.isDone = (id) => !!loadProgress()[id];
  CA.setDone = (id, v) => {
    const p = loadProgress();
    if (v) p[id] = Date.now();
    else delete p[id];
    saveProgress(p);
    renderSidebar();
  };

  /* ------------------------------------------------------------------ */
  /* HTML helpers / components (return HTML strings)                    */
  /* ------------------------------------------------------------------ */
  const esc = (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  let uid = 0;
  const nextId = (p) => `${p || 'ca'}-${++uid}`;

  const c = (CA.c = {});
  c.esc = esc;

  /** Callout box. type: info | tip | warn | danger | key */
  c.callout = function (type, title, html) {
    const icons = { info: 'ℹ️', tip: '💡', warn: '⚠️', danger: '🚨', key: '🔑' };
    return `<div class="callout callout-${type}">
      <div class="callout-title">${icons[type] || ''} ${title || ''}</div>
      <div class="callout-body">${html || ''}</div></div>`;
  };

  /** Code block with copy button and light syntax highlighting. */
  c.code = function (code, opts) {
    opts = opts || {};
    const lang = opts.lang || 'text';
    const src = String(code).replace(/^\n+|\s+$/g, '');
    return `<div class="code-block">
      <div class="code-head"><span>${esc(opts.title || lang)}</span>
        <button class="btn btn-xs btn-ghost" data-copy>Copy</button></div>
      <pre><code data-lang="${esc(lang)}">${highlight(src, lang)}</code></pre></div>`;
  };

  /** ASCII / box diagram. */
  c.diagram = function (text, caption) {
    return `<figure class="diagram"><pre>${esc(String(text).replace(/^\n+|\s+$/g, ''))}</pre>${
      caption ? `<figcaption>${caption}</figcaption>` : ''
    }</figure>`;
  };

  /** Tabs: [{label, html}] */
  c.tabs = function (items) {
    const id = nextId('tabs');
    return `<div class="tabs" id="${id}">
      <div class="tab-bar">${items
        .map((t, i) => `<button class="tab-btn${i === 0 ? ' active' : ''}" data-tab="${i}">${t.label}</button>`)
        .join('')}</div>
      ${items
        .map((t, i) => `<div class="tab-panel${i === 0 ? ' active' : ''}" data-panel="${i}">${t.html}</div>`)
        .join('')}</div>`;
  };

  /** Table: headers [str], rows [[html]] */
  c.table = function (headers, rows) {
    return `<div class="table-wrap"><table class="table"><thead><tr>${headers
      .map((h) => `<th>${h}</th>`)
      .join('')}</tr></thead><tbody>${rows
      .map((r) => `<tr>${r.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
      .join('')}</tbody></table></div>`;
  };

  /** Numbered step flow: [{title, html}] */
  c.steps = function (items) {
    return `<ol class="steps">${items
      .map((s) => `<li><div class="step-title">${s.title}</div><div class="step-body">${s.html || ''}</div></li>`)
      .join('')}</ol>`;
  };

  /** Collapsible deep-dive */
  c.details = function (summary, html, open) {
    return `<details class="deep"${open ? ' open' : ''}><summary>${summary}</summary><div class="deep-body">${html}</div></details>`;
  };

  /** Stat chips: [{label, value, tone?}] tone: good|bad|warn */
  c.stats = function (items) {
    return `<div class="stats">${items
      .map(
        (s) =>
          `<div class="stat ${s.tone ? 'stat-' + s.tone : ''}"${s.id ? ` id="${s.id}"` : ''}><div class="stat-value">${s.value}</div><div class="stat-label">${s.label}</div></div>`
      )
      .join('')}</div>`;
  };

  /** Simple pro/con lists */
  c.proscons = function (pros, cons) {
    return `<div class="proscons"><div class="pros"><div class="pc-title">✅ Pros</div><ul>${(pros || [])
      .map((p) => `<li>${p}</li>`)
      .join('')}</ul></div><div class="cons"><div class="pc-title">❌ Cons / Trade-offs</div><ul>${(cons || [])
      .map((p) => `<li>${p}</li>`)
      .join('')}</ul></div></div>`;
  };

  /**
   * The canonical Problem → Solution card.
   * {title, severity: 'low'|'medium'|'high'|'critical', context, symptoms:[], rootCause, impact,
   *  solutions:[{name, how, code?:{lang, code, title}, pros:[], cons:[], when}], takeaway}
   */
  c.scenario = function (s) {
    const sev = s.severity || 'high';
    const solTabs = (s.solutions || []).map((sol) => ({
      label: sol.name,
      html: `<div class="sol">
        <div class="sol-how">${sol.how || ''}</div>
        ${sol.code ? c.code(sol.code.code, sol.code) : ''}
        ${sol.pros || sol.cons ? c.proscons(sol.pros, sol.cons) : ''}
        ${sol.when ? `<div class="sol-when"><b>Use when:</b> ${sol.when}</div>` : ''}
      </div>`,
    }));
    return `<section class="scenario">
      <div class="scenario-head"><span class="sev sev-${sev}">${sev.toUpperCase()}</span><h3>${s.title}</h3></div>
      <div class="scenario-problem">
        <div class="label label-problem">PROBLEM</div>
        ${s.context ? `<p>${s.context}</p>` : ''}
        ${
          s.symptoms && s.symptoms.length
            ? `<div class="sub">Symptoms you will see</div><ul>${s.symptoms.map((x) => `<li>${x}</li>`).join('')}</ul>`
            : ''
        }
        ${s.rootCause ? `<div class="sub">Root cause</div><p>${s.rootCause}</p>` : ''}
        ${s.impact ? `<div class="sub">Impact</div><p>${s.impact}</p>` : ''}
      </div>
      ${
        solTabs.length
          ? `<div class="scenario-solution"><div class="label label-solution">SOLUTIONS</div>${c.tabs(solTabs)}</div>`
          : ''
      }
      ${s.takeaway ? `<div class="scenario-takeaway">🔑 <b>Takeaway:</b> ${s.takeaway}</div>` : ''}
    </section>`;
  };

  /** Interactive lab frame. body = HTML string with your controls/canvas. */
  c.lab = function (title, desc, body) {
    return `<section class="lab"><div class="lab-head"><span class="lab-badge">LIVE LAB</span><h3>${title}</h3></div>
      ${desc ? `<p class="lab-desc">${desc}</p>` : ''}<div class="lab-body">${body}</div></section>`;
  };

  /** Quiz: [{q, options:[], answer: index, explain}] */
  c.quiz = function (qs) {
    return `<section class="quiz"><h2>Check your understanding</h2>${qs
      .map(
        (q, i) => `<div class="quiz-q" data-answer="${q.answer}">
        <div class="quiz-text">${i + 1}. ${q.q}</div>
        <div class="quiz-opts">${q.options
          .map((o, j) => `<button class="quiz-opt" data-idx="${j}">${o}</button>`)
          .join('')}</div>
        <div class="quiz-explain" hidden>${q.explain || ''}</div></div>`
      )
      .join('')}</section>`;
  };

  /**
   * Interview conversation transcript.
   * lines: [{who:'i'|'c'|'note'|'bad'|'good', text:html}]  i=interviewer, c=candidate (staff-level answer),
   * bad = a weak/junior answer shown for contrast, good = annotation of why the answer is strong, note = coach note.
   */
  c.dialogue = function (lines, title) {
    const meta = {
      i: ['🧑‍💼', 'Interviewer', 'dlg-i'],
      c: ['👩‍💻', 'Candidate (staff)', 'dlg-c'],
      bad: ['🚫', 'Weak answer', 'dlg-bad'],
      good: ['✅', 'Why this lands', 'dlg-good'],
      note: ['📝', 'Coach note', 'dlg-note'],
    };
    return `<div class="dialogue">${title ? `<div class="dlg-title">${title}</div>` : ''}${lines
      .map((l) => {
        const m = meta[l.who] || meta.note;
        return `<div class="dlg-line ${m[2]}"><div class="dlg-who">${m[0]} ${m[1]}</div><div class="dlg-text">${l.text}</div></div>`;
      })
      .join('')}</div>`;
  };

  /** Key takeaways list */
  c.takeaways = function (items) {
    return `<section class="takeaways"><h2>Key takeaways</h2><ul>${items.map((x) => `<li>${x}</li>`).join('')}</ul></section>`;
  };

  /* ------------------------------------------------------------------ */
  /* Tiny syntax highlighter (single-pass tokenizer, escape-safe)       */
  /* ------------------------------------------------------------------ */
  const KW = {
    js: 'const let var function return if else for while async await new class extends import from export try catch finally throw null undefined true false of in typeof this',
    python: 'def return if elif else for while import from as class try except finally raise None True False and or not in is with lambda async await yield pass',
    java: 'public private protected static final class interface return if else for while new try catch finally throw void int long boolean String null true false this extends implements',
    go: 'func return if else for range var const type struct interface package import nil true false go defer select chan map',
    sql: 'SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE JOIN ON AND OR NOT NULL ORDER BY GROUP LIMIT CREATE TABLE INDEX BEGIN COMMIT',
    redis: 'SET GET DEL EXPIRE TTL PTTL SETNX SETEX MSET MGET INCR INCRBY DECR HSET HGET HGETALL HDEL HINCRBY LPUSH RPUSH LPOP RPOP LRANGE LTRIM SADD SREM SMEMBERS SISMEMBER ZADD ZRANGE ZREVRANGE ZSCORE ZINCRBY ZRANK ZREVRANK ZREM ZRANGEBYSCORE ZREMRANGEBYSCORE PFADD PFCOUNT SETBIT GETBIT BITCOUNT XADD XREAD XREADGROUP XACK XGROUP EVAL EVALSHA MULTI EXEC WATCH UNWATCH DISCARD PUBLISH SUBSCRIBE SCAN KEYS INFO CONFIG CLUSTER WAIT UNLINK OBJECT MEMORY SLOWLOG CLIENT EX PX NX XX KEEPTTL REPLICAOF SENTINEL BGSAVE BGREWRITEAOF GEOADD GEOSEARCH EXISTS PEXPIRE GETEX GETDEL',
    bash: 'docker redis-cli cd echo export curl sudo npm node python3 kubectl',
  };
  KW.javascript = KW.js;
  KW.ts = KW.js;
  KW.py = KW.python;
  KW.sh = KW.bash;
  KW.lua = 'local function return if then else elseif end for do while nil true false and or not redis call pcall';
  const kwSets = {};
  function kwSet(lang) {
    if (!kwSets[lang]) kwSets[lang] = new Set((KW[lang] || '').split(' ').filter(Boolean));
    return kwSets[lang];
  }
  function highlight(src, lang) {
    lang = (lang || '').toLowerCase();
    if (!KW[lang] && lang !== 'json' && lang !== 'yaml' && lang !== 'conf') return esc(src);
    const hashComment = ['python', 'py', 'bash', 'sh', 'yaml', 'conf', 'redis'].includes(lang);
    const dashComment = ['sql', 'lua'].includes(lang);
    const re = hashComment
      ? /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_\-]*)/g
      : dashComment
      ? /(--[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)/g
      : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][A-Za-z0-9_$]*)/g;
    const kws = kwSet(lang);
    const ci = lang === 'sql' || lang === 'redis';
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(src))) {
      out += esc(src.slice(last, m.index));
      if (m[1]) out += `<span class="tok-c">${esc(m[1])}</span>`;
      else if (m[2]) out += `<span class="tok-s">${esc(m[2])}</span>`;
      else if (m[3]) out += `<span class="tok-n">${esc(m[3])}</span>`;
      else if (m[4]) {
        const w = m[4];
        out += kws.has(ci ? w.toUpperCase() : w) ? `<span class="tok-k">${esc(w)}</span>` : esc(w);
      }
      last = re.lastIndex;
    }
    out += esc(src.slice(last));
    return out;
  }
  CA.highlight = highlight;

  /* ------------------------------------------------------------------ */
  /* Hydration — wires up tabs, copy buttons, quizzes                   */
  /* ------------------------------------------------------------------ */
  CA.hydrate = function (root) {
    root.querySelectorAll('.tabs:not([data-h])').forEach((t) => {
      t.setAttribute('data-h', '1');
      const bar = t.querySelector(':scope > .tab-bar');
      if (!bar) return;
      bar.addEventListener('click', (e) => {
        const b = e.target.closest('.tab-btn');
        if (!b) return;
        const i = b.dataset.tab;
        bar.querySelectorAll('.tab-btn').forEach((x) => x.classList.toggle('active', x === b));
        t.querySelectorAll(':scope > .tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === i));
      });
    });
    root.querySelectorAll('[data-copy]:not([data-h])').forEach((b) => {
      b.setAttribute('data-h', '1');
      b.addEventListener('click', () => {
        const code = b.closest('.code-block').querySelector('code').innerText;
        const done = () => {
          b.textContent = 'Copied!';
          setTimeout(() => (b.textContent = 'Copy'), 1200);
        };
        if (navigator.clipboard) navigator.clipboard.writeText(code).then(done, done);
        else done();
      });
    });
    root.querySelectorAll('.quiz-q:not([data-h])').forEach((q) => {
      q.setAttribute('data-h', '1');
      const ans = Number(q.dataset.answer);
      q.querySelectorAll('.quiz-opt').forEach((o) =>
        o.addEventListener('click', () => {
          if (q.classList.contains('answered')) return;
          q.classList.add('answered');
          const idx = Number(o.dataset.idx);
          o.classList.add(idx === ans ? 'correct' : 'wrong');
          q.querySelector(`.quiz-opt[data-idx="${ans}"]`).classList.add('correct');
          q.querySelector('.quiz-explain').hidden = false;
        })
      );
    });
  };

  /* ------------------------------------------------------------------ */
  /* Simulation helpers                                                  */
  /* ------------------------------------------------------------------ */
  const sim = (CA.sim = {});
  sim.colors = {
    hit: '#22c55e',
    miss: '#f97316',
    db: '#ef4444',
    cache: '#3b82f6',
    accent: '#a78bfa',
    warn: '#eab308',
    muted: '#64748b',
    text: '#e2e8f0',
    palette: ['#3b82f6', '#22c55e', '#f97316', '#a78bfa', '#eab308', '#ec4899', '#14b8a6', '#ef4444', '#84cc16', '#06b6d4'],
  };
  sim.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Seeded PRNG (mulberry32). Returns fn() -> [0,1) */
  sim.rng = function (seed) {
    let a = seed >>> 0 || 1;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  /** Zipf sampler over [0, n). s ~ 0.8–1.2 is realistic web skew. */
  sim.zipf = function (n, s, rand) {
    rand = rand || Math.random;
    const cdf = new Float64Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += 1 / Math.pow(i + 1, s);
      cdf[i] = sum;
    }
    for (let i = 0; i < n; i++) cdf[i] /= sum;
    return function () {
      const u = rand();
      let lo = 0,
        hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cdf[mid] < u) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
  };
  /** FNV-1a 32-bit hash (unsigned) */
  sim.fnv1a = function (str) {
    let h = 0x811c9dc5;
    str = String(str);
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  };
  /** murmur-ish mix for a second independent hash */
  sim.hash2 = function (str, seed) {
    let h = (seed || 0x9747b28c) >>> 0;
    str = String(str);
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 0x5bd1e995);
      h ^= h >>> 13;
    }
    h = Math.imul(h ^ (h >>> 15), 0x27d4eb2d);
    return (h ^ (h >>> 16)) >>> 0;
  };
  /** CRC16-XMODEM, exactly as Redis Cluster uses */
  sim.crc16 = function (str) {
    let crc = 0;
    const bytes =
      typeof TextEncoder !== 'undefined'
        ? new TextEncoder().encode(String(str))
        : unescape(encodeURIComponent(String(str)))
            .split('')
            .map((ch) => ch.charCodeAt(0));
    for (const b of bytes) {
      crc ^= b << 8;
      for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc;
  };
  /** Redis Cluster key slot (honours {hash tags}) */
  sim.keySlot = function (key) {
    key = String(key);
    const s = key.indexOf('{');
    if (s !== -1) {
      const e = key.indexOf('}', s + 1);
      if (e !== -1 && e !== s + 1) key = key.slice(s + 1, e);
    }
    return sim.crc16(key) % 16384;
  };
  sim.fmt = (n, d) => {
    if (!isFinite(n)) return '∞';
    const abs = Math.abs(n);
    if (abs >= 1e9) return (n / 1e9).toFixed(d == null ? 1 : d) + 'B';
    if (abs >= 1e6) return (n / 1e6).toFixed(d == null ? 1 : d) + 'M';
    if (abs >= 1e3) return (n / 1e3).toFixed(d == null ? 1 : d) + 'K';
    return (Math.round(n * 100) / 100).toString();
  };
  sim.fmtMs = (ms) => (ms < 1 ? (ms * 1000).toFixed(0) + 'µs' : ms < 1000 ? ms.toFixed(ms < 10 ? 2 : 0) + 'ms' : (ms / 1000).toFixed(2) + 's');
  sim.fmtBytes = (b) => {
    const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    let i = 0;
    while (b >= 1024 && i < u.length - 1) {
      b /= 1024;
      i++;
    }
    return (i ? b.toFixed(1) : Math.round(b)) + ' ' + u[i];
  };
  sim.pct = (x, d) => (x * 100).toFixed(d == null ? 1 : d) + '%';

  /** Scrolling event log. kinds: hit, miss, db, warn, err, info, ok */
  sim.logger = function (el, opts) {
    const max = (opts && opts.max) || 200;
    el.classList.add('log');
    return {
      log(text, kind) {
        const line = document.createElement('div');
        line.className = 'log-line log-' + (kind || 'info');
        line.innerHTML = text;
        el.appendChild(line);
        while (el.childNodes.length > max) el.removeChild(el.firstChild);
        el.scrollTop = el.scrollHeight;
      },
      clear() {
        el.innerHTML = '';
      },
    };
  };

  function prepCanvas(canvas) {
    const ctx = canvas && canvas.getContext ? canvas.getContext('2d') : null;
    if (!ctx) return null;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || Number(canvas.getAttribute('width')) || 600;
    const h = canvas.clientHeight || Number(canvas.getAttribute('height')) || 220;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }
  sim.prepCanvas = prepCanvas;

  /**
   * Line chart. opts: {series:[{name,color,data:[numbers]}], yMax?, yMin?, yLabel?, xLabel?, fmtY?}
   */
  sim.lineChart = function (canvas, opts) {
    const p = prepCanvas(canvas);
    if (!p) return;
    const { ctx, w, h } = p;
    const pad = { l: 48, r: 12, t: 22, b: 26 };
    const series = opts.series || [];
    let yMax = opts.yMax,
      yMin = opts.yMin || 0;
    if (yMax == null) {
      yMax = 1;
      series.forEach((s) => s.data.forEach((v) => (yMax = Math.max(yMax, v))));
      yMax *= 1.1;
    }
    const n = Math.max(2, ...series.map((s) => s.data.length));
    const X = (i) => pad.l + (i / (n - 1)) * (w - pad.l - pad.r);
    const Y = (v) => h - pad.b - ((v - yMin) / (yMax - yMin || 1)) * (h - pad.t - pad.b);
    const fmtY = opts.fmtY || ((v) => sim.fmt(v));
    ctx.font = '11px ui-monospace, monospace';
    ctx.strokeStyle = '#1e293b';
    ctx.fillStyle = '#64748b';
    for (let i = 0; i <= 4; i++) {
      const v = yMin + ((yMax - yMin) * i) / 4;
      const y = Y(v);
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      ctx.fillText(fmtY(v), 4, y + 4);
    }
    if (opts.xLabel) ctx.fillText(opts.xLabel, w - pad.r - ctx.measureText(opts.xLabel).width, h - 6);
    if (opts.yLabel) ctx.fillText(opts.yLabel, pad.l, 12);
    series.forEach((s) => {
      ctx.strokeStyle = s.color || '#3b82f6';
      ctx.lineWidth = 2;
      ctx.beginPath();
      s.data.forEach((v, i) => (i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v))));
      ctx.stroke();
    });
    let lx = pad.l + 70;
    series.forEach((s) => {
      if (!s.name) return;
      ctx.fillStyle = s.color || '#3b82f6';
      ctx.fillRect(lx, 6, 10, 10);
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText(s.name, lx + 14, 15);
      lx += ctx.measureText(s.name).width + 32;
    });
  };

  /** Bar chart. opts: {labels:[], values:[], colors?:[]|string, yMax?, fmt?} */
  sim.barChart = function (canvas, opts) {
    const p = prepCanvas(canvas);
    if (!p) return;
    const { ctx, w, h } = p;
    const pad = { l: 44, r: 10, t: 14, b: 30 };
    const vals = opts.values || [];
    const yMax = opts.yMax || Math.max(1, ...vals) * 1.1;
    const bw = (w - pad.l - pad.r) / Math.max(1, vals.length);
    const fmt = opts.fmt || ((v) => sim.fmt(v));
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillStyle = '#64748b';
    ctx.strokeStyle = '#1e293b';
    for (let i = 0; i <= 4; i++) {
      const y = h - pad.b - (i / 4) * (h - pad.t - pad.b);
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      ctx.fillText(fmt((yMax * i) / 4), 2, y + 4);
    }
    vals.forEach((v, i) => {
      const bh = (v / yMax) * (h - pad.t - pad.b);
      const col = Array.isArray(opts.colors) ? opts.colors[i % opts.colors.length] : opts.colors || sim.colors.palette[i % 10];
      ctx.fillStyle = col;
      ctx.fillRect(pad.l + i * bw + bw * 0.15, h - pad.b - bh, bw * 0.7, bh);
      ctx.fillStyle = '#94a3b8';
      const lab = String((opts.labels || [])[i] ?? '');
      ctx.fillText(lab, pad.l + i * bw + bw / 2 - ctx.measureText(lab).width / 2, h - 12);
    });
  };

  /* ------------------------------------------------------------------ */
  /* Router + layout                                                     */
  /* ------------------------------------------------------------------ */
  let cleanups = [];
  function runCleanups() {
    cleanups.forEach((fn) => {
      try {
        fn();
      } catch (e) {
        console.error(e);
      }
    });
    cleanups = [];
  }
  function makeCtx() {
    return {
      interval(fn, ms) {
        const h = setInterval(fn, ms);
        cleanups.push(() => clearInterval(h));
        return h;
      },
      timeout(fn, ms) {
        const h = setTimeout(fn, ms);
        cleanups.push(() => clearTimeout(h));
        return h;
      },
      raf(fn) {
        let alive = true;
        const loop = (t) => {
          if (!alive) return;
          fn(t);
          requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
        cleanups.push(() => (alive = false));
      },
      onCleanup(fn) {
        cleanups.push(fn);
      },
      /** true once the user navigated away — use inside async loops */
      get dead() {
        return this._dead;
      },
      _dead: false,
    };
  }

  let searchTerm = '';
  function renderSidebar() {
    const nav = document.getElementById('nav');
    if (!nav) return;
    const current = currentId();
    const mods = CA.modules();
    const term = searchTerm.toLowerCase();
    const done = loadProgress();
    nav.innerHTML = CA.sections
      .map((s) => {
        const ms = mods.filter(
          (m) =>
            m.section === s.id &&
            (!term ||
              m.title.toLowerCase().includes(term) ||
              m.summary.toLowerCase().includes(term) ||
              (m.tags || []).join(' ').toLowerCase().includes(term))
        );
        if (!ms.length) return '';
        return `<div class="nav-section"><div class="nav-section-title">${s.icon} ${s.title}</div>${ms
          .map(
            (m) =>
              `<a class="nav-link${m.id === current ? ' active' : ''}" href="#/${m.id}"><span class="nav-check">${
                done[m.id] ? '✓' : ''
              }</span>${esc(m.title)}</a>`
          )
          .join('')}</div>`;
      })
      .join('');
    const total = mods.length;
    const n = mods.filter((m) => done[m.id]).length;
    const bar = document.getElementById('progress-bar');
    const lab = document.getElementById('progress-label');
    if (bar) bar.style.width = total ? (n / total) * 100 + '%' : '0';
    if (lab) lab.textContent = `${n} / ${total} modules completed`;
  }

  function currentId() {
    const h = location.hash.replace(/^#\/?/, '');
    return h.split('?')[0] || '';
  }

  function renderHome(el) {
    const mods = CA.modules();
    el.innerHTML = `<div class="home">
      <div class="hero">
        <h1>Google Drive System Design — Staff Level</h1>
        <p class="hero-sub">Design a cloud file storage and sync system end-to-end, the way a staff engineer would: from <b>one user uploading a file to one server</b>
        to <b>a billion users and exabytes of data across regions</b>. Chunking and deduplication, content-addressed blob storage, replication vs erasure coding,
        resumable uploads, the desktop sync engine and change feeds, the folder tree and metadata at scale, sharing/ACLs, versions and garbage collection,
        previews and search — with <b>what the database and storage layout look like at every stage</b>, live simulators, interview-style deep dives,
        hard follow-ups, and a runnable mini-Drive server you can upload to, sync between two devices, and break.</p>
        <div class="hero-cta"><a class="btn btn-primary" href="#/${mods[0] ? mods[0].id : ''}">Start the path →</a>
        <a class="btn btn-ghost" href="#/scaling-journey">Jump to the 1 → 1B journey</a>
        <a class="btn btn-ghost" href="#/database-at-every-stage">Database at every stage</a>
        <a class="btn btn-ghost" href="#/live-system-lab">Open the live server lab</a></div>
        ${c.stats([
          { label: 'Modules', value: mods.length },
          { label: 'Live labs', value: mods.reduce((a, m) => a + (m.labs || 0), 0) || '40+' },
          { label: 'Sections', value: CA.sections.length },
          { label: 'Est. hours', value: Math.round(mods.reduce((a, m) => a + m.minutes, 0) / 60) },
        ])}
      </div>
      ${c.callout(
        'key',
        'How to use this platform',
        `<ol><li>Start with <b>Interview Framing</b> (requirements, estimates, APIs) — exactly how a staff interview opens.</li>
        <li>Walk the <b>Scaling Journey</b>: each stage shows what breaks at that scale and the fix, with numbers.</li>
        <li>Do the <b>Core Deep Dives</b> — each one is structured like an interview deep dive: the conversation, the hard follow-ups, the trade-offs, and a live lab.</li>
        <li>Run the <b>practical server</b> (<code>node server/index.js</code>) upload files in chunks, sync two devices, kill a storage node, run the scrubber and the garbage collector, and watch the metadata tables and blob store change live.</li>
        <li>Finish with the <b>Staff-Level Interview</b> section: full mock transcripts, 70+ hard questions, and a timed simulator.</li></ol>`
      )}
      ${CA.sections
        .map((s) => {
          const ms = mods.filter((m) => m.section === s.id);
          if (!ms.length) return '';
          return `<h2 class="home-section">${s.icon} ${s.title}</h2><div class="card-grid">${ms
            .map(
              (m) => `<a class="mod-card${CA.isDone(m.id) ? ' done' : ''}" href="#/${m.id}">
                <div class="mod-card-top"><span class="badge badge-${m.level.toLowerCase()}">${m.level}</span><span class="muted">${m.minutes} min</span></div>
                <div class="mod-card-title">${esc(m.title)}</div>
                <div class="mod-card-sum">${m.summary}</div>
                ${CA.isDone(m.id) ? '<div class="mod-card-done">✓ Completed</div>' : ''}</a>`
            )
            .join('')}</div>`;
        })
        .join('')}
    </div>`;
  }

  function buildToc(contentEl) {
    const toc = document.getElementById('toc');
    if (!toc) return;
    const hs = contentEl.querySelectorAll('.module-body h2');
    if (hs.length < 2) {
      toc.innerHTML = '';
      return;
    }
    toc.innerHTML =
      '<div class="toc-title">On this page</div>' +
      Array.from(hs)
        .map((h, i) => {
          if (!h.id) h.id = 'sec-' + i;
          return `<a href="javascript:void(0)" data-target="${h.id}">${esc(h.textContent)}</a>`;
        })
        .join('');
    toc.querySelectorAll('a').forEach((a) =>
      a.addEventListener('click', () => {
        const t = document.getElementById(a.dataset.target);
        if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
      })
    );
  }

  let activeCtx = null;
  function route() {
    if (activeCtx) activeCtx._dead = true;
    runCleanups();
    const el = document.getElementById('content');
    const main = document.getElementById('main');
    const id = currentId();
    const m = id && CA.getModule(id);
    document.body.classList.remove('nav-open');
    if (!m) {
      renderHome(el);
      document.getElementById('toc').innerHTML = '';
      document.title = 'Google Drive System Design Academy';
    } else {
      const mods = CA.modules();
      const idx = mods.indexOf(m);
      const prev = mods[idx - 1];
      const next = mods[idx + 1];
      const sec = CA.sections.find((s) => s.id === m.section);
      document.title = m.title + ' · Drive SD Academy';
      el.innerHTML = `<article class="module m-${m.id}">
        <header class="module-head">
          <div class="crumb">${sec.icon} ${sec.title}</div>
          <h1>${m.title}</h1>
          <div class="module-meta"><span class="badge badge-${m.level.toLowerCase()}">${m.level}</span>
            <span class="muted">⏱ ${m.minutes} min</span></div>
          ${m.summary ? `<p class="module-summary">${m.summary}</p>` : ''}
        </header>
        <div class="module-body"></div>
        <footer class="module-foot">
          <label class="done-toggle"><input type="checkbox" id="done-cb" ${CA.isDone(m.id) ? 'checked' : ''}/> Mark this module as completed</label>
          <div class="pager">
            ${prev ? `<a class="btn btn-ghost" href="#/${prev.id}">← ${esc(prev.title)}</a>` : '<span></span>'}
            ${next ? `<a class="btn btn-primary" href="#/${next.id}">${esc(next.title)} →</a>` : ''}
          </div>
        </footer></article>`;
      const body = el.querySelector('.module-body');
      const ctx = (activeCtx = makeCtx());
      try {
        m.render(body, ctx);
      } catch (e) {
        console.error(e);
        body.innerHTML += c.callout('danger', 'Module failed to render', `<pre>${esc(e.stack || e)}</pre>`);
      }
      CA.hydrate(body);
      buildToc(el);
      document.getElementById('done-cb').addEventListener('change', (e) => CA.setDone(m.id, e.target.checked));
    }
    main.scrollTop = 0;
    window.scrollTo(0, 0);
    renderSidebar();
    document.dispatchEvent(new CustomEvent('ca:rendered', { detail: { id: m ? m.id : '', el } }));
  }

  CA.start = function () {
    const search = document.getElementById('search');
    if (search)
      search.addEventListener('input', () => {
        searchTerm = search.value;
        renderSidebar();
      });
    const burger = document.getElementById('burger');
    if (burger) burger.addEventListener('click', () => document.body.classList.toggle('nav-open'));
    window.addEventListener('hashchange', route);
    route();
  };
})();
