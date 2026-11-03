// ╔════════════════════════════════════════════════════════════════════════╗
// ║  Mini-DAW for Freq.Phull                                                ║
// ║  ─────────────────────                                                  ║
// ║  Full-page timeline editor for separated stems: cut, move, trim, slip,  ║
// ║  mute and copy clips per stem track, per-track mute/solo/volume/pan,    ║
// ║  playback of the arrangement and a mixdown WAV export.                  ║
// ║                                                                          ║
// ║  Data model (all in `dawState`):                                        ║
// ║    tracks: array of { stemIndex, name, color, buffer, env, clips[],     ║
// ║                       muted, soloed, volume, pan, gainNode, panNode }   ║
// ║    clips:  array per track of { id, startTime, duration, bufferOffset,  ║
// ║                                 muted }                                 ║
// ║      • startTime    = where the clip BEGINS on the timeline (seconds)   ║
// ║      • duration     = how long the clip plays                           ║
// ║      • bufferOffset = where in the source buffer the clip starts        ║
// ║    selected: Set of clip ids. undo/redo: stacks of clip snapshots.      ║
// ║                                                                          ║
// ║  Controls follow FL Studio's Playlist (Round 84: "Add fl studio bind    ║
// ║  and tools and tool menu", "zoom where you point"): tools P B D T S C   ║
// ║  E Shift+Z Y, Ctrl+wheel / Page Up / Page Down zoom at the pointer,     ║
// ║  middle-drag pans, Ctrl+right-drag zooms to an area. See DAW_KEYS.      ║
// ║                                                                          ║
// ║  Rendering: each track has ONE canvas the width of the visible lane,    ║
// ║  repainted as the view scrolls or zooms. (It used to be as wide as the  ║
// ║  whole song: 8 stems at 400 px/s were ~260 MB of canvas, and anything   ║
// ║  past the canvas size limit drew nothing.) Waveforms come from a        ║
// ║  max-abs envelope (one value per 256 samples) built once per stem,      ║
// ║  falling back to the samples themselves when zoomed in further.         ║
// ╚════════════════════════════════════════════════════════════════════════╝

// ── State ────────────────────────────────────────────────────────────────
let dawState = null;
let dawCtx = null;          // dedicated AudioContext for DAW playback
let dawMasterGain = null;   // master output
let dawSourcesGen = 0;      // generation counter: increments on every stop
let dawActiveSources = [];  // currently-scheduled BufferSourceNodes
let dawIsPlaying = false;
let dawPlayheadTime = 0;    // seconds from timeline start
let dawPlayStartCtxTime = 0; // audioCtx.currentTime when play() started
let dawPlayStartHeadTime = 0; // playheadTime when play() started
let dawRaf = null;
let dawPxPerSec = 80;       // zoom level: 80px = 1 second by default
let dawTotalDuration = 0;   // longest track length, sets timeline width
let dawDragState = null;    // active mouse interaction
let _dawCurrentTool = 'draw';
let _dawMouse = null;       // last pointer position over the tracks (for keyboard zoom)
let _dawPaintRaf = null;

const DAW_TRACK_HEIGHT = 96;
const DAW_HEADER_HEIGHT = 36;     // ruler row at top
const DAW_TRACK_HEAD_WIDTH = 220; // left-side per-track controls width (name, M, S, vol, pan)

// Stem color palette, same as the existing mixer so users see consistent
// per-stem coloring across compact and DAW views.
const DAW_STEM_COLORS = {
  vocals: '#7ed982', vocal: '#7ed982', voice: '#7ed982',
  drums: '#ff9966', drum: '#ff9966', percussion: '#ff9966',
  bass: '#66aaff',
  guitar: '#ffb84d',
  piano: '#c490ff', keys: '#c490ff',
  other: '#999999', instrumental: '#999999',
  lead_vocal: '#a8ff8a', back_vocal: '#7ed982', sample_vocal: '#5dbf66'
};

function _dawColorFor(name) {
  const n = (name || '').toLowerCase();
  for (const key of Object.keys(DAW_STEM_COLORS)) {
    if (n.indexOf(key) >= 0) return DAW_STEM_COLORS[key];
  }
  return '#999';
}

// ─── BEGIN DAW EDIT CORE ───
// Pure logic: zoom, ticks, waveform peaks, clip edits, undo, key bindings.
// No DOM, no Web Audio. tools/test-daw-r84.js runs this block headlessly.

const DAW_ZOOM_MAX = 4000;        // px per second (about 11 samples per pixel)
const DAW_ENV_BLOCK = 256;        // samples per envelope value

// Zoom range for a song: out to half of "whole song fits the view" (the
// old floor of 20 px/s could not show a 3-minute song on one screen), in
// to DAW_ZOOM_MAX.
function dawZoomLimits(totalSec, viewW) {
  const fit = Math.max(1, viewW) / Math.max(1, totalSec);
  const min = Math.min(20, Math.max(0.25, fit * 0.5));
  return { min, max: DAW_ZOOM_MAX, fit };
}
function dawClampZoom(pps, lim) { return Math.max(lim.min, Math.min(lim.max, pps)); }

// Zoom where you point: the time under anchorX (pixels from the left edge
// of the visible lane) stays under it. Returns the new scrollLeft.
function dawScrollForZoom(oldPps, newPps, anchorX, scrollLeft) {
  const t = (scrollLeft + anchorX) / oldPps;
  return Math.max(0, t * newPps - anchorX);
}

// The time a zoom notch keeps under the pointer: the one taken at the
// start of the gesture while the pointer stays within 3 px and notches come
// less than 600 ms apart, else the time under the pointer now.
function dawGestureAnchor(prev, clientX, now, timeNow) {
  return (prev && Math.abs(prev.clientX - clientX) <= 3 && now - prev.at < 600) ? prev.t : timeNow;
}

// Wheel distance for horizontal scrolling. Chromium on Windows reports
// Shift+wheel as deltaX with deltaY 0, so reading only deltaY scrolled
// left on every notch ("we cant go sideways").
function dawWheelDelta(ev) {
  return Math.abs(ev.deltaX) > Math.abs(ev.deltaY) ? ev.deltaX : ev.deltaY;
}

