// 0.7.47, Sentry ELECTRON-Q (0.7.45, Stems tab, 2 events):
//   "Uncaught TypeError: Cannot set properties of undefined (setting
//    'effectAllowed')" at dragStem, from HTMLButtonElement.onclick
// The stem's drag-out button ran dragStem() on click as well as on drag; a
// click event has no dataTransfer. Now: drag runs dragStem, a click shows
// the stem's file (showStemFile), and dragStem ignores anything that is not
// a drag. Also its tooltip said "Send to Separator" on a stem that already
// is one.
//
// Runs the real dragStem/showStemFile on stub events; the gate runs the
// copy from before the fix (passed as an argument) and expects the crash.
//
// Run:  node tools/test-stem-drag-click-r87.js [old app.js for the gate]
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
function fnSource(src, name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) return null;
  let i = src.indexOf('{', s), d = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '{') d++; else if (c === '}') { if (--d === 0) break; }
    else if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; }   // a comment may hold a quote
    else if (c === "'" || c === '"' || c === '`') { const q = c; i++; while (i < src.length && src[i] !== q) { if (src[i] === '\\') i++; i++; } }
  }
  return src.slice(s, i + 1);
}
function load(src) {
  const calls = { drag: [], shown: [] };
  const sb = {
    sepAudioMap: { 0: { path: 'D:\\Stems\\Beat — Stems\\vocals.wav' } },
    sepCurrent: { stems: [{ label: 'Vocals' }] },
    api: { startDrag: (p) => calls.drag.push(p), showInFolder: (p) => calls.shown.push(p) },
    renderStemDragGhost: () => 'data:,', API: 'http:\/\/127.0.0.1:47891', fetch: () => Promise.resolve(), encodeURIComponent,
  };
  vm.createContext(sb);
  vm.runInContext([fnSource(src, 'dragStem'), fnSource(src, 'showStemFile')].filter(Boolean).join('\n') +
    '\nthis.f = { dragStem, showStemFile: typeof showStemFile === "function" ? showStemFile : null };', sb);
  return { f: sb.f, calls };
}
const clickEv = () => ({ stopPropagation() {}, preventDefault() {} });                       // a click: no dataTransfer
const dragEv = () => { const dt = {}; return { dataTransfer: dt, stopPropagation() {}, preventDefault() {}, _dt: dt }; };

const { f, calls } = load(app);
let err = null;
try { f.dragStem(clickEv(), 0); } catch (e) { err = e; }
check('dragStem with a click event does not throw (ELECTRON-Q)', !err, err && err.message);
const d = dragEv();
f.dragStem(d, 0);
check('a real drag still hands the file to the OS drag', calls.drag.length === 1 && calls.drag[0] === 'D:\\Stems\\Beat — Stems\\vocals.wav' && d._dt.effectAllowed === 'copy');
f.showStemFile(0);
check('a click shows the stem\'s file in Explorer', calls.shown.length === 1 && calls.shown[0] === 'D:\\Stems\\Beat — Stems\\vocals.wav');
check('the button: drag -> dragStem, click -> showStemFile', /<button class="stem-drag-out" onclick="showStemFile\(\$\{i\}\)"\s+ondragstart="dragStem\(event, \$\{i\}\)" draggable="true"/.test(app));
check('its tooltip says what it does, in EN and FR (not "Send to Separator")',
  /title="\$\{escapeHtml\(t\('stemDragOutTip'\)\)\}"/.test(app) && (app.match(/stemDragOutTip:'/g) || []).length === 2);
// The fallback (no showInFolder) must strip the file name from a Windows path.
const sb2 = { sepAudioMap: { 0: { path: 'D:\\Stems\\x\\vocals.wav' } }, api: {}, API: '', encodeURIComponent, urls: [] };
sb2.fetch = (u) => { sb2.urls.push(u); return Promise.resolve(); };
vm.createContext(sb2);
vm.runInContext(fnSource(app, 'showStemFile') + '\nshowStemFile(0);', sb2);
check('...and without showInFolder it opens the stem\'s folder (Windows path)', decodeURIComponent(String(sb2.urls[0]).split('path=')[1] || '') === 'D:\\Stems\\x', sb2.urls[0]);

// Gate: the copy from before the fix crashes exactly like Sentry's report.
const oldPath = process.argv[2];
if (oldPath && fs.existsSync(oldPath)) {
  const old = load(fs.readFileSync(oldPath, 'utf8'));
  let e2 = null;
  try { old.f.dragStem(clickEv(), 0); } catch (e) { e2 = e; }
  check('gate: the old dragStem throws on a click, as in Sentry', !!e2 && /Cannot set propert(y|ies) of undefined \(setting 'effectAllowed'\)/.test(e2.message), e2 && e2.message);
}

console.log(fails ? '\n' + fails + ' FAILED' : '\nall stem drag-out checks passed');
process.exitCode = fails ? 1 : 0;
