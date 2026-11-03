// Round 84: "On the ANALYSER page find a good way to add those right click
// options with Open beat maker buy beats, open youtube page and all that so
// its easy acces and good looking".
//
// The History menu is reused for the track open in the Analyzer
// (showHistoryContextMenu(..., { from: 'analyze' })): a header with the
// title and producer, then Buy / About the beatmaker / Open the YouTube page,
// then the send-to and copy actions. No "Open in Analyze" (already there),
// no "Remove from history". Opened by right-clicking the player or the
// result cards, or by the "Beat" button in the player header.
//
// The real function runs against a stub DOM here.
//
// Run:  node tools/test-analyze-beat-menu-r84.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}

const s = app.indexOf('const _UI_ICON_PATHS = {');
const e = app.indexOf('// Helper actions called by context menu');
if (s < 0 || e < 0) throw new Error('menu region not found');

let docListeners = {}; let lastMenu = null; const opened = []; const btnState = { hidden: true };
const el = () => {
  const o = { style: {}, classList: { toggle: (c, on) => { if (o === beatBtn) btnState.hidden = on; } }, dataset: {},
    setAttribute() {}, addEventListener() {}, focus() {}, remove() {}, querySelectorAll: () => [],
    // The producer's-key line: a stub that records what the menu writes.
    querySelector: (q) => (q === '.hist-ctx-head-k' && /class="hist-ctx-head-k"/.test(o.innerHTML || '')
      ? (o._key = o._key || { textContent: '', removed: false, remove() { this.removed = true; } }) : null),
    getBoundingClientRect: () => ({ width: 240, height: 300, right: 900, bottom: 60 }) };
  return o;
};
const beatBtn = el();
const sb = {
  histData: [
    { id: 1, title: 'afro r&b type beat - "Still Call You Mine"', channel: 'Rubio777', youtube_url: 'https://www.youtube.com/watch?v=6467vXt3k4s', buy_url: 'https://bsta.rs/4x99hF', file_path: 'D:\\b.wav', is_favorite: 0, key_note: 'A', key_mode: 'major' },
    { id: 2, title: 'From disk', channel: '', youtube_url: '', buy_url: null, file_path: 'D:\\c.wav', is_favorite: 0 },
  ],
  window: { innerWidth: 1400, innerHeight: 900, addEventListener() {}, removeEventListener() {} },
  document: {
    body: { appendChild: (m) => { lastMenu = m; } },
    createElement: () => el(),
    getElementById: (id) => (id === 'an-beat-btn' ? beatBtn : null),
    addEventListener: (ev, fn) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
  },
  t: (k) => ({ statedKey: 'Key {k}', statedKeyDetected: 'analysis {k}', statedKeySame: 'same' })[k] || k, escapeHtml: (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
  setTimeout: () => {}, navigator: {}, parseInt, URL,
  openExternalLink: (u) => opened.push(u),
  modeLabel: (m) => m,
  // The server's answer per track (statedKey), delivered at once; an Error = the lookup failed.
  producerAnswers: {}, producerCalls: [],
  fetchProducerInfo(id) {
    sb.producerCalls.push(id);
    const a = sb.producerAnswers[id];
    return { then: (ok) => ({ catch: (bad) => { if (a instanceof Error) bad(a); else ok(a || {}); } }) };
  },
};
sb._hostOfUrl = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };   // as in app.js
vm.createContext(sb);
vm.runInContext(app.slice(s, e) + '\nthis.menu = showHistoryContextMenu; this.setBeat = _setAnalyzeBeat; this.openBtn = openAnalyzeBeatMenu;', sb);
const labelsOf = (m) => [...m.innerHTML.matchAll(/role="menuitem"><span class="hist-ctx-ico" aria-hidden="true">(?:<svg[\s\S]*?<\/svg>)?<\/span>([^<]*)<\/button>/g)].map((x) => x[1]);
// Icons are line SVGs, not emoji ("Change emojis for less ai feel").
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}☀-➿←-⇿■-◿⬀-⯿⌀-⏿️]/u;
const iconsOf = (m) => [...m.innerHTML.matchAll(/<span class="hist-ctx-ico" aria-hidden="true">([\s\S]*?)<\/span>/g)].map((x) => x[1]);
const ev = { preventDefault() {}, stopPropagation() {}, clientX: 100, clientY: 100 };

