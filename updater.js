// ── Auto-updater ────────────────────────────────────────────────────────────
//
// Backed by electron-updater, pointed at the public GitHub Releases page
// for CodePhull/FreqPhull-realease. The `publish` block in package.json
// also points here so the same config drives BOTH directions:
//   • At RELEASE time, electron-builder uploads to that repo (manually for
//     now - we drag the .exe + .yml in. Could automate later via GH Action.)
//   • At RUN time, the installed app checks the same repo for newer versions.
//
// Flow shown to the user:
//   1. On startup + every 4 hours, silently check for updates
//   2. If newer version found → IPC to renderer: 'update-available' with version + notes
//   3. Renderer shows a banner: "Update available - Install / Later"
//   4. If user clicks Install, IPC 'update-download-start' → updater downloads
//      in background, sending progress via 'update-download-progress'
//   5. When done → 'update-downloaded' → banner becomes "Restart to install"
//   6. User clicks Restart → app quits + installer runs + relaunch
//
// All paths are best-effort: a failed update check NEVER blocks app usage.
// All errors logged to the main process log file but never thrown to the user.

const { autoUpdater } = require('electron-updater');
const { ipcMain } = require('electron');

let mainLog = console.log;     // overridden via setLog()
let mainWin = null;            // overridden via setWindow()
let manualCheckInProgress = false;
// Last 'update-available' payload. IPC events fired before the renderer's
// listeners attach are simply LOST - that's the "no update detected at
// launch" bug: the 8s boot check could beat slow renderer boots (engine
// setup, first-run, cold disk) and its event evaporated. We cache the
// payload, replay it on every did-finish-load, and expose it via
// updater:getPending so the renderer can also pull it on demand.
let lastAvailableInfo = null;
let bootCheckGotResult = false;

function send(channel, payload) {
  // Renderer might not exist yet (tray-launched) or might be destroyed.
  // Guard every send so a missing window doesn't crash anything.
  if (mainWin && !mainWin.isDestroyed() && mainWin.webContents) {
    try { mainWin.webContents.send(channel, payload); } catch {}
  }
  // also forward to the branded updater window if open.
  try { bridgeToUpdaterWindow(channel, payload); } catch {}
}

// Translate the autoUpdater IPC channels into the dedicated updater
// window's state vocabulary (checking/none/available/downloading/ready)
// and push directly to the updater window. Decoupled from the main
// renderer's banner so the two UIs can coexist.
function bridgeToUpdaterWindow(channel, payload) {
  const { BrowserWindow, app } = require('electron');
  const installed = app.getVersion();
  let phase = null;
  let extra = {};
  if (channel === 'checking-for-update') phase = 'checking';
  else if (channel === 'update-available') {
    phase = 'available';
    extra.update = (payload && payload.version) || '?';
    let notes = (payload && payload.releaseNotes) || '';
    if (typeof notes === 'string') {
      const items = notes.split(/\r?\n/).map(s => s.replace(/^[-*\s]+/, '').trim()).filter(Boolean).slice(0, 12);
      extra.notes = items.length ? items : [notes];
    } else if (Array.isArray(notes)) {
      extra.notes = notes.flat().map(n => (n && n.note) || n).filter(Boolean).slice(0, 12);
    }
  }
  else if (channel === 'update-not-available') { phase = 'none'; extra.update = installed; }
  else if (channel === 'download-progress') {
    phase = 'downloading';
    extra.progress    = (payload && payload.percent) || 0;
    extra.speed       = (payload && payload.bytesPerSecond) || 0;
    extra.transferred = (payload && payload.transferred) || 0;
    extra.total       = (payload && payload.total) || 0;
  }
  else if (channel === 'update-error') {
    phase = 'error';
    extra.errorMessage = (payload && payload.message) || 'Update failed';
  }
  else if (channel === 'update-downloaded') {
    phase = 'ready';
    extra.update = (payload && payload.version) || '?';
  }
  if (phase === null) return;
  const state = Object.assign({ installed, phase }, extra);
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      if (!w.isDestroyed() && w.webContents) {
        const url = w.webContents.getURL();
        if (url && url.indexOf('updater.html') !== -1) {
          w.webContents.send('updater-state', state);
        }
      }
    } catch {}
  }
}

