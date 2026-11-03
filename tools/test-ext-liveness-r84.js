// Round 84 / extension 4.6.1: "Sometimes extention and backend lose
// connection" (screenshot: the app says Ready, the extension panel says
// "Freq.Phull engine not detected" with 8 downloads in its list).
//
// Measured:
//   - the server was never down: no restart in the real log since 0.7.43
//     started, no request refused by the local-API guard;
//   - with a copy of the developer's library (2,485 tracks, 15.5 MB) the real
//     server answered /health in 1 ms idle and at most 336 ms under repeated
//     history loads and saves;
//   - in Chromium (Electron, same network stack as Chrome), against a local
//     server: with 5 open SSE streams a health fetch answered in 2 ms; with 6
//     it timed out after 2009 ms. Chrome allows 6 connections per server, and
//     every running download and analysis in the panel holds one.
// So one health check stuck behind the panel's own streams flipped it to
// "offline" for at least 10 s while downloads were still flowing.
//
// Now any message from the app (download progress/status/done, an analysis
// result, a history refresh) counts as proof it is up; "offline" needs two
// failed checks in a row and nothing heard for 20 s; the check waits 4 s.
//
// Run:  node tools/test-ext-liveness-r84.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const panel = fs.readFileSync(path.join(ROOT, 'extension', 'panel.js'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}

const s = panel.indexOf('// ─── BEGIN BACKEND LIVENESS CORE ───');
const e = panel.indexOf('// ─── END BACKEND LIVENESS CORE ───');
if (s < 0 || e < 0) throw new Error('BACKEND LIVENESS CORE markers not found');
const sb = {};
vm.createContext(sb);
vm.runInContext(panel.slice(s, e) + '\nthis.v = backendVerdict;', sb);
const v = sb.v;

check('a good health check: online', v(true, 0, 99999) === 'online');
check('the measured case: check times out mid-download, progress 0.5 s ago -> still online', v(false, 1, 500) === 'online');
check('...even on repeated timeouts while streams keep talking', v(false, 5, 15000) === 'online');
check('one failed check with nothing heard: keep what is shown (no flip)', v(false, 1, 60000) === 'keep');
check('two failed checks and silence for 20 s: offline', v(false, 2, 25000) === 'offline');
// Gate: the old rule was "any failed check -> offline".
const oldRule = (ok) => (ok ? 'online' : 'offline');
check('gate: the old rule shows offline in the measured case', oldRule(false) === 'offline' && v(false, 1, 500) !== oldRule(false));

const bodyOf = (name) => panel.slice(panel.indexOf(name), panel.indexOf(name) + 260);
check('download progress, status and done count as contact',
  /es\.addEventListener\('progress',e=>\{\n\s*noteServerContact\(\);/.test(panel) &&
  /es\.addEventListener\('status',e=>\{\n\s*noteServerContact\(\);/.test(panel) &&
  /es\.addEventListener\('done',async e=>\{\n\s*noteServerContact\(\);/.test(panel));
check('an analysis result and history refreshes count as contact',
  /es\.addEventListener\('done',e=>\{\n\s*noteServerContact\(\);/.test(panel) &&
  (panel.match(/fetch\(API\+'\/history'\)\.then\(r=>r\.json\(\)\)\.then\(rows=>\{\n\s*noteServerContact\(\);/g) || []).length === 2);
check('the health check waits 4 s and re-checks sooner while unsure',
  bodyOf('function checkBackend(').length > 0 && /AbortSignal\.timeout\(4000\)/.test(panel) && /\? 10000 : 2500\)/.test(panel) && !/AbortSignal\.timeout\(2000\)/.test(panel));
check('extension version bumped (the app only syncs a newer extension)', manifest.version.split('.').map(Number).reduce((a, n) => a * 1000 + n, 0) >= 4006001, manifest.version);  // 4.6.1 or later (4.6.2: fixed id)

console.log(fails ? '\n' + fails + ' FAILED' : '\nall extension liveness checks passed');
process.exit(fails ? 1 : 0);
