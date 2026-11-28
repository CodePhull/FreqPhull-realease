// 0.7.45, Sentry ELECTRON-P and ELECTRON-N (the same failure, from the
// server and from the extension that showed it):
//   "ERROR: Postprocessing: Conversion failed!"
// One download took 2.5 min instead of the usual ~9 s, then yt-dlp's ffmpeg
// step failed; yt-dlp prints only that line, never ffmpeg's reason, and the
// download was lost. Checked with the bundled yt-dlp 2026.10.26 on a local
// file (--enable-file-urls, no network) and a forced ffmpeg failure: yt-dlp
// exits 1 and LEAVES the downloaded stream in the staging folder. Fix: the
// server converts that stream itself (DOWNLOAD CONVERT FALLBACK CORE), so
// the download is saved; if that fails too, ffmpeg's reason is shown and
// reported.
//
// Real runs use the bundled ffmpeg (FREQPHULL_TEST_FFMPEG, or bin/, or a
// sibling dt/bin) and yt-dlp (FREQPHULL_TEST_YTDLP, or bin/, or
// %APPDATA%/freqphull/bin) when they are on disk.
//
// Run:  node tools/test-download-convert-fallback-r85.js
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
const core = (a, b) => { const s = server.indexOf(a), e = server.indexOf(b); if (s < 0 || e < 0) throw new Error(a + ' not found'); return server.slice(s, e); };
const sb = { fs, path, spawn, String, Math, parseFloat, Object, Error, Promise };
vm.createContext(sb);
vm.runInContext(
  core('// ─── BEGIN CONVERTER CORE ───', '// ─── END CONVERTER CORE ───') + '\n' +
  core('const YTDLP_AUTHWALL_RETRY_ARGS', '// ─── END YTDLP ERROR CLASSIFY ───') + '\n' +
  'this.f = { classifyYtdlpError, pickStagedSource, dlFallbackArgs, dlConvertFallback, DL_FALLBACK_CODEC };', sb);
const F = sb.f;

// ── 1. Recognising the failure ──
const SENTRY = 'ERROR: Postprocessing: Conversion failed!';
const LOCAL = 'ERROR: Postprocessing: audio conversion failed: Error opening output files: Invalid argument';
check('the Sentry message is a conversion failure', F.classifyYtdlpError(SENTRY, 1).isConversionFailed === true);
check('...and so is yt-dlp\'s wording with a reason', F.classifyYtdlpError(LOCAL, 1).isConversionFailed === true);
check('a 403, a removed video, a bot check are not', !F.classifyYtdlpError('ERROR: HTTP Error 403: Forbidden', 1).isConversionFailed
  && !F.classifyYtdlpError('ERROR: Video unavailable. This video has been removed', 1).isConversionFailed
  && !F.classifyYtdlpError("Sign in to confirm you're not a bot", 1).isConversionFailed);
check('if our conversion fails too, the user gets a plain message', /^The audio downloaded, but converting it failed\.$/.test(F.classifyYtdlpError(SENTRY, 1).msg));

// ── 2. Which file is the downloaded stream ──
const pick = (files, fmt) => F.pickStagedSource(files.map(([name, size]) => ({ name, size })), fmt);
check('picks the downloaded stream, not the half-written WAV or the .part',
  pick([['nuKgixoknoA.webm', 3200000], ['nuKgixoknoA.wav', 900000], ['nuKgixoknoA.webm.part', 4000000], ['nuKgixoknoA.info.json', 9000]], 'wav') === 'nuKgixoknoA.webm');
check('never a .temp. file or a thumbnail', pick([['x.temp.m4a', 9e6], ['x.jpg', 8e6], ['x.m4a', 2e6]], 'wav') === 'x.m4a');
check('nothing usable: none', pick([['x.part', 5e6], ['x.wav', 1e6]], 'wav') === null && pick([], 'mp3') === null);
check('every download format has fallback settings', ['mp3', 'wav', 'flac', 'aac', 'm4a'].every((f) => Array.isArray(F.DL_FALLBACK_CODEC[f])));
check('WAV matches what yt-dlp is told to make (16-bit, 44.1 kHz)', F.dlFallbackArgs('wav', 'a', 'b').join(' ').includes('-c:a pcm_s16le -ar 44100'));