// Ruler/grid spacing for a zoom level: labels at least ~80 px apart,
// minor ticks at least ~12 px apart.
const DAW_TICK_STEPS = [0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
function dawTickStep(pps) {
  const major = DAW_TICK_STEPS.find((s) => s * pps >= 80) || 600;
  const minor = DAW_TICK_STEPS.find((s) => s * pps >= 12 && Math.abs(major / s - Math.round(major / s)) < 1e-9) || major;
  return { major, minor };
}
function dawFmtTick(t, major) {
  const m = Math.floor(t / 60), s = t - m * 60;
  const dec = major < 0.1 ? 2 : major < 1 ? 1 : 0;
  const ss = s.toFixed(dec);
  return m + ':' + (s < 10 ? '0' : '') + ss;
}

// One max-abs value per DAW_ENV_BLOCK samples, across all channels.
function dawBuildEnvelope(channels, block) {
  block = block || DAW_ENV_BLOCK;
  const len = channels.length ? channels[0].length : 0;
  const env = new Float32Array(Math.ceil(len / block));
  for (const ch of channels) {
    for (let b = 0, i = 0; b < env.length; b++) {
      let m = env[b];
      const end = Math.min(len, i + block);
      for (; i < end; i++) { const v = ch[i] < 0 ? -ch[i] : ch[i]; if (v > m) m = v; }
      env[b] = m;
    }
  }
  return env;
}

// Loudest sample between two buffer times: from the envelope when the span
// covers whole blocks, from the samples when zoomed in past one block.
function dawPeakBetween(env, channels, sampleRate, t0, t1, block) {
  block = block || DAW_ENV_BLOCK;
  const len = channels.length ? channels[0].length : 0;
  let s0 = Math.max(0, Math.floor(t0 * sampleRate));
  let s1 = Math.min(len, Math.ceil(t1 * sampleRate));
  if (s1 <= s0) s1 = Math.min(len, s0 + 1);
  let m = 0;
  if (s1 - s0 >= block * 2) {
    const b0 = Math.floor(s0 / block), b1 = Math.min(env.length, Math.ceil(s1 / block));
    for (let b = b0; b < b1; b++) if (env[b] > m) m = env[b];
    return m;
  }
  for (const ch of channels) {
    for (let i = s0; i < s1; i++) { const v = ch[i] < 0 ? -ch[i] : ch[i]; if (v > m) m = v; }
  }
  return m;
}

function dawClipEnd(c) { return c.startTime + c.duration; }

// Split clip `id` at timeline time t. Returns the new right-hand clip or null.
function dawSplitClip(clips, id, t, newId) {
  const ci = clips.findIndex((c) => c.id === id);
  const c = clips[ci];
  if (!c || t < c.startTime + 0.01 || t > dawClipEnd(c) - 0.01) return null;
  const cut = t - c.startTime;
  const right = { id: newId, startTime: t, duration: c.duration - cut, bufferOffset: c.bufferOffset + cut, muted: !!c.muted };
  c.duration = cut;
  clips.splice(ci + 1, 0, right);
  return right;
}

// Moves for a drag of dSec seconds, from the clip as it was at mouse-down.
function dawMoveClip(c, orig, dSec) { c.startTime = Math.max(0, orig.startTime + dSec); }
function dawTrimLeft(c, orig, dSec) {
  const d = Math.min(orig.duration - 0.01, Math.max(-orig.bufferOffset, -orig.startTime, dSec));
  c.startTime = orig.startTime + d; c.duration = orig.duration - d; c.bufferOffset = orig.bufferOffset + d;
}
function dawTrimRight(c, orig, dSec, bufDur) {
  c.duration = Math.max(0.01, Math.min(bufDur - orig.bufferOffset, orig.duration + dSec));
}
// Slip (FL "Slip Edit"): the audio slides inside the clip, its start and
// end stay where they are. Dragging right shows earlier audio.
function dawSlipClip(c, orig, dSec, bufDur) {
  c.bufferOffset = Math.max(0, Math.min(bufDur - orig.duration, orig.bufferOffset - dSec));
}

// Clips overlapping [t0, t1] on tracks ti0..ti1 (inclusive, any order).
function dawClipsInRect(tracks, t0, t1, ti0, ti1) {
  const a = Math.min(t0, t1), b = Math.max(t0, t1);
  const r0 = Math.max(0, Math.min(ti0, ti1)), r1 = Math.min(tracks.length - 1, Math.max(ti0, ti1));
  const ids = [];
  for (let ti = r0; ti <= r1; ti++) {
    for (const c of tracks[ti].clips) if (c.startTime < b && dawClipEnd(c) > a) ids.push(c.id);
  }
  return ids;
}

// Undo: a copy of every track's clips.
function dawSnapshot(tracks) { return tracks.map((t) => t.clips.map((c) => Object.assign({}, c))); }
function dawRestore(tracks, snap) { tracks.forEach((t, i) => { t.clips = (snap[i] || []).map((c) => Object.assign({}, c)); }); }

// Copy: each selected clip with its track and its start relative to the
// earliest one, so a paste keeps the arrangement.
function dawCopyClips(tracks, ids) {
  const out = [];
  tracks.forEach((t, ti) => t.clips.forEach((c) => { if (ids.has(c.id)) out.push({ ti, startTime: c.startTime, duration: c.duration, bufferOffset: c.bufferOffset, muted: !!c.muted }); }));
  if (!out.length) return null;
  const first = Math.min(...out.map((c) => c.startTime));
  const last = Math.max(...out.map((c) => c.startTime + c.duration));
  return { clips: out.map((c) => Object.assign(c, { rel: c.startTime - first })), span: last - first };
}
// Paste a copy at time `at`; nextId() gives fresh ids. Returns the new ids.
function dawPasteClips(tracks, copied, at, nextId) {
  const ids = [];
  for (const c of copied.clips) {
    const t = tracks[c.ti];
    if (!t) continue;
    const id = nextId();
    t.clips.push({ id, startTime: Math.max(0, at + c.rel), duration: c.duration, bufferOffset: c.bufferOffset, muted: c.muted });
    ids.push(id);
  }
  tracks.forEach((t) => t.clips.sort((x, y) => x.startTime - y.startTime));
  return ids;
}
// FL Ctrl+B: copies placed right after the selection.
function dawDuplicateClips(tracks, ids, nextId) {
  const copied = dawCopyClips(tracks, ids);
  if (!copied) return [];
  const first = Math.min(...copied.clips.map((c) => c.startTime));
  return dawPasteClips(tracks, copied, first + copied.span, nextId);
}
function dawDeleteClips(tracks, ids) {
  let n = 0;
  tracks.forEach((t) => { const before = t.clips.length; t.clips = t.clips.filter((c) => !ids.has(c.id)); n += before - t.clips.length; });
  return n;
}

// Keyboard: FL Studio Playlist bindings (from the FL Studio manual), plus a
// few of this editor's own (marked "ours"). Returns an action name or null.
//   Tools: P draw, B paint, D delete, T mute, S slip, C slice, E select,
//          Shift+Z zoom, Y play. V = draw too (ours, the old "select" key).
//   Edit:  Ctrl+A all, Ctrl+D none, Ctrl+C/X/V, Ctrl+B duplicate, Del,
//          Ctrl+Z undo, Ctrl+Y / Ctrl+Shift+Z redo (ours: FL's Ctrl+Z toggles),
//          Ctrl+E split at the playhead (ours: S is FL's Slip tool now).
//   View:  Page Up / Page Down zoom at the pointer, + / - too (ours),
//          Shift+1/2/3 quick zoom, Shift+4 whole song, Shift+5 selection,
//          Shift+0 centre the playhead, Home start, End last clip end (ours).
//   M mutes the selected clip's track (ours). Space play/pause. Esc stop/close.
const DAW_TOOL_KEYS = { KeyP: 'draw', KeyV: 'draw', KeyB: 'paint', KeyD: 'delete', KeyT: 'mute', KeyS: 'slip', KeyC: 'slice', KeyE: 'select', KeyY: 'play' };
function dawKeyAction(e) {
  const ctrl = !!(e.ctrlKey || e.metaKey), shift = !!e.shiftKey, alt = !!e.altKey;
  const c = e.code;
  if (c === 'Space' && !ctrl) return 'play';
  if (ctrl && !alt) {
    if (c === 'KeyZ') return shift ? 'redo' : 'undo';
    if (c === 'KeyY') return 'redo';
    if (shift) return null;
    return { KeyA: 'selectAll', KeyD: 'deselect', KeyC: 'copy', KeyX: 'cut', KeyV: 'paste', KeyB: 'duplicate', KeyE: 'split' }[c] || null;
  }
  if (ctrl && alt && c === 'KeyZ') return 'undo';   // FL's step-back undo
  if (alt) return null;
  if (c === 'Delete' || c === 'Backspace') return 'delete';
  if (c === 'PageUp' || c === 'NumpadAdd' || c === 'Equal') return 'zoomIn';
  if (c === 'PageDown' || c === 'NumpadSubtract' || c === 'Minus') return 'zoomOut';
  if (c === 'Home') return 'home';
  if (c === 'End') return 'end';
  if (c === 'Escape') return 'escape';
  if (shift) {
    if (c === 'KeyZ') return 'tool:zoom';
    return { Digit1: 'quick1', Digit2: 'quick2', Digit3: 'quick3', Digit4: 'fit', Digit5: 'zoomSel', Digit0: 'centerPlayhead' }[c] || null;
  }
  if (DAW_TOOL_KEYS[c]) return 'tool:' + DAW_TOOL_KEYS[c];
  if (c === 'KeyM') return 'muteTrack';
  return null;
}
// ─── END DAW EDIT CORE ───

const DAW_TOOLS = [
  { id: 'draw',   name: 'Draw',   key: 'P',       tip: 'Move clips, drag edges to trim. Right-click a clip deletes it.' },
  { id: 'paint',  name: 'Paint',  key: 'B',       tip: 'Click or drag in a lane to place copies of that track\'s last clip.' },
  { id: 'delete', name: 'Delete', key: 'D',       tip: 'Click or drag over clips to delete them.' },
  { id: 'mute',   name: 'Mute',   key: 'T',       tip: 'Click or drag over clips to mute or unmute them.' },
  { id: 'slip',   name: 'Slip',   key: 'S',       tip: 'Drag inside a clip to slide its audio. The clip stays put.' },
  { id: 'slice',  name: 'Slice',  key: 'C',       tip: 'Click a clip to cut it there. Drag up or down to cut several tracks.' },
  { id: 'select', name: 'Select', key: 'E',       tip: 'Drag a box to select clips. Shift adds or removes.' },
  { id: 'zoom',   name: 'Zoom',   key: 'Shift+Z', tip: 'Drag over a time range to zoom to it. Click zooms in. Right-click goes back.' },
  { id: 'play',   name: 'Play',   key: 'Y',       tip: 'Hold on a track to hear that stem from there.' },
];
const DAW_TOOL_ICONS = {
  draw:   '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  paint:  '<path d="M18.37 2.63 14 7l-1.59-1.59a2 2 0 0 0-2.82 0L8 7l9 9 1.59-1.59a2 2 0 0 0 0-2.82L17 10l4.37-4.37a2.12 2.12 0 1 0-3-3Z"/><path d="M9 8c-2 3-4 3.5-7 4l8 10c2-1 6-5 6-7"/>',
  delete: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  mute:   '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/>',
  slip:   '<polyline points="7 8 3 12 7 16"/><polyline points="17 8 21 12 17 16"/><line x1="3" y1="12" x2="21" y2="12"/>',
  slice:  '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/>',
  select: '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="4 3"/>',
  zoom:   '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/>',
  play:   '<polygon points="6 4 20 12 6 20 6 4"/>',
};
function _dawIcon(id, size) {
  return '<svg width="' + (size || 14) + '" height="' + (size || 14) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (DAW_TOOL_ICONS[id] || '') + '</svg>';
}

// ── Public API ───────────────────────────────────────────────────────────

// Called from the Separator results screen. Decodes the stems into Web
// Audio buffers (playback needs AudioBuffers, the mixer uses <audio>),
// builds the state, mounts the DOM and animates it in.
//
// Memory (Round 84, a 1.43 GB peak after opening an already-separated
// track in the DAW): the WAV bytes are read back from each stem's Blob
// here and dropped right after decoding, and the decoded buffers are freed
// in closeMiniDAW. Before, every stem was held as raw WAV bytes for as
// long as the stems were loaded, plus a float copy (twice the WAV size)
// that was never freed.
async function openMiniDAW() {
  if (typeof sepAudioMap === 'undefined' || !sepAudioMap || Object.keys(sepAudioMap).length === 0) {
    if (typeof showAppNotification === 'function') showAppNotification('No stems to load', 'info');
    return;
  }
  if (document.getElementById('daw-overlay')) return;
  _dawEnsureCtx();
  const keys = Object.keys(sepAudioMap);
  const needDecode = keys.some((k) => sepAudioMap[k] && !sepAudioMap[k].buffer);
  if (needDecode && typeof showAppNotification === 'function') showAppNotification('Loading stems into the editor…', 'info', null, 2000);
  let decodedAny = false;
  for (const k of keys) {
    const entry = sepAudioMap[k];
    if (!entry) continue;
    if (entry.buffer) { decodedAny = true; continue; }
    try {
      let bytes = entry.rawWavBytes || null;
      if (!bytes && entry.blobUrl) bytes = await (await fetch(entry.blobUrl)).arrayBuffer();
      if (!bytes) continue;
      // parseWAV is defined in app.js. It reads the RIFF chunks into a real
      // AudioBuffer; decodeAudioData hangs in packaged Electron on Windows.
      entry.buffer = parseWAV(bytes, dawCtx);
      entry.rawWavBytes = null;
      decodedAny = true;
    } catch (e) {
      if (typeof diagLog === 'function') diagLog('DAW: failed to decode stem ' + k + ': ' + e.message, 'err');
    }
  }
  if (!decodedAny) {
    if (typeof showAppNotification === 'function') showAppNotification('Stems not ready yet. Wait a moment', 'info');
    return;
  }

  // Use stemOrder so we respect the user's reordering from the mixer view.
  const tracks = [];
  const order = (typeof stemOrder !== 'undefined' && Array.isArray(stemOrder) && stemOrder.length)
                ? stemOrder
                : Object.keys(sepAudioMap).map(k => parseInt(k));
  for (const idx of order) {
    const entry = sepAudioMap[idx];
    if (!entry || !entry.buffer) continue;
    const name = _dawStemName(entry.path);
    const chans = [];
    for (let c = 0; c < entry.buffer.numberOfChannels; c++) chans.push(entry.buffer.getChannelData(c));
    tracks.push({
      stemIndex: idx,
      name,
      color: _dawColorFor(name),
      buffer: entry.buffer,
      chans,
      env: dawBuildEnvelope(chans),
      sampleRate: entry.buffer.sampleRate,
      duration: entry.buffer.duration,
      clips: [{ id: 'c_' + idx + '_0', startTime: 0, duration: entry.buffer.duration, bufferOffset: 0, muted: false }],
      muted: entry.muted || false,
      soloed: entry.soloed || false,
      volume: typeof entry.volume === 'number' ? entry.volume : 1.0,
      pan: typeof entry.pan === 'number' ? entry.pan : 0,
      gainNode: null,
      panNode: null,
    });
  }
  if (tracks.length === 0) {
    if (typeof showAppNotification === 'function') showAppNotification('Stems not ready yet. Wait a moment', 'info');
    return;
  }

  dawState = {
    tracks,
    selected: new Set(),
    nextClipId: 1000,
    undo: [], redo: [],
    clipboard: null,
    zoomHistory: [],
    lastClip: {},          // track index → { duration, bufferOffset } for the Paint tool
  };
  dawTotalDuration = Math.max(...tracks.map(t => t.duration));
  dawPlayheadTime = 0;
  dawIsPlaying = false;

  // Stop any audio still playing from the legacy mixer.
  try { if (typeof stopAllStems === 'function') stopAllStems(); } catch {}
  try { if (typeof mixerStopAll === 'function') mixerStopAll(); } catch {}

  _dawMountDOM();
  _dawAnimateOpen();
  // Start zoomed to the whole song when it is longer than the view.
  const lim = dawZoomLimits(dawTotalDuration, _dawViewW());
  dawPxPerSec = Math.min(80, Math.max(lim.min, lim.fit * 0.95));
  _dawRenderAll();
}

// Tear down the DAW: stop playback, unmount, free the decoded stems.
function closeMiniDAW() {
  _dawStopPlayback();
  if (dawRaf) { cancelAnimationFrame(dawRaf); dawRaf = null; }
  _dawCloseToolMenu();
  const overlay = document.getElementById('daw-overlay');
  if (overlay) {
    overlay.classList.add('out');
    setTimeout(() => {
      if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    }, 340);
  }
  document.removeEventListener('keydown', _dawKeydown, false);
  // Free the float copies of the stems (about twice the WAV size each).
  // Reopening decodes them again from the stems' Blobs.
  if (dawState) {
    for (const tr of dawState.tracks) {
      const entry = (typeof sepAudioMap !== 'undefined' && sepAudioMap) ? sepAudioMap[tr.stemIndex] : null;
      if (entry && entry.buffer === tr.buffer && entry.blobUrl) entry.buffer = null;
      tr.buffer = null; tr.chans = null; tr.env = null;
      try { if (tr.gainNode) tr.gainNode.disconnect(); } catch {}
      try { if (tr.panNode) tr.panNode.disconnect(); } catch {}
    }
  }
  dawState = null;
}

// ── Stem name detection (from file path) ──────────────────────────────────
function _dawStemName(filePath) {
  if (!filePath) return 'stem';
  const base = filePath.split(/[\\/]/).pop() || '';
  // Common patterns: "vocals.wav", "stem_vocals.wav", "song (Vocals).wav"
  const m = base.match(/(vocals|drums|bass|guitar|piano|other|lead[-_ ]?vocal|back(?:ing)?[-_ ]?vocal|sample[-_ ]?vocal|instrumental)/i);
  if (m) return m[1].toLowerCase().replace(/[-_ ]/g, '_');
  return base.replace(/\.[^.]+$/, '').toLowerCase();
}

// ── DOM mount ────────────────────────────────────────────────────────────
function _dawMountDOM() {
  const old = document.getElementById('daw-overlay');
  if (old && old.parentNode) old.parentNode.removeChild(old);

  const overlay = document.createElement('div');
  overlay.id = 'daw-overlay';
  overlay.className = 'daw-overlay';
  const toolBtns = DAW_TOOLS.map((t) =>
    `<button class="daw-tool" id="daw-tool-${t.id}" type="button" data-tool="${t.id}" title="${t.name} (${t.key}): ${_escapeHTML(t.tip)}">${_dawIcon(t.id, 15)}</button>`).join('');
  overlay.innerHTML = `
    <div class="daw-header">
      <div class="daw-header-left">
        <button class="daw-back-btn" id="daw-back-btn" type="button" title="Back to mixer (Esc)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><polyline points="15 18 9 12 15 6"/></svg>
          <span>Mixer</span>
        </button>
        <div class="daw-title">Mini-DAW</div>
      </div>
      <div class="daw-toolbar">
        <div class="daw-tool-group" role="group" aria-label="Tools">${toolBtns}
          <button class="daw-tools-menu-btn" id="daw-tools-menu-btn" type="button" title="Tools, edit and view commands with their shortcuts">
            <span id="daw-tool-name">Draw</span>
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="6 9 12 15 18 9"/></svg>
          </button>
        </div>
        <div class="daw-tool-group" role="group" aria-label="Transport">
          <button class="daw-tbtn" id="daw-play-btn" type="button" title="Play / Pause (Space)">
            <svg id="daw-play-svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>
          </button>
          <button class="daw-tbtn-stop" id="daw-stop-btn" type="button" title="Stop (Esc)">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14"/></svg>
          </button>
          <div class="daw-time" id="daw-time">0:00 / 0:00</div>
        </div>
        <div class="daw-tool-group" role="group" aria-label="Edit">
          <button class="daw-tool" id="daw-undo-btn" type="button" title="Undo (Ctrl+Z)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>
          </button>
          <button class="daw-tool" id="daw-split-btn" type="button" title="Split at playhead (Ctrl+E)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="3" x2="12" y2="21"/><polyline points="6 9 12 3 18 9"/></svg>
          </button>
          <button class="daw-tool" id="daw-delete-btn" type="button" title="Delete selected clips (Del)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
          </button>
        </div>
      </div>
      <div class="daw-header-right">
        <!-- Master fader. Slider 0..1.5, stored in localStorage. Defaults to
             0.85 (-1.4 dB) so the limiter chain has headroom. -->
        <div class="daw-master-fader" title="Master volume (Ctrl+Click to reset)">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="color:var(--muted);flex-shrink:0">
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
            <path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/>
          </svg>
          <input class="daw-master-vol-slider" id="daw-master-vol-slider" type="range" min="0" max="1.5" step="0.01" value="${dawMasterVolume}" title="Master volume">
          <span class="daw-master-vol-db" id="daw-master-vol-db">${dawMasterVolume <= 0.001 ? '−∞' : (20 * Math.log10(dawMasterVolume)).toFixed(1) + ' dB'}</span>
        </div>
        <div class="daw-tool-group">
          <button class="daw-tbtn-sm" id="daw-zoom-out-btn" type="button" title="Zoom out (Page Down)">−</button>
          <button class="daw-tbtn-sm" id="daw-zoom-fit-btn" type="button" title="Whole song (Shift+4)">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>
          </button>
          <button class="daw-tbtn-sm" id="daw-zoom-in-btn" type="button" title="Zoom in (Page Up)">+</button>
        </div>
        <button class="daw-export-btn" id="daw-export-btn" type="button" title="Export mixdown WAV">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          <span>Export</span>
        </button>
      </div>
    </div>
    <div class="daw-body" id="daw-body">
      <div class="daw-tracks-area" id="daw-tracks-area">
        <div class="daw-ruler-wrap">
          <div class="daw-track-head daw-ruler-head"></div>
          <div class="daw-ruler-lane" id="daw-ruler-lane"><canvas class="daw-ruler" id="daw-ruler" height="${DAW_HEADER_HEIGHT}"></canvas></div>
        </div>
        <div class="daw-tracks" id="daw-tracks"></div>
        <div class="daw-marquee hidden" id="daw-marquee"></div>
      </div>
    </div>
    <div class="daw-hint" id="daw-hint">
      <span>P draw · B paint · D delete · T mute · S slip · C slice · E select · Y play · Ctrl+wheel zooms where you point · Shift+wheel or middle-drag scrolls · Ctrl+Z undo</span>
    </div>
  `;
  document.body.appendChild(overlay);

  // Bind buttons directly (children have pointer-events:none in CSS), with
  // a capture-phase delegate on the header as a fallback.
  const HANDLERS = {
    'daw-back-btn':       () => closeMiniDAW(),
    'daw-play-btn':       () => dawTogglePlay(),
    'daw-stop-btn':       () => dawStop(),
    'daw-undo-btn':       () => dawUndo(),
    'daw-split-btn':      () => dawSplitAtPlayhead(),
    'daw-delete-btn':     () => dawDeleteSelected(),
    'daw-zoom-out-btn':   () => dawZoomBy(1 / 1.5),
    'daw-zoom-in-btn':    () => dawZoomBy(1.5),
    'daw-zoom-fit-btn':   () => dawZoomFit(),
    'daw-export-btn':     () => dawExportMixdown(),
    'daw-tools-menu-btn': () => _dawToggleToolMenu(document.getElementById('daw-tools-menu-btn')),
  };
  for (const t of DAW_TOOLS) HANDLERS['daw-tool-' + t.id] = () => _dawSetTool(t.id);
  const header = overlay.querySelector('.daw-header');
  if (header) {
    header.addEventListener('click', (ev) => {
      let node = ev.target;
      while (node && node !== header) {
        if (node.id && HANDLERS[node.id]) {
          ev.preventDefault();
          ev.stopPropagation();
          HANDLERS[node.id]();
          return;
        }
        node = node.parentNode;
      }
    }, true);
  }

  const masterSld = document.getElementById('daw-master-vol-slider');
  if (masterSld) {
    masterSld.addEventListener('input', (ev) => dawSetMasterVolume(ev.target.value));
    masterSld.addEventListener('click', (ev) => {
      if (ev.ctrlKey || ev.metaKey) { masterSld.value = '0.85'; dawSetMasterVolume(0.85); }
    });
  }

  _dawSetTool(_dawCurrentTool);

  const ruler = document.getElementById('daw-ruler-lane');
  if (ruler) ruler.addEventListener('mousedown', _dawRulerDown);

  document.addEventListener('keydown', _dawKeydown, false);

  const body = document.getElementById('daw-body');
  if (body) {
    body.addEventListener('wheel', _dawWheel, { passive: false });
    body.addEventListener('scroll', _dawSchedulePaint, { passive: true });
    body.addEventListener('mousemove', (ev) => { _dawMouse = { x: ev.clientX, y: ev.clientY }; });
  }
  const tracksEl = document.getElementById('daw-tracks');
  if (tracksEl) tracksEl.addEventListener('mousedown', _dawLaneDown);
  // Middle-drag pans from anywhere in the body (FL).
  if (body) body.addEventListener('mousedown', (ev) => { if (ev.button === 1) _dawStartPan(ev); });
  overlay.addEventListener('contextmenu', (ev) => ev.preventDefault());
  window.addEventListener('resize', _dawSchedulePaint);
}

// ── Geometry ─────────────────────────────────────────────────────────────
function _dawBody() { return document.getElementById('daw-body'); }
function _dawViewW() {
  const b = _dawBody();
  return Math.max(200, (b ? b.clientWidth : window.innerWidth) - DAW_TRACK_HEAD_WIDTH);
}
function _dawLimits() { return dawZoomLimits(dawTotalDuration, _dawViewW()); }
// One screen of room past the end, so zooming at the pointer near the end
// is never pushed off by the scroll limit.
function _dawTimelineWidthPx() {
  return Math.ceil(dawTotalDuration * dawPxPerSec) + _dawViewW();
}
// Timeline time under a clientX.
function _dawTimeAt(clientX) {
  const b = _dawBody();
  const r = b.getBoundingClientRect();
  return Math.max(0, (clientX - r.left - DAW_TRACK_HEAD_WIDTH + b.scrollLeft) / dawPxPerSec);
}
// Track index under a clientY (clamped), or -1 above the tracks.
function _dawTrackAt(clientY) {
  const rows = document.querySelectorAll('.daw-track-row');
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i].getBoundingClientRect();
    if (clientY < r.bottom) return clientY < r.top && i === 0 ? 0 : i;
  }
  return rows.length - 1;
}

