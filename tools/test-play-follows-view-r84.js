// Round 84: "shuffling in playlist or while having a certain search should
// apply to that search like spotify and not the full history. Also if i
// start a search for 'mike type beat' and i select all it should select all
// 'mike type beat' not all beats".
//
// Found: History's list, Select All and the play list each decided "what is
// visible" on their own. Select All and playFromHistory looked only at the
// search box (a folder / favorites filter was ignored), and the play list was
// a snapshot taken when play was pressed - so a search typed afterwards
// changed the screen but not what next / shuffle picked from. Stockpile
// folders had the same snapshot.
//
// Now: one histVisibleRows() for all three, and the play list follows the
// list it came from whenever that list is redrawn (retargetPlayList).
//
// Run:  node tools/test-play-follows-view-r84.js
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
function fnSrc(name) {
  const s = app.indexOf('function ' + name + '(');
  if (s < 0) throw new Error(name + ' not found');
  let depth = 0, i = app.indexOf('{', s);
  for (; i < app.length; i++) { if (app[i] === '{') depth++; else if (app[i] === '}' && --depth === 0) break; }
  return app.slice(s, i + 1);
}

// ── Headless: the real functions against a stub page ──
const tr = (id, title, channel, extra) => Object.assign({ id, title, channel, file_path: 'C:\\m\\' + id + '.wav' }, extra || {});
const histData = [
  tr(1, 'Mike Type Beat - Night', 'Prod A', { is_favorite: 1 }), tr(2, 'Drake type beat', 'Prod B'),
  tr(3, 'mike type beat "Rain"', 'Prod C'), tr(4, 'Afro R&B', 'mike type beat maker'),
  tr(5, 'Lofi', 'Prod D', { is_favorite: 1 }), tr(6, 'MIKE TYPE BEAT 2', 'Prod A'),
];
const els = { 'hist-search': { value: '' }, 'hist-filter': { value: 'all' } };
const sb = {
  histData, selectedIds: new Set(), analyzePlaylist: null, globalPlayer: { context: null },
  window: { histTagsByHistoryId: { 3: [{ folder_id: 9 }], 6: [{ folder_id: 9 }], 2: [{ folder_id: 7 }] } },
  document: { getElementById: (id) => els[id] || null },
  renderHistory() {}, updateSelCount() {}, updateBatchActions() {}, console,
};
vm.createContext(sb);
const shuffleCore = app.slice(app.indexOf('// ─── BEGIN SHUFFLE HISTORY CORE'), app.indexOf('// ─── END SHUFFLE HISTORY CORE'));
// 0.7.47: histVisibleRows also asks the hidden-folder helpers (no folder hidden here).
vm.runInContext('var spFolders = [];\n' + shuffleCore + '\n' + fnSrc('histVisibleRows') + '\n' + fnSrc('histHiddenFolderIds') + '\n' + fnSrc('histIsHidden') + '\n' + fnSrc('histFollowPlayList') + '\n' + fnSrc('toggleCheckAll') +
  '\nthis.api = { histVisibleRows, histFollowPlayList, toggleCheckAll, retargetPlayList, shufflePickNext, get pl() { return analyzePlaylist; }, set pl(v) { analyzePlaylist = v; } };', sb);
const A = sb.api;
const ids = (rows) => rows.map((r) => r.id).join(',');

els['hist-search'].value = 'mike type beat';
check('the search matches title or channel, any case', ids(A.histVisibleRows()) === '1,3,4,6', ids(A.histVisibleRows()));
A.toggleCheckAll(true);
check('Select All with "mike type beat" selects only those tracks', [...sb.selectedIds].sort().join(',') === '1,3,4,6', [...sb.selectedIds].join(','));
sb.selectedIds.clear();
els['hist-filter'].value = 'folder:9';
check('search + folder filter: the list is both', ids(A.histVisibleRows()) === '3,6', ids(A.histVisibleRows()));
A.toggleCheckAll(true);
check('Select All respects the folder filter too (was ignored)', [...sb.selectedIds].sort().join(',') === '3,6', [...sb.selectedIds].join(','));
sb.selectedIds.clear();
els['hist-search'].value = ''; els['hist-filter'].value = 'favorites';
A.toggleCheckAll(true);
check('Select All in Favorites selects the favorites', [...sb.selectedIds].sort().join(',') === '1,5');
sb.selectedIds.clear();
A.toggleCheckAll(false);
check('unticking clears the selection', sb.selectedIds.size === 0);

