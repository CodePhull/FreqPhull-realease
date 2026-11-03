// Round 84: "Remove the already downloaded error from sentry because this
// from every user is gonna be a whole lot". Sentry ELECTRON-D (server SSE
// error) and ELECTRON-E (the same message shown by the extension) were the
// duplicate-download guard doing its job. The three duplicate answers of
// /download are no longer reported, from the server's error hook or from
// /client-error. Real errors - including ones that merely mention
// "downloaded" - still are.
//
// Run:  node tools/test-expected-outcomes-r84.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
const s = src.indexOf('// ─── BEGIN ERROR REPORT CORE ───'), e = src.indexOf('// ─── END ERROR REPORT CORE ───');
const sb = { String, Buffer, JSON };
vm.createContext(sb);
vm.runInContext(src.slice(s, e) + '\nthis.f = isExpectedOutcome;', sb);
const f = sb.f;

// The exact messages /download sends (from server.js) and the one in Sentry.
const dupHistory = 'Already downloaded on 2026-10-05 — D:\\Last dl early 2024\\Fr Type beat\\~FREE~ Cherry Pie & Jolagreen23 Type Beat Le vent [107BPM Cm].wav';
check('"Already downloaded on …" (ELECTRON-D/E) is not reported', f(dupHistory));
check('"This track is already downloading." is not reported', f('This track is already downloading.'));
check('"That track just finished downloading." is not reported', f('That track just finished downloading.'));
check('every duplicate message the server sends is covered',
  ["'This track is already downloading.'", "'That track just finished downloading.'", "'Already downloaded on '"].every((m) => src.includes(m)));
// Real failures stay reported.
for (const m of ['YouTube is blocking this download (HTTP 403). yt-dlp may be out of date.', 'Download failed', 'ffmpeg conversion failed: Invalid data',
  'Downloaded file not found after yt-dlp finished', 'The file you already downloaded could not be decoded']) {
  if (f(m)) check('a real error stays reported: ' + m, false);
}
check('real errors (even ones that say "downloaded") stay reported', true);

check('the server error hook skips them', /if \(res\.locals\.sentryReported \|\| isCancelMessage\(message\) \|\| isExpectedOutcome\(message\)\) return;/.test(src));
const ce = src.slice(src.indexOf("app.post('/client-error'"), src.indexOf("app.post('/client-error'") + 2500);
check('/client-error skips them when shown by the app or extension, never crashes',
  /if \(\(b\.kind === 'notice' \|\| b\.kind === 'ext-notice'\) && isExpectedOutcome\(b\.message\)\) return res\.json\(\{ ok: true, skipped: true \}\);/.test(ce) &&
  ce.indexOf('isExpectedOutcome') < ce.indexOf('report('));

console.log(fails ? '\n' + fails + ' FAILED' : '\nall expected-outcome checks passed');
process.exit(fails ? 1 : 0);