// ── Mouse wheel (FL Studio) ──────────────────────────────────────────────
//   Ctrl + wheel  → zoom where the pointer is
//   Shift + wheel → scroll sideways
//   Plain wheel   → scroll up/down; sideways when there is nothing to
//                   scroll up/down (ours: with 5-8 stems there often isn't)
let _dawZoomPending = null;
function _dawWheel(ev) {
  const body = _dawBody();
  if (!body) return;
  if (ev.ctrlKey || ev.metaKey) {
    ev.preventDefault();
    const factor = Math.pow(1.0018, -ev.deltaY);   // ~1.2x per notch, smooth on trackpads
    if (_dawZoomPending) { _dawZoomPending.factor *= factor; _dawZoomPending.clientX = ev.clientX; return; }
    _dawZoomPending = { factor, clientX: ev.clientX };
    requestAnimationFrame(() => {
      const p = _dawZoomPending; _dawZoomPending = null;
      if (p) dawZoomBy(p.factor, p.clientX);
    });
    return;
  }
  const noVertical = body.scrollHeight <= body.clientHeight + 1;
  if (ev.shiftKey || (noVertical && Math.abs(ev.deltaX) < 1)) {
    ev.preventDefault();
    body.scrollLeft += dawWheelDelta(ev);
  }
  // Otherwise the browser scrolls (vertical, or a trackpad's sideways swipe).
}

