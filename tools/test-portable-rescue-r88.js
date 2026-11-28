// 0.7.48, Sentry ELECTRON-S, ELECTRON-T and ELECTRON-R (0.7.45 portable,
// two new users on their first run):
//   S: "yt-dlp.exe is missing or blocked"
//   T: "Could not extract setup script: ENOENT ... app.asar.unpacked\installer\setup-engines.ps1"
//   R: "setup-engines exit 1" - once the user's Cancel, once a disk with 0.2 GB free
// S/T, from the breadcrumbs: yt-dlp.exe ran from Temp\<hash>\resources at
// 23:33; by 23:47 yt-dlp.exe, extension\ and the setup script were gone,
// app.asar (held open by the running app) was not. A portable build now
// keeps hard links to those files in userData\portable-files\<build>, and
// bin() / getResourcePath() fall back to them.
//
// Runs the real PORTABLE RESCUE CORE on a real folder in Temp: link, then
// delete the Temp copies the way the portable launcher does, then read the
// rescued files. Gate: without the rescue the files are gone.
//
// Run:  node tools/test-portable-rescue-r88.js
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
const core = (a, b) => { const s = server.indexOf(a), e = server.indexOf(b); if (s < 0 || e < 0) throw new Error(a + ' not found'); return server.slice(s, e); };
const sb = { path, fs, Math, String };
vm.createContext(sb);
vm.runInContext(core('// ─── BEGIN PORTABLE RESCUE CORE ───', '// ─── END PORTABLE RESCUE CORE ───') + '\n' +
  core('// ─── BEGIN SETUP REPORT FILTER CORE ───', '// ─── END SETUP REPORT FILTER CORE ───') +
  '\nthis.f = { isPortableRes, portableRescueDir, rescuePortableFiles, setupSkipReport, PORTABLE_RESCUE_FILES, PORTABLE_COPY_MAX };', sb);
const F = sb.f;

// ── 1. Is this the portable build? ──
const TMP = 'C:\\Users\\x\\AppData\\Local\\Temp';
check('Temp\\<hash>\\resources is the portable build', F.isPortableRes(TMP + '\\3LbBZp3WKDv4D9426NvxiJQb50x\\resources', TMP) && F.isPortableRes(TMP.toUpperCase() + '\\abc\\resources', TMP));
check('an installed build is not', !F.isPortableRes('C:\\Program Files\\Freq.Phull\\Freq.Phull\\resources', TMP) && !F.isPortableRes(TMP + 'X\\abc\\resources', TMP) && !F.isPortableRes('', TMP));
check('the rescue folder is per build, under userData', F.portableRescueDir(TMP + '\\3LbBZp3WKDv4D9426NvxiJQb50x\\resources', 'C:\\Users\\x\\AppData\\Roaming\\freqphull')
  === path.join('C:\\Users\\x\\AppData\\Roaming\\freqphull', 'portable-files', '3LbBZp3WKDv4D9426NvxiJQb50x'));
check('it covers the tools, the setup script, the engine scripts and the model', ['bin/yt-dlp.exe', 'bin/ffmpeg.exe', 'bin/ffprobe.exe', 'installer/setup-engines.ps1', 'analyze.py', 'stems.py', 'key_model.pkl'].every((f) => F.PORTABLE_RESCUE_FILES.includes(f)));

