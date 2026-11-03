// Round 82: 0.7.42 shipped with a server that crashed on every start, and
// its users could not update out of it: updates only download after a click
// on the banner, the banner sat under the loading screen (z 9810 vs 100000),
// and after 5 crashes the app showed an error and quit. Measured on the
// developer's machine: the 0.7.42 updater found 0.7.43 on every launch, but
// nothing could act on it - the only way out was a manual reinstall.
//
// Now:
//   - when the backend gives up, main.js calls updater.rescueUpdate(): if a
//     newer version is published it is downloaded and installed without a
//     click (the branded updater window shows the progress); the error
//     dialog is the fallback;
//   - the update banner sits above the loading screen.
//
// This loads the real updater.js with a fake electron / electron-updater.
//
// Run:  node tools/test-rescue-update-r82.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const upd = fs.readFileSync(path.join(ROOT, 'updater.js'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');
let fails = 0;
function check(name, cond, detail) {
  if (cond) console.log('  ok   ' + name + (detail ? '  (' + detail + ')' : ''));
  else { fails++; console.log('  FAIL ' + name + (detail ? '  (' + detail + ')' : '')); }
}

// ── Version comparison ──
{
  const s = upd.indexOf('// ─── BEGIN RESCUE VERSION CORE ───'), e = upd.indexOf('// ─── END RESCUE VERSION CORE ───');
  const sb = { String, parseInt };
  vm.createContext(sb);
  vm.runInContext(upd.slice(s, e) + '\nthis.f = isNewerVersion;', sb);
  const f = sb.f;
  check('0.7.43 is newer than 0.7.42; 0.7.42 is not newer than itself', f('0.7.43', '0.7.42') && !f('0.7.42', '0.7.42'));
  check('0.7.10 is newer than 0.7.9 (numbers, not text); 1.0.0 > 0.9.99', f('0.7.10', '0.7.9') && f('1.0.0', '0.9.99') && !f('0.7.9', '0.7.10'));
}

// ── rescueUpdate against a fake updater ──
async function scenario({ found, current, checkThrows }) {
  const calls = [];
  const fakeUpdater = {
    on() {}, once() {}, logger: null,
    checkForUpdates: async () => { calls.push('check'); if (checkThrows) throw new Error('ENOTFOUND github.com'); return { updateInfo: { version: found } }; },
    downloadUpdate: async () => { calls.push('download'); },
    quitAndInstall: (silent, runAfter) => { calls.push('install:' + silent + ',' + runAfter); },
  };
  const fakeElectron = { app: { isPackaged: true, getVersion: () => current }, ipcMain: { handle() {}, on() {} }, BrowserWindow: { getAllWindows: () => [] } };
  const realLoad = Module._load;
  Module._load = function (req, parent, isMain) {
    if (req === 'electron') return fakeElectron;
    if (req === 'electron-updater') return { autoUpdater: fakeUpdater };
    return realLoad.apply(this, arguments);
  };
  const file = path.join(ROOT, 'updater.js');
  delete require.cache[require.resolve(file)];
  // rescueUpdate() requires 'electron' when called, so the fakes stay in
  // place for the whole call.
  let started = null, res;
  try {
    const mod = require(file);
    res = await mod.rescueUpdate((v) => { started = v; calls.push('window:' + v); });
  } finally { Module._load = realLoad; }
  return { res, calls, started };
}

(async () => {
  let r = await scenario({ found: '0.7.43', current: '0.7.42' });
  check('a newer version is downloaded and installed without a click', r.res === true && r.calls.join(' ') === 'check window:0.7.43 download install:true,true', r.calls.join(' '));
  r = await scenario({ found: '0.7.42', current: '0.7.42' });
  check('nothing newer: no download, falls back to the dialog', r.res === false && r.calls.join(' ') === 'check', r.calls.join(' '));
  r = await scenario({ found: '0.7.41', current: '0.7.42' });
  check('an older published version is never installed', r.res === false && !r.calls.includes('download'));
  r = await scenario({ checkThrows: true, current: '0.7.42' });
  check('offline: falls back to the dialog', r.res === false && r.calls.join(' ') === 'check');

  // ── Wiring ──
  const gi = main.indexOf("if (backendRestartCount > 5) {");
  const block = main.slice(gi, main.indexOf('setTimeout(startBackend, 2000);', gi));
  check('when the backend gives up, the rescue runs first', /rescueUpdate\(\(v\) => \{[\s\S]*openUpdaterWindow\(\{ phase: 'downloading'/.test(block));
  check('...and the error dialog + exit only when there is nothing to install', /\.then\(\(rescuing\) => \{\s*if \(rescuing\) return;[\s\S]*dialog\.showErrorBox[\s\S]*app\.exit\(3\)/.test(block));
  check('gate: the dialog is no longer shown before the rescue was tried', block.indexOf('dialog.showErrorBox') > block.indexOf('rescueUpdate('));

  // ── Banner above the loading screen ──
  const zSplash = +(/--z-splash:\s*(\d+)/.exec(html) || [])[1];
  const zToast = +(/--z-toast:\s*(\d+)/.exec(html) || [])[1];
  const bannerZ = (/\.update-banner\{[^}]*z-index:([^;]+);/.exec(html) || [])[1] || '';
  check('the update banner is drawn above the loading screen', /calc\(var\(--z-splash\) \+ 10\)/.test(bannerZ) && zSplash > zToast, 'banner ' + bannerZ.trim() + ', splash ' + zSplash);

  console.log(fails ? '\n' + fails + ' FAILED' : '\nall rescue-update checks passed');
  process.exit(fails ? 1 : 0);
})();