// Zoom by a factor, keeping the time under clientX (default: the pointer
// if it is over the tracks, else the middle of the view) in place.
//
// Accuracy ("The zoom on cursor is not accurate on cursor"): the time under
// the pointer is taken ONCE per gesture and every notch is computed from it.
// Re-reading it from scrollLeft each notch lost up to a pixel per notch to
// rounding (measured: 11 px off after 25 notches to 405 px/s, always the
// same way, more the further in). A gesture = notches with the pointer
// within 3 px of where it started and less than 600 ms apart.
let _dawZoomAnchor = null;   // { t, clientX, at }
function dawZoomBy(factor, clientX) {
  const body = _dawBody();
  if (!body || !dawState) return;
  const r = body.getBoundingClientRect();
  if (clientX == null) clientX = (_dawMouse && _dawMouse.x > r.left + DAW_TRACK_HEAD_WIDTH && _dawMouse.x < r.right) ? _dawMouse.x : r.left + DAW_TRACK_HEAD_WIDTH + _dawViewW() / 2;
  const anchorX = Math.max(0, clientX - r.left - DAW_TRACK_HEAD_WIDTH);
  const now = performance.now();
  const t = dawGestureAnchor(_dawZoomAnchor, clientX, now, (body.scrollLeft + anchorX) / dawPxPerSec);
  _dawZoomAnchor = { t, clientX, at: now };
  _dawSetZoom(dawPxPerSec * factor, anchorX, false, t);
}
// anchorT: the timeline time to keep at anchorX (default: whatever is there now).
function _dawSetZoom(pps, anchorX, remember, anchorT) {
  const body = _dawBody();
  if (!body || !dawState) return;
  const lim = _dawLimits();
  const newPps = dawClampZoom(pps, lim);
  if (Math.abs(newPps - dawPxPerSec) < 1e-6) return;
  if (remember) dawState.zoomHistory.push({ pps: dawPxPerSec, scroll: body.scrollLeft });
  const ax = anchorX == null ? _dawViewW() / 2 : anchorX;
  const newScroll = anchorT == null ? dawScrollForZoom(dawPxPerSec, newPps, ax, body.scrollLeft) : Math.max(0, anchorT * newPps - ax);
  dawPxPerSec = newPps;
  _dawLayout();
  body.scrollLeft = newScroll;
  _dawPaintNow();
}
// Zoom so [t0, t1] fills the view.
function dawZoomToRange(t0, t1) {
  const a = Math.min(t0, t1), b = Math.max(t0, t1);
  if (b - a < 0.005) return;
  const body = _dawBody();
  dawState.zoomHistory.push({ pps: dawPxPerSec, scroll: body.scrollLeft });
  dawPxPerSec = dawClampZoom(_dawViewW() / (b - a), _dawLimits());
  _dawLayout();
  body.scrollLeft = a * dawPxPerSec;
  _dawPaintNow();
}
function dawZoomFit() { dawZoomToRange(0, Math.max(1, dawTotalDuration)); }
function dawZoomBack() {
  const z = dawState && dawState.zoomHistory.pop();
  if (!z) return;
  dawPxPerSec = dawClampZoom(z.pps, _dawLimits());
  _dawLayout();
  _dawBody().scrollLeft = z.scroll;
  _dawPaintNow();
}
function dawCenterPlayhead() {
  const body = _dawBody();
  if (body) { body.scrollLeft = Math.max(0, dawPlayheadTime * dawPxPerSec - _dawViewW() / 2); _dawPaintNow(); }
}
function dawZoomSelection() {
  if (!dawState || !dawState.selected.size) return;
  let a = Infinity, b = 0;
  dawState.tracks.forEach((t) => t.clips.forEach((c) => { if (dawState.selected.has(c.id)) { a = Math.min(a, c.startTime); b = Math.max(b, dawClipEnd(c)); } }));
  if (b > a) dawZoomToRange(a - (b - a) * 0.05, b + (b - a) * 0.05);
}

// Middle-drag: scroll both ways at once (FL).
function _dawStartPan(ev) {
  ev.preventDefault();   // no Chromium autoscroll circle
  const body = _dawBody();
  const st = { x: ev.clientX, y: ev.clientY, sl: body.scrollLeft, stp: body.scrollTop };
  document.getElementById('daw-overlay').classList.add('panning');
  const move = (e) => { body.scrollLeft = st.sl - (e.clientX - st.x); body.scrollTop = st.stp - (e.clientY - st.y); };
  const up = () => {
    document.removeEventListener('mousemove', move);
    const o = document.getElementById('daw-overlay'); if (o) o.classList.remove('panning');
  };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up, { once: true });
}

// ── Tools ────────────────────────────────────────────────────────────────
function _dawSetTool(tool) {
  if (!DAW_TOOLS.some((t) => t.id === tool)) tool = 'draw';
  _dawCurrentTool = tool;
  for (const t of DAW_TOOLS) {
    const btn = document.getElementById('daw-tool-' + t.id);
    if (btn) btn.classList.toggle('on', t.id === tool);
  }
  const nameEl = document.getElementById('daw-tool-name');
  if (nameEl) nameEl.textContent = DAW_TOOLS.find((t) => t.id === tool).name;
  const o = document.getElementById('daw-overlay');
  if (o) { for (const t of DAW_TOOLS) o.classList.toggle('tool-' + t.id, t.id === tool); }
}

// The Tools menu: every tool, edit and view command with its shortcut.
// Opened from the toolbar, or by right-clicking an empty part of a lane.
function _dawToolMenuItems() {
  const sel = dawState && dawState.selected.size > 0;
  return [
    { head: 'Tools' },
    ...DAW_TOOLS.map((t) => ({ tool: t.id, label: t.name, key: t.key, on: t.id === _dawCurrentTool, act: () => _dawSetTool(t.id) })),
    { head: 'Edit' },
    { label: 'Undo', key: 'Ctrl+Z', off: !dawState || !dawState.undo.length, act: dawUndo },
    { label: 'Redo', key: 'Ctrl+Y', off: !dawState || !dawState.redo.length, act: dawRedo },
    { label: 'Select all', key: 'Ctrl+A', act: dawSelectAll },
    { label: 'Deselect', key: 'Ctrl+D', off: !sel, act: dawDeselect },
    { label: 'Copy', key: 'Ctrl+C', off: !sel, act: dawCopy },
    { label: 'Cut', key: 'Ctrl+X', off: !sel, act: dawCut },
    { label: 'Paste at playhead', key: 'Ctrl+V', off: !dawState || !dawState.clipboard, act: dawPaste },
    { label: 'Duplicate', key: 'Ctrl+B', off: !sel, act: dawDuplicate },
    { label: 'Delete', key: 'Del', off: !sel, act: dawDeleteSelected },
    { label: 'Split at playhead', key: 'Ctrl+E', act: dawSplitAtPlayhead },
    { head: 'View' },
    { label: 'Zoom in', key: 'Page Up', act: () => dawZoomBy(1.5) },
    { label: 'Zoom out', key: 'Page Down', act: () => dawZoomBy(1 / 1.5) },
    { label: 'Whole song', key: 'Shift+4', act: dawZoomFit },
    { label: 'Zoom to selection', key: 'Shift+5', off: !sel, act: dawZoomSelection },
    { label: 'Centre the playhead', key: 'Shift+0', act: dawCenterPlayhead },
    { label: 'Previous zoom', key: 'Ctrl+right-click', off: !dawState || !dawState.zoomHistory.length, act: dawZoomBack },
  ];
}
let _dawToolMenuEl = null;
function _dawCloseToolMenu() {
  if (_dawToolMenuEl) { try { _dawToolMenuEl.remove(); } catch {} _dawToolMenuEl = null; }
  document.removeEventListener('mousedown', _dawToolMenuOutside, true);
}
function _dawToolMenuOutside(ev) { if (_dawToolMenuEl && !_dawToolMenuEl.contains(ev.target)) _dawCloseToolMenu(); }
function _dawToggleToolMenu(anchor, at) {
  if (_dawToolMenuEl) { _dawCloseToolMenu(); return; }
  const items = _dawToolMenuItems();
  const m = document.createElement('div');
  m.className = 'daw-tool-menu';
  m.setAttribute('role', 'menu');
  m.innerHTML = items.map((it, i) => it.head
    ? `<div class="daw-tool-menu-head">${_escapeHTML(it.head)}</div>`
    : `<button type="button" role="menuitem" class="daw-tool-menu-item${it.on ? ' on' : ''}" data-i="${i}"${it.off ? ' disabled' : ''}>` +
      `<span class="daw-tool-menu-ico">${it.tool ? _dawIcon(it.tool, 13) : ''}</span><span class="daw-tool-menu-label">${_escapeHTML(it.label)}</span>` +
      `<kbd>${_escapeHTML(it.key)}</kbd></button>`).join('');
  document.body.appendChild(m);
  _dawToolMenuEl = m;
  const r = m.getBoundingClientRect();
  let x, y;
  if (at) { x = at.x; y = at.y; } else { const a = anchor.getBoundingClientRect(); x = a.left; y = a.bottom + 4; }
  m.style.left = Math.max(4, Math.min(window.innerWidth - r.width - 4, x)) + 'px';
  m.style.top = Math.max(4, Math.min(window.innerHeight - r.height - 4, y)) + 'px';
  m.addEventListener('click', (ev) => {
    const b = ev.target.closest('button.daw-tool-menu-item');
    if (!b || b.disabled) return;
    _dawCloseToolMenu();
    items[parseInt(b.dataset.i, 10)].act();
  });
  setTimeout(() => document.addEventListener('mousedown', _dawToolMenuOutside, true), 0);
}

function _dawAnimateOpen() {
  const overlay = document.getElementById('daw-overlay');
  if (!overlay) return;
  overlay.classList.add('opening');
  void overlay.offsetWidth;
  requestAnimationFrame(() => overlay.classList.remove('opening'));
}

// ── Rendering ────────────────────────────────────────────────────────────

function _dawRenderAll() {
  _dawRenderTracks();
  _dawLayout();
  _dawPaintNow();
  _dawUpdateTimeLabel();
}

// Widths that depend on the zoom: lanes, the ruler lane, clip boxes.
function _dawLayout() {
  if (!dawState) return;
  const w = _dawTimelineWidthPx();
  const rl = document.getElementById('daw-ruler-lane');
  if (rl) rl.style.width = w + 'px';
  dawState.tracks.forEach((tr, ti) => {
    const lane = document.getElementById('daw-lane-' + ti);
    if (lane) lane.style.width = w + 'px';
    _dawPlaceClips(ti);
  });
  _dawRenderPlayhead();
}