// ── 3. Wiring in GET /download ──
check('a conversion failure runs the fallback before any report or retry',
  /if \(outcome === 'failed' && !_dlFallbackTried && classifyYtdlpError\(stderr, code\)\.isConversionFailed\) \{/.test(server)
  && server.indexOf('const fb = await dlConvertFallback(stagingDir, fmt, bin(\'ffmpeg\'));') < server.indexOf("report('ytdlp.' + (isSigBroken"));
check('...the file is protected from a disconnect while it converts (ELECTRON-H rule)', /_dlFallbackTried = true;\s*_dlFinishing = true;/.test(server));
check('...success carries on as a normal download', /printedPath = fb\.output;\s*destPath = null;\s*recovered = true;/.test(server) && /if \(outcome === 'failed' && !recovered\) \{/.test(server));
check('...failure shows and reports ffmpeg\'s own reason', /if \(fallbackReason\) classified\.msg \+= ' \(' \+ fallbackReason \+ '\)';/.test(server) && /fallbackConversion: fallbackReason/.test(server));
check('the fallback runs once per download', /let _dlFinishing = false, _dlAborted = false, _dlFallbackTried = false;/.test(server));

// ── 4. With the real tools ──
const firstExisting = (list) => list.filter(Boolean).find((p) => fs.existsSync(p));
const ffmpeg = firstExisting([process.env.FREQPHULL_TEST_FFMPEG, path.join(ROOT, 'bin', 'ffmpeg.exe'), path.join(ROOT, '..', 'dt', 'bin', 'ffmpeg.exe')]);
const ytdlp = firstExisting([process.env.FREQPHULL_TEST_YTDLP, path.join(ROOT, 'bin', 'yt-dlp.exe'), process.env.APPDATA && path.join(process.env.APPDATA, 'freqphull', 'bin', 'yt-dlp.exe')]);
(async () => {
  if (!ffmpeg) { console.log('  skip real runs (no bundled ffmpeg found)'); return finish(); }
  const probe = (f) => (spawnSync(ffmpeg, ['-hide_banner', '-i', f], { encoding: 'utf8' }).stderr || '');
  // Real length: decode the whole file (a raw .aac stream has no stored
  // duration, so the header-only probe guesses one from the bitrate).
  const decodedSec = (f) => { const m = /time=(\d+):(\d+):([\d.]+)(?![\s\S]*time=)/.exec(spawnSync(ffmpeg, ['-hide_banner', '-i', f, '-f', 'null', '-'], { encoding: 'utf8' }).stderr || ''); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : null; };
  const isWav16 = (info) => /pcm_s16le[^\n]*44100 Hz/.test(info);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-dlfb-'));
  try {
    // A staged opus/webm stream, like YouTube's, plus the leftovers a failed run leaves.
    const mk = (sub) => { const d = path.join(dir, sub); fs.mkdirSync(d); spawnSync(ffmpeg, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-ac', '2', '-c:a', 'libopus', '-b:a', '128k', path.join(d, 'vid123.webm')]); return d; };
    for (const fmt of ['wav', 'mp3', 'flac', 'aac', 'm4a']) {
      const d = mk(fmt);
      fs.writeFileSync(path.join(d, 'vid123.' + fmt), Buffer.alloc(512));          // half-written output
      fs.writeFileSync(path.join(d, 'vid123.webm.part'), Buffer.alloc(2048));     // partial download
      const r = await F.dlConvertFallback(d, fmt, ffmpeg);
      const info = r.ok ? probe(r.output) : '';
      const sec = r.ok ? decodedSec(r.output) : null;
      check('real ffmpeg: a staged stream becomes ' + fmt.toUpperCase(), r.ok && r.source === 'vid123.webm' && sec != null && Math.abs(sec - 4) < 0.1
        && (fmt !== 'wav' || isWav16(info)), r.ok ? path.basename(r.output) + ', ' + (sec != null ? sec.toFixed(2) + ' s decoded' : 'no duration') : r.reason);
    }
    const bad = path.join(dir, 'bad'); fs.mkdirSync(bad); fs.writeFileSync(path.join(bad, 'vid123.webm'), Buffer.alloc(4096, 7));
    const rb = await F.dlConvertFallback(bad, 'wav', ffmpeg);
    check('a stream ffmpeg cannot read: fails with ffmpeg\'s reason (not "Conversion failed!")', !rb.ok && /Invalid data|Error opening input/i.test(rb.reason) && !/Conversion failed/.test(rb.reason), rb.reason);
    const empty = path.join(dir, 'empty'); fs.mkdirSync(empty);
    const re = await F.dlConvertFallback(empty, 'wav', ffmpeg);
    check('nothing left to convert: says so', !re.ok && re.reason === 'no downloaded audio was left to convert');

    // The whole sequence with the real yt-dlp: its conversion fails, the stream stays, ours converts it.
    if (ytdlp) {
      const src = path.join(dir, 'src.webm'), stage = path.join(dir, 'stage');
      fs.mkdirSync(stage);
      spawnSync(ffmpeg, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-ac', '2', '-c:a', 'libopus', src]);
      const y = spawnSync(ytdlp, ['--enable-file-urls', '--no-playlist', '--no-warnings', '-x', '--audio-format', 'wav', '--audio-quality', '0', '--ffmpeg-location', path.dirname(ffmpeg),
        '-o', path.join(stage, '%(id)s.%(ext)s'), 'file:///' + src.replace(/\\/g, '/'), '--postprocessor-args', 'ffmpeg:-acodec pcm_s16le -ar notanumber'], { encoding: 'utf8', windowsHide: true });
      const left = fs.readdirSync(stage);
      check('real yt-dlp: a failed conversion exits 1 with "Postprocessing" and leaves the stream', y.status === 1 && F.classifyYtdlpError(y.stderr, 1).isConversionFailed && left.some((n) => /\.webm$/.test(n)), (y.stderr || '').trim().slice(-90) + ' | left: ' + left.join(','));
      const r = await F.dlConvertFallback(stage, 'wav', ffmpeg);
      check('...and the fallback turns it into the WAV the user asked for', r.ok && isWav16(probe(r.output)), r.ok ? path.basename(r.output) : r.reason);
    } else console.log('  skip real yt-dlp run (no bundled yt-dlp found)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  finish();
})();
function finish() {
  console.log(fails ? '\n' + fails + ' FAILED' : '\nall download convert-fallback checks passed');
  process.exit(fails ? 1 : 0);
}
