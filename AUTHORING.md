# Authoring guide for Google Drive System Design Academy modules

Google Drive System Design Academy is a **zero-dependency static site** (open `index.html` or serve the folder). Each topic is one file in
`modules/NN-<id>.js` that calls `CA.register({...})` exactly once. The core (`assets/core.js`) provides the router,
sidebar, progress tracking, components and simulation helpers. **Do not edit `assets/*` or `index.html`.**

## File skeleton

```js
(function () {
  const { c, sim } = CA; // c = HTML components, sim = simulation helpers
  CA.register({
    id: 'chunking-dedup-blobstore',       // MUST equal file name without the NN- prefix
    section: 'core',           // framing | journey | core | platform | global | lab | interview
    order: 60,                     // global sort order = file number * 10
    title: 'Chunking & Dedup',
    level: 'Advanced',             // Beginner | Intermediate | Advanced | Expert
    minutes: 25,
    labs: 2,                       // number of live labs in this module
    tags: ['chunking','dedup','cas'],
    summary: 'One-line hook shown on cards and under the title.',
    render(root, ctx) {
      root.innerHTML = `
        <h2>Section heading</h2>          <!-- every h2 becomes a right-hand TOC entry -->
        <p>Prose…</p>
        ${c.scenario({ ... })}
        ${c.lab('Title', 'What to try', `<div class="controls">…</div><canvas id="th-chart"></canvas><div id="th-log"></div>`)}
        ${c.quiz([...])}
        ${c.takeaways([...])}
      `;
      // Wire up the lab AFTER innerHTML. Query inside root only.
      const log = sim.logger(root.querySelector('#th-log'));
      ctx.interval(() => { /* tick */ }, 100);   // auto-cleared on navigation
    },
  });
})();
```

`render(root, ctx)` rules:
- Set `root.innerHTML` once (big template literal), then wire event listeners with `root.querySelector(...)`.
- Prefix every element id with a short module-specific prefix (e.g. `md-`) to avoid collisions.
- Use `ctx.interval / ctx.timeout / ctx.raf / ctx.onCleanup` for all timers so they stop when the user navigates away.
  In async loops check `if (ctx.dead) return;`.
- Tabs/copy buttons/quizzes created via components are auto-wired after `render` returns. If you inject component HTML
  later (dynamically) call `CA.hydrate(element)`.
- Module-specific CSS: put a `<style>` block at the top of your template and scope every selector under `.m-<id>`
  (the article element gets class `m-<id>`), e.g. `.m-chunking-dedup-blobstore .lane { … }`.
- Canvas: `<canvas id="x-chart"></canvas>` inside a `.lab` gets width 100% / height 220px by CSS. Override height inline if needed.
- Must work offline: **no external scripts, fonts, images or network calls**. No ES module syntax (`import/export`).
- Beware template literal escaping: when you show code that contains backticks or `${` inside `c.code(...)`, escape them (`\``, `\${`).

## Components (`CA.c.*`, all return HTML strings)

| Component | Signature |
|---|---|
| `c.callout(type, title, html)` | type: `info` `tip` `warn` `danger` `key` |
| `c.code(code, {lang, title})` | lang: `js` `python` `java` `go` `sql` `redis` `bash` `lua` `yaml` `conf` `json` `text` |
| `c.diagram(asciiText, caption?)` | monospace diagram (text is escaped for you) |
| `c.tabs([{label, html}])` | |
| `c.table(headers[], rows[][])` | cells are HTML |
| `c.steps([{title, html}])` | numbered vertical flow |
| `c.details(summary, html, open?)` | collapsible "deep dive" |
| `c.stats([{label, value, tone?, id?}])` | tone: `good` `bad` `warn` |
| `c.proscons(pros[], cons[])` | |
| `c.scenario({title, severity, context, symptoms[], rootCause, impact, solutions:[{name, how, code?:{code, lang, title}, pros[], cons[], when}], takeaway})` | **the Problem → Solution card. Use it for every failure scenario.** severity: `low` `medium` `high` `critical` |
| `c.lab(title, desc, bodyHtml)` | frame for an interactive simulator |
| `c.quiz([{q, options[], answer, explain}])` | answer = index |
| `c.takeaways([html])` | |
| `c.dialogue([{who:'i'|'c'|'bad'|'good'|'note', text}], title?)` | **interview conversation transcript** (interviewer / staff candidate / weak answer / why-it-lands / coach note) |
| `c.esc(str)` | HTML-escape |

## Simulation helpers (`CA.sim.*`)

`sleep(ms)`, `rng(seed)` → seeded `()=>[0,1)`, `zipf(n, s, rand)` → sampler of `[0,n)`, `fnv1a(str)`, `hash2(str, seed)`,
`crc16(str)` (Redis XMODEM), `keySlot(key)` (Redis Cluster slot with `{hashtag}` support),
`fmt(n)`, `fmtMs(ms)`, `fmtBytes(b)`, `pct(x)`, `logger(el)` → `{log(html, kind), clear()}` with kinds
`hit miss db warn err info ok dim`, `lineChart(canvas, {series:[{name,color,data}], yMax?, yLabel?, xLabel?, fmtY?})`,
`barChart(canvas, {labels, values, colors?, yMax?, fmt?})`, `prepCanvas(canvas)` → `{ctx,w,h}` or null,
`colors` (`hit miss db cache accent warn muted text palette[]`).

## Useful CSS classes

`grid-2 grid-3 row controls control-val btn btn-primary btn-ghost btn-danger btn-good btn-sm btn-xs pill pill-hit pill-miss pill-db
muted dim good bad warn mono small center node node.up node.down node.busy node.primary flash-hit flash-miss meter kbd`.

## Content standards

- **Practical over theoretical**: real numbers (latencies, QPS, memory), real commands (`psql / redis-cli`), real configs,
  production code in at least two languages where it matters (JS/Python/Java/Go), and real incidents/case studies.
- Every failure mode uses `c.scenario` (Problem → Symptoms → Root cause → Impact → multiple Solutions with trade-offs → Takeaway).
- Every module: ≥ 1 live lab that genuinely simulates the behaviour (not a static picture), a quiz (≥ 4 questions), key takeaways.
- Explain *what happens step by step* (timelines, sequence diagrams) and *at scale* (what changes at 10K → 1M QPS, 1 → 100 nodes).
- Deep dives are written like a real staff interview: use `c.dialogue` for the interviewer ↔ candidate conversation including hard follow-ups and pushback, contrast weak vs staff-level answers, then go deeper than the conversation in prose/labs.
- Validate: `node tools/validate.js <file-substring>` must print `OK — no errors`.

## Explainer (narrated tour)

Every module should also have `tours/NN-<id>.js` (add its script tag in `index.html` after the modules). See [TOURS.md](TOURS.md) and run `node tools/validate-tours.js NN-`.