function _dawRenderTracks() {
  const wrap = document.getElementById('daw-tracks');
  if (!wrap || !dawState) return;
  wrap.innerHTML = '';
  dawState.tracks.forEach((tr, ti) => {
    const row = document.createElement('div');
    row.className = 'daw-track-row';
    row.dataset.trackIdx = String(ti);
    row.style.height = DAW_TRACK_HEIGHT + 'px';
    const head = document.createElement('div');
    head.className = 'daw-track-head';
    head.style.width = DAW_TRACK_HEAD_WIDTH + 'px';
    head.innerHTML = `
      <div class="daw-track-name" style="color:${tr.color}">${_escapeHTML(_prettyName(tr.name))}</div>
      <div class="daw-track-controls">
        <button class="daw-mute-btn ${tr.muted ? 'on' : ''}" type="button" data-act="mute" title="Mute track (M)">M</button>
        <button class="daw-solo-btn ${tr.soloed ? 'on-solo' : ''}" type="button" data-act="solo" title="Solo">S</button>
        <input class="daw-vol-slider" type="range" min="0" max="1" step="0.01" value="${tr.volume}" title="Volume">
      </div>
      <div class="daw-pan-row">
        <span class="daw-pan-label-l">L</span>
        <input class="daw-pan-slider" type="range" min="-1" max="1" step="0.01" value="${tr.pan || 0}" title="Pan (double-click to center)">
        <span class="daw-pan-label-r">R</span>
      </div>
    `;
    head.querySelector('[data-act="mute"]').addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); dawToggleMute(ti); });
    head.querySelector('[data-act="solo"]').addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); dawToggleSolo(ti); });
    head.querySelector('.daw-vol-slider').addEventListener('input', (ev) => dawSetVolume(ti, ev.target.value));
    const panSld = head.querySelector('.daw-pan-slider');
    panSld.addEventListener('input', (ev) => dawSetPan(ti, ev.target.value));
    panSld.addEventListener('dblclick', (ev) => { ev.preventDefault(); dawResetPan(ti); });
    row.appendChild(head);
    const lane = document.createElement('div');
    lane.className = 'daw-track-lane';
    lane.id = 'daw-lane-' + ti;
    lane.dataset.trackIdx = String(ti);
    lane.style.height = DAW_TRACK_HEIGHT + 'px';
    // One canvas the width of the visible lane, moved to the scroll
    // position and repainted on scroll/zoom.
    const cvs = document.createElement('canvas');
    cvs.className = 'daw-track-canvas';
    cvs.id = 'daw-track-canvas-' + ti;
    cvs.height = DAW_TRACK_HEIGHT;
    lane.appendChild(cvs);
    row.appendChild(lane);
    wrap.appendChild(row);
    _dawRenderClips(ti);
  });
}

// Clip boxes for one track (cheap DOM; the canvas draws the waveform).
function _dawRenderClips(ti) {
  const lane = document.getElementById('daw-lane-' + ti);
  if (!lane || !dawState) return;
  lane.querySelectorAll('.daw-clip').forEach((el) => el.remove());
  const tr = dawState.tracks[ti];
  for (const clip of tr.clips) {
    const cd = document.createElement('div');
    cd.className = 'daw-clip' + (clip.muted ? ' muted' : '') + (dawState.selected.has(clip.id) ? ' selected' : '');
    cd.dataset.clipId = clip.id;
    cd.dataset.trackIdx = String(ti);
    cd.style.borderColor = tr.color + '99';
    cd.style.background = tr.color + '14';
    cd.innerHTML = '<div class="daw-clip-handle daw-clip-handle-l" data-side="l"></div><div class="daw-clip-handle daw-clip-handle-r" data-side="r"></div>';
    lane.appendChild(cd);
  }
  _dawPlaceClips(ti);
}
function _dawPlaceClips(ti) {
  const lane = document.getElementById('daw-lane-' + ti);
  if (!lane || !dawState) return;
  const tr = dawState.tracks[ti];
  const byId = new Map(tr.clips.map((c) => [c.id, c]));
  lane.querySelectorAll('.daw-clip').forEach((el) => {
    const c = byId.get(el.dataset.clipId);
    if (!c) return;
    el.style.left = Math.round(c.startTime * dawPxPerSec) + 'px';
    el.style.width = Math.max(4, Math.round(c.duration * dawPxPerSec)) + 'px';
    el.classList.toggle('muted', !!c.muted);
    el.classList.toggle('selected', dawState.selected.has(c.id));
  });
}
function _dawRenderAllClips() { if (dawState) dawState.tracks.forEach((_, ti) => _dawRenderClips(ti)); }

function _dawSchedulePaint() {
  if (_dawPaintRaf) return;
  _dawPaintRaf = requestAnimationFrame(() => { _dawPaintRaf = null; _dawPaintNow(); });
}
function _dawPaintNow() {
  if (!dawState) return;
  _dawRenderRuler();
  dawState.tracks.forEach((_, ti) => _dawPaintTrackWaveform(ti));
  _dawRenderPlayhead();
}

function _dawRenderRuler() {
  const canvas = document.getElementById('daw-ruler');
  const body = _dawBody();
  if (!canvas || !body) return;
  const w = _dawViewW();
  const sl = body.scrollLeft;
  if (canvas.width !== w) canvas.width = w;
  canvas.style.width = w + 'px';
  canvas.style.left = sl + 'px';
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0d0d0d';
  ctx.fillRect(0, 0, w, DAW_HEADER_HEIGHT);
  ctx.font = '10px Inter, sans-serif';
  ctx.textBaseline = 'middle';
  const { major, minor } = dawTickStep(dawPxPerSec);
  const t0 = sl / dawPxPerSec, t1 = (sl + w) / dawPxPerSec;
  ctx.beginPath();
  for (let k = Math.floor(t0 / minor); k * minor <= t1; k++) {
    const t = k * minor;
    const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
    const x = Math.round(t * dawPxPerSec - sl) + 0.5;
    ctx.moveTo(x, isMajor ? 14 : 24);
    ctx.lineTo(x, DAW_HEADER_HEIGHT - 2);
    if (isMajor) { ctx.fillStyle = '#aaa'; ctx.fillText(dawFmtTick(t, major), x + 3, 8); }
  }
  ctx.strokeStyle = '#555';
  ctx.stroke();
  // Playhead marker
  const ph = Math.round(dawPlayheadTime * dawPxPerSec - sl) + 0.5;
  if (ph >= -6 && ph <= w + 6) {
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.moveTo(ph - 5, 0); ctx.lineTo(ph + 5, 0); ctx.lineTo(ph, 6); ctx.closePath(); ctx.fill();
  }
}

function _dawPaintTrackWaveform(ti) {
  if (!dawState) return;
  const tr = dawState.tracks[ti];
  const canvas = document.getElementById('daw-track-canvas-' + ti);
  const body = _dawBody();
  if (!tr || !canvas || !body) return;
  const w = _dawViewW(), h = DAW_TRACK_HEIGHT;
  const sl = body.scrollLeft;
  if (canvas.width !== w) canvas.width = w;
  canvas.style.width = w + 'px';
  canvas.style.left = sl + 'px';
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = ti % 2 === 0 ? '#0e0e0e' : '#101010';
  ctx.fillRect(0, 0, w, h);

  // Grid at the ruler's label spacing.
  const { major } = dawTickStep(dawPxPerSec);
  const t0 = sl / dawPxPerSec, t1 = (sl + w) / dawPxPerSec;
  ctx.strokeStyle = '#1a1a1a';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let k = Math.floor(t0 / major); k * major <= t1; k++) {
    const x = Math.round(k * major * dawPxPerSec - sl) + 0.5;
    ctx.moveTo(x, 0); ctx.lineTo(x, h);
  }
  ctx.stroke();

  if (!tr.env || !tr.chans) return;
  const pxAmp = h * 0.45, midY = h / 2;
  ctx.fillStyle = tr.color;
  const secPerPx = 1 / dawPxPerSec;
  for (const clip of tr.clips) {
    const cx0 = Math.max(0, Math.floor(clip.startTime * dawPxPerSec - sl));
    const cx1 = Math.min(w, Math.ceil(dawClipEnd(clip) * dawPxPerSec - sl));
    if (cx1 <= cx0) continue;
    ctx.globalAlpha = (tr.muted || clip.muted) ? 0.22 : 0.85;
    // One filled polygon per clip: top edge left to right, bottom edge back.
    const top = new Float32Array(cx1 - cx0);
    for (let px = cx0; px < cx1; px++) {
      const tl = (px + sl) * secPerPx;                       // timeline time at this column
      const b0 = clip.bufferOffset + (tl - clip.startTime);
      top[px - cx0] = dawPeakBetween(tr.env, tr.chans, tr.sampleRate, b0, b0 + secPerPx);
    }
    const path = new Path2D();
    path.moveTo(cx0, midY);
    for (let i = 0; i < top.length; i++) path.lineTo(cx0 + i, midY - Math.max(0.5, top[i] * pxAmp));
    for (let i = top.length - 1; i >= 0; i--) path.lineTo(cx0 + i, midY + Math.max(0.5, top[i] * pxAmp));
    path.closePath();
    ctx.fill(path);
  }
  ctx.globalAlpha = 1;
}

function _dawRenderPlayhead() {
  let line = document.getElementById('daw-playhead-line');
  if (!line) {
    line = document.createElement('div');
    line.id = 'daw-playhead-line';
    line.className = 'daw-playhead-line';
    const wrap = document.getElementById('daw-tracks-area');
    if (wrap) wrap.appendChild(line);
  }
  line.style.left = (Math.round(dawPlayheadTime * dawPxPerSec) + DAW_TRACK_HEAD_WIDTH) + 'px';
}

function _dawUpdateTimeLabel() {
  const el = document.getElementById('daw-time');
  if (el) el.textContent = _fmtTime(dawPlayheadTime) + ' / ' + _fmtTime(dawTotalDuration);
}

function _fmtTime(s) {
  s = Math.max(0, s || 0);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return m + ':' + (sec < 10 ? '0' : '') + sec;
}

// ── Ruler: click or drag to move the playhead ───────────────────────────
function _dawRulerDown(ev) {
  if (ev.button !== 0) return;
  ev.preventDefault();
  _dawSetPlayhead(_dawTimeAt(ev.clientX));
  // Dragging moves the playhead while stopped; while playing, the click
  // already restarted playback from there.
  const move = (e) => { if (!dawIsPlaying) _dawSetPlayhead(_dawTimeAt(e.clientX)); };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', () => document.removeEventListener('mousemove', move), { once: true });
}

function _dawSetPlayhead(t) {
  const wasPlaying = dawIsPlaying;
  if (wasPlaying) _dawStopPlayback();
  dawPlayheadTime = Math.max(0, Math.min(dawTotalDuration, t));
  _dawRenderRuler();
  _dawRenderPlayhead();
  _dawUpdateTimeLabel();
  if (wasPlaying) _dawStartPlayback();
}

