// 0.7.49, "fix every gap" pass on SELF REPAIR (server.js):
//   - a dead connection left a repair "running" forever (no time limits);
//   - an offline PC or a GitHub rate limit was reported to Sentry as a bug,
//     twice (server report + the red notice), and the notice said only
//     "check your connection" whatever the cause;
//   - ffmpeg's ~200 MB download started on a full drive and failed late;
//   - a yt-dlp repair during the startup/daily check returned at once with
//     nothing downloaded (a false "failed").
//
// Runs the REAL repairFfmpeg (extracted with vm) end to end against a local
// HTTP server standing in for GitHub: a real zip made with Windows'
// tar.exe, the real SHA-256 check, the real unpack, the tools copied into
// a temp tools folder. Then a download that stalls, a 403, and a full
// drive. Error kinds are checked on real Node error objects.
// Gates: the stalled download hangs without the watchdog (shown with the
// watchdog's limit raised past the test's wait); a zip with a wrong
// checksum is refused.
//
// Run:  node tools/test-self-repair-net-r89.js
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name);
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
const cut = (src, a, b) => { const s = src.indexOf(a), e = src.indexOf(b, s + 1); if (s < 0 || e < 0) throw new Error(a + ' not found'); return src.slice(s, e); };
const CORE = cut(server, '// ─── BEGIN SELF REPAIR CORE ───', '// ─── END SELF REPAIR CORE ───');
const kindOf = (() => { const s = {}; vm.createContext(s); vm.runInContext(CORE + '\nthis.k = selfRepairFailureKind;', s); return s.k; })();

