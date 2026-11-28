// Round 84 follow-up: "History stopped refreshing on his own after downloads".
//
// The developer's log and screenshot: download id 6720 saved at 12:31:29,
// the app showed "Analyzing 1 · [FREE] ''HEURES''..." (so it got the event),
// but History still ended at the 05:21 track.
// Cause: Round 84 moved the search/folder filter into histVisibleRows(),
// taking `tagsByHist` with it, while rowFingerprint() in _renderHistoryImpl
// still used it. The first render after start (empty list -> one
// innerHTML write) never calls rowFingerprint, so History looked right on
// launch; every later refresh updates rows in place, calls rowFingerprint,
// and threw a ReferenceError that requestRenderHistory caught and only sent
// to the DevTools console. History froze until the app restarted.
//
// This runs the real _renderHistoryImpl (and histVisibleRows) against a
// stub DOM: a first render, then a refresh with one new download.
//
// Run:  node tools/test-history-refresh-render-r84.js [path/to/app.js]
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const APP = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..', 'renderer', 'app.js');
const app = fs.readFileSync(APP, 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
function fnSource(name) {
  const s = app.indexOf('function ' + name + '(');
  if (s < 0) throw new Error(name + ' not found');
  // Up to the matching closing brace of the function body.
  let i = app.indexOf('{', s), depth = 0;
  for (; i < app.length; i++) {
    const c = app[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) break; }
    else if (c === '\'' || c === '"' || c === '`') {
      // skip string / template (no nesting of ${} with braces that matter here
      // beyond what the depth count handles inside templates)
      const q = c; i++;
      while (i < app.length && app[i] !== q) { if (app[i] === '\\') i++; else if (q === '`' && app[i] === '$' && app[i + 1] === '{') { let d = 1; i += 2; while (d && i < app.length) { if (app[i] === '{') d++; else if (app[i] === '}') d--; if (d) i++; } } i++; }
    }
  }
  return app.slice(s, i + 1);
}

// ── A stub DOM, just enough for the History list ──
function makeEl(tag) {
  const el = {
    tagName: (tag || 'div').toUpperCase(), children: [], dataset: {}, style: {}, attrs: {},
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); }, toggle(c, on) { if (on === undefined ? !this._s.has(c) : on) this._s.add(c); else this._s.delete(c); } },
    setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    insertBefore(c, ref) { const i = ref ? this.children.indexOf(ref) : -1; this.children.splice(i < 0 ? this.children.length : i, 0, c); c.parentNode = this; return c; },
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((x) => x !== this); },
    removeAttribute(k) { delete this.attrs[k]; },
    prepend(c) { if (c.parentNode) c.remove(); this.children.unshift(c); c.parentNode = this; },
    after(c) { const p = this.parentNode; if (c.parentNode) c.remove(); p.children.splice(p.children.indexOf(this) + 1, 0, c); c.parentNode = p; },
    replaceWith(n) { const p = this.parentNode; const i = p.children.indexOf(this); p.children[i] = n; n.parentNode = p; },
    querySelector() { return null; }, querySelectorAll() { return []; },
    get firstElementChild() { return this.children[0] || null; },
    get nextElementSibling() { const p = this.parentNode; if (!p) return null; return p.children[p.children.indexOf(this) + 1] || null; },
    get firstChild() { return this.children[0] || null; },
    get className() { return [...this.classList._s].join(' '); },
    set className(v) { this.classList._s = new Set(String(v).split(/\s+/).filter(Boolean)); },
  };
  let html = '';
  Object.defineProperty(el, 'innerHTML', {
    get() { return html; },
    set(v) {
      html = v;
      // Turn each top-level history row into a child element.
      el.children = [];
      for (const m of String(v).matchAll(/<div class="([^"]*hist-row[^"]*)" data-id="(\d+)"/g)) {
        const c = makeEl('div'); c.className = m[1]; c.dataset.id = m[2]; c.parentNode = el; el.children.push(c);
      }
    },
  });
  return el;
}
const list = makeEl('div');
const byId = { 'hist-list': list, 'hist-search': { value: '' }, 'hist-filter': { value: 'all' } };
const row = (id, title, created) => ({ id, title, channel: 'Producer', created_at: created, duration: 150, bpm: 140, key_note: 'D#', key_mode: 'minor', format: 'wav', thumbnail: '', is_favorite: 0 });

const sb = {
  console: { error: (...a) => { sb._errors.push(a.map(String).join(' ')); }, log() {}, warn() {} },
  _errors: [],
  window: { histTagsByHistoryId: {} },
  document: { getElementById: (id) => byId[id] || null, createElement: (t) => makeEl(t), querySelectorAll: () => [] },
  requestAnimationFrame: (f) => f(), setTimeout: (f) => 0,
  histData: [], selectedIds: new Set(), selectMode: false, globalPlayer: null, analyzeMirrorActive: false, currentHistId: null, playing: false,
  analyzePlaylist: null, HIST_PAGE: 200,
  escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
  resolveThumb: () => 'data:,', t: (k) => k, modeLabel: (m) => m, fmtSec: (s) => s + 's',
  retargetPlayList: (c) => c, Math, Array, Set, Map, String, parseInt, Object,
};
sb.window.window = sb.window;
vm.createContext(sb);
// The real functions, plus the module-level state they use.
// 0.7.47: histVisibleRows also asks the hidden-folder helpers.
const src = ['histVisibleRows', 'histHiddenFolderIds', 'histIsHidden', 'histFollowPlayList', '_renderHistoryImpl', 'requestRenderHistory'].map(fnSource).join('\n');
vm.runInContext('var spFolders = [], _histRenderLimit = 200, _histLastQueryKey = null, _histFilteredIds = [], _histPagingGrow = false, _renderHistoryQueued = false;\n' +
  'function _updateHistSearchCount() {}\nfunction hydrateAllHistoryTags() {}\nfunction _refreshHistoryRowPlayState() {}\n' + src, sb);

// 1. First render after start: empty list.
sb.histData = [row(6719, '[FREE] Detroit Type Beat - "PELEAMOS"', '2026-11-01 05:21'), row(6718, 'Dark R&B', '2026-11-01 05:16')];
let err = null;
try { vm.runInContext('_renderHistoryImpl()', sb); } catch (e) { err = e; }
check('first render after start works', !err && list.children.length === 2, err ? err.message : list.children.length + ' rows');

// 2. A download lands: the refresh updates the list in place.
sb.histData = [row(6720, "[FREE] ''HEURES'' FRENCH SAMPLE TYPE BEAT", '2026-11-01 12:31'), ...sb.histData];
err = null;
try { vm.runInContext('_renderHistoryImpl()', sb); } catch (e) { err = e; }
check('the refresh after a download does not throw', !err, err ? err.name + ': ' + err.message : '');
check('...and the new download is in the list, on top', list.children.length === 3 && list.children[0].dataset.id === '6720',
  list.children.map((c) => c.dataset.id).join(','));

// 3. A render crash is no longer silent.
const rr = fnSource('requestRenderHistory');
check('a History render crash is logged and reported, not only printed to DevTools',
  /catch \(e\) \{[^}]*diagLog\(/.test(rr) && /_reportUiError\(/.test(rr), rr.replace(/\s+/g, ' ').slice(0, 160));

console.log(fails ? '\n' + fails + ' FAILED' : '\nall history refresh checks passed');
process.exit(fails ? 1 : 0);