// ── Lanes: what a mouse press does depends on the tool ──────────────────
function _dawClipById(ti, id) { return dawState.tracks[ti].clips.find((c) => c.id === id); }
function _dawClipAtPoint(clientX, clientY) {
  const el = document.elementFromPoint(clientX, clientY);
  const cd = el && el.closest ? el.closest('.daw-clip') : null;
  if (!cd) return null;
  return { ti: parseInt(cd.dataset.trackIdx, 10), id: cd.dataset.clipId };
}
function _dawSelectOnly(ids) { dawState.selected = new Set(ids); _dawRefreshSelection(); }
function _dawRefreshSelection() { dawState.tracks.forEach((_, ti) => _dawPlaceClips(ti)); }
function _dawNextId() { return 'c_' + (dawState.nextClipId++); }

function _dawLaneDown(ev) {
  if (!dawState || ev.button === 1) return;   // middle = pan (body handler)
  const laneEl = ev.target.closest('.daw-track-lane');
  if (!laneEl) return;
  ev.preventDefault();
  _dawCloseToolMenu();
  const ti = parseInt(laneEl.dataset.trackIdx, 10);
  const clipEl = ev.target.closest('.daw-clip');
  const handle = ev.target.closest('.daw-clip-handle');
  const id = clipEl ? clipEl.dataset.clipId : null;
  const t = _dawTimeAt(ev.clientX);
  const tool = _dawCurrentTool;

  // Right button.
  if (ev.button === 2) {
    if (ev.ctrlKey || ev.metaKey) return _dawZoomDrag(ev, true);           // FL: Ctrl+right-drag zooms, a click goes back
    if (tool === 'zoom') return dawZoomBack();
    if (id && (tool === 'draw' || tool === 'paint' || tool === 'mute' || tool === 'delete')) {
      return _dawDragDelete(ev, ti, id);                                    // FL: right-click deletes
    }
    return _dawToggleToolMenu(null, { x: ev.clientX, y: ev.clientY });
  }

  if (tool === 'zoom') return _dawZoomDrag(ev, false);
  if (tool === 'select') return _dawMarquee(ev, ti, t);
  if (tool === 'delete') return _dawDragDelete(ev, ti, id);
  if (tool === 'mute') return _dawDragMute(ev, ti, id);
  if (tool === 'slice') return _dawSliceDrag(ev, ti, t);
  if (tool === 'play') return _dawHoldPlay(ti, t);
  if (tool === 'slip') { if (id) _dawBeginDrag(ev, 'slip', ti, id); return; }
  if (tool === 'paint' && !id) return _dawPaint(ev, ti, t);

  // Draw (and Paint on a clip): select, move, trim.
  if (!id) { dawDeselect(); return; }
  if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
    if (dawState.selected.has(id)) dawState.selected.delete(id); else dawState.selected.add(id);
    _dawRefreshSelection();
    return;
  }
  if (!dawState.selected.has(id)) _dawSelectOnly([id]);
  const c = _dawClipById(ti, id);
  dawState.lastClip[ti] = { duration: c.duration, bufferOffset: c.bufferOffset };
  if (handle) _dawBeginDrag(ev, 'trim-' + handle.dataset.side, ti, id);
  else _dawBeginDrag(ev, 'move', ti, id);
}

// Drag of one clip (trim, slip) or of every selected clip (move).
function _dawBeginDrag(ev, type, ti, id) {
  _dawPushUndo();
  const tr = dawState.tracks[ti];
  const origs = new Map();
  if (type === 'move') {
    dawState.tracks.forEach((t, i) => t.clips.forEach((c) => { if (dawState.selected.has(c.id)) origs.set(c.id, { ti: i, c: Object.assign({}, c) }); }));
  } else {
    origs.set(id, { ti, c: Object.assign({}, _dawClipById(ti, id)) });
  }
  const minStart = Math.min(...[...origs.values()].map((o) => o.c.startTime));
  dawDragState = { type, startX: ev.clientX, origs, minStart, ti, id, bufDur: tr.duration, moved: false };
  document.addEventListener('mousemove', _dawDragMove);
  document.addEventListener('mouseup', _dawDragEnd, { once: true });
}
function _dawDragMove(ev) {
  const d = dawDragState;
  if (!d || !dawState) return;
  let dSec = (ev.clientX - d.startX) / dawPxPerSec;
  if (Math.abs(ev.clientX - d.startX) > 2) d.moved = true;
  const touched = new Set();
  if (d.type === 'move') {
    dSec = Math.max(-d.minStart, dSec);
    for (const [cid, o] of d.origs) { const c = _dawClipById(o.ti, cid); if (c) { dawMoveClip(c, o.c, dSec); touched.add(o.ti); } }
  } else {
    const o = d.origs.get(d.id), c = _dawClipById(d.ti, d.id);
    if (!c) return;
    if (d.type === 'trim-l') dawTrimLeft(c, o.c, dSec);
    else if (d.type === 'trim-r') dawTrimRight(c, o.c, dSec, d.bufDur);
    else if (d.type === 'slip') dawSlipClip(c, o.c, dSec, d.bufDur);
    touched.add(d.ti);
  }
  for (const ti of touched) { _dawPlaceClips(ti); _dawPaintTrackWaveform(ti); }
}
function _dawDragEnd() {
  document.removeEventListener('mousemove', _dawDragMove);
  const d = dawDragState;
  dawDragState = null;
  if (!d || !dawState) return;
  if (!d.moved) dawState.undo.pop();          // a click, not an edit
  else dawState.tracks.forEach((t) => t.clips.sort((a, b) => a.startTime - b.startTime));
  _dawAfterEdit();
}

// Delete tool / right-click: delete what the pointer passes over.
function _dawDragDelete(ev, ti, id) {
  _dawPushUndo();
  let n = 0;
  const kill = (hit) => {
    if (!hit || !dawState) return;
    const tr = dawState.tracks[hit.ti];
    const before = tr.clips.length;
    tr.clips = tr.clips.filter((c) => c.id !== hit.id);
    if (tr.clips.length !== before) { n++; dawState.selected.delete(hit.id); _dawRenderClips(hit.ti); _dawPaintTrackWaveform(hit.ti); }
  };
  if (id) kill({ ti, id });
  const move = (e) => kill(_dawClipAtPoint(e.clientX, e.clientY));
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', () => {
    document.removeEventListener('mousemove', move);
    if (!n) dawState.undo.pop(); else _dawAfterEdit();
  }, { once: true });
}

// Mute tool: the first clip decides mute or unmute; the drag applies it.
function _dawDragMute(ev, ti, id) {
  if (!id) return;
  _dawPushUndo();
  const first = _dawClipById(ti, id);
  const to = !first.muted;
  const seen = new Set();
  const apply = (hit) => {
    if (!hit || seen.has(hit.id)) return;
    seen.add(hit.id);
    const c = _dawClipById(hit.ti, hit.id);
    if (c && !!c.muted !== to) { c.muted = to; _dawPlaceClips(hit.ti); _dawPaintTrackWaveform(hit.ti); }
  };
  apply({ ti, id });
  const move = (e) => apply(_dawClipAtPoint(e.clientX, e.clientY));
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', () => { document.removeEventListener('mousemove', move); _dawAfterEdit(); }, { once: true });
}

// Slice tool: cut at the click; dragging up or down cuts every track the
// drag covers at that same time (FL slices vertically).
function _dawSliceDrag(ev, ti, t) {
  const guide = _dawGuide(t);
  let ti2 = ti;
  const move = (e) => { ti2 = _dawTrackAt(e.clientY); };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', () => {
    document.removeEventListener('mousemove', move);
    guide.remove();
    _dawPushUndo();
    let n = 0;
    for (let i = Math.min(ti, ti2); i <= Math.max(ti, ti2); i++) {
      const c = dawState.tracks[i].clips.find((x) => x.startTime < t && dawClipEnd(x) > t);
      if (c && dawSplitClip(dawState.tracks[i].clips, c.id, t, _dawNextId())) { n++; _dawRenderClips(i); _dawPaintTrackWaveform(i); }
    }
    if (!n) dawState.undo.pop(); else _dawAfterEdit();
  }, { once: true });
}
function _dawGuide(t) {
  const g = document.createElement('div');
  g.className = 'daw-slice-guide';
  g.style.left = (Math.round(t * dawPxPerSec) + DAW_TRACK_HEAD_WIDTH) + 'px';
  document.getElementById('daw-tracks-area').appendChild(g);
  return g;
}

// Paint tool: click places a copy of the track's last-used clip (or the
// whole stem) at the pointer; dragging right keeps placing copies end to end.
function _dawPaint(ev, ti, t) {
  _dawPushUndo();
  const tr = dawState.tracks[ti];
  const src = dawState.lastClip[ti] || { duration: tr.duration, bufferOffset: 0 };
  const place = (at) => {
    const c = { id: _dawNextId(), startTime: Math.max(0, at), duration: src.duration, bufferOffset: src.bufferOffset, muted: false };
    tr.clips.push(c);
    tr.clips.sort((a, b) => a.startTime - b.startTime);
    _dawRenderClips(ti); _dawPaintTrackWaveform(ti);
    return dawClipEnd(c);
  };
  let nextAt = place(t);
  const move = (e) => { while (_dawTimeAt(e.clientX) >= nextAt) nextAt = place(nextAt); };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', () => { document.removeEventListener('mousemove', move); _dawRecomputeTotalDuration(); _dawAfterEdit(); }, { once: true });
}

// Select tool: drag a box; Shift adds to / removes from the selection.
function _dawMarquee(ev, ti, t) {
  const box = document.getElementById('daw-marquee');
  const area = document.getElementById('daw-tracks-area').getBoundingClientRect();
  const x0 = ev.clientX, y0 = ev.clientY;
  const base = ev.shiftKey ? new Set(dawState.selected) : new Set();
  const clickHit = _dawClipAtPoint(ev.clientX, ev.clientY);
  const update = (e) => {
    const l = Math.min(x0, e.clientX), r = Math.max(x0, e.clientX), tp = Math.min(y0, e.clientY), bt = Math.max(y0, e.clientY);
    box.classList.remove('hidden');
    Object.assign(box.style, { left: (l - area.left) + 'px', top: (tp - area.top) + 'px', width: (r - l) + 'px', height: (bt - tp) + 'px' });
    const ids = dawClipsInRect(dawState.tracks, _dawTimeAt(l), _dawTimeAt(r), _dawTrackAt(tp), _dawTrackAt(bt));
    const sel = new Set(base);
    for (const id of ids) { if (ev.shiftKey && base.has(id)) sel.delete(id); else sel.add(id); }
    dawState.selected = sel;
    _dawRefreshSelection();
  };
  document.addEventListener('mousemove', update);
  document.addEventListener('mouseup', (e) => {
    document.removeEventListener('mousemove', update);
    box.classList.add('hidden');
    if (Math.abs(e.clientX - x0) < 3 && Math.abs(e.clientY - y0) < 3) {
      // A click: select the clip under it, or clear.
      if (clickHit) {
        if (ev.shiftKey) { if (base.has(clickHit.id)) base.delete(clickHit.id); else base.add(clickHit.id); dawState.selected = base; }
        else dawState.selected = new Set([clickHit.id]);
      } else if (!ev.shiftKey) dawState.selected = new Set();
      _dawRefreshSelection();
    }
  }, { once: true });
}

