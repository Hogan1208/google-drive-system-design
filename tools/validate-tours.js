// Usage: node tools/validate-tours.js [tour-file-substring ...]
// Renders every module that has a tour and checks each scene: target resolves, action selectors exist, narration sane.
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const root = path.join(__dirname, '..');
const filters = process.argv.slice(2);
const errors = [], warns = [];
const vc = new VirtualConsole();
vc.on('error', (...a) => errors.push(a.map(String).join(' ')));
vc.on('jsdomError', (e) => errors.push('jsdomError: ' + (e.stack || e.message)));
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/', virtualConsole: vc, pretendToBeVisual: true });
const w = dom.window;
w.HTMLCanvasElement.prototype.getContext = () => null;
w.scrollTo = () => {};
w.Element.prototype.scrollIntoView = () => {};
w.eval(fs.readFileSync(path.join(root, 'assets/core.js'), 'utf8'));
w.eval(fs.readFileSync(path.join(root, 'assets/tour.js'), 'utf8'));
for (const f of fs.readdirSync(path.join(root, 'modules')).filter((f) => f.endsWith('.js')).sort()) w.eval(fs.readFileSync(path.join(root, 'modules', f), 'utf8'));
let tfiles = fs.readdirSync(path.join(root, 'tours')).filter((f) => f.endsWith('.js')).sort();
if (filters.length) tfiles = tfiles.filter((f) => filters.some((x) => f.includes(x)));
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const fileOf = {};
for (const f of tfiles) {
  const before = Object.keys(w.CA.tours);
  try { w.eval(fs.readFileSync(path.join(root, 'tours', f), 'utf8') + '\n//# sourceURL=' + f); } catch (e) { errors.push(`[${f}] load error: ${e.message}`); continue; }
  const added = Object.keys(w.CA.tours).filter((k) => !before.includes(k));
  if (added.length !== 1) { errors.push(`[${f}] expected exactly one CA.tour call, got ${added.length}`); continue; }
  const id = added[0], expect = f.replace(/^\d+-/, '').replace(/\.js$/, '');
  if (id !== expect) errors.push(`[${f}] tour id "${id}" should be "${expect}"`);
  if (!w.CA.getModule(id)) errors.push(`[${f}] no module with id "${id}"`);
  if (!indexHtml.includes(`tours/${f}`)) warns.push(`[${f}] not referenced in index.html`);
  fileOf[id] = f;
}
w.CA.start();
const KINDS = ['bullets', 'flow', 'numbers', 'compare', 'stack', 'quote', 'html'];
const rep = [];
for (const [id, f] of Object.entries(fileOf)) {
  const def = w.CA.tours[id];
  w.location.hash = '#/' + id;
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  const body = w.document.querySelector('.module-body');
  const P = (s) => errors.push(`[${f}] ${s}`);
  if (!def.scenes || def.scenes.length < 6) P(`only ${def.scenes ? def.scenes.length : 0} scenes (want 8–20)`);
  let secs = 0; const seen = new Set();
  (def.scenes || []).forEach((sc, i) => {
    const tag = `scene ${i + 1} "${sc.title}"`;
    if (!sc.title) P(`scene ${i + 1} missing title`);
    if (!sc.say || sc.say.length < 40) P(`${tag}: narration too short`);
    const wc = (sc.say || '').split(/\s+/).length; secs += wc / 2.6 + 1;
    if (wc > 95) warns.push(`[${f}] ${tag}: ${wc} words (keep ≤ 90)`);
    if (/<[a-z]/i.test(sc.say || '')) P(`${tag}: HTML in narration (use **bold** only)`);
    const r = w.CA.tourResolve(sc.at, body);
    if (!r) P(`${tag}: target ${JSON.stringify(sc.at)} not found`);
    else { const key = r.els[0]; if (seen.has(key) && !(sc.at && sc.at.focus) && !(sc.do && sc.do.length)) warns.push(`[${f}] ${tag}: same target as an earlier scene`); seen.add(key); }
    if (sc.visual && !KINDS.includes(sc.visual.kind)) P(`${tag}: unknown visual kind ${sc.visual.kind}`);
    if (sc.visual && sc.visual.kind === 'compare' && !(sc.visual.left && sc.visual.right)) P(`${tag}: compare needs left/right`);
    if (sc.visual && ['bullets', 'stack', 'numbers'].includes(sc.visual.kind) && !(sc.visual.items && sc.visual.items.length)) P(`${tag}: visual needs items`);
    if (sc.visual && sc.visual.kind === 'flow' && !(sc.visual.steps && sc.visual.steps.length)) P(`${tag}: flow needs steps`);
    (sc.do || []).forEach((a) => {
      const sel = a.click || a.set || a.select || a.check || a.scroll;
      if (sel && !w.document.querySelector(sel)) P(`${tag}: action selector not found: ${sel}`);
      if (!sel && a.wait == null) P(`${tag}: unknown action ${JSON.stringify(a)}`);
    });
  });
  const h2 = body.querySelectorAll('h2').length, labs = body.querySelectorAll('.lab').length;
  const labsCovered = new Set((def.scenes || []).filter((s) => s.at && s.at.lab != null).map((s) => s.at.lab)).size;
  if (labsCovered < labs) warns.push(`[${f}] covers ${labsCovered}/${labs} labs`);
  rep.push(`${f.padEnd(38)} scenes=${String(def.scenes.length).padStart(2)} ~${(secs / 60).toFixed(1)} min  h2=${h2} labs=${labsCovered}/${labs}`);
}
w.location.hash = '#/';
w.dispatchEvent(new w.HashChangeEvent('hashchange'));
console.log(rep.join('\n'));
if (warns.length) console.log('\nWARNINGS:\n' + warns.join('\n'));
if (errors.length) { console.log('\nERRORS:\n' + errors.join('\n')); process.exitCode = 1; } else console.log('\nOK — tours valid');
setTimeout(() => process.exit(process.exitCode || 0), 300);