// History menu (unchanged behaviour, plus YouTube).
sb.menu(ev, 1);
const hist = labelsOf(lastMenu);
check('History menu still has Open in Analyze and Remove', hist.includes('ctxOpenAnalyze') && hist.includes('ctxRemove'), hist.join(' | '));
check('History menu gained Open the YouTube page', hist.includes('ctxOpenYoutube'));
const histIcons = iconsOf(lastMenu);
check('every menu item has a line icon (an <svg class="ic">)', histIcons.length === hist.length && histIcons.every((h) => /^<svg class="ic"[^>]*stroke="currentColor"/.test(h)), histIcons.length + ' icons / ' + hist.length + ' items');
check('no emoji anywhere in the menu', !EMOJI_RE.test(lastMenu.innerHTML), (lastMenu.innerHTML.match(EMOJI_RE) || [''])[0]);
// Gate: the emoji check must catch the icons this replaced.
check('gate: the emoji check catches the old icons', ['🛒', '👤', '▶', '◎', '⇄', '♥', '♡', '🔗', '📁', '✕', '✎'].every((e) => EMOJI_RE.test(e)));
check('a favourite shows a filled heart, otherwise an outline',
  (sb.histData[0].is_favorite = 1, sb.menu(ev, 1), /fill="currentColor"[^>]*><path d="M20\.84/.test(lastMenu.innerHTML))
  && (sb.histData[0].is_favorite = 0, sb.menu(ev, 1), /fill="none"[^>]*><path d="M20\.84/.test(lastMenu.innerHTML)));

// Analyzer menu.
sb.setBeat(1);
check('the Beat button shows when the Analyzer has a library track', btnState.hidden === false);
sb.openBtn(beatBtn);
const an = labelsOf(lastMenu);
check('Analyzer menu: header with the title and the producer',
  /class="hist-ctx-head-t">afro r&amp;b type beat - &quot;Still Call You Mine&quot;</.test(lastMenu.innerHTML) && /hist-ctx-head-s">Rubio777</.test(lastMenu.innerHTML));
check('Analyzer menu: Buy (with the store), About the beatmaker, YouTube come first',
  an[0] === 'ctxBuyBeat (bsta.rs)' && an[1] === 'ctxAboutProducer' && an[2] === 'ctxOpenYoutube', an.slice(0, 3).join(' | '));
check('Analyzer menu: no Open in Analyze, no Remove', !an.includes('ctxOpenAnalyze') && !an.includes('ctxRemove'));
check('Analyzer menu: send-to and copy actions still there', ['ctxSendStems', 'ctxSendConvert', 'ctxCopyUrl', 'ctxShowFolder'].every((k) => an.includes(k)));
check('the Beat button drops the menu under itself', lastMenu.style.top === '64px', lastMenu.style.left + ' ' + lastMenu.style.top);

// A track added from disk: no producer items, no empty separator.
sb.setBeat(2); sb.openBtn(beatBtn);
check('a track without a link: no Buy/About/YouTube, menu starts with the send-to actions',
  labelsOf(lastMenu)[0] === 'ctxSendStems' && !/<\/div><div class="hist-ctx-sep"><\/div><button[^>]*><span[^>]*>≋/.test(lastMenu.innerHTML));

// Right-click: only on the player / result cards, only with a library track.
const ctx = docListeners.contextmenu && docListeners.contextmenu[0];
check('one document-level right-click handler', !!ctx);
const fire = (sel, extraInput) => {
  lastMenu = null;
  ctx({ preventDefault() {}, stopPropagation() {}, clientX: 5, clientY: 5,
    target: { closest: (q) => (q === 'input, textarea, select' ? extraInput : (q === '#player-card, #metrics-wrap' ? sel : null)) } });
  return lastMenu;
};
sb.setBeat(1);
check('right-click on the player opens the beat menu', !!fire({}));
check('right-click elsewhere in the app: not taken over', !fire(null));
check('right-click in a text field keeps the normal behaviour', !fire({}, {}));
sb.setBeat(null);
check('nothing loaded at all: no menu, button hidden', !fire({}) && btnState.hidden === true);

// Follow-up: "You missed the options in analyse page they are not here".
// The check above used to read "a file dropped from disk: no menu" - that
// was the rule the developer reported as wrong. A dropped / picked file now
// opens as its History track when it is one, and gets a file menu when not.
vm.runInContext('this.byPath = histRowByPath; this.loose = _looseAnalyzeRow; this.byId = histRowById;', sb);
check('a dropped file that is in History is found by its path (case and slashes ignored)',
  sb.byPath('d:/B.WAV') && sb.byPath('d:/B.WAV').id === 1 && sb.byPath('D:\\nope.wav') === null && sb.byPath(null) === null);
sb.setBeat(null, sb.loose('E:\\Beats\\Night Drive.wav', 'Night Drive.wav'));
check('a file that is not in History: the button shows', btnState.hidden === false);
const looseMenu = fire({});
const lo = looseMenu ? labelsOf(looseMenu) : [];
check('...right-click opens its menu with what works on a file',
  ['ctxSendStems', 'ctxSendTranscribe', 'ctxSendConvert', 'ctxCopyTitle', 'ctxShowFolder'].every((k) => lo.includes(k)), lo.join(' | '));
check('...and nothing that needs a History row (favorite, producer links, remove)',
  !lo.some((k) => /ctxFavorite|ctxUnfavorite|ctxBuyBeat|ctxAboutProducer|ctxOpenYoutube|ctxCopyUrl|ctxRemove|ctxOpenAnalyze/.test(k)), lo.join(' | '));
check('...its header is the file name without the extension', looseMenu && /hist-ctx-head-t">Night Drive</.test(looseMenu.innerHTML));
sb.setBeat(1);
check('opening a History track afterwards drops the stand-in', sb.byId('file') === null && sb.byId(1).id === 1);
// Gate: the stand-in must only be reachable through the Analyzer's own id.
check('gate: the stand-in never shadows a real row', (sb.setBeat(null, sb.loose('D:\\x.wav')), sb.byId(1).id === 1 && sb.byId('file').loose === true));

// The producer's key in Beat options ("add the given key from the beat maker if there is one").
const keyLineFor = (id, answer) => {
  vm.runInContext('_statedKeyCache.clear()', sb);
  sb.producerAnswers[id] = answer; sb.producerCalls.length = 0;
  sb.setBeat(id); sb.openBtn(beatBtn);
  return lastMenu._key;
};
let k = keyLineFor(1, { statedKey: { note: 'F#', mode: 'minor', text: 'KEY: F# min' } });
check('Beat options shows the producer\'s key, next to what the analysis says',
  k && !k.removed && k.textContent === 'Key F# minor · analysis A major', k && k.textContent);
k = keyLineFor(1, { statedKey: { note: 'Gb', mode: 'major', text: 'Key: Gb' } });
sb.histData[0].key_note = 'F#'; sb.histData[0].key_mode = 'major';
vm.runInContext('_statedKeyCache.clear()', sb); sb.openBtn(beatBtn); k = lastMenu._key;
check('...and says it matches when it does (F# = Gb)', k && k.textContent === 'Key Gb major · same', k && k.textContent);
sb.histData[0].key_note = 'A'; sb.histData[0].key_mode = 'major';
k = keyLineFor(1, { statedKey: null });
check('no key stated: no line at all', k && k.removed === true);
k = keyLineFor(1, new Error('offline'));
check('lookup failed: no line, and nothing remembered (asked again next time)',
  k && k.removed === true && vm.runInContext('_statedKeyCache.has(1)', sb) === false);
keyLineFor(1, { statedKey: { note: 'C', mode: 'minor' } });
sb.producerCalls.length = 0; sb.openBtn(beatBtn);
check('a track asks the server once; the next menu uses what it said', sb.producerCalls.length === 0 && /C minor/.test(lastMenu._key.textContent));
sb.menu(ev, 1);
check('the History menu has no key line (Beat options only)', !/hist-ctx-head-k/.test(lastMenu.innerHTML));
sb.setBeat(null, sb.loose('E:\\x.wav')); sb.openBtn(beatBtn);
check('a file that is not in History: no key line, no lookup', !/hist-ctx-head-k/.test(lastMenu.innerHTML));
sb.setBeat(1);

// Markup and wiring.
check('"About the beatmaker" shows the key too, and every lookup fills the cache',
  /if \(j\.statedKey\) html \+= `<div class="hist-ctx-head-k"[^`]*\$\{escapeHtml\(statedKeyText\(j\.statedKey, row\)\)\}/.test(app)
  && /_statedKeyCache\.set\(id, j\.statedKey \|\| null\);\n\s*return j;/.test(app));
for (const key of ['statedKey', 'statedKeySame', 'statedKeyDetected', 'statedKeyLooking'])
  check(key + ' exists in EN and FR', (app.match(new RegExp('[\\n ]' + key + ':', 'g')) || []).length === 2);
check('the Beat button is in the player header, hidden until a track is loaded', /id="an-beat-btn"[^>]*onclick="openAnalyzeBeatMenu\(this\)"/.test(html) && /class="an-beat-btn hidden"/.test(html));
check('loading a track sets it (History id, or the stand-in for a loose file)',
  /'Linked to history' : '';\n\s*_setAnalyzeBeat\(histId, looseRow\);/.test(app) && /currentHistId = null;\n\s*_setAnalyzeBeat\(null\);/.test(app));
check('a dropped / picked file is matched to History and otherwise given the stand-in',
  /const linked = histRowByPath\(file\.path\);\s*const loose = linked \? null : _looseAnalyzeRow\(file\.path, file\.name\);[\s\S]{0,120}loadAudioBuffer\(ev\.target\.result, file\.name, linked \? linked\.id : null, loose\)/.test(app));
check('send-to actions look rows up through histRowById (so they work on the stand-in)',
  /function _histRowWithFile\(id\) \{\s*const row = histRowById\(id\);/.test(app) && /\.map\(id => histRowById\(id\)\)/.test(app));
check('Transcribe never saves a transcript to the stand-in id',
  /stageTranscribeFile\(new File\(\[blob\], name, \{[^}]*\}\), row\.loose \? null : id\);/.test(app));
for (const k of ['ctxOpenYoutube', 'anBeatBtn', 'anBeatBtnTip'])
  check(k + ' exists in EN and FR', (app.match(new RegExp('\\n\\s+' + k + ":'", 'g')) || []).length === 2);

console.log(fails ? '\n' + fails + ' FAILED' : '\nall analyzer beat-menu checks passed');
process.exit(fails ? 1 : 0);