// Zoom tool / Ctrl+right-drag: drag a time range to zoom to it. A click
// zooms in at the point (zoom tool) or goes back (Ctrl+right-click).
function _dawZoomDrag(ev, rightButton) {
  const box = document.getElementById('daw-marquee');
  const area = document.getElementById('daw-tracks-area').getBoundingClientRect();
  const x0 = ev.clientX;
  const update = (e) => {
    const l = Math.min(x0, e.clientX), r = Math.max(x0, e.clientX);
    box.classList.remove('hidden');
    Object.assign(box.style, { left: (l - area.left) + 'px', top: '0px', width: (r - l) + 'px', height: area.height + 'px' });
  };
  document.addEventListener('mousemove', update);
  document.addEventListener('mouseup', (e) => {
    document.removeEventListener('mousemove', update);
    box.classList.add('hidden');
    if (Math.abs(e.clientX - x0) >= 6) dawZoomToRange(_dawTimeAt(x0), _dawTimeAt(e.clientX));
    else if (rightButton) dawZoomBack();
    else { const b = _dawBody().getBoundingClientRect(); _dawSetZoom(dawPxPerSec * 2, e.clientX - b.left - DAW_TRACK_HEAD_WIDTH, true); }
  }, { once: true });
}

// Play tool: hold to hear that stem from the pointer; release stops.
function _dawHoldPlay(ti, t) {
  _dawStopPlayback();
  dawPlayheadTime = Math.min(t, dawTotalDuration);
  _dawStartPlayback({ onlyTrack: ti });
  document.addEventListener('mouseup', () => { _dawStopPlayback(); _dawRenderRuler(); }, { once: true });
}

// ── Undo / selection / clipboard ────────────────────────────────────────
function _dawPushUndo() {
  dawState.undo.push(dawSnapshot(dawState.tracks));
  if (dawState.undo.length > 100) dawState.undo.shift();
  dawState.redo = [];
}
function _dawAfterEdit() {
  const live = new Set();
  dawState.tracks.forEach((t) => t.clips.forEach((c) => live.add(c.id)));
  for (const id of [...dawState.selected]) if (!live.has(id)) dawState.selected.delete(id);
  _dawRecomputeTotalDuration();
  _dawRenderAllClips();
  _dawPaintNow();
  if (dawIsPlaying) { _dawStopPlayback(); _dawStartPlayback(); }   // hear the edit
}
function dawUndo() {
  if (!dawState || !dawState.undo.length) return;
  dawState.redo.push(dawSnapshot(dawState.tracks));
  dawRestore(dawState.tracks, dawState.undo.pop());
  _dawAfterEdit();
}
function dawRedo() {
  if (!dawState || !dawState.redo.length) return;
  dawState.undo.push(dawSnapshot(dawState.tracks));
  dawRestore(dawState.tracks, dawState.redo.pop());
  _dawAfterEdit();
}
function dawSelectAll() { if (dawState) _dawSelectOnly(dawState.tracks.flatMap((t) => t.clips.map((c) => c.id))); }
function dawDeselect() { if (dawState) _dawSelectOnly([]); }
function dawCopy() {
  if (!dawState) return;
  const c = dawCopyClips(dawState.tracks, dawState.selected);
  if (c) { dawState.clipboard = c; if (typeof showAppNotification === 'function') showAppNotification('Copied ' + c.clips.length + ' clip' + (c.clips.length === 1 ? '' : 's'), 'info', null, 1200); }
}
function dawCut() { if (dawState && dawState.selected.size) { dawCopy(); dawDeleteSelected(); } }
function dawPaste() {
  if (!dawState || !dawState.clipboard) return;
  _dawPushUndo();
  dawState.selected = new Set(dawPasteClips(dawState.tracks, dawState.clipboard, dawPlayheadTime, _dawNextId));
  _dawAfterEdit();
}
function dawDuplicate() {
  if (!dawState || !dawState.selected.size) return;
  _dawPushUndo();
  dawState.selected = new Set(dawDuplicateClips(dawState.tracks, dawState.selected, _dawNextId));
  _dawAfterEdit();
}
function dawDeleteSelected() {
  if (!dawState || !dawState.selected.size) return;
  _dawPushUndo();
  dawDeleteClips(dawState.tracks, dawState.selected);
  dawState.selected = new Set();
  _dawAfterEdit();
}

