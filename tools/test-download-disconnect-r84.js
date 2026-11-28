// Round 84, Sentry ELECTRON-H and ELECTRON-J (0.7.43, same second):
//   H: "Could not move file into output folder: ENOENT ... rename
//       '...\.fp-dl-...-05s4r5\gaOGvBs3BPI.wav' -> '...\Irko Jerk Type Beat Night.wav'"
//   J: "ERROR: unable to open for writing: [Errno 2] No such file or
//       directory: '...\.fp-dl-...-8f1wk0\09O5snXXPyo.webm.part'"
// The developer's own server log for that minute:
//   23:41:54  download 1 starts (gaOGvBs3BPI)
//   23:42:01  download 2 starts (09O5snXXPyo)  - the extension panel runs 2 at once
//   23:42:07.7  yt-dlp exit code 0 for download 1 (its file is complete)
//   23:42:08.6  "client disconnected, aborting" for BOTH, in the same ms
//               (the side panel closed) -> both staging folders deleted
//   23:42:10    download 2's killed yt-dlp: "unable to open for writing" -> reported (J)
//   23:42:12    download 1's promote: ENOENT, its finished file is gone -> reported (H)
// Fix: once yt-dlp has finished, a disconnect no longer aborts (the track is
// saved and lands in History); what yt-dlp says after our own kill is
// logged, not reported, and not retried.
//
// Run:  node tools/test-download-disconnect-r84.js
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
const s0 = src.indexOf('// ─── BEGIN DOWNLOAD DISCONNECT CORE ───'), e0 = src.indexOf('// ─── END DOWNLOAD DISCONNECT CORE ───');
if (s0 < 0 || e0 < 0) throw new Error('DOWNLOAD DISCONNECT CORE markers not found');
const sb = {};
vm.createContext(sb);
vm.runInContext(src.slice(s0, e0) + '\nthis.gone = onDownloadClientGone; this.exit = onYtdlpExit;', sb);

// ── 1. The decisions ──
check('client leaves while yt-dlp is still downloading -> abort', sb.gone(false, false) === 'abort');
check('client leaves after yt-dlp finished -> keep and save it (ELECTRON-H)', sb.gone(false, true) === 'keep');
check('client leaves after the download is over -> nothing', sb.gone(true, false) === 'nothing' && sb.gone(true, true) === 'nothing');
check('yt-dlp exits after OUR abort -> cancelled, whatever its code (ELECTRON-J)', sb.exit(true, null) === 'cancelled' && sb.exit(true, 1) === 'cancelled' && sb.exit(true, 0) === 'cancelled');
check('a normal exit still finishes or fails', sb.exit(false, 0) === 'finish' && sb.exit(false, 1) === 'failed' && sb.exit(false, null) === 'failed');

// ── 2. Replay the Sentry timeline through the route's state ──
function replay(gone, exit) {
  const st = { released: false, finishing: false, aborted: false, stagingDeleted: false, reported: [], saved: [] };
  const dl = (id) => ({ id, released: false, finishing: false, aborted: false });
  const d1 = dl('gaOGvBs3BPI'), d2 = dl('09O5snXXPyo');
  const onExit = (d, code) => {
    const o = exit(d.aborted, code);
    if (o === 'cancelled') return;
    if (o === 'finish') d.finishing = true;
    if (o === 'failed') { st.reported.push(d.id + ' yt-dlp failed'); d.released = true; return; }
  };
  const onGone = (d) => {
    const a = gone(d.released, d.finishing);
    if (a === 'abort') { d.aborted = true; d.released = true; d.stagingDeleted = true; }
  };
  const promote = (d) => {
    if (d.stagingDeleted) { st.reported.push(d.id + ' Could not move file into output folder: ENOENT'); return; }
    st.saved.push(d.id); d.released = true;
  };
  onExit(d1, 0);            // 23:42:07.7  download 1 finished
  onGone(d2); onGone(d1);   // 23:42:08.6  side panel closed: both streams gone
  onExit(d2, null);         // 23:42:10    killed yt-dlp of download 2 exits
  if (d1.finishing) promote(d1);   // 23:42:12 download 1 moves its file into place
  return st;
}
const now = replay(sb.gone, sb.exit);
check('replay: the finished track is saved', now.saved.join() === 'gaOGvBs3BPI', now.saved.join() || 'nothing saved');
check('replay: nothing is reported', now.reported.length === 0, now.reported.join(' | '));
// Sanity gate: the 0.7.43 rules (any disconnect aborts; every non-zero exit is reported)
const oldGone = (released) => released ? 'nothing' : 'abort';
const oldExit = (aborted, code) => code === 0 ? 'finish' : 'failed';
const before = replay(oldGone, oldExit);
check('gate: the old rules reproduce both Sentry reports and lose the finished track',
  before.saved.length === 0 && before.reported.some((r) => /ENOENT/.test(r)) && before.reported.some((r) => /09O5snXXPyo yt-dlp failed/.test(r)), before.reported.join(' | '));

// ── 3. Wiring in GET /download ──
const route = src.slice(src.indexOf("app.get('/download'"), src.indexOf("app.get('/download'") + 30000);
check('the disconnect handler asks the core and only aborts on "abort"',
  /req\.on\('close', \(\) => \{\s*const act = onDownloadClientGone\(_dlReleased, _dlFinishing\);\s*if \(act === 'nothing'\) return;\s*if \(act === 'keep'\) \{[\s\S]{0,200}return;\s*\}[\s\S]{0,120}_dlAborted = true;\s*try \{ if \(_dlChild\) _dlChild\.kill\(\); \} catch \{\}\s*try \{ cleanupStaging\(\); \} catch \{\}/.test(route));
check('yt-dlp\'s exit asks the core first: a cancelled run returns before any report or retry',
  /p\.on\('close', async code => \{\s*slog\('yt-dlp exit code: ' \+ code\);[\s\S]{0,200}const outcome = onYtdlpExit\(_dlAborted, code\);\s*if \(outcome === 'cancelled'\) \{[\s\S]{0,250}return res\.end\(\);\s*\}\s*if \(outcome === 'finish'\) _dlFinishing = true;[^\n]*\n[\s\S]{0,1600}?if \(outcome === 'failed' && !recovered\) \{/.test(route)
  // 0.7.46: the conversion fallback (test-download-convert-fallback-r85.js)
  // sits between the two; it too runs only for 'failed', never 'cancelled'.
  && /if \(outcome === 'failed' && !_dlFallbackTried && classifyYtdlpError/.test(route)
  && route.indexOf("const outcome = onYtdlpExit(_dlAborted, code);") < route.indexOf("report('ytdlp.' + (isSigBroken"));

console.log(fails ? '\n' + fails + ' FAILED' : '\nall download-disconnect checks passed');
process.exit(fails ? 1 : 0);
