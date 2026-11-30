# 📁 Google Drive System Design Academy — Staff Level

An interactive, offline platform for learning how to design a **cloud file storage & sync system (Google Drive)** at
staff-engineer depth, from **one user uploading a file to one server** to **a billion users and exabytes of data across regions**.

- **Every stage, end to end (S0 → S5):** what breaks, the fix, the numbers, the whiteboard diagram, and **what the database and storage layout look like at that stage**,
  from one Postgres table plus a local disk to sharded metadata + a content-addressed chunk store + erasure-coded tiers + Spanner.
- **Core deep dives with live simulators:** chunking (fixed vs content-defined) & dedup, content-addressed blob stores, resumable
  uploads, the desktop sync engine (change feeds, cursors, conflicts), folder-tree metadata at scale, sharing/ACLs (Zanzibar),
  versions/trash/garbage collection, search & previews, notifications, durability maths (replication vs erasure coding),
  multi-region, security & reliability.
- **Interview format throughout:** interviewer ↔ staff-candidate conversations with pushback, failure scenarios (problem → solution),
  70+ hard questions, mock transcripts and a timed mock-interview simulator.
- 🎬 **Narrated explainers for every page:** press **▶ Watch the explainer**. A video-like player talks you through the page, **spotlights the
  part it is explaining**, shows an animated visual and drives the labs for you.
- 🧪 **A runnable mini-Drive server** (`server/`): browser-side chunking + SHA-256, resumable uploads, dedup, simulated storage nodes with
  replication / erasure coding, scrubber, repair, GC, two-device sync, chaos, a live dashboard and a read-only SQL console.

## Start the platform

No build step, no npm install (Node ≥ 22).

```bash
cd google-drive-system-design

# Option 1: the practical server (course + Drive app + dashboard)
node server/index.js                 # → http://localhost:7272
                                     #   app:       http://localhost:7272/server/app.html
                                     #   dashboard: http://localhost:7272/server/dashboard.html
node server/index.js --reset         # fresh data

# Option 2: static only (labs use their in-browser fallbacks)
python3 -m http.server 8789          # → http://localhost:8789
```

See [`server/README.md`](server/README.md) for guided experiments, chaos and the load generator.

## Watching the explainers

| Action | How |
|---|---|
| Start | **▶ Watch the explainer** on a page, the floating **🎬** button, or add `?tour` to the URL |
| Whole course | Home page → **🎬 Watch the explainers instead** (plays page after page) |
| Controls | `Space` play/pause · `←`/`→` previous/next · `Esc` close · ☰ chapters · speed · 🔊 voice on/off |

## Curriculum

| Section | Modules |
|---|---|
| 🎯 Interview framing | Requirements & estimation · APIs & data model · High-level architecture · Whiteboard HLD (with database view per stage) |
| 📈 Scaling journey 1 → 1B | Scaling journey S0 → S5 · **Database at every stage** · Chunking, dedup & blob store · Upload/download pipeline |
| 🧱 Core deep dives | Sync engine · Metadata & folder-tree scaling |
| 🔐 Sharing, lifecycle, search & previews | Permissions & sharing · Versioning, trash & GC · Search & previews · Notifications & activity |
| 🌍 Reliability & global | Multi-region & durability · Reliability, security & observability · Real-world architectures |
| 🧪 Practical lab | Run the mini-Drive server and break it |
| 🧠 Staff-level interview | Mock transcripts · 70+ hard questions · Mock interview simulator |

## Layout
```
index.html · assets/ (runtime, theme, explainer player) · modules/NN-*.js · tours/NN-*.js · server/ (mini-Drive)
DESIGN.md (canonical stages, numbers, schemas) · tools/validate*.js · AUTHORING.md · TOURS.md
```