(async () => {
  // ── 1. What kind of failure: real Node errors ──
  const refused = await fetch('http://127.0.0.1:1/', { signal: AbortSignal.timeout(5000) }).then(() => null, (e) => e);
  const silent = http.createServer(() => {}).listen(0);
  await new Promise((r) => silent.once('listening', r));
  const timedOut = await fetch('http://127.0.0.1:' + silent.address().port + '/', { signal: AbortSignal.timeout(200) }).then(() => null, (e) => e);
  silent.close();
  const noSpace = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  check('no connection (real fetch error) -> offline, not reported', refused && kindOf(refused) === 'offline', refused && refused.message);
  check('a connection that never answers (real TimeoutError) -> offline', timedOut && kindOf(timedOut) === 'offline', timedOut && timedOut.name);
  check('a download that stops sending -> offline', kindOf(new Error('download stalled (no data for 60 s)')) === 'offline');
  check('GitHub refusing (403 rate limit, 429, 502) -> busy', ['HTTP 403 from api.github.com', 'HTTP 429 from x', 'HTTP 502 from x'].every((m) => kindOf(new Error(m)) === 'busy'));
  check('the yt-dlp updater\'s results: "error: fetch failed" -> offline, "check-failed" -> busy',
    kindOf(new Error('error: fetch failed')) === 'offline' && kindOf(new Error('check-failed')) === 'busy');
  check('drive full (ENOSPC, or the space check) -> disk', kindOf(noSpace) === 'disk' && kindOf(new Error('not enough free space for the ffmpeg download (0.3 GB free on C:\\, about 1 GB needed)')) === 'disk');
  check('gate: real bugs stay reported (checksum mismatch, tar timing out, a missing file) -> other',
    ['checksum mismatch - download discarded', 'Timed out after 180000ms and was killed: tar.exe', 'ffmpeg.exe / ffprobe.exe not in the download', 'asset-missing'].every((m) => kindOf(new Error(m)) === 'other'));

  // ── 2. The real repairFfmpeg against a local stand-in for GitHub ──
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (process.platform !== 'win32' || !fs.existsSync(tar)) {
    console.log('  skip repairFfmpeg runs: needs Windows tar.exe');
  } else {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-ffrep-'));
    const srv = http.createServer((q, r) => handler(q, r));
    let handler = () => {};
    try {
      // A real zip shaped like BtbN's: ffmpeg-.../bin/ffmpeg.exe + ffprobe.exe
      const src = path.join(work, 'src', 'ffmpeg-master-latest-win64-gpl', 'bin');
      fs.mkdirSync(src, { recursive: true });
      // random content: it does not compress, so the zip arrives in many chunks
      fs.writeFileSync(path.join(src, 'ffmpeg.exe'), 'FFMPEG-' + crypto.randomBytes(1500000).toString('hex'));
      fs.writeFileSync(path.join(src, 'ffprobe.exe'), 'FFPROBE-' + crypto.randomBytes(1500000).toString('hex'));
      const zipFile = path.join(work, 'ffmpeg-master-latest-win64-gpl.zip');
      const mk = spawnSync(tar, ['-a', '-cf', zipFile, '-C', path.join(work, 'src'), 'ffmpeg-master-latest-win64-gpl'], { windowsHide: true });
      const ZIP = fs.readFileSync(zipFile);
      const SHA = crypto.createHash('sha256').update(ZIP).digest('hex');
      check('a test zip made with tar.exe (' + Math.round(ZIP.length / 1048576) + ' MB)', mk.status === 0 && ZIP.length > 3000000);
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const base = 'http://127.0.0.1:' + srv.address().port;

      // Load repairFfmpeg with fetch sent to the local server.
      const load = (opt) => {
        const bin = fs.mkdtempSync(path.join(work, 'bin-'));
        const tmp = fs.mkdtempSync(path.join(work, 'tmp-'));
        let src2 = cut(server, 'async function repairFetch(', '\nconst _selfRepairPct') + '\n' + cut(server, 'async function repairFfmpeg(', '\nasync function runSelfRepair(');
        if (opt.stallMs) {
          const parts = src2.split("no data for 60 s)')), 60000)");
          if (parts.length !== 2) throw new Error('the stall watchdog line was not found');   // never test a silent no-op
          src2 = parts.join("no data for 60 s)')), " + opt.stallMs + ')');
        }
        const s = {
          fs, path, Buffer, require, URL, AbortController, AbortSignal, Promise, Error, Number, Math, Object, String,
          setTimeout, clearTimeout, process: { platform: 'win32', env: process.env },
          os: { tmpdir: () => tmp }, DATA: bin, USER_BIN: bin,
          USER_TOOL: (n) => path.join(bin, n + '.exe'),
          freeGbOf: () => (opt.freeGb == null ? 100 : opt.freeGb),
          fetch: (url, o) => fetch(String(url).replace(/^https:\/\/api\.github\.com\/[^?]*/, base + '/api'), o),
          run: (cmd, args, ms) => new Promise((res, rej) => { const p = spawnSync(cmd, args, { windowsHide: true, timeout: ms }); p.status === 0 ? res('') : rej(new Error('Exit ' + p.status)); }),
        };
        vm.createContext(s);
        vm.runInContext(CORE + '\n' + cut(server, 'function checksumFor(', '\n}\n') + '\n}\n' + src2 + '\nthis.go = repairFfmpeg;', s);
        return { go: s.go, bin, tmp };
      };
      const serve = (zipMode, sumsSha) => {
        handler = (q, r) => {
          if (q.url === '/api') { r.writeHead(200, { 'content-type': 'application/json' }); return r.end(JSON.stringify({ assets: [{ name: 'ffmpeg-master-latest-win64-gpl.zip', size: ZIP.length, browser_download_url: base + '/zip' }, { name: 'checksums.sha256', browser_download_url: base + '/sums' }] })); }
          if (q.url === '/sums') { r.writeHead(200); return r.end((sumsSha || SHA) + '  ffmpeg-master-latest-win64-gpl.zip\n'); }
          if (q.url === '/zip') {
            r.writeHead(200, { 'content-length': ZIP.length });
            if (zipMode === 'stall') { r.write(ZIP.subarray(0, 500)); return; }   // then nothing, connection open
            return r.end(ZIP);
          }
          r.writeHead(404); r.end();
        };
      };

      // a) the whole repair, end to end
      serve('ok');
      const a = load({});
      const pcts = [];
      const errA = await a.go((p) => pcts.push(p)).then(() => null, (e) => e);
      check('end to end: downloaded, checksum checked, unpacked with tar.exe, both tools put in the tools folder',
        !errA && fs.readFileSync(path.join(a.bin, 'ffmpeg.exe'), 'utf8').startsWith('FFMPEG-') && fs.readFileSync(path.join(a.bin, 'ffprobe.exe'), 'utf8').startsWith('FFPROBE-'), errA && errA.message);
      check('...with progress up to 100 %, and the temp files cleaned up', pcts.length >= 2 && pcts[pcts.length - 1] === 100 && fs.readdirSync(a.tmp).length === 0, pcts.join(',') + ' / ' + fs.readdirSync(a.tmp).join(','));

      // b) gate: a wrong checksum is refused, nothing installed
      serve('ok', 'f'.repeat(64));
      const b = load({});
      const errB = await b.go(() => {}).then(() => null, (e) => e);
      check('gate: a zip that does not match the published checksum is refused, nothing installed', errB && /checksum mismatch/.test(errB.message) && !fs.existsSync(path.join(b.bin, 'ffmpeg.exe')), errB && errB.message);

      // c) a download that stalls: given up, not "repairing" forever
      serve('stall');
      const c = load({ stallMs: 400 });
      const t0 = Date.now();
      const errC = await c.go(() => {}).then(() => null, (e) => e);
      const took = Date.now() - t0;
      check('a download that stops sending is given up (' + took + ' ms with a 400 ms limit), as "offline", temp files removed',
        took < 10000 && errC && /download stalled/.test(errC.message) && kindOf(errC) === 'offline' && fs.readdirSync(c.tmp).length === 0, errC && errC.message);
      const g = load({ stallMs: 600000 });
      const hung = await Promise.race([g.go(() => {}).then(() => 'ended', () => 'ended'), new Promise((r) => setTimeout(() => r('still waiting'), 1500))]);
      check('gate: without the watchdog firing, the same download is still waiting (it would hang the repair)', hung === 'still waiting', hung);

      // d) GitHub refuses
      handler = (q, r) => { r.writeHead(403, { 'content-type': 'application/json' }); r.end('{"message":"API rate limit exceeded"}'); };
      const d = load({});
      const errD = await d.go(() => {}).then(() => null, (e) => e);
      check('GitHub answering 403 (rate limit) -> "busy", not "the ffmpeg download was not found"', errD && kindOf(errD) === 'busy', errD && errD.message);

      // e) the drive is full: stopped before downloading anything
      let hits = 0;
      handler = (q, r) => { hits++; r.writeHead(500); r.end(); };
      const e = load({ freeGb: 0.3 });
      const errE = await e.go(() => {}).then(() => null, (x) => x);
      check('drive too full -> stopped before any download, as "disk", with the space in the message', errE && kindOf(errE) === 'disk' && hits === 0 && /0\.3 GB free/.test(errE.message), errE && errE.message);
    } finally {
      srv.closeAllConnections && srv.closeAllConnections();
      srv.close();
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  // ── 3. The notice for each kind (app.js SELF REPAIR NOTICE CORE) ──
  const dict = (lang) => {
    const i = app.indexOf(lang === 'en' ? "    selfHealFailed:'Automatic engine" : "    selfHealFailed:'Échec de la réparation");
    const block = app.slice(i, i + 20000), out = {};
    for (const m of block.matchAll(/^    ((?:sr|rc)\w+):(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"),$/gm)) out[m[1]] = (m[2] != null ? m[2] : m[3]).replace(/\\'/g, "'");
    return out;
  };
  const nb = {}; vm.createContext(nb);
  vm.runInContext(cut(app, '// ─── BEGIN SELF REPAIR NOTICE CORE ───', '// ─── END SELF REPAIR NOTICE CORE ───') + '\nthis.n = selfRepairNotice;', nb);
  for (const lang of ['en', 'fr']) {
    const D = dict(lang), n = (d) => nb.n(d, (k) => D[k]);
    const off = n({ id: 'tool-missing', tool: 'yt-dlp', state: 'failed', kind: 'offline', error: 'fetch failed' });
    const busy = n({ id: 'tool-missing', tool: 'ffmpeg', state: 'failed', kind: 'busy' });
    const disk = n({ id: 'tool-missing', tool: 'ffmpeg', state: 'failed', kind: 'disk' });
    const js = n({ id: 'js-runtime', state: 'failed', kind: 'offline' });
    const other = n({ id: 'tool-missing', tool: 'ffmpeg', state: 'failed', kind: 'other', error: 'checksum mismatch' });
    check(lang + ': offline -> says the connection, Try again', off.text === D.srFailedOffline.replace('{what}', 'yt-dlp') && off.action === 'retry');
    check(lang + ': GitHub busy -> says to wait a few minutes, Try again', busy.text === D.srFailedBusy.replace('{what}', 'ffmpeg') && busy.action === 'retry');
    check(lang + ': drive full -> says so, button opens Storage settings', disk.text === D.srFailedDisk.replace('{what}', 'ffmpeg') && disk.action === 'storage' && disk.label === D.srBtnStorage);
    check(lang + ': the YouTube helper is named, not left blank', js.text.includes(D.srWhatJs) && !/\{\w+\}/.test(js.text));
    check(lang + ': anything else -> the reason, Try again', other.text.includes('checksum mismatch') && other.action === 'retry');
    check(lang + ': every failure is a warning that stays up (the server reports real bugs once; an "err" notice is reported again)',
      [off, busy, disk, js, other].every((x) => x.type === 'warn' && x.ms === 0));
  }
  {
    const rc = { Array, String, Object }; vm.createContext(rc);
    vm.runInContext(cut(app, '// ─── BEGIN REPAIR CENTER CORE ───', '// ─── END REPAIR CENTER CORE ───') + '\nthis.m = repairCenterModel;', rc);
    for (const lang of ['en', 'fr']) {
      const D = dict(lang);
      const m = rc.m({ tools: { 'yt-dlp': { state: 'ok' }, ffmpeg: { state: 'repairing', pct: 40 }, ffprobe: { state: 'repairing', pct: null } }, jsRuntime: 'ok', engines: { installed: true, ok: true } }, (k) => D[k]);
      const it = (id) => m.items.find((i) => i.id === id);
      check(lang + ': the Repair center shows the download percent while ffmpeg is repaired', it('tool-ffmpeg').detail === D.rcRepairingPct.replace('{pct}', '40') && it('tool-ffprobe').detail === D.rcRepairing);
    }
  }

  // ── 4. Wiring ──
  const rsr = cut(server, 'async function runSelfRepair(', '\nfunction currentProblems(');
  check('only real bugs are reported to Sentry (offline / busy / disk are not)', /if \(kind === 'other'\) report\('self-repair\.failed'/.test(rsr) && /send\('failed', \{ error: [^}]*, kind \}\)/.test(rsr));
  check('...the same for the daily yt-dlp update and the YouTube helper install',
    /if \(selfRepairFailureKind\(e\) === 'other'\) report\('ytdlp\.update-failed'/.test(server) && /if \(selfRepairFailureKind\(e\) === 'other'\) report\('ytdlp\.js-runtime-failed'/.test(server));
  check('a yt-dlp repair waits for a check already running (it would return at once with nothing downloaded)', /for \(let i = 0; i < 240 && ytdlpUpdateState\.checking; i\+\+\) await/.test(rsr) && rsr.indexOf('ytdlpUpdateState.checking') < rsr.indexOf('checkAndUpdateYtdlp(true)'));
  const ytd = cut(server, 'async function checkAndUpdateYtdlp(', '\n// ── JavaScript runtime');
  check('every yt-dlp update download has a time limit', (ytd.match(/signal: AbortSignal\.timeout\(/g) || []).length === 3 && (ytd.match(/await fetch\(/g) || []).length === 3);
  const deno = cut(server, 'async function ensureDeno(', "\napp.get('/ytdlp/status'");
  check('the YouTube helper install: time limits, and Windows\' own tar.exe (a bare "tar" can be Git\'s, which cannot read zip)',
    (deno.match(/repairFetch\(/g) || []).length === 2 && !/await fetch\(/.test(deno) && /spawnSync\(path\.join\(process\.env\.SystemRoot \|\| 'C:\\\\Windows', 'System32', 'tar\.exe'\)/.test(deno));
  check('the Repair center refreshes on each 10 % without jumping to the top', /d\.state === 'progress'\)\) renderRepairCenter\(d\.state === 'progress'\)/.test(app) && /if \(quiet\) body\.scrollTop = scroll;/.test(app));

  console.log(fails ? '\n' + fails + ' FAILED' : '\nall self-repair network checks passed');
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('  FAIL crashed: ' + (e && e.stack)); process.exitCode = 1; });
