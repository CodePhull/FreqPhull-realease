// 0.7.45, Sentry ELECTRON-M and ELECTRON-K (a tester on 0.7.43, Convert tab):
//   M: "Error parsing options for output file ...\freqphull_conv_..._0.mp4.
//       · Error opening output files: Invalid argument"
//   K: "0 converted, 1 failed" (the batch summary toast, reported as an error)
// Reproduced with the bundled ffmpeg: a file with NO audio stream (a silent
// video, a picture) gives exactly M's two lines, in both MP4 modes. The real
// reason is printed above them, and the converter only read the last two
// lines, so its own "This file has no audio track." never triggered.
// The 720 real option combinations (every format option, bitrate, sample
// rate, channel count, video size and fit) all converted fine; the options
// were never the problem.
//
// Run:  node tools/test-convert-no-audio-r85.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
const core = (a, b) => { const s = server.indexOf(a), e = server.indexOf(b); if (s < 0 || e < 0) throw new Error(a + ' not found'); return server.slice(s, e); };
const sb = { path, String, Math, parseFloat, Object, Error };
vm.createContext(sb);
vm.runInContext(core('// ─── BEGIN CONVERTER CORE ───', '// ─── END CONVERTER CORE ───') + '\n' +
  core('// ─── BEGIN ERROR REPORT CORE ───', '// ─── END ERROR REPORT CORE ───') +
  '\nthis.f = { ffmpegFailureMessage, isExpectedOutcome };', sb);
const { ffmpegFailureMessage, isExpectedOutcome } = sb.f;

// ffmpeg's stderr, captured from the bundled ffmpeg (N-127142, 2026-10-03).
const OUT = 'C:/Users/<user>/AppData/Local/Temp/freqphull_conv_1793559742137_0.mp4';
const AUDIO_MODE = [
  '      encoder         : Lavc63.16.100 libx264',
  "Stream map '' matches no streams.",
  "To ignore this, add a trailing '?' to the map.",
  "Failed to set value '0:a:0' for option 'map': Invalid argument",
  'Error parsing options for output file ' + OUT + '.',
  'Error opening output files: Invalid argument',
].join('\n');
const VIDEO_MODE = [
  "To ignore this, add a trailing '?' to the map.",
  "Failed to set value '1:a:0' for option 'map': Invalid argument",
  'Error parsing options for output file ' + OUT + '.',
  'Error opening output files: Invalid argument',
].join('\n');
const BAD_INPUT = [
  '[in#0 @ 000002619a433f40] Error opening input: Invalid data found when processing input',
  'Error opening input file C:/x/garbage.wav.',
  'Error opening input files: Invalid data found when processing input',
].join('\n');

check('MP4 audio, file with no sound: says so', ffmpegFailureMessage(AUDIO_MODE, -22) === 'This file has no audio track.', ffmpegFailureMessage(AUDIO_MODE, -22));
check('MP4 video (picture + audio), file with no sound: says so', ffmpegFailureMessage(VIDEO_MODE, -22) === 'This file has no audio track.');
// Gate: the old rule (last two lines) is exactly what Sentry received.
const oldRule = (tail) => tail.split('\n').map((l) => l.trim()).filter(Boolean).slice(-2).join(' · ').slice(0, 240);
check('gate: the old last-two-lines rule gives ELECTRON-M\'s message', /^Error parsing options for output file .*\.mp4\. · Error opening output files: Invalid argument$/.test(oldRule(AUDIO_MODE)) && !/matches no streams/.test(oldRule(AUDIO_MODE)));
check('other failures still show ffmpeg\'s last two lines', ffmpegFailureMessage(BAD_INPUT, 1) === 'Error opening input file C:/x/garbage.wav. · Error opening input files: Invalid data found when processing input');
check('...and an empty stderr gives the exit code', ffmpegFailureMessage('', 3) === 'ffmpeg exited with code 3');
check('a missing VIDEO stream is not called "no audio"', ffmpegFailureMessage("Failed to set value '0:v' for option 'map': Invalid argument\nError opening output files: Invalid argument", 1) !== 'This file has no audio track.');
check('the convert route uses it', /reject\(new Error\(ffmpegFailureMessage\(errTail, code\)\)\);/.test(server));

// Not reported: the user's file, not a fault.
check('"This file has no audio track." is an expected outcome (not sent to Sentry)', isExpectedOutcome('This file has no audio track.'));
check('...real converter failures still are', !isExpectedOutcome('Error opening input file C:/x.wav. · Error opening input files: Invalid data found when processing input'));
// ELECTRON-K: the batch summary was a second, reason-less error report.
check('the batch summary is a warning (each failed file shows its own reason)', /showAppNotification\(msg, summary\.failed \? 'warn' : 'ok', null, 4000\);/.test(app));
check('...warnings are not reported, errors are', /if \(t === 'err'\) _reportUiNotice\(msgStr\);/.test(app));

// With the real bundled ffmpeg, when one is available.
const ffmpeg = process.env.FREQPHULL_TEST_FFMPEG || ['bin/ffmpeg.exe', '../dt/bin/ffmpeg.exe'].map((p) => path.join(ROOT, p)).find((p) => fs.existsSync(p));
if (ffmpeg && fs.existsSync(ffmpeg)) {
  const os = require('os');
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-conv-na-'));
  const silent = path.join(dir, 'silent.mp4'), out = path.join(dir, 'out.mp4');
  spawnSync(ffmpeg, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=5:duration=1', silent], { windowsHide: true });
  vm.runInContext('this.b = buildConvertArgs;', sb);
  const r = spawnSync(ffmpeg, ['-hide_banner', '-y', '-i', silent, ...sb.b({ format: 'mp4', bitrate: '320' }), out], { encoding: 'utf8', windowsHide: true });
  check('real ffmpeg: a silent video gives "This file has no audio track."', r.status !== 0 && ffmpegFailureMessage(r.stderr, r.status) === 'This file has no audio track.', path.basename(ffmpeg));
  fs.rmSync(dir, { recursive: true, force: true });
} else {
  console.log('  skip real ffmpeg run (no bundled ffmpeg found)');
}

console.log(fails ? '\n' + fails + ' FAILED' : '\nall converter no-audio checks passed');
process.exit(fails ? 1 : 0);