// ── 2. The real thing, on disk ──
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-portable-'));
const res = path.join(work, '3LbBtest', 'resources'), data = path.join(work, 'userData');
const put = (rel, body) => { const p = path.join(res, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
try {
  for (const f of F.PORTABLE_RESCUE_FILES) put(f, 'content of ' + f);
  put('extension/manifest.json', '{"version":"4.6.3"}'); put('extension/icons/icon16.png', 'png');
  put('app.asar', 'archive');
  const dir = F.portableRescueDir(res, data);
  const s1 = F.rescuePortableFiles(res, dir);
  check('first start: every file gets a second name (hard links on one drive)', s1.linked === F.PORTABLE_RESCUE_FILES.length + 2 && s1.missing.length === 0 && s1.skipped.length === 0, JSON.stringify(s1));
  const s2 = F.rescuePortableFiles(res, dir);
  check('next start: nothing to do', s2.kept === F.PORTABLE_RESCUE_FILES.length + 2 && s2.linked === 0, JSON.stringify(s2));
  // The launcher empties Temp\<hash>\resources - all but app.asar.
  for (const d of ['bin', 'installer', 'extension']) fs.rmSync(path.join(res, d), { recursive: true, force: true });
  for (const f of F.PORTABLE_RESCUE_FILES.filter((x) => !x.includes('/'))) fs.rmSync(path.join(res, f), { force: true });
  check('gate: after the wipe the Temp copies are gone (ELECTRON-S/T)', !fs.existsSync(path.join(res, 'bin', 'yt-dlp.exe')) && !fs.existsSync(path.join(res, 'installer', 'setup-engines.ps1')) && fs.existsSync(path.join(res, 'app.asar')));
  const read = (rel) => { try { return fs.readFileSync(path.join(dir, rel), 'utf8'); } catch { return null; } };
  check('...but yt-dlp.exe, ffmpeg and ffprobe survive in the rescue folder', read('bin/yt-dlp.exe') === 'content of bin/yt-dlp.exe' && read('bin/ffmpeg.exe') === 'content of bin/ffmpeg.exe' && read('bin/ffprobe.exe') === 'content of bin/ffprobe.exe');
  check('...and the setup script, the engine scripts and the extension', read('installer/setup-engines.ps1') === 'content of installer/setup-engines.ps1' && read('analyze.py') === 'content of analyze.py' && read('extension/icons/icon16.png') === 'png');
  const s3 = F.rescuePortableFiles(res, dir);
  check('a start after the wipe keeps the rescued files (does not delete them)', s3.missing.length === F.PORTABLE_RESCUE_FILES.length && read('bin/yt-dlp.exe') === 'content of bin/yt-dlp.exe');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

// ── 3. No hard link possible (another drive): small files copied, ffmpeg-sized ones not ──
const mem = {};
const stub = {
  statSync: (p) => { if (p.startsWith('R')) return { size: /ffmpeg|ffprobe/.test(p) ? F.PORTABLE_COPY_MAX + 1 : 10 }; if (mem[p]) return { size: 10 }; throw new Error('ENOENT'); },
  unlinkSync() {}, mkdirSync() {}, readdirSync: () => { throw new Error('ENOENT'); },
  linkSync: () => { const e = new Error('EXDEV: cross-device link not permitted'); e.code = 'EXDEV'; throw e; },
  copyFileSync: (s, d) => { mem[d] = 1; },
};
const s4 = F.rescuePortableFiles('R', 'D', stub);
check('another drive: small files are copied, ffmpeg/ffprobe skipped (169 MB each)', s4.copied === F.PORTABLE_RESCUE_FILES.length - 2 && s4.skipped.join(',').replace(/\\/g, '/') === 'bin/ffmpeg.exe,bin/ffprobe.exe', JSON.stringify(s4));

// ── 4. Wiring ──
check('the portable build starts the rescue on start, and logs it', /const PORTABLE = isPortableRes\(RES, os\.tmpdir\(\)\);/.test(server) && /const s = rescuePortableFiles\(RES, PORTABLE_RESCUE_DIR\);\s*slog\('portable: kept a second copy/.test(server));
check('bin() looks in the rescue folder', /\.\.\.\(PORTABLE_RESCUE_DIR \? \[path\.join\(PORTABLE_RESCUE_DIR, 'bin', name \+ exe\)\] : \[\]\),/.test(server));
const grp = server.slice(server.indexOf('function getResourcePath('), server.indexOf('function getResourcePath(') + 1400);
check('getResourcePath(): real files first, the rescue folder, the app.asar path last (ELECTRON-T)',
  /\.\.\.\(inAsar \? \[\] : \[path\.join\(__dirname, rel\)\]\),\s*path\.join\(RES, rel\),\s*path\.join\(asarUnpacked, rel\),\s*\.\.\.\(PORTABLE_RESCUE_DIR \? \[path\.join\(PORTABLE_RESCUE_DIR, rel\)\] : \[\]\),\s*\.\.\.\(inAsar \? \[path\.join\(__dirname, rel\)\] : \[\]\),/.test(grp));

// ── 5. ELECTRON-R: setup failures that are not faults ──
check('a setup the user cancelled is not reported', F.setupSkipReport(true, '... Testing network...') === 'cancelled by the user');
check('a disk with too little space is not reported (the user is told)', F.setupSkipReport(false, '18:51:04  FATAL: Not enough free disk space (need 1.5 GB, have 0.2 GB on C:)') === 'not enough free disk space');
check('any other failure still is', F.setupSkipReport(false, 'FATAL: pip install failed') === null && F.setupSkipReport(false, null) === null);
check('wired: /setup-cancel marks it, a new setup clears it, the report asks first',
  /if \(setupProc\) setupCancelledByUser = true;/.test(server) && /setupCancelledByUser = false;\s*setupProc = spawn\('powershell\.exe'/.test(server)
  && /const skipReason = setupSkipReport\(setupCancelledByUser, setupLogTail\);\s*if \(skipReason\) slog[^\n]*\n\s*else report\('setup\.failed'/.test(server));

console.log(fails ? '\n' + fails + ' FAILED' : '\nall portable-rescue checks passed');
process.exitCode = fails ? 1 : 0;
