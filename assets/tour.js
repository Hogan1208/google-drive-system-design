/* Explainer player — a narrated, "video-like" guided tour for every page.
   A tour is a list of scenes. Each scene scrolls to and spotlights a part of the page, speaks a short narration
   (Web Speech API, or timed captions when muted), shows an animated visual in the player, and can drive the page's
   labs (click buttons, move sliders). Tours live in tours/NN-<module-id>.js and call CA.tour(id, {...}). */
(function () {
  const CA = window.CA;
  const TOURS = {};
  CA.tours = TOURS;
  CA.tour = function (id, def) { TOURS[id] = def; };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`(.+?)`/g, '<code>$1</code>');
  const plain = (s) => String(s || '').replace(/\*\*|`/g, '');
  const LS = 'gdriveacad.tour.';
  const pref = (k, d) => { try { const v = localStorage.getItem(LS + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
  const setPref = (k, v) => { try { localStorage.setItem(LS + k, JSON.stringify(v)); } catch (e) { /* ignore */ } };

  /* ---------------- text helpers ---------------- */
  function sentences(text) {
    const t = plain(text).replace(/\s+/g, ' ').trim();
    if (!t) return [];
    return t.split(/(?<=[.!?…])\s+(?=[A-Z0-9"“(‘'])/).filter(Boolean);
  }
  function speakable(s) {
    return s
      .replace(/→/g, ' to ').replace(/←/g, ' from ').replace(/↔/g, ' and ')
      .replace(/~\s?/g, 'about ').replace(/≈/g, 'about ').replace(/×/g, ' times ')
      .replace(/≥/g, ' at least ').replace(/≤/g, ' at most ').replace(/&/g, ' and ')
      .replace(/\be\.g\./gi, 'for example').replace(/\bi\.e\./gi, 'that is').replace(/\bvs\.?\s/gi, 'versus ')
      .replace(/(\d)\s?%/g, '$1 percent').replace(/\breq\/s\b/gi, 'requests per second').replace(/(\d)\/s\b/g, '$1 per second')
      .replace(/\bp99\b/gi, 'p 99').replace(/\bp50\b/gi, 'p 50').replace(/\bms\b/g, 'milliseconds')
      .replace(/[*_`#]/g, '');
  }
  const words = (s) => (s.match(/\S+/g) || []).length;
  const sentSecs = (s, rate) => (0.5 + words(s) / 2.6) / rate;
  function sceneSecs(sc, rate) { return sentences(sc.say).reduce((a, s) => a + sentSecs(s, rate), 0) + 0.8; }
  function fmt(sec) { sec = Math.max(0, Math.round(sec)); return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'); }

  /* ---------------- target resolution ---------------- */
  function bodyEl() { return document.querySelector('.module-body'); }
  function headSection(h) {
    const lvl = +h.tagName[1], els = [h];
    let n = h.nextElementSibling;
    while (n && !(/^H[1-6]$/.test(n.tagName) && +n.tagName[1] <= lvl)) { els.push(n); n = n.nextElementSibling; }
    return els;
  }
  /** Returns {els:[Element], label} or null. Exposed for validators. */
  function resolve(at, root) {
    root = root || bodyEl();
    const doc = root ? root.ownerDocument : document;
    if (!root) return null;
    let els = null;
    if (!at || at === 'top') {
      const hd = doc.querySelector('.module-head');
      els = hd ? [hd] : null;
    } else if (typeof at === 'string') {
      const e = root.querySelector(at); els = e ? [e] : null;
    } else if (at.h) {
      const want = at.h.toLowerCase();
      const hs = Array.from(root.querySelectorAll('h2, h3, h4')).filter((h) => h.textContent.toLowerCase().includes(want));
      const h = hs[at.n || 0];
      if (h) els = headSection(h);
    } else if (at.sel) {
      const e = root.querySelectorAll(at.sel)[at.n || 0]; els = e ? [e] : null;
    } else {
      const map = { lab: '.lab', scenario: '.scenario', quiz: '.quiz', takeaways: '.takeaways', dialogue: '.dialogue', table: '.table-wrap', diagram: '.diagram', callout: '.callout', steps: '.steps', code: '.code-block', tabs: '.tabs', stats: '.stats', details: 'details.deep' };
      for (const k of Object.keys(map)) {
        if (at[k] != null && at[k] !== false) { const e = root.querySelectorAll(map[k])[at[k] === true ? 0 : at[k]]; els = e ? [e] : null; break; }
      }
    }
    if (els && at && at.focus) {
      const f = [];
      els.forEach((e) => { if (e.matches && e.matches(at.focus)) f.push(e); e.querySelectorAll && e.querySelectorAll(at.focus).forEach((x) => f.push(x)); });
      if (f.length) els = [f[at.fn || 0]];
    }
    return els && els.length ? { els } : null;
  }
  CA.tourResolve = resolve;

  /* ---------------- visuals ---------------- */
  // Every child with data-k="i" (0..n-1) is revealed progressively as the narration advances.
  function visualHTML(v, sc) {
    if (!v) return `<div class="tv-title"><div class="tv-emoji">${esc(sc.emoji || '🎬')}</div><div>${md(sc.title)}</div></div>`;
    const k = (i) => `data-k="${i}"`;
    switch (v.kind) {
      case 'bullets':
        return `<ul class="tv-bullets">${v.items.map((x, i) => `<li ${k(i)}>${md(x)}</li>`).join('')}</ul>`;
      case 'flow':
        return `<div class="tv-flow${v.vertical ? ' tv-vert' : ''}">${v.steps.map((x, i) => `${i ? `<div class="tv-arrow" ${k(i)}>${v.vertical ? '↓' : '→'}</div>` : ''}<div class="tv-node" ${k(i)}>${md(x)}</div>`).join('')}</div>${v.note ? `<div class="tv-note">${md(v.note)}</div>` : ''}`;
      case 'numbers':
        return `<div class="tv-numbers">${v.items.map((x, i) => `<div class="tv-num" ${k(i)}><b>${md(x[0])}</b><span>${md(x[1])}</span></div>`).join('')}</div>${v.note ? `<div class="tv-note">${md(v.note)}</div>` : ''}`;
      case 'compare':
        return `<div class="tv-compare"><div class="tv-col tv-bad" ${k(0)}><h5>${md(v.left.title)}</h5><ul>${v.left.items.map((x) => `<li>${md(x)}</li>`).join('')}</ul></div><div class="tv-col tv-good" ${k(1)}><h5>${md(v.right.title)}</h5><ul>${v.right.items.map((x) => `<li>${md(x)}</li>`).join('')}</ul></div></div>`;
      case 'stack':
        return `<div class="tv-stack">${v.items.map((x, i) => `<div class="tv-layer" ${k(i)}>${md(x)}</div>`).join('')}</div>`;
      case 'quote':
        return `<div class="tv-quote" ${k(0)}>${v.emoji ? `<div class="tv-emoji">${esc(v.emoji)}</div>` : ''}${md(v.text)}</div>`;
      case 'html':
        return v.html;
      default:
        return `<div class="tv-title"><div>${md(sc.title)}</div></div>`;
    }
  }

  /* ---------------- player ---------------- */
  let P = null; // active player state
  let ui = null;

  function buildUI() {
    if (ui) return ui;
    const hl = document.createElement('div'); hl.id = 'tour-hl'; hl.innerHTML = '<div class="tour-hl-tag"></div>';
    const panel = document.createElement('aside'); panel.id = 'tour-panel';
    panel.innerHTML = `
      <div class="tp-head"><span class="tp-brand">🎬 Explainer</span><span class="tp-mod"></span>
        <button class="tp-x" title="Close (Esc)">✕</button></div>
      <div class="tp-screen"><div class="tp-step"></div><div class="tp-visual"></div></div>
      <div class="tp-title"></div>
      <div class="tp-cc"></div>
      <div class="tp-try" hidden><div class="tp-try-h">👉 Your turn</div><div class="tp-try-t"></div><button class="btn btn-sm tp-cont">Continue ▶</button></div>
      <div class="tp-bar"></div>
      <div class="tp-ctrl">
        <button class="tp-b tp-prev" title="Previous step (←)">⏮</button>
        <button class="tp-b tp-play" title="Play / pause (Space)">▶</button>
        <button class="tp-b tp-next" title="Next step (→)">⏭</button>
        <span class="tp-time">0:00 / 0:00</span>
        <span class="tp-sp"></span>
        <button class="tp-b tp-voice" title="Voice on/off">🔊</button>
        <select class="tp-rate" title="Speed"><option value="0.8">0.8×</option><option value="1">1×</option><option value="1.2">1.2×</option><option value="1.4">1.4×</option><option value="1.7">1.7×</option></select>
        <button class="tp-b tp-chap" title="All steps">☰</button>
      </div>
      <ol class="tp-chapters" hidden></ol>`;
    document.body.appendChild(hl); document.body.appendChild(panel);
    const launcher = document.createElement('button'); launcher.id = 'tour-launch'; launcher.hidden = true;
    document.body.appendChild(launcher);
    const q = (s) => panel.querySelector(s);
    ui = { hl, panel, launcher, q, tag: hl.querySelector('.tour-hl-tag') };
    q('.tp-x').addEventListener('click', close);
    q('.tp-play').addEventListener('click', () => (P && P.playing ? pause() : play()));
    q('.tp-prev').addEventListener('click', () => P && go(P.i - 1, true));
    q('.tp-next').addEventListener('click', () => P && go(P.i + 1, true));
    q('.tp-cont').addEventListener('click', () => { if (P) { P.waitUser = false; go(P.i + 1, true); } });
    q('.tp-voice').addEventListener('click', () => { if (!P) return; P.voice = !P.voice; setPref('voice', P.voice); paintCtrl(); if (P.playing) { stopSpeech(); speakFrom(P.si); } });
    q('.tp-rate').addEventListener('change', (e) => { if (!P) return; P.rate = +e.target.value; setPref('rate', P.rate); paintBar(); if (P.playing) { stopSpeech(); speakFrom(P.si); } });
    q('.tp-chap').addEventListener('click', () => { const c = q('.tp-chapters'); c.hidden = !c.hidden; });
    q('.tp-chapters').addEventListener('click', (e) => { const li = e.target.closest('li'); if (li) go(+li.dataset.i, true); });
    q('.tp-bar').addEventListener('click', (e) => { const s = e.target.closest('.tp-seg'); if (s) go(+s.dataset.i, true); });
    launcher.addEventListener('click', () => start(launcher.dataset.id));
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('hashchange', () => { if (P && P.id !== currentId()) close(); });
    return ui;
  }

  function currentId() { return location.hash.replace(/^#\/?/, '').split('?')[0]; }

  function onKey(e) {
    if (!P) return;
    const t = e.target, tg = t && t.tagName;
    if ((tg === 'INPUT' && t.type !== 'checkbox' && t.type !== 'range') || tg === 'TEXTAREA' || tg === 'SELECT') return;
    let used = true;
    if (e.key === ' ' || e.key === 'k') P.playing ? pause() : play();
    else if (e.key === 'ArrowRight') go(P.i + 1, true);
    else if (e.key === 'ArrowLeft') go(P.i - 1, true);
    else if (e.key === 'Escape') close();
    else used = false;
    if (used) { e.preventDefault(); e.stopPropagation(); }
  }

  function start(id, opts) {
    const def = TOURS[id];
    if (!def || currentId() !== id) return;
    buildUI();
    if (P) close();
    P = {
      id, def, scenes: def.scenes, i: -1, si: 0, sents: [], playing: false, gen: 0, voice: pref('voice', true) && 'speechSynthesis' in window,
      rate: pref('rate', 1), waitUser: false, els: null, timer: null, raf: 0, autoNext: opts && opts.autoNext,
    };
    document.body.classList.add('tour-on');
    ui.launcher.hidden = true;
    ui.q('.tp-mod').textContent = (CA.getModule(id) || {}).title || '';
    ui.q('.tp-rate').value = String(P.rate);
    ui.q('.tp-chapters').innerHTML = P.scenes.map((s, i) => `<li data-i="${i}"><span>${i + 1}</span>${md(s.title)}</li>`).join('');
    ui.q('.tp-chapters').hidden = true;
    const loop = () => { if (!P) return; place(); P.raf = requestAnimationFrame(loop); };
    P.raf = requestAnimationFrame(loop);
    go(0, false);
    // Browsers block speech until the user has interacted with the page (e.g. when opened via a ?tour link).
    const blocked = P.voice && navigator.userActivation && !navigator.userActivation.hasBeenActive;
    if (blocked) ui.q('.tp-cc').insertAdjacentHTML('afterbegin', '<div class="tp-hint">🔊 Press <b>▶</b> (or <b>Space</b>) to start the explainer with sound.</div>');
    else play();
  }

  function close() {
    if (!P) return;
    P.gen++; P.actTok = null; stopSpeech(); clearTimeout(P.timer); clearTimeout(P.finTimer); cancelAnimationFrame(P.raf);
    P = null;
    document.body.classList.remove('tour-on');
    if (ui) { ui.hl.style.display = 'none'; }
    refreshLauncher();
  }

  function go(i, user) {
    if (!P) return;
    if (i < 0) i = 0;
    if (i >= P.scenes.length) { finish(); return; }
    P.gen++; stopSpeech(); clearTimeout(P.timer);
    P.i = i; P.si = 0; P.waitUser = false; P.finished = false; clearTimeout(P.finTimer);
    const sc = P.scenes[i];
    P.sents = sentences(sc.say);
    const r = resolve(sc.at);
    P.els = r ? r.els : null;
    if (P.els) {
      const top = Math.min.apply(null, P.els.map((e) => e.getBoundingClientRect().top)) + window.scrollY;
      window.scrollTo({ top: Math.max(0, top - 90), behavior: 'smooth' });
    }
    // panel
    ui.q('.tp-step').textContent = `Step ${i + 1} of ${P.scenes.length}`;
    ui.q('.tp-title').innerHTML = md(sc.title);
    ui.q('.tp-visual').innerHTML = visualHTML(sc.visual, sc);
    ui.q('.tp-try').hidden = true;
    ui.q('.tp-try-t').innerHTML = sc.try ? md(sc.try) : '';
    ui.tag.textContent = `Step ${i + 1} · ${plain(sc.title)}`;
    ui.panel.querySelectorAll('.tp-chapters li').forEach((li, k) => li.classList.toggle('on', k === i));
    paintCC(); paintBar(); reveal();
    P.actTok = null; // stop the previous scene's actions
    runActions(sc.do, P.gen);
    if (P.playing) speakFrom(0);
  }

  function finish() {
    pause();
    const mods = CA.modules(), idx = mods.findIndex((m) => m.id === P.id), next = mods[idx + 1];
    ui.q('.tp-title').innerHTML = '✅ That was the whole page';
    ui.q('.tp-visual').innerHTML = `<div class="tv-title"><div class="tv-emoji">🎉</div><div>Now scroll the page yourself — every highlighted section is still there to read and play with.</div></div>`;
    ui.q('.tp-cc').innerHTML = next && TOURS[next.id] ? `<button class="btn btn-sm btn-primary tp-nextmod">Next page's explainer: ${esc(next.title)} →</button>` : '';
    ui.q('.tp-step').textContent = 'Finished';
    ui.hl.style.display = 'none'; P.els = null; P.finished = true;
    ui.tag.textContent = '';
    ui.panel.querySelectorAll('.tp-seg').forEach((x) => { x.className = 'tp-seg done'; });
    const b = ui.q('.tp-nextmod');
    if (b) {
      b.addEventListener('click', () => { location.hash = '#/' + next.id + '?tour'; });
      if (P.autoNext) {
        let n = 8; const tick = () => { if (!P || !P.finished) return; if (n <= 0) { location.hash = '#/' + next.id + '?tour'; return; } b.textContent = `Next explainer in ${n}s: ${next.title} →`; n--; P.finTimer = setTimeout(tick, 1000); };
        tick();
      }
    }
  }

  function play() {
    if (!P) return;
    if (P.finished) go(0, true);
    P.playing = true; paintCtrl();
    if (P.waitUser) { P.waitUser = false; go(P.i + 1, true); return; }
    if (P.si >= P.sents.length) { go(P.i + 1, true); return; }
    speakFrom(P.si);
  }
  function pause() {
    if (!P) return;
    clearTimeout(P.finTimer);
    P.playing = false; P.gen++; stopSpeech(); clearTimeout(P.timer); paintCtrl();
  }

  /* --- narration: one utterance per sentence, so pause/seek/caption-sync are exact --- */
  let voiceObj = null;
  function pickVoice() {
    if (!('speechSynthesis' in window)) return null;
    const vs = speechSynthesis.getVoices().filter((v) => /^en[-_]/i.test(v.lang));
    const pref = ['Samantha', 'Google US English', 'Microsoft Aria', 'Microsoft Jenny', 'Daniel', 'Karen', 'Moira', 'Alex', 'Google UK English Female'];
    for (const n of pref) { const v = vs.find((x) => x.name.indexOf(n) === 0); if (v) return v; }
    return vs.find((v) => v.localService) || vs[0] || null;
  }
  if ('speechSynthesis' in window) { voiceObj = pickVoice(); speechSynthesis.onvoiceschanged = () => { voiceObj = pickVoice(); }; }
  function stopSpeech() { if ('speechSynthesis' in window) { try { speechSynthesis.cancel(); } catch (e) { /* ignore */ } } }

  function speakFrom(k) {
    if (!P) return;
    const gen = ++P.gen, sc = P.scenes[P.i];
    P.si = k; paintCC(); reveal(); scrollProgress();
    if (k >= P.sents.length) {
      if (sc.try) { P.waitUser = true; ui.q('.tp-try').hidden = false; P.playing = false; paintCtrl(); return; }
      P.timer = setTimeout(() => { if (P && P.gen === gen && P.playing) go(P.i + 1, false); }, 900 / P.rate);
      return;
    }
    const s = P.sents[k], est = sentSecs(s, P.rate) * 1000;
    const next = () => { if (P && P.gen === gen && P.playing) speakFrom(k + 1); };
    if (P.voice && 'speechSynthesis' in window) {
      const u = new SpeechSynthesisUtterance(speakable(s));
      if (voiceObj) u.voice = voiceObj;
      u.rate = Math.min(2, P.rate * 1.02); u.pitch = 1;
      let done = false;
      const fin = () => { if (done) return; done = true; clearTimeout(P && P.timer); setTimeout(next, 120); };
      u.onend = fin;
      u.onerror = (e) => {
        if (done) return;
        if (e && (e.error === 'interrupted' || e.error === 'canceled')) { fin(); return; }
        // speech unavailable/blocked: keep the pacing, show captions only
        done = true; clearTimeout(P && P.timer);
        if (e && e.error === 'not-allowed' && P) { P.voice = false; paintCtrl(); }
        if (P) P.timer = setTimeout(next, est);
      };
      P.timer = setTimeout(fin, est * 2.2 + 2500); // watchdog for engines that never fire onend
      speechSynthesis.speak(u);
    } else {
      P.timer = setTimeout(next, est);
    }
  }
  // Re-associate running actions with the scene generation (actions use their own token; see runActions).
  function runActions(list, gen) {
    if (!list || !list.length) return;
    const token = (P.actTok = {});
    (async () => {
      for (const a of list) {
        if (!P || P.actTok !== token) return;
        try {
          if (a.wait) await new Promise((r) => setTimeout(r, a.wait));
          if (!P || P.actTok !== token) return;
          const el = a.click || a.set || a.check || a.select ? document.querySelector(a.click || a.set || a.check || a.select) : null;
          if (a.click && el) { flash(el); el.click(); }
          if (a.set && el) { flash(el); el.value = a.value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
          if (a.select && el) { flash(el); el.value = a.value; el.dispatchEvent(new Event('change', { bubbles: true })); }
          if (a.check && el) { flash(el); if (el.checked !== !!a.value) el.click(); }
          if (a.scroll) { const t = document.querySelector(a.scroll); if (t) window.scrollTo({ top: t.getBoundingClientRect().top + window.scrollY - 90, behavior: 'smooth' }); }
        } catch (e) { console.warn('tour action failed', a, e); }
      }
    })();
  }
  function flash(el) { el.classList.add('tour-flash'); setTimeout(() => el.classList.remove('tour-flash'), 900); }

  /* --- painting --- */
  function reveal() {
    if (!P) return;
    const items = ui.q('.tp-visual').querySelectorAll('[data-k]');
    if (!items.length) return;
    let max = 0; items.forEach((e) => { max = Math.max(max, +e.dataset.k); });
    const n = Math.max(1, P.sents.length), frac = P.playing ? Math.min(1, (P.si + 1) / n) : 1;
    const upto = P.playing ? Math.floor(frac * (max + 1) - 1e-9) : max;
    items.forEach((e) => e.classList.toggle('in', +e.dataset.k <= Math.max(0, upto)));
  }
  function paintCC() {
    const cc = ui.q('.tp-cc');
    cc.innerHTML = P.sents.map((s, k) => `<span class="${k === P.si ? 'cur' : k < P.si ? 'past' : ''}">${md(s)} </span>`).join('');
    const cur = cc.querySelector('.cur'); if (cur && cur.scrollIntoView) cc.scrollTop = Math.max(0, cur.offsetTop - cc.offsetTop - 30);
  }
  function paintCtrl() { ui.q('.tp-play').textContent = P && P.playing ? '⏸' : '▶'; ui.q('.tp-voice').textContent = P && P.voice ? '🔊' : '🔇'; }
  function paintBar() {
    const durs = P.scenes.map((s) => sceneSecs(s, P.rate)), tot = durs.reduce((a, b) => a + b, 0);
    let before = 0; for (let k = 0; k < P.i; k++) before += durs[k];
    ui.q('.tp-bar').innerHTML = P.scenes.map((s, k) => `<div class="tp-seg${k < P.i ? ' done' : k === P.i ? ' on' : ''}" data-i="${k}" style="flex:${durs[k].toFixed(1)}" title="${k + 1}. ${esc(plain(s.title))}"></div>`).join('');
    ui.q('.tp-time').textContent = `${fmt(before)} / ${fmt(tot)}`;
    paintCtrl();
  }
  function scrollProgress() {
    if (!P || !P.els || !P.playing) return;
    const r = union(); if (!r) return;
    const vh = window.innerHeight;
    if (r.h < vh * 0.8) return;
    const n = Math.max(1, P.sents.length - 1), f = Math.min(1, P.si / n);
    const top = r.y + window.scrollY - 90 + (r.h - vh * 0.6) * f;
    window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }
  function union() {
    if (!P || !P.els) return null;
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    P.els.forEach((e) => { const b = e.getBoundingClientRect(); if (!b.width && !b.height) return; x1 = Math.min(x1, b.left); y1 = Math.min(y1, b.top); x2 = Math.max(x2, b.right); y2 = Math.max(y2, b.bottom); });
    return x1 === Infinity ? null : { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }
  function place() {
    const r = union();
    if (!r) { ui.hl.style.display = 'none'; return; }
    const p = 10;
    Object.assign(ui.hl.style, { display: 'block', left: r.x - p + 'px', top: r.y - p + 'px', width: r.w + 2 * p + 'px', height: r.h + 2 * p + 'px' });
  }

  /* ---------------- entry points ---------------- */
  function totalMin(def) { return Math.max(1, Math.round(def.scenes.reduce((a, s) => a + sceneSecs(s, 1), 0) / 60)); }
  function refreshLauncher() {
    buildUI();
    const id = currentId(), def = TOURS[id];
    ui.launcher.hidden = !def || !!P;
    if (def) { ui.launcher.dataset.id = id; ui.launcher.innerHTML = `🎬 Explain this page <small>${def.scenes.length} steps · ~${totalMin(def)} min</small>`; }
  }
  document.addEventListener('ca:rendered', (e) => {
    const id = e.detail.id;
    if (P) close();
    refreshLauncher();
    if (!id) { decorateHome(e.detail.el); return; }
    const def = TOURS[id];
    const head = e.detail.el.querySelector('.module-head');
    if (def && head) {
      const b = document.createElement('div'); b.className = 'tour-cta';
      b.innerHTML = `<button class="btn btn-primary tour-cta-btn">▶ Watch the explainer</button><span>Prefer not to read? A narrated walkthrough highlights each part of this page as it explains it · ${def.scenes.length} steps · ~${totalMin(def)} min</span>`;
      head.appendChild(b);
      b.querySelector('button').addEventListener('click', () => start(id));
    }
    if (def && /[?&]tour\b/.test(location.hash)) setTimeout(() => start(id, { autoNext: true }), 400);
  });
  function decorateHome(el) {
    if (!el) return;
    el.querySelectorAll('a.mod-card').forEach((a) => {
      const id = (a.getAttribute('href') || '').replace('#/', ''), def = TOURS[id];
      if (!def || a.querySelector('.tour-chip')) return;
      const s = document.createElement('div'); s.className = 'tour-chip'; s.textContent = `🎬 ${totalMin(def)}-min explainer`;
      s.addEventListener('click', (ev) => { ev.preventDefault(); location.hash = '#/' + id + '?tour'; });
      a.appendChild(s);
    });
    const hero = el.querySelector('.hero-cta');
    const first = CA.modules().find((m) => TOURS[m.id]);
    if (hero && first && !hero.querySelector('.tour-all')) {
      const b = document.createElement('a'); b.className = 'btn btn-primary tour-all'; b.href = '#/' + first.id + '?tour'; b.textContent = '🎬 Watch the explainers instead';
      hero.prepend(b);
    }
  }
  CA.tourStart = start;
  CA.tourState = () => (P ? { id: P.id, i: P.i, si: P.si, playing: P.playing, n: P.scenes.length, found: !!P.els } : null);
})();
