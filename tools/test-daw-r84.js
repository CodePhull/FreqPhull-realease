// Round 84: the Mini-DAW ("in the daw mode we need to be able to unzoom
// more", "Add fl studio bind and tools and tool menu", "we cant go
// sideways", "Add the zoom where you point logic that fl has", and a
// 1.43 GB memory peak after opening an already-separated track in it).
//
// Runs renderer/daw.js's DAW EDIT CORE (zoom, ticks, waveform peaks, clip
// edits, undo, key bindings) headlessly, then checks the wiring in the
// file around it.
//
// Run:  node tools/test-daw-r84.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const daw = fs.readFileSync(path.join(ROOT, 'renderer', 'daw.js'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
const s = daw.indexOf('// ─── BEGIN DAW EDIT CORE ───'), e = daw.indexOf('// ─── END DAW EDIT CORE ───');
if (s < 0 || e < 0) throw new Error('DAW EDIT CORE markers not found');
const sb = { Math, Float32Array, Set, Map, Object };
vm.createContext(sb);
vm.runInContext(daw.slice(s, e) + '\nthis.c = { dawZoomLimits, dawClampZoom, dawScrollForZoom, dawGestureAnchor, dawWheelDelta, dawTickStep, dawFmtTick, dawBuildEnvelope, dawPeakBetween, dawSplitClip, dawMoveClip, dawTrimLeft, dawTrimRight, dawSlipClip, dawClipsInRect, dawSnapshot, dawRestore, dawCopyClips, dawPasteClips, dawDuplicateClips, dawDeleteClips, dawKeyAction, DAW_ZOOM_MAX };', sb);
const C = sb.c;

// ── 1. Unzoom further ("we need to be able to unzoom more") ──
const song = 210, view = 1200;   // a 3:30 song in a 1200 px lane
const lim = C.dawZoomLimits(song, view);
check('zoomed all the way out, the whole song fits in the view', lim.min * song <= view, lim.min.toFixed(2) + ' px/s × ' + song + ' s = ' + Math.round(lim.min * song) + ' px');
check('gate: the old floor (20 px/s) could not show it', 20 * song > view, 20 * song + ' px');
check('zoom in goes to ' + C.DAW_ZOOM_MAX + ' px/s (old max 400)', lim.max === 4000 && C.dawClampZoom(1e9, lim) === 4000 && C.dawClampZoom(0, lim) === lim.min);
check('a short loop is not zoomed out absurdly far', C.dawZoomLimits(8, 1200).min === 20);

// ── 2. Zoom where you point ──
let worst = 0;
for (const [oldP, newP, anchor, scroll] of [[80, 120, 300, 1000], [80, 40, 0, 500], [10, 4000, 900, 50], [500, 3, 600, 90000], [80, 80 * 1.2, 1199, 0]]) {
  const ns = C.dawScrollForZoom(oldP, newP, anchor, scroll);
  const before = (scroll + anchor) / oldP, after = (ns + anchor) / newP;
  if (ns > 0) worst = Math.max(worst, Math.abs(before - after));
}
check('the time under the pointer stays under it after zooming', worst < 1e-9, 'max drift ' + worst.toExponential(1) + ' s');
check('zooming out near the start does not scroll past 0', C.dawScrollForZoom(80, 20, 600, 100) === 0);
// "The zoom on cursor is not accurate on cursor": the browser keeps
// scrollLeft in whole pixels, so re-reading the time under the pointer from
// it every notch loses a fraction of a pixel per notch, and it compounds.
// Replay a 60-notch zoom-in with whole-pixel scrolling both ways.
const replay = (useAnchor) => {
  let pps = 2, scroll = 0, prev = null, now = 0, worst = 0;
  const ax = 300, T0 = (scroll + ax) / pps;
  for (let i = 0; i < 60; i++) {
    now += 40;
    const tNow = (scroll + ax) / pps;
    const t = useAnchor ? C.dawGestureAnchor(prev, 500, now, tNow) : tNow;
    prev = { t, clientX: 500, at: now };
    const np = Math.min(4000, pps * 1.2);
    scroll = Math.round(Math.max(0, t * np - ax));     // the browser rounds
    pps = np;
    worst = Math.max(worst, Math.abs(((scroll + ax) / pps - T0) * pps));
  }
  return worst;
};
const oldDrift = replay(false), newDrift = replay(true);
check('a whole zoom gesture keeps the pointer\'s spot within a pixel, at any depth', newDrift <= 0.5, newDrift.toFixed(2) + ' px off at 4000 px/s');
check('gate: re-reading it every notch (the old way) drifts far off', oldDrift > 50, Math.round(oldDrift) + ' px off');
check('a new gesture (pointer moved, or a pause) takes a fresh spot',
  C.dawGestureAnchor({ t: 5, clientX: 500, at: 0 }, 510, 100, 9) === 9 && C.dawGestureAnchor({ t: 5, clientX: 500, at: 0 }, 501, 700, 9) === 9 && C.dawGestureAnchor({ t: 5, clientX: 500, at: 0 }, 501, 100, 9) === 5);