// Isolate a listener so a fault inside it cannot replace the error that
// triggered it. autoUpdater emits 'error' synchronously from inside the
// promise that checkForUpdates() returns, so a throw here surfaced as
// the rejection message and hid what actually went wrong.
function safeOn(emitter, event, fn) {
  emitter.on(event, function () {
    try { return fn.apply(this, arguments); }
    catch (e) { try { mainLog('[updater] handler for "' + event + '" threw: ' + e.message); } catch {} }
  });
}

function setupUpdater(opts) {
  if (opts && opts.log) mainLog = opts.log;
  if (opts && opts.win) mainWin = opts.win;

  // Don't run in dev/unpackaged mode - there's nothing to update.
  // electron-updater would throw on missing app-update.yml otherwise.
  if (!require('electron').app.isPackaged) {
    mainLog('[updater] dev mode — skipping auto-update setup');
    // Still register IPC handlers so renderer doesn't break on missing
    // channels. They just respond with "not available".
    ipcMain.handle('updater:check', () => ({ available: false, reason: 'dev' }));
    ipcMain.handle('updater:download', () => ({ ok: false, reason: 'dev' }));
    ipcMain.handle('updater:install', () => ({ ok: false, reason: 'dev' }));
    ipcMain.handle('updater:getStatus', () => ({ status: 'dev' }));
    return;
  }

  autoUpdater.logger = {
    info:  (msg) => mainLog('[updater] ' + msg),
    warn:  (msg) => mainLog('[updater][warn] ' + msg),
    error: (msg) => mainLog('[updater][err] ' + msg),
    debug: (msg) => {} // too noisy
  };

  // We control the download manually - the user clicks "Install" to trigger.
  // Auto-downloading without consent is bad UX on a CPU/IO/bandwidth sensitive
  // app like this one (separator running, download in flight, etc.).
  autoUpdater.autoDownload = false;
  // After download, we DON'T auto-install - the user clicks "Restart".
  autoUpdater.autoInstallOnAppQuit = true;

  // ── Event wiring → renderer IPC ──────────────────────────────────────────
  safeOn(autoUpdater, 'checking-for-update', () => {
    send('update-checking', {});
  });
  safeOn(autoUpdater, 'update-available', (info) => {
    mainLog('[updater] update available: ' + info.version);
    bootCheckGotResult = true;
    lastAvailableInfo = {
      version: info.version,
      releaseDate: info.releaseDate,
      releaseNotes: info.releaseNotes || '',
      releaseName: info.releaseName || ('Freq.Phull ' + info.version)
    };
    send('update-available', lastAvailableInfo);
  });
  safeOn(autoUpdater, 'update-not-available', (info) => {
    bootCheckGotResult = true;
    lastAvailableInfo = null;
    mainLog('[updater] up to date: ' + (info && info.version));
    send('update-not-available', { version: info && info.version });
    manualCheckInProgress = false;
  });
  safeOn(autoUpdater, 'error', (err) => {
    // benign errors get downgraded to "up to date" so users
    // don't see scary red toasts for things that aren't actionable
    // (missing latest.yml, offline, dev-mode no-releases). Still
    // logged for diagnostics.
    if (isBenignUpdaterError(err)) {
      mainLog('[updater] benign error (treated as no-update): ' + (err && err.message));
      send('update-not-available', { version: require('electron').app.getVersion() });
    } else {
      mainLog('[updater][err] ' + (err && err.message));
      send('update-error', { message: (err && err.message) || 'Unknown updater error' });
    }
    manualCheckInProgress = false;
  });
  safeOn(autoUpdater, 'error', (err) => {
    mainLog('autoUpdater error: ' + (err && err.message));
    send('update-error', { message: (err && err.message) || 'Unknown error' });
  });
  safeOn(autoUpdater, 'download-progress', (p) => {
    // p has .percent (0-100), .transferred, .total, .bytesPerSecond
    send('update-download-progress', {
      percent: p.percent,
      bytesPerSecond: p.bytesPerSecond,
      transferred: p.transferred,
      total: p.total
    });
  });
  safeOn(autoUpdater, 'update-downloaded', (info) => {
    mainLog('[updater] downloaded: ' + info.version);
    send('update-downloaded', {
      version: info.version,
      releaseNotes: info.releaseNotes || ''
    });
  });

  // ── IPC from renderer ────────────────────────────────────────────────────
  ipcMain.handle('updater:check', async () => {
    try {
      manualCheckInProgress = true;
      const result = await autoUpdater.checkForUpdates();
      // result.updateInfo.version is what was found; the events above
      // also fire so the renderer sees the same info.
      return {
        ok: true,
        version: result && result.updateInfo && result.updateInfo.version
      };
    } catch (e) {
      mainLog('[updater] manual check failed: ' + e.message);
      // electron-updater's own wording is aimed at developers. The
      // usual cause is simply that nothing has been published yet.
      const raw = String(e.message || 'unknown');
      const friendly = /404|No published versions|Cannot find latest/i.test(raw)
        ? 'No release published yet to update to'
        : /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|network/i.test(raw)
        ? 'Could not reach the update server'
        : raw;
      return { ok: false, error: friendly, raw };
    }
  });
  ipcMain.handle('updater:download', async () => {
    try {
      // Triggers the actual file download. Progress events flow via the
      // wiring above. Returns once download is fully complete OR errors.
      await autoUpdater.downloadUpdate();
      return { ok: true };
    } catch (e) {
      mainLog('[updater] download failed: ' + e.message);
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('updater:install', () => {
    // Quits + installs + restarts. Set isSilent=false so the NSIS installer
    // window shows briefly (helpful for users to know what's happening).
    // Set isForceRunAfter=true so app comes back up automatically.
    try {
      autoUpdater.quitAndInstall(true, true);  // silent install — NSIS dialog suppressed so our branded HK window is the only visible UI during the update handoff
      return { ok: true };
    } catch (e) {
      mainLog('[updater] install failed: ' + e.message);
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('updater:getStatus', () => {
    return {
      currentVersion: require('electron').app.getVersion(),
      autoDownload: autoUpdater.autoDownload,
      pendingUpdate: lastAvailableInfo
    };
  });
  // Pull-based fallback: the renderer asks "did a check already find
  // something before my listeners attached?" - used right after
  // _setupUpdater wires its event handlers.
  ipcMain.handle('updater:getPending', () => lastAvailableInfo);

  // Replay the cached event whenever the page (re)loads. Covers manual
  // reloads, slow first paints, and any future multi-window setups.
  if (mainWin && mainWin.webContents) {
    mainWin.webContents.on('did-finish-load', () => {
      if (lastAvailableInfo) {
        mainLog('[updater] replaying cached update-available to renderer');
        send('update-available', lastAvailableInfo);
      }
    });
  }

  // ── Background checks ────────────────────────────────────────────────────
  // First check: 8s after app ready. Long enough for backend to start, the
  // user has visually seen the app load, and any first-launch onboarding is
  // out of the way. We don't want the update banner racing the loading screen.
  //
  // The "No published versions on GitHub" error is EXPECTED in early
  // development before any real release is published. We treat it as
  // info-level (verbose log only) instead of error-level so the logs
  // don't fill up with red flags for a non-problem. Same for the interval
  // check below. All other errors still log as errors.
  // classify "benign" updater errors - conditions where there's
  // genuinely no update the user can install, even though electron-updater
  // technically raised an error. Treating these as errors spams users
  // with red toasts that mean nothing actionable. Instead we downgrade
  // them to "up to date".
  //   • "no published versions" - release page is empty (dev only)
  //   • "Cannot find latest.yml" - release exists but the YAML manifest
  //     electron-builder uses is missing from the assets. Common when
  //     a release is published manually (e.g. just the .exe attached).
  //   • Net::ERR_INTERNET_DISCONNECTED / ENOTFOUND - user is offline; not
  //     a problem with the app, will retry on next interval.
  const isBenignUpdaterError = (e) => {
    const m = e && e.message;
    if (!m) return false;
    return /no published versions/i.test(m)
        || /cannot find latest\.yml/i.test(m)
        || /ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(m)
        || /net::ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|CONNECTION_REFUSED)/i.test(m);
  };
  // Backward compat alias (used below at every check site)
  const isNoReleasesError = isBenignUpdaterError;
  // boot check fires SOONER (1500ms vs 8s) so users see the
  // update prompt almost immediately on launch. A 'checking' event is
  // also sent to the renderer for a brief status indicator so it's
  // visible that we're checking - silent boot was confusing users.
  setTimeout(() => {
    send('checking-for-update', { source: 'boot' });
    autoUpdater.checkForUpdates().catch(e => {
      if (isNoReleasesError(e)) {
        mainLog('[updater] no releases published yet (expected during dev)');
      } else {
        mainLog('[updater] startup check failed: ' + e.message);
      }
    });
    // Retry once at 90s if the first check inconclusive (login-time
    // network unreachable, DNS hiccup).
    setTimeout(() => {
      if (bootCheckGotResult) return;
      mainLog('[updater] boot check inconclusive — retrying once');
      send('checking-for-update', { source: 'retry' });
      autoUpdater.checkForUpdates().catch(e => {
        if (!isNoReleasesError(e)) mainLog('[updater] retry check failed: ' + e.message);
      });
    }, 90000);
  }, 1500);

  // Subsequent checks: every 4 hours while running. Long-running sessions
  // (people leave the app open all day) will pick up new releases without
  // needing a restart. 4h is short enough to feel responsive, long enough
  // to not hammer GitHub's rate limits.
  setInterval(() => {
    autoUpdater.checkForUpdates().catch(e => {
      if (isNoReleasesError(e)) {
        // Don't log on every interval - would spam ~6 messages/day.
        // The startup log already captured this state.
        return;
      }
      mainLog('[updater] interval check failed: ' + e.message);
    });
  }, 4 * 60 * 60 * 1000);
}

// ─── BEGIN RESCUE VERSION CORE ───
// true when dotted version a is newer than b ("0.7.43" > "0.7.42").
function isNewerVersion(a, b) {
  const pa = String(a).split(/[.+-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(/[.+-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
}
// ─── END RESCUE VERSION CORE ───

// Round 82: 0.7.42 shipped with a server that crashed on every start. Its
// users could not update from inside the app: updates only download after
// a click on the banner, and the banner sat under the loading screen. When
// the backend gives up, main.js calls this: if a newer version is published
// it is downloaded and installed without waiting for a click (onStart opens
// the branded updater window, which shows the progress). Resolves true when
// the install is under way, false when there is nothing newer (or it failed),
// so the caller falls back to its error dialog.
async function rescueUpdate(onStart) {
  const { app } = require('electron');
  if (!app.isPackaged) return false;
  try {
    const result = await autoUpdater.checkForUpdates();
    const v = result && result.updateInfo && result.updateInfo.version;
    if (!v || !isNewerVersion(v, app.getVersion())) {
      mainLog('[updater] rescue: no newer version than ' + app.getVersion());
      return false;
    }
    mainLog('[updater] rescue: backend down, installing ' + v + ' without waiting for a click');
    try { if (onStart) onStart(v); } catch {}
    await autoUpdater.downloadUpdate();
    autoUpdater.quitAndInstall(true, true);
    return true;
  } catch (e) {
    mainLog('[updater] rescue failed: ' + (e && e.message));
    return false;
  }
}

module.exports = { setupUpdater, rescueUpdate, isNewerVersion };
