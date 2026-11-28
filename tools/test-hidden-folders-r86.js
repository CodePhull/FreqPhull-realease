// 0.7.46: hidden folders ("Make it so you can have hidden folders with
// tracks u dont want showing up in history but still want on ur pc").
//
// A Stockpile folder can be hidden. Its tracks are left out of everything
// History shows - the list, search, Select All, the play list - and nothing
// else changes: the files stay on disk, the tags and the folder stay, and the
// duplicate checks still see them. History's "Hidden folders" filter (or
// picking the hidden folder itself) shows them.
//
// Runs the real histVisibleRows/histIsHidden, and the server's SQL against a
// real sql.js database when sql.js is found (NODE_PATH or node_modules).
//
// Run:  node tools/test-hidden-folders-r86.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(ROOT, 'renderer', 'app.js'), 'utf8');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}
function fnSource(src, name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error(name + ' not found');
  let i = src.indexOf('{', s), d = 0;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '{') d++; else if (c === '}') { if (--d === 0) break; }
    else if (c === "'" || c === '"' || c === '`') { const q = c; i++; while (i < src.length && src[i] !== q) { if (src[i] === '\\') i++; i++; } }
  }
  return src.slice(s, i + 1);
}

// ── 1. What History shows ──
const els = { 'hist-search': { value: '' }, 'hist-filter': { value: 'all' } };
const sb = { document: { getElementById: (id) => els[id] || null }, window: {}, Array, Set, parseInt, String };
vm.createContext(sb);
vm.runInContext('var histData = [], spFolders = [];\n' + ['histVisibleRows', 'histHiddenFolderIds', 'histIsHidden'].map((n) => fnSource(app, n)).join('\n') +
  '\nthis.f = { histVisibleRows, histIsHidden }; this.set = (h, f) => { histData = h; spFolders = f; };', sb);
const row = (id, title, hidden) => ({ id, title, channel: 'Prod', hidden: hidden ? 1 : 0 });
const ids = () => sb.f.histVisibleRows().map((h) => h.id).join(',');
const folders = [{ id: 1, name: 'Drill', hidden: 0 }, { id: 2, name: 'Archive', hidden: 1 }];
sb.set([row(10, 'Drill beat A'), row(11, 'Old beat B', true), row(12, 'Old drill beat C', true), row(13, 'Loose beat D')], folders);
sb.window.histTagsByHistoryId = { 10: [{ folder_id: 1 }], 11: [{ folder_id: 2 }], 12: [{ folder_id: 1 }, { folder_id: 2 }], 13: [] };