// Play from the full list, then search: the play list follows.
els['hist-filter'].value = 'all'; els['hist-search'].value = '';
A.pl = { source: 'history', tracks: A.histVisibleRows(), index: 1 };   // playing #2 "Drake type beat"
els['hist-search'].value = 'mike type beat';
A.histFollowPlayList(A.histVisibleRows());
check('after a search the play list is the search result', ids(A.pl.tracks) === '1,3,4,6', ids(A.pl.tracks));
check('...the playing track (not in it) is off the list: index -1', A.pl.index === -1);
let picks = new Set();
for (let k = 0; k < 400; k++) picks.add(A.pl.tracks[A.shufflePickNext(A.pl.tracks.length, A.pl.index, Math.random)].id);
check('shuffle now only picks "mike type beat" tracks, and all of them (the first included)', [...picks].sort().join(',') === '1,3,4,6', [...picks].join(','));
check('next without shuffle starts the search result', A.pl.index + 1 === 0);
A.pl = Object.assign({}, A.pl, { index: 2 });   // now playing #4
els['hist-search'].value = '';
A.histFollowPlayList(A.histVisibleRows());
check('clearing the search: back to the full list, still on the playing track', ids(A.pl.tracks) === '1,2,3,4,5,6' && A.pl.tracks[A.pl.index].id === 4, A.pl.index);
for (let k = 0; k < 200; k++) if (A.shufflePickNext(6, 3, Math.random) === 3) { picks = null; break; }
check('shuffle still never repeats the playing track when it is in the list', picks !== null);
A.pl = { source: 'folder', tracks: [tr(1)], index: 0 };
A.histFollowPlayList(A.histVisibleRows());
check('a folder\'s play list is not touched by History redrawing', A.pl.tracks.length === 1);

// ── Wiring ──
check('the History render, Select All and playFromHistory use the same rows',
  /function _renderHistoryImpl\(\)\{[\s\S]{0,700}const allRows = histVisibleRows\(\);\s*histFollowPlayList\(allRows\);/.test(app)
  && /function toggleCheckAll\(checked\) \{[\s\S]{0,200}const rows = histVisibleRows\(\);/.test(app)
  && /function playFromHistory\(historyId\) \{[\s\S]{0,400}const visible = histVisibleRows\(\);/.test(app));
check('History\'s play list is marked as History\'s', app.includes("analyzePlaylist = { source: 'history', tracks: visible, index: idx >= 0 ? idx : 0 };"));
check('a folder\'s play list follows that folder\'s view (search and sort both redraw through renderFolderTracks)',
  /function renderFolderTracks\(\) \{\s*folderFollowPlayList\(\);/.test(app)
  && /ctx\.source !== 'folder' \|\| !spFvFolder \|\| ctx\.folderId !== spFvFolder\.id\) return;\s*globalPlayer\.context = retargetPlayList\(ctx, getVisibleFolderTracks\(\)\);/.test(app)
  && app.includes("playTrack(tr, { source: 'folder', folderId: spFvFolder && spFvFolder.id, tracks: visible,")
  && /<select id="sp-fv-sort" onchange="renderFolderTracks\(\)"/.test(fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8')));
check('the follow helpers can never break a render (try/catch)', /function histFollowPlayList\(rows\) \{[\s\S]{0,80}try \{/.test(app) && /function folderFollowPlayList\(\) \{\s*try \{/.test(app));

console.log(fails ? '\n' + fails + ' FAILED' : '\nall play-follows-view checks passed');
process.exit(fails ? 1 : 0);
