# Explainers (narrated page tours)

Every page has a **▶ Watch the explainer** button. It plays a narrated, video-like walkthrough:
the player on the right speaks each step aloud (browser speech, with live captions), shows a small
animated visual, and **spotlights the exact part of the page being explained** with a
"Step N · title" tag. In labs the explainer clicks the buttons / moves the sliders itself so you
can watch, and sometimes pauses with a **Your turn** box.

Controls: `Space` play/pause · `←`/`→` previous/next step · `Esc` close · speed 0.8–1.7× ·
voice on/off (captions-only) · ☰ chapter list. Add `?tour` to a page URL
(`#/scaling-journey?tour`) to start the explainer automatically and continue to the next page
when it ends ("watch the whole course" mode — the home page has a button for it).

Engine: `assets/tour.js` + `assets/tour.css`. Scripts: `tours/NN-<module-id>.js`
(one per module, listed in `index.html` after the modules). Check them with
`node tools/validate-tours.js [filter]`.

## Writing a tour

```js
CA.tour('<module-id>', {
  scenes: [
    { at: 'top', title: 'What this page gives you', emoji: '🧭',
      say: 'Plain spoken sentences. Two to five of them. **bold** is fine.',
      visual: { kind: 'bullets', items: ['…', '…'] } },
    { at: { lab: 0 }, title: 'Try the slider', emoji: '🎛️',
      say: '…',
      do: [{ wait: 1500 }, { set: '#some-range', value: 80 }, { wait: 2000 }, { click: '#run' }],
      try: 'Drag the slider to 200 yourself and watch the queue. Then press Continue.' },
  ],
});
```

### `at` — what to spotlight (resolved inside `.module-body`)
| value | meaning |
|---|---|
| `'top'` | the module header |
| `{h: 'text', n?}` | the (n-th) h2/h3/h4 whose text *contains* `text` (case-insensitive) — spotlights that heading **and everything under it** until the next heading of the same level |
| `{lab: n}` `{scenario: n}` `{dialogue: n}` `{table: n}` `{diagram: n}` `{callout: n}` `{steps: n}` `{code: n}` `{tabs: n}` `{stats: n}` `{details: n}` | the n-th component of that kind (0-based) |
| `{quiz: true}` `{takeaways: true}` | the quiz / takeaways block |
| `{sel: 'css', n?}` | any element inside the module body |
| add `focus: 'css'` (+ `fn`) | narrow the spotlight to a child of the target (e.g. the SVG inside a lab) |

### `visual` — the player's "screen" (items appear one by one as the narration runs)
`bullets {items}` · `flow {steps, vertical?, note?}` · `numbers {items: [[value, label]], note?}` ·
`compare {left: {title, items}, right: {title, items}}` (left = red/bad, right = green/good) ·
`stack {items}` (layers top→bottom) · `quote {text, emoji?}` · `html {html}`. Omit it to show a big emoji + title.
Items support `**bold**` and `` `code` ``. Keep items short (≤ 6 words where possible, ≤ 6 items).

### `do` — actions run while the narration plays (document-wide selectors)
`{click}` · `{set, value}` (range/number/text input, fires input+change) · `{select, value}` ·
`{check, value}` · `{scroll}` · `{wait: ms}`. Start with a `wait` so the viewer first hears what is
about to happen. Clicked elements flash orange.

### `try` — optional "Your turn" pause after the narration (user presses Continue). Use 1–2 per lab-heavy page.

## Style rules (the whole point is *less reading*)
- **Talk like a friendly teacher explaining at a whiteboard.** Simple words, short sentences, 2–5 per
  scene, ≤ 90 words. No HTML, no markdown tables, no long numbers lists — numbers go in the visual.
- Explain **why** and **what you should notice on the page** ("look at the red row", "watch the queue
  bar grow"), not a re-reading of the text.
- Write for speech: "p 99" not "p99"? → write "p99" (the engine converts common symbols) but avoid
  heavy notation like `O(n log n)`, `≥`, `/`-joined lists. Say "per second", "milliseconds".
- Cover the page in order: intro → **every h2 section** → **every lab** (demo it with `do`) →
  dialogues/scenarios (summarise the lesson, not every line) → quiz → takeaways.
  Long sections can get 2 scenes (use `{h:…}` then `{diagram:n}` / `{table:n}` / `focus`).
- 10–22 scenes per page (~3–7 minutes). Titles are short chapter names (they show in the chapter list).
