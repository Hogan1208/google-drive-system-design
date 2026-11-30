// Usage: node tools/validate.js [module-file-substring ...]
// Loads core + modules into jsdom, renders every module, reports errors.
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '..');
const filters = process.argv.slice(2);
let files = fs.readdirSync(path.join(root, 'modules')).filter((f) => f.endsWith('.js')).sort();
if (filters.length) files = files.filter((f) => filters.some((x) => f.includes(x)));

const errors = [];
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
const fileToId = {};
for (const f of files) {
  const before = w.CA.modules().map((m) => m.id);
  try {
    w.eval(fs.readFileSync(path.join(root, 'modules', f), 'utf8') + '\n//# sourceURL=' + f);
  } catch (e) {
    errors.push(`[${f}] load error: ${e.stack || e}`);
    continue;
  }
  const added = w.CA.modules().map((m) => m.id).filter((id) => !before.includes(id));
  if (added.length !== 1) errors.push(`[${f}] expected exactly 1 CA.register call, got ${added.length}`);
  else {
    fileToId[f] = added[0];
    const expected = f.replace(/^\d+-/, '').replace(/\.js$/, '');
    if (added[0] !== expected) errors.push(`[${f}] id "${added[0]}" should be "${expected}"`);
  }
}
w.CA.start();
const report = [];
for (const [f, id] of Object.entries(fileToId)) {
  const n = errors.length;
  w.location.hash = '#/' + id;
  w.dispatchEvent(new w.HashChangeEvent('hashchange'));
  const body = w.document.querySelector('.module-body');
  const text = body ? body.textContent.length : 0;
  const failed = w.document.querySelector('.module-body .callout-danger .callout-title');
  if (failed && /failed to render/.test(failed.textContent)) errors.push(`[${f}] render threw: ` + w.document.querySelector('.module-body .callout-danger pre').textContent);
  const h2 = body ? body.querySelectorAll('h2').length : 0;
  const labs = body ? body.querySelectorAll('.lab').length : 0;
  const scen = body ? body.querySelectorAll('.scenario').length : 0;
  const quiz = body ? body.querySelectorAll('.quiz-q').length : 0;
  report.push(`${f.padEnd(36)} chars=${String(text).padStart(6)} h2=${h2} labs=${labs} scenarios=${scen} quiz=${quiz} newErrors=${errors.length - n}`);
  if (text < 3000) errors.push(`[${f}] suspiciously little content (${text} chars)`);
}
// navigate home to trigger cleanups
w.location.hash = '#/';
w.dispatchEvent(new w.HashChangeEvent('hashchange'));
console.log(report.join('\n'));
if (errors.length) {
  console.log('\nERRORS:\n' + errors.join('\n'));
  process.exitCode = 1;
} else console.log('\nOK — no errors');
setTimeout(() => process.exit(process.exitCode || 0), 300);