check('History leaves out tracks in a hidden folder', ids() === '10,13', ids());
els['hist-search'].value = 'beat';
check('...and search does not find them', ids() === '10,13', ids());
els['hist-search'].value = '';
els['hist-filter'].value = 'hidden';
check('the "Hidden folders" filter shows exactly them', ids() === '11,12', ids());
els['hist-filter'].value = 'folder:2';
check('picking the hidden folder itself shows its tracks', ids() === '11,12', ids());
els['hist-filter'].value = 'folder:1';
check('a normal folder still hides the ones also in a hidden folder', ids() === '10', ids());
els['hist-filter'].value = 'all';
sb.window.histTagsByHistoryId[11] = [];        // untagged from Archive, page not refreshed yet
check('untagging a track from the hidden folder shows it again at once', ids() === '10,11,13', ids());
sb.window.histTagsByHistoryId = {};            // tags not loaded yet (app start)
check('before the tags load, the server\'s flag hides them (no flash)', ids() === '10,13', ids());
sb.set([row(10, 'a'), row(11, 'b', true)], []); sb.window.histTagsByHistoryId = { 11: [{ folder_id: 2 }] };
check('before the folder list loads, the server\'s flag decides', ids() === '10', ids());
check('History, Select All and the play list all go through it',
  /function _renderHistoryImpl\(\)\{[\s\S]{0,700}const allRows = histVisibleRows\(\);/.test(app) && /function toggleCheckAll\(checked\) \{[\s\S]{0,200}histVisibleRows\(\)/.test(app)
  && /function playFromHistory\(historyId\) \{[\s\S]{0,400}histVisibleRows\(\)/.test(app));

// ── 2. The switch and the filter ──
check('each Stockpile folder card has a Hide from History switch', /onclick="toggleFolderHidden\(\$\{f\.id\}\)"/.test(app) && /async function toggleFolderHidden\(id\)/.test(app));
check('...which asks the server and redraws History', /fetch\(API \+ '\/stockpile\/folders\/' \+ id \+ '\/hidden'/.test(fnSource(app, 'toggleFolderHidden')) && /renderHistory\(\);/.test(fnSource(app, 'toggleFolderHidden')));
check('the History filter gets a "Hidden folders" entry when one exists', /\(anyHidden \? '<option value="hidden">'/.test(app));
const T = (k) => (app.match(new RegExp('[\\n ]' + k + ':', 'g')) || []).length;
check('text exists in English and French', ['histHiddenFolders', 'spHiddenTag', 'spHideFromHistory', 'spShowInHistory', 'spFolderHiddenMsg', 'spFolderShownMsg'].every((k) => T(k) === 2));

// ── 3. Server: only the History list changes ──
check('the folder table gets a hidden column (migration)', /ALTER TABLE stockpile_folders ADD COLUMN hidden INTEGER DEFAULT 0/.test(server));
check('/history marks the rows, /stockpile/folders returns the flag', /'SELECT ' \+ HISTORY_LIST_COLUMNS \+ ', ' \+ HISTORY_HIDDEN_EXPR \+/.test(server) && /COALESCE\(f\.hidden, 0\) AS hidden,/.test(server));
const route = server.slice(server.indexOf("app.post('/stockpile/folders/:id/hidden'"), server.indexOf("app.post('/stockpile/folders/:id/hidden'") + 1200);
check('the switch only sets the flag (no file moved, no tag removed)', /UPDATE stockpile_folders SET hidden=\? WHERE id=\?/.test(route) && !/rename|unlink|rmSync|DELETE FROM/.test(route));
check('...and tells every window to refresh History', /broadcastEvent\('history-changed', \{ reason: 'folder-hidden'/.test(route));

// The SQL itself, on a real sql.js database.
let initSqlJs = null;
for (const base of [...(process.env.NODE_PATH || '').split(path.delimiter), path.join(ROOT, 'node_modules')].filter(Boolean)) {
  try { initSqlJs = require(path.join(base, 'sql.js')); break; } catch {}
}
const exprM = /const HISTORY_HIDDEN_EXPR =\s*('(?:[^'\\]|\\.)*'(?:\s*\+\s*'(?:[^'\\]|\\.)*')*);/.exec(server);
const expr = exprM ? vm.runInNewContext(exprM[1]) : null;
if (!initSqlJs || !expr) { console.log('  skip sql.js run (' + (expr ? 'sql.js not found' : 'expression not found') + ')'); return finish(); }
initSqlJs().then((SQL) => {
  const db = new SQL.Database();
  db.run(`CREATE TABLE history (id INTEGER PRIMARY KEY, title TEXT, created_at TEXT, discovered_unlisted INTEGER DEFAULT 0);
    CREATE TABLE stockpile_folders (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE stockpile_tags (id INTEGER PRIMARY KEY AUTOINCREMENT, history_id INTEGER, folder_id INTEGER, is_primary INTEGER DEFAULT 1, UNIQUE(history_id, folder_id));`);
  // An existing database from before the column: the app's migration adds it.
  db.run('INSERT INTO stockpile_folders (id, name) VALUES (1, "Drill"), (2, "Archive")');
  db.run('ALTER TABLE stockpile_folders ADD COLUMN hidden INTEGER DEFAULT 0');
  db.run('INSERT INTO history (id, title) VALUES (10, "a"), (11, "b"), (12, "c"), (13, "d")');
  db.run('INSERT INTO stockpile_tags (history_id, folder_id) VALUES (10, 1), (11, 2), (12, 1), (12, 2)');
  const q = () => db.exec('SELECT id, ' + expr + ' FROM history ORDER BY id')[0].values.map((v) => v[0] + ':' + v[1]).join(' ');
  check('real sql.js: no folder hidden, no track hidden (existing database, after the migration)', q() === '10:0 11:0 12:0 13:0', q());
  db.run('UPDATE stockpile_folders SET hidden=1 WHERE id=2');
  check('real sql.js: hiding Archive hides its tracks, including one also in Drill', q() === '10:0 11:1 12:1 13:0', q());
  db.run('UPDATE stockpile_folders SET hidden=0 WHERE id=2');
  check('real sql.js: showing it again brings them back', q() === '10:0 11:0 12:0 13:0', q());
  finish();
}).catch((e) => { check('real sql.js run', false, e.message); finish(); });

function finish() {
  console.log(fails ? '\n' + fails + ' FAILED' : '\nall hidden-folder checks passed');
  // exitCode, not exit(): exiting while sql.js still has handles open trips a
  // libuv assertion on Windows (Node 24) and reports a crash.
  process.exitCode = fails ? 1 : 0;
}
