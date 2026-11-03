// Round 84: "look for how daws are connected to mics so they have no bugs
// and what fallback they have".
//
// Compared with how DAWs handle a capture device, the Topliner already had:
// a 4-step open ladder (saved id, re-match by label, system default, bare
// request), timeouts on mic open / worklet load, the context at the mic's
// own rate, hot-plug refresh of the list, and an unplug stopping the take.
// What it did not have:
//   1. a mic that opens but delivers exact digital zeros (Windows privacy
//      switch off, a DAW holding the interface in ASIO/exclusive mode, a
//      muted input in the interface mixer) recorded silence, no message;
//   2. track mute (the system taking the device) was not even logged;
//   3. an unplug mid-take stopped the take without saying why;
//   4. a suspended AudioContext (sleep, audio service restart) left a
//      "recording" take with nothing arriving and nothing logged.
//
// Run:  node tools/test-mic-health-r84.js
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
const s = app.indexOf('// ─── BEGIN RB MIC HEALTH CORE ───'), e = app.indexOf('// ─── END RB MIC HEALTH CORE ───');
if (s < 0 || e < 0) throw new Error('RB MIC HEALTH CORE markers not found');
const sb = { Math };
vm.createContext(sb);
vm.runInContext(app.slice(s, e) + '\nthis.step = rbMicSilenceStep; this.LIMIT = RB_SILENT_INPUT_MS;', sb);
const step = sb.step;

// Run a stream of 1024-sample meter frames (as the app's analyser reads
// them) at ~60 fps, and collect the events.
function run(frames, dtMs) {
  const st = { zeroMs: 0, flagged: false };
  const evs = [];
  frames.forEach((buf, i) => {
    let peak = 0;
    for (const v of buf) { const a = Math.abs(v); if (a > peak) peak = a; }
    const ev = step(st, peak, dtMs == null ? 16.7 : dtMs);
    if (ev) evs.push(ev + '@' + i);
  });
  return evs;
}
let seed = 1;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
const frame = (fn) => Float32Array.from({ length: 1024 }, (_, i) => fn(i));
const seconds = (sec, fn) => Array.from({ length: Math.round(sec * 60) }, () => frame(fn));

// Sanity gate: the metric must tell "nothing arriving" from a real quiet mic.
const zeros = seconds(5, () => 0);
const quietRoom24 = seconds(5, () => rnd() * 2 * Math.pow(10, -90 / 20));                 // -90 dBFS noise floor
const lsb16 = seconds(5, (i) => (rnd() > 0.45 ? 1 / 32768 : 0) * (i % 2 ? 1 : -1));       // 16-bit capture flickering 1 LSB
check('gate: 5 s of exact zeros is flagged once', JSON.stringify(run(zeros)) === '["silent@' + (Math.ceil(sb.LIMIT / 16.7) - 1) + '"]', run(zeros).join(','));
check('gate: a quiet room on a 24-bit interface (-90 dBFS) is never flagged', run(quietRoom24).length === 0);
check('gate: 16-bit capture flickering 1 LSB is never flagged', run(lsb16).length === 0);
check('2.5 s of zeros (a pause, a gate closing) is not flagged', run(seconds(2.5, () => 0)).length === 0);
const loss = seconds(1, () => rnd() * 0.1).concat(seconds(4, () => 0), seconds(1, () => rnd() * 0.1));
const ev = run(loss);
check('signal -> zeros -> signal: one "silent", then one "recovered"', ev.length === 2 && /^silent@/.test(ev[0]) && /^recovered@/.test(ev[1]), ev.join(','));
check('a long gap between meter frames (window hidden) does not count as silence',
  run([frame(() => 0), frame(() => 0)], 60000).length === 0);

// Wiring.
const draw = app.slice(app.indexOf('function rbDrawMeters()'), app.indexOf('function rbDrawMeters()') + 1500);
check('the meter feeds every frame to the silence check (before its 30 fps skip)',
  draw.indexOf('rbCheckMicSilence(peak)') > 0 && draw.indexOf('rbCheckMicSilence(peak)') < draw.indexOf('rbMeterFrameCount % 2'));
check('each new meter session resets the check', /rbMicSilence = \{ zeroMs: 0, flagged: false, lastTs: 0, notified: false \};\n\s*if \(!rbMeterRAF\) rbDrawMeters\(\);/.test(app));
check('the user is told (once per session) with the likely causes', /if \(!rbMicSilence\.notified\) \{ rbMicSilence\.notified = true; showAppNotification\(t\('rbMicSilent'\)/.test(app));
check('mute/unmute watched on the meter, monitor (both paths) and record streams',
  (app.match(/rbWatchMicTrack\(tr, '(Meter|Monitor|Record)'\)/g) || []).length === 4);
check('an unplug mid-take says why the take stopped, then stops it (take kept)',
  /showAppNotification\(t\('rbMicLostTake'\), 'warn', null, 10000\);\n\s*rbStopRecording\(\);/.test(app));
check('a suspended context is logged and resumed while recording or monitoring',
  /ctx\.onstatechange = \(\) => \{[\s\S]{0,400}if \(ctx\.state === 'suspended' && \(rbRecording \|\| rbMonitoring\)\) ctx\.resume\(\)/.test(app));
for (const k of ['rbMicSilent', 'rbMicLostTake']) {
  check(k + ' exists in EN and FR', (app.match(new RegExp('\\n\\s+' + k + ':\'', 'g')) || []).length === 2);
}

console.log(fails ? '\n' + fails + ' FAILED' : '\nall mic-health checks passed');
process.exit(fails ? 1 : 0);