// ── Keyboard ────────────────────────────────────────────────────────────
function _dawKeydown(ev) {
  if (!document.getElementById('daw-overlay') || !dawState) return;
  if (ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA')) return;
  const a = dawKeyAction(ev);
  if (!a) return;
  // A focused button gets its own Space/Enter click.
  if (a === 'play' && ev.target && ev.target.tagName === 'BUTTON') return;
  ev.preventDefault();
  if (a.startsWith('tool:')) return _dawSetTool(a.slice(5));
  const ACT = {
    play: dawTogglePlay,
    undo: dawUndo, redo: dawRedo,
    selectAll: dawSelectAll, deselect: dawDeselect,
    copy: dawCopy, cut: dawCut, paste: dawPaste, duplicate: dawDuplicate,
    delete: dawDeleteSelected, split: dawSplitAtPlayhead,
    zoomIn: () => dawZoomBy(1.5), zoomOut: () => dawZoomBy(1 / 1.5),
    fit: dawZoomFit, zoomSel: dawZoomSelection, centerPlayhead: dawCenterPlayhead,
    quick1: () => _dawSetZoom(25, null, true), quick2: () => _dawSetZoom(100, null, true), quick3: () => _dawSetZoom(400, null, true),
    home: () => { _dawSetPlayhead(0); _dawBody().scrollLeft = 0; _dawPaintNow(); },
    end: () => { let m = 0; dawState.tracks.forEach((t) => t.clips.forEach((c) => { m = Math.max(m, dawClipEnd(c)); })); _dawSetPlayhead(m); },
    escape: () => { if (_dawToolMenuEl) _dawCloseToolMenu(); else if (dawIsPlaying) dawStop(); else closeMiniDAW(); },
    muteTrack: () => {
      const id = [...dawState.selected][0];
      const ti = id ? dawState.tracks.findIndex((t) => t.clips.some((c) => c.id === id)) : -1;
      if (ti >= 0) dawToggleMute(ti);
    },
  };
  if (ACT[a]) ACT[a]();
}

// ── Public action handlers ──────────────────────────────────────────────

function dawTogglePlay() {
  if (!dawState) return;
  if (dawIsPlaying) _dawStopPlayback(); else _dawStartPlayback();
}

function dawStop() {
  if (!dawState) return;
  _dawStopPlayback();
  dawPlayheadTime = 0;
  _dawRenderRuler();
  _dawRenderPlayhead();
  _dawUpdateTimeLabel();
}

function dawToggleMute(ti) {
  if (!dawState || !dawState.tracks[ti]) return;
  dawState.tracks[ti].muted = !dawState.tracks[ti].muted;
  if (dawState.tracks[ti].gainNode) _dawApplyTrackGain(ti);
  _dawPaintTrackWaveform(ti);
  _dawRefreshTrackHead(ti);
}

function dawToggleSolo(ti) {
  if (!dawState || !dawState.tracks[ti]) return;
  dawState.tracks[ti].soloed = !dawState.tracks[ti].soloed;
  dawState.tracks.forEach((_, i) => { if (dawState.tracks[i].gainNode) _dawApplyTrackGain(i); });
  dawState.tracks.forEach((_, i) => _dawRefreshTrackHead(i));
}

function dawSetVolume(ti, v) {
  if (!dawState || !dawState.tracks[ti]) return;
  dawState.tracks[ti].volume = parseFloat(v) || 0;
  if (dawState.tracks[ti].gainNode) _dawApplyTrackGain(ti);
}

// Pan: -1 = full left, 0 = center, +1 = full right (equal-power).
function dawSetPan(ti, v) {
  if (!dawState || !dawState.tracks[ti]) return;
  const pan = Math.max(-1, Math.min(1, parseFloat(v) || 0));
  dawState.tracks[ti].pan = pan;
  const tr = dawState.tracks[ti];
  if (tr.panNode && dawCtx) {
    tr.panNode.pan.cancelScheduledValues(dawCtx.currentTime);
    tr.panNode.pan.setTargetAtTime(pan, dawCtx.currentTime, 0.01);
  }
  _dawRefreshTrackHead(ti);
}

function dawResetPan(ti) {
  dawSetPan(ti, 0);
  const row = document.querySelector('.daw-track-row[data-track-idx="' + ti + '"]');
  const panEl = row && row.querySelector('.daw-pan-slider');
  if (panEl) panEl.value = '0';
}

function _dawRefreshTrackHead(ti) {
  const row = document.querySelector('.daw-track-row[data-track-idx="' + ti + '"]');
  if (!row) return;
  const tr = dawState.tracks[ti];
  const muteBtn = row.querySelector('.daw-mute-btn');
  const soloBtn = row.querySelector('.daw-solo-btn');
  if (muteBtn) muteBtn.classList.toggle('on', !!tr.muted);
  if (soloBtn) soloBtn.classList.toggle('on-solo', !!tr.soloed);
}

function _dawApplyTrackGain(ti) {
  const tr = dawState.tracks[ti];
  if (!tr || !tr.gainNode) return;
  // Solo: if ANY track is soloed, only soloed tracks play.
  const anySolo = dawState.tracks.some(t => t.soloed);
  const effectiveMuted = tr.muted || (anySolo && !tr.soloed);
  const targetGain = effectiveMuted ? 0 : tr.volume;
  if (dawCtx) {
    tr.gainNode.gain.cancelScheduledValues(dawCtx.currentTime);
    tr.gainNode.gain.setTargetAtTime(targetGain, dawCtx.currentTime, 0.01);
  } else {
    tr.gainNode.gain.value = targetGain;
  }
}

// Split every clip under the playhead (Ctrl+E, the toolbar button).
function dawSplitAtPlayhead() {
  if (!dawState) return;
  const t = dawPlayheadTime;
  _dawPushUndo();
  let n = 0;
  dawState.tracks.forEach((tr) => {
    const c = tr.clips.find((x) => x.startTime < t && dawClipEnd(x) > t);
    if (c && dawSplitClip(tr.clips, c.id, t, _dawNextId())) n++;
  });
  if (!n) { dawState.undo.pop(); return; }
  _dawAfterEdit();
  if (typeof showAppNotification === 'function') showAppNotification('Split at ' + _fmtTime(t), 'info', null, 1500);
}

function _dawRecomputeTotalDuration() {
  if (!dawState) return;
  let max = Math.max(...dawState.tracks.map((t) => t.duration || 0));
  dawState.tracks.forEach((tr) => tr.clips.forEach((c) => { max = Math.max(max, dawClipEnd(c)); }));
  if (Math.abs(max - dawTotalDuration) > 0.01) {
    dawTotalDuration = max;
    _dawLayout();
    _dawUpdateTimeLabel();
  }
}

// ── Playback ─────────────────────────────────────────────────────────────

// Master fader value [0..1.5], persisted in localStorage.
let dawMasterVolume = (() => {
  const v = parseFloat(localStorage.getItem('freqphull.dawMasterVol'));
  return (isFinite(v) && v >= 0 && v <= 1.5) ? v : 0.85;
})();
let dawLimiter = null;
let dawHardClip = null;  // WaveShaper, final safety net
let dawSafetyGain = null; // sits between limiter and clipper for extra trim

function _dawEnsureCtx() {
  if (!dawCtx) {
    dawCtx = new (window.AudioContext || window.webkitAudioContext)();
    // Master gain (the visible fader).
    dawMasterGain = dawCtx.createGain();
    dawMasterGain.gain.value = dawMasterVolume;
    // DynamicsCompressorNode set as hard as Web Audio allows, followed by a
    // trim and a hard clipper so nothing exits above full scale.
    dawLimiter = dawCtx.createDynamicsCompressor();
    dawLimiter.threshold.value = -6;
    dawLimiter.knee.value = 0;
    dawLimiter.ratio.value = 20;
    dawLimiter.attack.value = 0.001;
    dawLimiter.release.value = 0.080;
    dawSafetyGain = dawCtx.createGain();
    dawSafetyGain.gain.value = 0.9;
    dawHardClip = dawCtx.createWaveShaper();
    dawHardClip.oversample = '2x';
    dawHardClip.curve = _makeClipperCurve();
    // Chain: tracks → masterGain → limiter → safetyGain → hardClip → destination
    dawMasterGain.connect(dawLimiter);
    dawLimiter.connect(dawSafetyGain);
    dawSafetyGain.connect(dawHardClip);
    dawHardClip.connect(dawCtx.destination);
  }
  if (dawCtx.state === 'suspended') {
    try { dawCtx.resume(); } catch {}
  }
}

// tanh clipping curve normalised to reach ±1; nearly linear below 0.7.
function _makeClipperCurve() {
  const N = 4096;
  const curve = new Float32Array(N);
  const drive = 1.2;
  for (let i = 0; i < N; i++) {
    const x = (i / (N - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * drive) / Math.tanh(drive);
  }
  return curve;
}

function dawSetMasterVolume(v) {
  const val = Math.max(0, Math.min(1.5, parseFloat(v) || 0));
  dawMasterVolume = val;
  localStorage.setItem('freqphull.dawMasterVol', String(val));
  if (dawMasterGain && dawCtx) {
    dawMasterGain.gain.cancelScheduledValues(dawCtx.currentTime);
    dawMasterGain.gain.setTargetAtTime(val, dawCtx.currentTime, 0.015);
  }
  const label = document.getElementById('daw-master-vol-db');
  if (label) label.textContent = val <= 0.001 ? '−∞' : (20 * Math.log10(val)).toFixed(1) + ' dB';
}

// opts.onlyTrack: play just that track (the Play tool).
function _dawStartPlayback(opts) {
  if (!dawState || dawIsPlaying) return;
  opts = opts || {};

  // Hard-stop every other audio source in the app so nothing plays twice.
  try {
    if (typeof sepAudioMap !== 'undefined' && sepAudioMap) {
      for (const k of Object.keys(sepAudioMap)) {
        const e = sepAudioMap[k];
        if (!e || !e.audio) continue;
        try { e.audio.pause(); e.audio.currentTime = 0; } catch {}
      }
    }
  } catch {}
  try { if (typeof stopAllStems === 'function') stopAllStems(); } catch {}
  try { if (typeof mixerStopAll === 'function') mixerStopAll(); } catch {}
  try { if (typeof stopAudio === 'function' && typeof playing !== 'undefined' && playing) stopAudio(); } catch {}
  try { if (typeof stopGlobalPlay === 'function') stopGlobalPlay(); } catch {}
  try {
    if (typeof globalPlayer !== 'undefined' && globalPlayer && globalPlayer.audio) {
      try { globalPlayer.audio.pause(); } catch {}
    }
  } catch {}

  _dawEnsureCtx();
  const ctx = dawCtx;
  dawSourcesGen++;
  const gen = dawSourcesGen;
  dawActiveSources = [];

  const playheadAtStart = dawPlayheadTime;
  const ctxStart = ctx.currentTime + 0.05;
  dawPlayStartCtxTime = ctxStart;
  dawPlayStartHeadTime = playheadAtStart;

  dawState.tracks.forEach((tr, ti) => {
    if (opts.onlyTrack != null && opts.onlyTrack !== ti) return;
    if (!tr.gainNode || tr.gainNode.context !== ctx) {
      tr.gainNode = ctx.createGain();
      tr.panNode = ctx.createStereoPanner();
      tr.gainNode.connect(tr.panNode);
      tr.panNode.connect(dawMasterGain);
    }
    if (typeof tr.pan === 'number' && tr.panNode) tr.panNode.pan.value = Math.max(-1, Math.min(1, tr.pan));
    _dawApplyTrackGain(ti);
    if (opts.onlyTrack != null) { tr.gainNode.gain.cancelScheduledValues(ctx.currentTime); tr.gainNode.gain.value = tr.volume; }

    tr.clips.forEach(clip => {
      if (clip.muted) return;
      const clipEnd = dawClipEnd(clip);
      if (clipEnd <= playheadAtStart) return;
      const clipPlayStart = Math.max(clip.startTime, playheadAtStart);
      const offsetInClip = clipPlayStart - clip.startTime;
      const playDuration = clip.duration - offsetInClip;
      if (playDuration <= 0) return;
      const maxOffset = tr.buffer.duration - 0.001;
      const safeOffset = Math.min(clip.bufferOffset + offsetInClip, maxOffset);
      if (safeOffset >= maxOffset) return;
      const safeDuration = Math.min(playDuration, tr.buffer.duration - safeOffset);
      if (safeDuration <= 0) return;
      const src = ctx.createBufferSource();
      src.buffer = tr.buffer;
      src.connect(tr.gainNode);
      try {
        src.start(ctxStart + (clipPlayStart - playheadAtStart), safeOffset, safeDuration);
        dawActiveSources.push({ gen, source: src });
      } catch (e) {}
    });
  });

  dawIsPlaying = true;
  _dawUpdatePlayButton(true);
  if (dawRaf) cancelAnimationFrame(dawRaf);
  let lastRuler = 0;
  const tick = () => {
    if (!dawIsPlaying || !dawCtx) return;
    dawPlayheadTime = dawPlayStartHeadTime + (dawCtx.currentTime - dawPlayStartCtxTime);
    if (dawPlayheadTime >= dawTotalDuration) {
      _dawStopPlayback();
      dawPlayheadTime = dawTotalDuration;
      _dawRenderRuler();
      _dawRenderPlayhead();
      _dawUpdateTimeLabel();
      return;
    }
    _dawRenderPlayhead();
    _dawUpdateTimeLabel();
    const now = performance.now();
    if (now - lastRuler > 100) { lastRuler = now; _dawRenderRuler(); }
    dawRaf = requestAnimationFrame(tick);
  };
  dawRaf = requestAnimationFrame(tick);
}

function _dawStopPlayback() {
  if (!dawIsPlaying && dawActiveSources.length === 0) return;
  dawSourcesGen++;
  dawActiveSources.forEach(s => {
    try { s.source.stop(0); } catch {}
    try { s.source.disconnect(); } catch {}
  });
  dawActiveSources = [];
  dawIsPlaying = false;
  if (dawRaf) { cancelAnimationFrame(dawRaf); dawRaf = null; }
  _dawUpdatePlayButton(false);
}

function _dawUpdatePlayButton(playing) {
  const svg = document.getElementById('daw-play-svg');
  if (!svg) return;
  svg.innerHTML = playing
    ? '<rect x="6" y="5" width="4" height="14"/><rect x="14" y="5" width="4" height="14"/>'
    : '<polygon points="5,3 19,12 5,21"/>';
}

// ── Export mixdown ──────────────────────────────────────────────────────
// Renders the arrangement (clips, per-track volume/pan, mute/solo, muted
// clips) through the same master chain as playback, via
// OfflineAudioContext, then downloads a WAV.
async function dawExportMixdown() {
  if (!dawState || dawState.tracks.length === 0) return;
  const sampleRate = dawState.tracks[0].sampleRate;
  const totalSec = dawTotalDuration;
  if (totalSec <= 0) return;

  if (typeof showAppNotification === 'function') showAppNotification('Rendering mixdown…', 'info', null, 3000);

  const offCtx = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(
    2, Math.ceil(totalSec * sampleRate), sampleRate
  );
  const master = offCtx.createGain();
  master.gain.value = dawMasterVolume;
  const limiter = offCtx.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.080;
  const safety = offCtx.createGain();
  safety.gain.value = 0.9;
  const clipper = offCtx.createWaveShaper();
  clipper.oversample = '2x';
  clipper.curve = _makeClipperCurve();
  master.connect(limiter);
  limiter.connect(safety);
  safety.connect(clipper);
  clipper.connect(offCtx.destination);

  const anySolo = dawState.tracks.some(t => t.soloed);
  dawState.tracks.forEach(tr => {
    if (tr.muted || (anySolo && !tr.soloed)) return;
    const gain = offCtx.createGain();
    gain.gain.value = tr.volume;
    const panNode = offCtx.createStereoPanner();
    panNode.pan.value = typeof tr.pan === 'number' ? Math.max(-1, Math.min(1, tr.pan)) : 0;
    gain.connect(panNode);
    panNode.connect(master);
    tr.clips.forEach(clip => {
      if (clip.muted) return;
      const src = offCtx.createBufferSource();
      src.buffer = tr.buffer;
      src.connect(gain);
      const maxOffset = tr.buffer.duration - 0.001;
      const offset = Math.min(clip.bufferOffset, maxOffset);
      const dur = Math.min(clip.duration, tr.buffer.duration - offset);
      if (dur <= 0) return;
      try { src.start(clip.startTime, offset, dur); } catch {}
    });
  });

  try {
    const rendered = await offCtx.startRendering();
    const wavBlob = _audioBufferToWav(rendered);
    const url = URL.createObjectURL(wavBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'freqphull-mixdown-' + Date.now() + '.wav';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { document.body.removeChild(a); URL.revokeObjectURL(url); }, 100);
    if (typeof showAppNotification === 'function') showAppNotification('Mixdown exported', 'ok', null, 3000);
  } catch (e) {
    if (typeof showAppNotification === 'function') showAppNotification('Export failed: ' + e.message, 'err', null, 5000);
  }
}

// Convert AudioBuffer → 16-bit PCM WAV Blob. Standard interleaved stereo.
function _audioBufferToWav(buffer) {
  const numCh = buffer.numberOfChannels;
  const sampleRate = buffer.sampleRate;
  const len = buffer.length;
  const bitsPerSample = 16;
  const blockAlign = numCh * bitsPerSample / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = len * blockAlign;
  const headerSize = 44;
  const buf = new ArrayBuffer(headerSize + dataSize);
  const view = new DataView(buf);
  _wstr(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  _wstr(view, 8, 'WAVE');
  _wstr(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);              // PCM
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  _wstr(view, 36, 'data');
  view.setUint32(40, dataSize, true);
  const channels = [];
  for (let c = 0; c < numCh; c++) channels.push(buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      let s = channels[c][i];
      s = Math.max(-1, Math.min(1, s));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      offset += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}
function _wstr(view, off, s) {
  for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
}

// ── Helpers ──────────────────────────────────────────────────────────────
function _escapeHTML(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
function _prettyName(n) {
  return String(n || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}