check('no smooth scrolling inside the DAW (the app-wide rule animated every zoom step)', /\.daw-overlay,\.daw-overlay \*\{scroll-behavior:auto !important\}/.test(html));
check('one screen of room past the end, so zooming near the end is not pushed off', /return Math\.ceil\(dawTotalDuration \* dawPxPerSec\) \+ _dawViewW\(\);/.test(daw));
check('wheel zoom anchors on the pointer, Page Up/Down on the pointer too (FL)',
  /dawZoomBy\(p\.factor, p\.clientX\)/.test(daw) && /if \(clientX == null\) clientX = \(_dawMouse && _dawMouse\.x/.test(daw) && /zoomIn: \(\) => dawZoomBy\(1\.5\)/.test(daw));

// ── 3. Sideways ("we cant go sideways") ──
// Chromium on Windows: Shift+wheel arrives as deltaX, deltaY 0.
const right = { deltaX: 100, deltaY: 0 }, left = { deltaX: -100, deltaY: 0 };
check('Shift+wheel scrolls right and left', C.dawWheelDelta(right) === 100 && C.dawWheelDelta(left) === -100);
const oldShift = (ev) => (ev.deltaY > 0 ? 80 : -80);
check('gate: the old handler went left on every notch', oldShift(right) === -80 && oldShift(left) === -80);
check('a plain vertical wheel still reads deltaY', C.dawWheelDelta({ deltaX: 0, deltaY: 120 }) === 120);
check('wired: Shift+wheel (or a plain wheel when there is nothing to scroll down) scrolls sideways; middle-drag pans both ways',
  /body\.scrollLeft \+= dawWheelDelta\(ev\);/.test(daw) && /if \(ev\.button === 1\) _dawStartPan\(ev\)/.test(daw)
  && /body\.scrollLeft = st\.sl - \(e\.clientX - st\.x\); body\.scrollTop = st\.stp - \(e\.clientY - st\.y\);/.test(daw));
check('the DAW scrollbar is visible (the app-wide one is 8% white)', /\.daw-body::-webkit-scrollbar\{width:12px;height:14px\}/.test(html) && /\.daw-body::-webkit-scrollbar-thumb\{background:rgba\(255,255,255,\.22\)/.test(html));

// ── 4. Ruler ticks at every zoom ──
let tickBad = [];
for (const pps of [0.3, 1, 5, 20, 80, 400, 1500, 4000]) {
  const { major, minor } = C.dawTickStep(pps);
  const ratio = major / minor;
  if (!(major * pps >= 80 || major === 600) || minor * pps < 12 || Math.abs(ratio - Math.round(ratio)) > 1e-9) tickBad.push(pps);
}
check('labels at least 80 px apart, ticks at least 12 px, labels on ticks, at every zoom', tickBad.length === 0, tickBad.join(','));
check('labels get decimals when zoomed in', C.dawFmtTick(65.25, 0.25) === '1:05.3' && C.dawFmtTick(65, 5) === '1:05');

// ── 5. Waveform peaks: envelope matches the samples ──
const sr = 44100, n = sr * 3;
const L = new Float32Array(n), R = new Float32Array(n);
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
for (let i = 0; i < n; i++) { L[i] = (rnd() * 2 - 1) * (0.2 + 0.8 * Math.abs(Math.sin(i / 9000))); R[i] = (rnd() * 2 - 1) * 0.3; }
const env = C.dawBuildEnvelope([L, R]);
const brute = (t0, t1) => { let m = 0; const a = Math.max(0, Math.floor(t0 * sr)), b = Math.min(n, Math.ceil(t1 * sr)); for (let i = a; i < Math.max(b, a + 1); i++) m = Math.max(m, Math.abs(L[i]), Math.abs(R[i])); return m; };
let maxErr = 0, under = 0;
for (const pps of [0.5, 20, 80, 400, 4000]) {
  for (let k = 0; k < 200; k++) {
    const t0 = rnd() * 2.5, t1 = t0 + 1 / pps;
    const got = C.dawPeakBetween(env, [L, R], sr, t0, t1), want = brute(t0, t1);
    maxErr = Math.max(maxErr, Math.abs(got - want));
    if (got < want - 1e-6) under++;
  }
}
// The envelope works in whole 256-sample blocks, so a column may show a
// slightly LOUDER peak from the block edge, never a quieter one.
check('waveform peaks never miss a peak, at every zoom', under === 0, 'too low: ' + under);
check('...and stay close to the exact value', maxErr < 0.35, 'max over-read ' + maxErr.toFixed(3));
check('zoomed past one block, peaks come from the samples exactly', (() => { let w = 0; for (let k = 0; k < 200; k++) { const t0 = rnd() * 2.5; w = Math.max(w, Math.abs(C.dawPeakBetween(env, [L, R], sr, t0, t0 + 1 / 4000) - brute(t0, t0 + 1 / 4000))); } return w < 1e-7; })());
// Cost on a real-sized stem (3:30 stereo).
const big = [new Float32Array(sr * 210), new Float32Array(sr * 210)];
for (const ch of big) for (let i = 0; i < ch.length; i += 97) ch[i] = rnd() * 2 - 1;
let t = Date.now(); const bigEnv = C.dawBuildEnvelope(big); const envMs = Date.now() - t;
t = Date.now();
for (const pps of [lim.min, 80, 4000]) for (let px = 0; px < 1700; px++) C.dawPeakBetween(bigEnv, big, sr, px / pps, (px + 1) / pps);
const paintMs = (Date.now() - t) / 3;
check('building one stem\'s envelope is quick', envMs < 400, envMs + ' ms');
check('one track\'s visible columns are quick at any zoom', paintMs < 60, paintMs.toFixed(1) + ' ms per paint');

// ── 6. Clip edits ──
const mk = () => [{ id: 'a', startTime: 0, duration: 10, bufferOffset: 0, muted: false }];
let clips = mk();
const r = C.dawSplitClip(clips, 'a', 4, 'b');
check('split: two clips that play the same audio as before', clips.length === 2 && clips[0].duration === 4 && r.startTime === 4 && r.duration === 6 && r.bufferOffset === 4);
check('split right at an edge does nothing', C.dawSplitClip(mk(), 'a', 0.001, 'x') === null);
let c = { id: 'm', startTime: 5, duration: 3, bufferOffset: 2 };
C.dawMoveClip(c, { startTime: 5 }, -9);
check('move stops at 0', c.startTime === 0);
c = { startTime: 5, duration: 3, bufferOffset: 2 };
C.dawTrimLeft(c, { startTime: 5, duration: 3, bufferOffset: 2 }, -5);
check('trim left stops where the audio begins', c.bufferOffset === 0 && c.startTime === 3 && c.duration === 5);
c = { startTime: 0, duration: 3, bufferOffset: 2 };
C.dawTrimRight(c, { startTime: 0, duration: 3, bufferOffset: 2 }, 100, 10);
check('trim right stops where the audio ends', c.duration === 8);
c = { startTime: 5, duration: 3, bufferOffset: 2 };
C.dawSlipClip(c, { startTime: 5, duration: 3, bufferOffset: 2 }, 1, 10);
check('slip (FL S): dragging right shows earlier audio, the clip stays put', c.bufferOffset === 1 && c.startTime === 5 && c.duration === 3);
C.dawSlipClip(c, { startTime: 5, duration: 3, bufferOffset: 2 }, -100, 10);
check('...and never past the end of the audio', c.bufferOffset === 7);
const tracks = [
  { clips: [{ id: 'v1', startTime: 0, duration: 5, bufferOffset: 0 }, { id: 'v2', startTime: 6, duration: 4, bufferOffset: 6 }] },
  { clips: [{ id: 'd1', startTime: 2, duration: 8, bufferOffset: 2 }] },
  { clips: [{ id: 'b1', startTime: 0, duration: 10, bufferOffset: 0 }] },
];
check('box select: clips the box touches, on the tracks it covers', C.dawClipsInRect(tracks, 5.5, 7, 1, 0).sort().join() === 'd1,v2');
const snap = C.dawSnapshot(tracks);
tracks[0].clips[0].startTime = 99;
C.dawRestore(tracks, snap);
check('undo restores the clips, and the snapshot is a copy', tracks[0].clips[0].startTime === 0 && snap[0][0].startTime === 0);
let nid = 0; const next = () => 'n' + (nid++);
const copied = C.dawCopyClips(tracks, new Set(['v2', 'd1']));
const pasted = C.dawPasteClips(tracks, copied, 20, next);
// d1 (track 1, at 2 s) and v2 (track 0, at 6 s) pasted at 20 s: 20 and 24.
const onTrack = (ti) => tracks[ti].clips.find((x) => pasted.includes(x.id));
check('paste keeps each clip on its track and their spacing', onTrack(1) && onTrack(0) && onTrack(1).startTime === 20 && onTrack(0).startTime === 24,
  onTrack(1) && onTrack(0) && onTrack(1).startTime + ' / ' + onTrack(0).startTime);
const dup = C.dawDuplicateClips(tracks, new Set(['v1']), next);
check('duplicate (FL Ctrl+B) lands right after the selection', tracks[0].clips.find((x) => x.id === dup[0]).startTime === 5);
check('delete removes exactly the selection', C.dawDeleteClips(tracks, new Set(['v1', 'b1'])) === 2 && !tracks[2].clips.length);

// ── 7. FL Studio key bindings ──
const k = (code, mods) => C.dawKeyAction(Object.assign({ code }, mods || {}));
const want = [
  ['KeyP', null, 'tool:draw'], ['KeyB', null, 'tool:paint'], ['KeyD', null, 'tool:delete'], ['KeyT', null, 'tool:mute'],
  ['KeyS', null, 'tool:slip'], ['KeyC', null, 'tool:slice'], ['KeyE', null, 'tool:select'], ['KeyY', null, 'tool:play'],
  ['KeyZ', { shiftKey: true }, 'tool:zoom'],
  ['KeyA', { ctrlKey: true }, 'selectAll'], ['KeyD', { ctrlKey: true }, 'deselect'], ['KeyC', { ctrlKey: true }, 'copy'],
  ['KeyX', { ctrlKey: true }, 'cut'], ['KeyV', { ctrlKey: true }, 'paste'], ['KeyB', { ctrlKey: true }, 'duplicate'],
  ['KeyZ', { ctrlKey: true }, 'undo'], ['KeyZ', { ctrlKey: true, altKey: true }, 'undo'], ['KeyY', { ctrlKey: true }, 'redo'], ['KeyZ', { ctrlKey: true, shiftKey: true }, 'redo'],
  ['Delete', null, 'delete'], ['PageUp', null, 'zoomIn'], ['PageDown', null, 'zoomOut'], ['Home', null, 'home'],
  ['Digit4', { shiftKey: true }, 'fit'], ['Digit5', { shiftKey: true }, 'zoomSel'], ['Digit0', { shiftKey: true }, 'centerPlayhead'],
  ['Digit1', { shiftKey: true }, 'quick1'], ['Space', null, 'play'], ['KeyE', { ctrlKey: true }, 'split'],
];
const wrong = want.filter(([code, mods, w]) => k(code, mods) !== w).map(([code, mods, w]) => (mods ? Object.keys(mods).join('+') + '+' : '') + code + '=' + k(code, mods) + ' (want ' + w + ')');
check('FL Studio Playlist bindings (from the FL manual)', wrong.length === 0, wrong.join(' | '));
check('S is FL\'s Slip tool now; split at the playhead moved to Ctrl+E', k('KeyS') === 'tool:slip' && k('KeyE', { ctrlKey: true }) === 'split');
check('modified letters are not tools (Shift+S, Alt+P, Ctrl+Shift+A)', k('KeyS', { shiftKey: true }) === null && k('KeyP', { altKey: true }) === null && k('KeyA', { ctrlKey: true, shiftKey: true }) === null);
check('every key listed in a tool tip or the hint does what it says',
  /\{ id: 'slip',\s+name: 'Slip',\s+key: 'S',/.test(daw) && /\{ id: 'zoom',\s+name: 'Zoom',\s+key: 'Shift\+Z',/.test(daw) && /title="Split at playhead \(Ctrl\+E\)"/.test(daw));
check('the Tools menu lists every tool and command with its key', /function _dawToolMenuItems\(\)/.test(daw) && /\.\.\.DAW_TOOLS\.map\(\(t\) => \(\{ tool: t\.id, label: t\.name, key: t\.key/.test(daw)
  && ['Undo', 'Redo', 'Select all', 'Copy', 'Cut', 'Paste at playhead', 'Duplicate', 'Split at playhead', 'Whole song', 'Zoom to selection', 'Previous zoom'].every((l) => daw.includes("label: '" + l + "'")));
check('FL mouse: right-click a clip deletes, Ctrl+right-drag zooms to an area, right-click on empty space opens the Tools menu',
  /if \(ev\.ctrlKey \|\| ev\.metaKey\) return _dawZoomDrag\(ev, true\);/.test(daw) && /return _dawDragDelete\(ev, ti, id\);\s+\/\/ FL: right-click deletes/.test(daw)
  && /return _dawToggleToolMenu\(null, \{ x: ev\.clientX, y: ev\.clientY \}\);/.test(daw));
check('muted clips are silent in playback and the export', (daw.match(/if \(clip\.muted\) return;/g) || []).length === 2);

// ── 8. Memory (a 1.43 GB peak after opening separated stems in the DAW) ──
check('each track\'s canvas is the width of the view, not the song',
  /const w = _dawViewW\(\), h = DAW_TRACK_HEIGHT;/.test(daw) && /canvas\.style\.left = sl \+ 'px';/.test(daw) && !/cvs\.width = timelineW/.test(daw));
check('scrolling repaints only what is visible', /body\.addEventListener\('scroll', _dawSchedulePaint/.test(daw));
check('the stems\' raw WAV bytes are not kept (the Blob already has them)', !/entry\.rawWavBytes = arrayBuf;/.test(app) && /bytes = await \(await fetch\(entry\.blobUrl\)\)\.arrayBuffer\(\);/.test(daw));
check('closing the DAW frees the decoded stems', /if \(entry && entry\.buffer === tr\.buffer && entry\.blobUrl\) entry\.buffer = null;/.test(daw) && /tr\.buffer = null; tr\.chans = null; tr\.env = null;/.test(daw));
const mainJs = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
check('the memory report now counts the stems decoded for the DAW', /buf\('stem ' \+ k \+ ' \(Mini-DAW\)', \(\) => sepAudioMap\[k\]\.buffer\)/.test(mainJs));
// What that was, for 8 stems of 3:30 at 400 px/s in a 1700 px lane.
const oldCanvas = 8 * (210 * 400 + 200) * 96 * 4, newCanvas = 8 * 1700 * 96 * 4;
check('canvas memory at 400 px/s: ' + Math.round(oldCanvas / 1048576) + ' MB before, ' + (newCanvas / 1048576).toFixed(1) + ' MB now', newCanvas < oldCanvas / 40);

console.log(fails ? '\n' + fails + ' FAILED' : '\nall DAW checks passed');
process.exit(fails ? 1 : 0);
